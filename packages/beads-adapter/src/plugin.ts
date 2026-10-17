/**
 * Cordis row of the Beads TaskGraph adapter (architecture §44).
 *
 * The row does exactly two things: it resolves the `bd` workspace, and it
 * registers its declaration in the controller's `myworkAdapters` registry so the
 * rest of MyWork can negotiate for the `taskgraph` port by capability instead of
 * naming Beads. The registration is an effect of this plugin's fiber, so
 * unloading removes it (ADR023, §44).
 *
 * It deliberately does **not** create a workspace, start `bd serve`, or write to
 * the database: a row that repaired its own preconditions could not report them.
 * @module @dsh-mywork/beads-adapter/plugin
 */

import type { Context } from '@deepseek-ai/cordis'
import { MYWORK_ADAPTERS_SERVICE } from '@dsh-mywork/contracts'
import type { MyWorkAdapters } from '@dsh-mywork/adapter-sdk'

import {
  BEADS_ADAPTER_MANIFEST,
  BeadsTaskGraphAdapter,
  type BeadsAdapterOptions,
} from './adapter.ts'
import { createProcessRunner } from './runner.ts'
import { BEADS_INIT_COMMAND, discoverWorkspace } from './workspace.ts'

/** Plugin display name used by the Cordis loader. */
export const name = '@dsh-mywork/beads-adapter'

/** Row configuration accepted by the adapter plugin. */
export interface BeadsAdapterConfig {
  /**
   * Directory `bd` runs in. Defaults to the plugin context's working directory.
   *
   * No database redirect is offered on purpose: worktrees share the database
   * through git common-directory discovery, and a manual redirect would silently
   * point at a different one (ADR023).
   */
  readonly cwd?: string
  /** Path or name of the `bd` binary. Defaults to `bd` from `PATH`. */
  readonly binary?: string
  /** Milliseconds before a `bd` command is killed. */
  readonly timeoutMs?: number
}

/** Resolve the row configuration, rejecting anything the loader mis-typed. */
function resolveConfig(raw: unknown): BeadsAdapterConfig {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('dsh-mywork: beads adapter config must be an object')
  }
  const config = raw as Record<string, unknown>
  for (const key of ['cwd', 'binary'] as const) {
    const value = config[key]
    if (value !== undefined && typeof value !== 'string') {
      throw new TypeError(`dsh-mywork: beads adapter config "${key}" must be a string`)
    }
  }
  const timeoutMs = config.timeoutMs
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs))) {
    throw new TypeError('dsh-mywork: beads adapter config "timeoutMs" must be a number')
  }
  return {
    ...(config.cwd === undefined ? {} : { cwd: config.cwd as string }),
    ...(config.binary === undefined ? {} : { binary: config.binary as string }),
    ...(timeoutMs === undefined ? {} : { timeoutMs: timeoutMs as number }),
  }
}

/**
 * Mount the adapter row.
 *
 * A missing workspace is **not** a mount failure: the adapter is registered, and
 * every operation answers `ADAPTER_UNAVAILABLE` with the exact init command, so
 * the operator sees a diagnosis instead of a plugin that refused to load. The
 * same facts are what the Doctor reports.
 * @param ctx - the plugin context.
 * @param rawConfig - the row's `config:` value.
 */
export function apply(ctx: Context, rawConfig?: unknown): void {
  const config = resolveConfig(rawConfig)
  const cwd = config.cwd ?? process.cwd()
  const options: BeadsAdapterOptions = {
    runner: createProcessRunner({
      ...(config.binary === undefined ? {} : { binary: config.binary }),
      ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
    }),
    cwd,
  }
  const adapter = new BeadsTaskGraphAdapter(options)

  // The registry is another plugin's service. Rows load side by side, and the
  // controller's module is far larger than this one, so the registry is usually
  // NOT there yet when this runs: reading it once here left the task graph
  // unregistered for the life of the profile. `ctx.inject` registers when the
  // registry appears — whenever that is — and unregisters if it goes away; a
  // profile without the controller simply never runs the body.
  void ctx.inject([MYWORK_ADAPTERS_SERVICE], scope => {
    const adapters = scope.get(MYWORK_ADAPTERS_SERVICE) as MyWorkAdapters | undefined
    if (adapters === undefined) return
    const handle = adapters.register(
      {
        kind: BEADS_ADAPTER_MANIFEST.kind,
        id: BEADS_ADAPTER_MANIFEST.adapterId,
        contractVersion: BEADS_ADAPTER_MANIFEST.contractVersion,
        capabilities: BEADS_ADAPTER_MANIFEST.capabilities,
        create: () => adapter,
      },
      undefined,
    )
    scope.effect(() => () => {
      handle.unregister()
    }, 'mywork: beads taskgraph registration')
  })

  // Report the workspace once at mount. The row does not repair it — it names the
  // command an operator would run.
  void discoverWorkspace(options.runner, cwd).then(
    workspace => {
      if (workspace === undefined) {
        ctx.logger?.warn?.(
          `dsh-mywork: no beads workspace is resolvable from ${cwd}; initialise one with "${BEADS_INIT_COMMAND}"`,
        )
        return
      }
      ctx.logger?.info?.(
        `dsh-mywork: beads adapter registered workspace=${workspace.repoRoot} database=${workspace.database} capabilities=http:false,graph-apply:true`,
      )
    },
    (error: unknown) => {
      ctx.logger?.warn?.(`dsh-mywork: beads workspace discovery failed: ${String(error)}`)
    },
  )
}
