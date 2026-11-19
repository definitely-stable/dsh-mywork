/**
 * Isolated build fixtures for the T08 attention suites (A1/A2/F).
 *
 * `./fixtures.mjs` imports every built package eagerly, and that is right for
 * the domain suites: a missing or broken build must fail the suite instead of
 * testing sources. The attention suites, however, run while several
 * implementers rebuild the workspace in parallel — and every `pnpm -r build`
 * starts by cleaning `packages/*\/lib` — so the shared fixture's eager
 * all-package check fails within seconds of any run.
 *
 * This helper imports only the four bundles the attention suites need, copies
 * them into the ignored `.tmp/` directory and imports the copy. The copy keeps a
 * successful build **stable** while other packages are cleaned and rebuilt, and
 * the retry loop waits for a build that contains the exports this slice added.
 * It never falls back to sources: what it imports is a real build output.
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Repository root; every artifact below is addressed from here. */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Directory the stable copies live in (ignored by git, like all of `.tmp/`). */
const SNAPSHOT_ROOT = join(repoRoot, '.tmp', 't08-attention-libs')

/** The bundles the suites import, and the exports that prove the build is this slice's. */
const PACKAGES = Object.freeze({
  contracts: Object.freeze({
    relative: 'packages/contracts/lib/index.js',
    required: Object.freeze(['ATTENTION_RESOLUTION_CATALOG', 'ATTENTION_ACTIONS', 'NEEDS_ATTENTION_REASONS']),
  }),
  core: Object.freeze({
    relative: 'packages/core/lib/index.js',
    required: Object.freeze(['attentionCapability', 'planAttentionResolution', 'ATTENTION_CATALOG_INVARIANTS']),
  }),
  storage: Object.freeze({
    relative: 'packages/storage/lib/index.js',
    required: Object.freeze(['openStore']),
  }),
  controller: Object.freeze({
    relative: 'packages/controller/lib/index.js',
    required: Object.freeze([
      'createAttentionReader',
      'attentionFactsOf',
      'createAttentionCommands',
      'createAttentionRoutes',
      'createBoardReadService',
      'createHumanDecisionStore',
    ]),
  }),
})

/** Wait without a busy loop; module loading is top-level await, so this is async. */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Import one package's build output from the stable copy.
 * @param name - key of {@link PACKAGES}.
 */
async function load(name) {
  const { relative, required } = PACKAGES[name]
  const target = join(SNAPSHOT_ROOT, relative)
  let copied = undefined
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const source = join(repoRoot, relative)
    if (existsSync(source)) {
      const stamp = statSync(source).mtimeMs
      if (stamp !== copied) {
        mkdirSync(dirname(target), { recursive: true })
        copyFileSync(source, target)
        // The copy has to be a real installed package, not a bare bundle: a
        // package's lib may resolve its own manifest. The controller reads
        // `engines.dsh` from `../package.json` as the single source of the
        // supported DSH range (P-13/E-03), so the manifest travels with it.
        const manifestSource = join(repoRoot, `packages/${name}/package.json`)
        if (existsSync(manifestSource)) copyFileSync(manifestSource, join(SNAPSHOT_ROOT, `packages/${name}/package.json`))
        copied = stamp
        const module = await import(`${pathToFileURL(target).href}?v=${String(stamp)}-${String(attempt)}`)
        if (required.every(entry => entry in module)) return module
        // A build from before this slice: ask again after the next rebuild.
        copied = undefined
      }
    }
    await sleep(250)
  }
  throw new Error(
    `attention fixtures: packages/${name}/lib/index.js with ${required.join(', ')} was not built; run "pnpm -r run build"`,
  )
}

/** `@dsh-mywork/contracts` as built. */
export const contracts = await load('contracts')
/** `@dsh-mywork/core` as built. */
export const core = await load('core')
/** `@dsh-mywork/storage` as built. */
export const storage = await load('storage')
/** `@dsh-mywork/controller` as built. */
export const controller = await load('controller')

/** Directories the temporary stores live in; removed when the suite ends. */
const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/** A fresh temporary directory, removed when the suite ends. */
export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-attention-'))
  dirs.push(dir)
  return dir
}

/** Operation identity for fixture calls. */
export function meta(overrides = {}) {
  return core.defineOperationMeta({ operationId: 'op-1', correlationId: 'corr-1', ...overrides })
}

/** A clock the test moves by hand. */
export function manualClock(start = 10_000) {
  let now = start
  return {
    now: () => now,
    advance(ms) {
      now += ms
    },
    async sleep() {},
  }
}

/**
 * Open the controller database of `dir` with the full canonical schema, exactly
 * as the composition root numbers it (the `tests/lib/board-state.mjs` recipe,
 * copied here so this module depends on no other package's build).
 * @param dir - the state directory.
 */
export async function openState(dir) {
  const book = await storage.openStore({
    path: join(dir, 'registry.sqlite'),
    migrations: controller.MYWORK_DATABASE_MIGRATIONS,
  })
  const allocator = controller.createMigrationAllocator(book)
  const migrations = controller.myworkDatabaseMigrations(allocator)
  const store = await storage.openStore({ path: join(dir, 'controller.sqlite'), migrations })
  return {
    store,
    book,
    allocator,
    migrations,
    close() {
      store.close()
      book.close()
    },
  }
}

/** A task as the graph reports it. */
export function task(id, state = 'ready', overrides = {}) {
  return { id, workspaceId: 'W-1', title: `title ${id}`, description: '', state, revision: 1, dependsOn: [], ...overrides }
}

/**
 * An in-memory graph with `get`/`transition`, where `transition` runs the
 * domain's own state machine and honours `expectedRevision`; a test may replace
 * any method to inject a fault.
 * @param tasks - the initial tasks.
 */
export function memoryGraph(tasks) {
  const byId = new Map(tasks.map(entry => [entry.id, { ...entry }]))
  const graph = {
    transitions: [],
    async list() {
      return [...byId.values()].map(entry => ({ ...entry }))
    },
    async ready() {
      return []
    },
    async blocked() {
      return []
    },
    async get(id) {
      const found = byId.get(id)
      if (found === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task ${id}`)
      return { ...found }
    },
    async transition(command) {
      const current = byId.get(command.id)
      if (current === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task ${command.id}`)
      if (command.expectedRevision !== undefined && command.expectedRevision !== current.revision) {
        throw new core.MyWorkError('STALE_REVISION', `task ${command.id} moved on`)
      }
      const moved = core.transitionTask(current, { to: command.to, at: 1 }, command.meta)
      if (!moved.ok) throw moved.error
      graph.transitions.push({ id: command.id, to: command.to })
      byId.set(command.id, { ...moved.value.task })
      return { ...moved.value.task }
    },
    /** Replace a task behind the controller's back (another writer). */
    put(entry) {
      byId.set(entry.id, { ...entry })
    },
  }
  return graph
}
