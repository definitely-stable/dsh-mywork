/**
 * The production context seam of the worker (W-CTX): one frozen snapshot per attempt.
 *
 * `AttemptContextPort` (`packages/execution/src/worker.ts:126-165`) is the only door
 * between an attempt and §21's fabric. This module is the deployment's side of that
 * door, and its whole job is to answer with the fabric's own artifact:
 *
 * - every snapshot is built by `materializeContextSnapshot`, so the closed
 *   `ContextSnapshot` shape (`packages/contracts/src/context.ts:783-845`) and every
 *   §21.6 budget rule are the fabric's, never a look-alike assembled here;
 * - the revision is minted by a `ContextSnapshotRevisionRegistry`, which keeps the
 *   number it minted for one fingerprint and numbers the next state after it;
 * - the route is the deployment's (§29). A port asked without one refuses: a
 *   snapshot measured against a route nobody selected would be a fabrication, and
 *   §21.6 makes the selected route the only source of a context window;
 * - the revisions are the attempt's. The task revision travels in the operation
 *   meta — the revision the admission observed (`worker.ts:184-185`) — and the role,
 *   role-strategy, and blueprint revisions come from the families the attempt froze.
 *   A family the attempt did not freeze is named in the refusal: this port never
 *   mints a number to fill a hole (§35);
 * - the `workflow` revision is the applied configuration layer's. §35's frozen
 *   families have no workflow producer in this deployment — `frozenRevisionsOf`
 *   (`attempt-launch.ts:257-264`) writes role, role-strategy, and agent-blueprint
 *   and nothing else — so the number the snapshot records is the revision of the
 *   applied `workflow` layer of the workspace's resolved configuration
 *   (`ResolvedWorkspaceConfig.layerRevisions['workflow']`, §6.3). It is the revision
 *   of a *configuration layer document*, not a revision of a workflow engine: no
 *   producer of that one exists yet (`packages/contracts/src/workflow.ts:9-10`). A
 *   deployment that composes no resolution names no workflow revision, and the
 *   attempt is refused with `missing:['workflow']` exactly as before — the gap is
 *   named, never filled with a zero;
 * - discovery happens behind the port, and an empty pass is reported as what it is —
 *   no provider answered, so the snapshot holds no item and no provenance rather
 *   than a successful assembly of context that does not exist.
 *
 * Determinism is a property of the port (`worker.ts:148-151`), and the snapshot's
 * `createdAt` is part of the canonical form its revision is minted for. The port
 * therefore pins the decision of an attempt the first time it materializes it — the
 * materialization time and the discovery answer — and reuses it, so a second
 * `materialize` of the same attempt answers with the same fingerprint even while the
 * clock moves. A second call whose caller states something else (another frozen set,
 * another task revision) is a different state and earns a different fingerprint,
 * which is the artifact conflict §35 wants rather than a silently new revision.
 *
 * Nothing here reaches a model, a store, or the network: the ports the caller injects
 * are the only things it reads, and every malformed input is answered with a typed
 * `Result` rather than an exception.
 * @module
 */

import {
  type ClockPort,
  type ContextPolicy,
  type ContextSnapshot,
  type ContextSnapshotRevisions,
  type EpochMs,
  type FrozenRevisions,
  type ModelRouteProvenance,
  type MyWorkErrorCode,
  type OperationMeta,
  type ResolvedWorkspaceConfig,
  type Result,
  type Revision,
  type RevisionKind,
  type SkillId,
} from '@dsh-mywork/contracts'
import {
  MyWorkError,
  createContextSnapshotRevisionRegistry,
  discoverContext,
  fail,
  isCounter,
  materializeContextSnapshot,
  ok,
  systemClock,
  type ContextDiscovery,
  type ContextProviderBinding,
  type ContextSnapshotDecision,
  type ContextSnapshotRevisionRegistry,
} from '@dsh-mywork/core'
import type { AttemptContextPort, AttemptContextRequest } from '@dsh-mywork/execution'

/**
 * How many attempts' decisions this port pins.
 *
 * The pin is what makes a repeat of one attempt deterministic, and an attempt is
 * materialized once in practice. The bound exists so a controller that outlives
 * thousands of attempts does not grow one record per attempt forever; an attempt
 * evicted from the window re-reads the clock and the providers, and the artifact
 * identity derived from the attempt turns that into an artifact conflict rather
 * than a silent second revision.
 */
export const CONTEXT_DECISION_PIN_LIMIT = 64

/** Options of {@link createAttemptContextPort}. */
export interface AttemptContextOptions {
  /** Registry that mints the §35 `context-snapshot` revision. Default: this port's own. */
  readonly registry?: ContextSnapshotRevisionRegistry
  /** §29 provenance of the route the deployment selected. Absent: every call refuses. */
  readonly route?: ModelRouteProvenance
  /**
   * The route and the workspace configuration, resolved for the attempt that asks
   * (plan 24 T05-A C2). Exclusive with `route` and `workspaceConfig`: a port that
   * resolved per request and also held a captured value would have two answers.
   * A refusal of the resolver is the attempt's refusal.
   */
  readonly resolve?: (
    request: AttemptContextRequest,
    meta: OperationMeta,
  ) => Promise<Result<{ readonly route: ModelRouteProvenance; readonly workspaceConfig: ResolvedWorkspaceConfig }>>
  /**
   * Configuration resolved for the workspace the attempt runs in (§6.3).
   *
   * The attempt's `workflow` revision is read from the applied `workflow` layer of
   * this resolution and from nowhere else. A resolution names the revision of a
   * layer document that was actually applied — a fact of the state the workspace
   * runs — while a number minted here would be the fabrication §35 forbids. Absent,
   * or resolved without an applied `workflow` layer: the request is refused with
   * `missing:['workflow']`, exactly as a deployment that names no route is refused
   * rather than measured against an invented one.
   */
  readonly workspaceConfig?: ResolvedWorkspaceConfig
  /** Tools the attempt may see (§21.8). Default: none. */
  readonly toolSurface?: readonly string[]
  /** Per-skill revisions the attempt froze (§35). Default: none. */
  readonly skillRevisions?: Readonly<Record<SkillId, Revision>>
  /** Policy the selection is decided against (§21.6). Default: the fabric's own defaults. */
  readonly policy?: ContextPolicy
  /** What discovery already answered. Absent: the port runs the pass over `providers`. */
  readonly discovery?: ContextDiscovery
  /** Providers the port discovers through, and the ones that may serve a requested body. */
  readonly providers?: readonly ContextProviderBinding[]
  /** Time source of the materialization. Default: the system clock. */
  readonly clock?: ClockPort
}

/**
 * The decision of one attempt: when it was materialized, what discovery answered,
 * and the route and configuration it was measured against.
 */
interface PinnedDecision {
  /** Materialization time; part of the snapshot's canonical form. */
  readonly at: EpochMs
  /** Discovery answer the snapshot is built from. */
  readonly discovery: ContextDiscovery
  /** Route the snapshot was measured against. */
  readonly route: ModelRouteProvenance
  /** Configuration whose `workflow` layer revision the snapshot records. */
  readonly workspaceConfig: ResolvedWorkspaceConfig | undefined
}

/**
 * Build the deployment's context port over the §21 fabric.
 *
 * @param options - the route the deployment selected, the workspace configuration
 *   it resolved, the providers, and the clock. Every one of them is optional in the
 *   type and named at the call site: a port built without a route refuses every
 *   `materialize` rather than inventing the route it would be measured against, and
 *   a port built without a resolution refuses the attempt whose `workflow` revision
 *   it cannot name rather than minting one.
 * @returns the port, frozen.
 * @throws {TypeError} when an option is present but not the shape it declares — a
 *   composition mistake must fail at the composition root, not as a snapshot.
 */
export function createAttemptContextPort(options: AttemptContextOptions = {}): AttemptContextPort {
  const capturedRoute = optionalRecord(options?.route, 'a model route')
  const capturedConfig = optionalRecord(options?.workspaceConfig, 'a resolved workspace configuration')
  const resolve = options?.resolve
  if (resolve !== undefined && typeof resolve !== 'function') {
    throw new TypeError('dsh-mywork: a context port needs resolve as a function')
  }
  if (resolve !== undefined && (capturedRoute !== undefined || capturedConfig !== undefined)) {
    throw new TypeError('dsh-mywork: a context port resolves its route and configuration per request or holds them, not both')
  }
  const namedDiscovery = optionalRecord(options?.discovery, 'a discovery result')
  const providers = optionalArray(options?.providers, 'providers')
  const toolSurface = optionalArray(options?.toolSurface, 'toolSurface')
  const skillRevisions = optionalRecord(options?.skillRevisions, 'skill revisions')
  const policy = optionalRecord(options?.policy, 'a context policy')
  const registry = options?.registry ?? createContextSnapshotRevisionRegistry()
  if (registry === null || typeof registry !== 'object' || typeof registry.revisionOf !== 'function') {
    throw new TypeError('dsh-mywork: a context port needs a revision registry with revisionOf(fingerprint)')
  }
  const clock = options?.clock ?? systemClock
  if (clock === null || typeof clock !== 'object' || typeof clock.now !== 'function') {
    throw new TypeError('dsh-mywork: a context port needs a clock with now()')
  }

  /**
   * The decision of each attempt this port has materialized.
   *
   * Insertion-ordered, so the eviction at {@link CONTEXT_DECISION_PIN_LIMIT} drops
   * the attempt materialized longest ago.
   */
  const pinned = new Map<string, PinnedDecision>()

  /** Answer with one typed refusal, carrying the operation identity it belongs to. */
  function refuse(
    code: MyWorkErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>>,
    meta: OperationMeta,
  ): Result<ContextSnapshot> {
    return fail(new MyWorkError(code, message, { details }), meta)
  }

  return Object.freeze({
    async materialize(
      request: AttemptContextRequest,
      meta: OperationMeta,
      callOptions?: { readonly signal?: AbortSignal },
    ): Promise<Result<ContextSnapshot>> {
      const attemptId = textOf(request?.attemptId)
      const namedForRefusal = attemptId === undefined ? 'the requested attempt' : `attempt "${attemptId}"`

      // Cancellation is read first: a caller that is already gone is answered
      // without a clock reading, a minted revision, or a provider asked anything.
      if (callOptions?.signal?.aborted === true) {
        return refuse(
          'ADAPTER_UNAVAILABLE',
          `dsh-mywork: the materialization of ${namedForRefusal} was cancelled by its caller; `
            + '§42 has no cancellation code, so the reason is carried in the details',
          { reason: 'cancelled', ...(attemptId === undefined ? {} : { attemptId }) },
          meta,
        )
      }

      // The request itself, validated before the fabric sees it: `worktreePath` is
      // required by the seam even though the fabric's input has no field for it, and
      // a request that lost it belongs to a worker that lost the attempt's worktree.
      const missingField =
        attemptId === undefined
          ? 'attemptId'
          : textOf(request?.taskId) === undefined
            ? 'taskId'
            : textOf(request?.workspaceId) === undefined
              ? 'workspaceId'
              : textOf(request?.worktreePath) === undefined
                ? 'worktreePath'
                : request.frozen === null || typeof request.frozen !== 'object'
                  ? 'frozen'
                  : undefined
      // `attemptId === undefined` is repeated so the compiler narrows it: the
      // ternary above reported it as the missing field, and the branch below is
      // exactly the case where it is present.
      if (missingField !== undefined || attemptId === undefined) {
        return refuse(
          'CONTRACT_MISMATCH',
          `dsh-mywork: a context materialization request needs a non-empty "${missingField ?? 'attemptId'}"; `
            + 'a snapshot cannot be built without it (§21.7)',
          { field: missingField ?? 'attemptId', ...(attemptId === undefined ? {} : { attemptId }) },
          meta,
        )
      }
      const taskId = request.taskId
      const workspaceId = request.workspaceId
      const frozen: FrozenRevisions = request.frozen

      // An attempt already decided keeps the route and configuration it was measured
      // against: a layer declared since, a catalog that moved, or a store that closed
      // must not turn a repeat of the same attempt into a second fingerprint.
      const held = pinned.get(attemptId)
      let route = held?.route ?? capturedRoute
      let workspaceConfig = held === undefined ? capturedConfig : held.workspaceConfig
      if (resolve !== undefined && held === undefined) {
        let resolved: Awaited<ReturnType<typeof resolve>>
        try {
          resolved = await resolve(request, meta)
        } catch (error) {
          return refuse(
            'ADAPTER_UNAVAILABLE',
            `dsh-mywork: the route and configuration of attempt "${attemptId}" could not be resolved: `
              + (error instanceof Error ? error.message : String(error)),
            { attemptId },
            meta,
          )
        }
        if (resolved?.ok === false) return fail(resolved.error, meta)
        const value = resolved?.ok === true ? resolved.value : undefined
        if (value === null || typeof value !== 'object' || value.route === null || typeof value.route !== 'object'
          || value.workspaceConfig === null || typeof value.workspaceConfig !== 'object') {
          return refuse(
            'CONTRACT_MISMATCH',
            `dsh-mywork: the resolver of attempt "${attemptId}" answered no route and configuration`,
            { attemptId },
            meta,
          )
        }
        route = value.route
        workspaceConfig = value.workspaceConfig
        // A concurrent first call of the same attempt may have decided while this one
        // waited: its decision is the attempt's, and this resolution is dropped.
        const raced = pinned.get(attemptId)
        if (raced !== undefined) {
          route = raced.route
          workspaceConfig = raced.workspaceConfig
        }
      }

      // The route is the deployment's, and there is no default: §21.6 derives the
      // whole budget from the window the selected route published (§29).
      if (route === undefined) {
        return refuse(
          'CONTRACT_MISMATCH',
          `dsh-mywork: the deployment named no model route, so attempt "${attemptId}" has no route and no measured `
            + 'context window to freeze; a snapshot is never built against an invented route (§21.6, §29)',
          { attemptId },
          meta,
        )
      }

      // The revisions of the snapshot: the task revision from the operation meta
      // (the revision the admission observed), role/role-strategy/blueprint from the
      // families the attempt froze, and the workflow revision from the deployment's
      // resolution. `FrozenRevisions` carries no `task` family at all — §35's frozen
      // families are workflow, role, role-strategy, skill, agent-blueprint,
      // context-snapshot, config, memory, and board-view — so the meta is the only
      // place an attempt's task revision can honestly come from.
      const taskRevision = isCounter(meta?.expectedRevision) ? meta.expectedRevision : undefined
      const roleRevision = familyRevision(frozen, 'role')
      const blueprintRevision = familyRevision(frozen, 'agent-blueprint')
      // Not `familyRevision(frozen, 'workflow')`: nothing in this deployment writes a
      // workflow family into a frozen set (`frozenRevisionsOf`, `attempt-launch.ts:257-264`),
      // so that field is not a source — it is a hole. The revision of the applied
      // `workflow` configuration layer is: it is the state the workspace runs.
      const workflowRevision = workflowLayerRevision(workspaceConfig)
      const missing: string[] = []
      if (taskRevision === undefined) missing.push('task')
      if (roleRevision === undefined) missing.push('role')
      if (blueprintRevision === undefined) missing.push('blueprint')
      if (workflowRevision === undefined) missing.push('workflow')
      // The four conditions repeat the list above so the compiler keeps the
      // narrowing: after this branch every required revision is a counter.
      if (
        taskRevision === undefined
        || roleRevision === undefined
        || blueprintRevision === undefined
        || workflowRevision === undefined
      ) {
        return refuse(
          'CONTRACT_MISMATCH',
          `dsh-mywork: attempt "${attemptId}" names no usable revision for: ${missing.join(', ')}; `
            + 'a snapshot records the revisions the attempt resolved and never mints one to fill the gap (§35)',
          { attemptId, missing, frozen: Object.keys(frozen) },
          meta,
        )
      }
      const roleStrategy = familyRevision(frozen, 'role-strategy')
      const config = familyRevision(frozen, 'config')
      const memory = familyRevision(frozen, 'memory')
      const revisions: ContextSnapshotRevisions = Object.freeze({
        task: taskRevision,
        role: roleRevision,
        blueprint: blueprintRevision,
        workflow: workflowRevision,
        ...(roleStrategy === undefined ? {} : { roleStrategy }),
        ...(config === undefined ? {} : { config }),
        ...(memory === undefined ? {} : { memory }),
      })

      // The decision of this attempt: taken once, reused on every later call, so the
      // fingerprint survives a clock that moved (§21.7 — a snapshot is frozen and
      // compared, never recomputed).
      let decision = pinned.get(attemptId)
      if (decision !== undefined) {
        // Least recently used is dropped first: an attempt asked about again stays.
        pinned.delete(attemptId)
        pinned.set(attemptId, decision)
      } else {
        const at = clock.now()
        if (!isCounter(at)) {
          return refuse(
            'CONTRACT_MISMATCH',
            `dsh-mywork: the clock answered ${String(at)} instead of epoch milliseconds, so attempt "${attemptId}" `
              + 'has no materialization time',
            { attemptId },
            meta,
          )
        }
        const answered =
          namedDiscovery ??
          (await discoverContext({
            providers: providers ?? [],
            // The attempt's world is its workspace: the pass asks about nothing else,
            // and a provider answers about the scopes it was given.
            request: { scopes: [{ kind: 'workspace', id: workspaceId }] },
            nowMs: at,
          }))
        decision = Object.freeze({ at, discovery: answered, route, workspaceConfig })
        pinned.set(attemptId, decision)
        // Dropped rather than grown: an attempt materialized long ago and never asked
        // about again must not hold a record for the life of the process.
        if (pinned.size > CONTEXT_DECISION_PIN_LIMIT) {
          const oldest = pinned.keys().next()
          if (oldest.done !== true) pinned.delete(oldest.value)
        }
      }

      let outcome: ContextSnapshotDecision
      try {
        outcome = await materializeContextSnapshot({
          attemptId,
          taskId,
          workspaceId,
          createdAt: decision.at,
          revisions,
          ...(skillRevisions === undefined ? {} : { skillRevisions }),
          route,
          toolSurface: toolSurface === undefined ? [] : [...toolSurface],
          ...(policy === undefined ? {} : { policy }),
          discovery: decision.discovery,
          providers: providers === undefined ? [] : [...providers],
          registry,
        })
      } catch (error) {
        // The fabric throws only when its input is malformed; a deployment that
        // reached this line has a composition mistake, and the caller still gets a
        // code rather than an exception.
        return refuse(
          'CONTRACT_MISMATCH',
          `dsh-mywork: the context fabric rejected the materialization input of attempt "${attemptId}": ${describe(error)}`,
          { attemptId, thrown: describe(error) },
          meta,
        )
      }
      // The fabric's own refusal, carried through: no snapshot is invented for a
      // context the fabric would not admit (§21.6).
      if (outcome.kind === 'refused') {
        return refuse(
          outcome.code,
          outcome.detail,
          {
            attemptId,
            refusal: outcome.reason,
            ...(outcome.budget === undefined ? {} : { budget: outcome.budget }),
            ...(outcome.requiredTokens === undefined ? {} : { requiredTokens: outcome.requiredTokens }),
            ...(outcome.limitTokens === undefined ? {} : { limitTokens: outcome.limitTokens }),
          },
          meta,
        )
      }
      return ok(outcome.snapshot, meta)
    },
  })
}

/** One frozen family's revision, or `undefined` when the attempt names no usable one. */
function familyRevision(frozen: FrozenRevisions, kind: RevisionKind): Revision | undefined {
  const revision = frozen[kind]
  return isCounter(revision) ? revision : undefined
}

/**
 * The revision of the applied `workflow` configuration layer, or `undefined`.
 *
 * `layerRevisions` lists one entry per layer whose document was *applied*: a
 * document that contributed no value is not a layer of the resolved state
 * (`core/src/config.ts:139`, `:534-539`), so an entry here is a statement about
 * the configuration the workspace actually runs, and its absence is the truth
 * that no workflow revision was named. `undefined` rather than a zero is what the
 * caller needs to name the missing family in its refusal (§35).
 *
 * The value is the revision of a configuration *layer document* — the identity a
 * publisher gave that document — and never a revision of a workflow engine: no
 * producer of the latter exists yet (`packages/contracts/src/workflow.ts:9-10`).
 * The two are named apart so the number a snapshot records is not read as a claim
 * about an engine state nobody has published.
 *
 * @param config - the resolution the deployment composed, when it composed one.
 * @returns the layer's revision, or `undefined` when the resolution is absent or
 *   applied no `workflow` layer. A malformed resolution is answered the same way:
 *   the port's refusals are typed results, not exceptions.
 */
function workflowLayerRevision(config: ResolvedWorkspaceConfig | undefined): Revision | undefined {
  if (config === null || typeof config !== 'object') return undefined
  const revisions: unknown = config.layerRevisions
  if (revisions === null || typeof revisions !== 'object') return undefined
  const revision = (revisions as Readonly<Record<string, unknown>>)['workflow']
  return isCounter(revision) ? revision : undefined
}

/** A non-empty string, or `undefined`. */
function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** An object option, or `undefined` when it was not passed at all. */
function optionalRecord<T extends object>(value: T | undefined, what: string): T | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object') {
    throw new TypeError(`dsh-mywork: a context port was given ${what} that is not an object`)
  }
  return value
}

/** An array option, or `undefined` when it was not passed at all. */
function optionalArray<T>(value: readonly T[] | undefined, field: string): readonly T[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new TypeError(`dsh-mywork: a context port was given "${field}" that is not an array`)
  }
  return value
}

/** One-line description of a thrown value, for the refusal's details. */
function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}
