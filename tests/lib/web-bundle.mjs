/**
 * Helpers for the suites that load the browser half of `@dsh-mywork/web` the
 * way the page module system does.
 *
 * Deliberately independent of `tests/lib/fixtures.mjs`: that module refuses to
 * load without every domain package built, and the UI suites must run against
 * the UI package alone. Nothing here imports a workspace package.
 *
 * The React stand-in is a *renderer*, not a DOM: `createElement` builds plain
 * objects, the hooks the panel uses answer synchronously (`useSyncExternalStore`
 * reads the snapshot, `useEffect` runs once and records its cleanup), and
 * {@link render} expands function components into the element tree a test can
 * walk. The store stand-in implements the platform's `StoreDecl` contract
 * (`spec { init, persist, actions }` in, `create()` out, baked actions).
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repository root. */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** UI package directory. */
export const webDir = join(repoRoot, 'packages', 'web')

/** The built browser half, as the platform serves it. */
export const clientBundlePath = join(webDir, 'lib', 'client.js')

/**
 * Load the built bundle as a classic script that pushes one registration onto
 * `window.__ModuleLoader__`.
 * @returns the single captured registration.
 */
export function loadClientBundle() {
  assert.ok(
    existsSync(clientBundlePath),
    `the built browser half is missing: ${clientBundlePath} вЂ” run "corepack pnpm -r run build"`,
  )
  const registrations = []
  const pageWindow = { __ModuleLoader__: { load: registration => registrations.push(registration) } }
  new Function('window', readFileSync(clientBundlePath, 'utf8'))(pageWindow)
  assert.equal(registrations.length, 1, 'the bundle must register exactly one factory')
  return registrations[0]
}

/**
 * A `require` answering the baseline words the half uses.
 * @returns the require plus the recorded effect cleanups.
 */
export function baselineRequire() {
  const cleanups = []
  const createElement = (type, props, ...children) => ({
    type,
    props: { ...props, children: children.length === 1 ? children[0] : children },
    key: props?.key ?? null,
  })
  const react = {
    createElement,
    Fragment: 'fragment',
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useEffect: effect => {
      const cleanup = effect()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    useLayoutEffect: effect => {
      const cleanup = effect()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    useState: initial => [initial, () => {}],
    useRef: initial => ({ current: initial }),
    useMemo: factory => factory(),
  }
  const store = {
    defineStore: spec => ({
      spec,
      create() {
        let state = spec.init()
        const listeners = new Set()
        const actions = {}
        for (const [name, mutate] of Object.entries(spec.actions)) {
          actions[name] = (...params) => {
            const draft = { ...state }
            mutate(draft, ...params)
            state = draft
            for (const listener of listeners) listener()
          }
        }
        return {
          actions,
          getSnapshot: () => state,
          subscribe: listener => {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
        }
      },
    }),
  }
  const table = new Map([
    ['react', react],
    ['react/jsx-runtime', { jsx: createElement, jsxs: createElement }],
    ['@deepseek-ai/dsh-client-store', store],
  ])
  const require = specifier => {
    assert.ok(table.has(specifier), `the bundle requested "${specifier}", which is not a baseline module`)
    return table.get(specifier)
  }
  return { require, cleanups }
}

/**
 * A client root context answering `slots` and `effect`; `locale` and Host
 * `services` are optional (T10: the session chip resolves `uiWorkspace`,
 * `sessions` and `workspaces` through the context's own `get`).
 * @param options - `{ locale, services }` to provide those services.
 * @returns the context plus what the registrations recorded.
 */
export function fakeClientContext(options = {}) {
  const registrations = []
  const injectedSeats = []
  const disposers = []
  const context = {
    registrations,
    injectedSeats,
    disposeAll() {
      for (const dispose of disposers.splice(0).reverse()) dispose()
    },
    effect(callback) {
      const dispose = callback()
      const release = () => {
        if (typeof dispose === 'function') dispose()
      }
      disposers.push(release)
      return release
    },
    slots: {
      inject(seat, callback) {
        injectedSeats.push(seat)
        const dispose = callback()
        return () => {
          if (typeof dispose === 'function') dispose()
        }
      },
      register(options, component) {
        const entry = { options, component, live: true }
        registrations.push(entry)
        return () => {
          entry.live = false
        }
      },
    },
  }
  if (options.locale !== undefined) context.locale = options.locale
  if (options.services !== undefined) {
    context.get = name => options.services[name]
  }
  return context
}

/**
 * Expand an element tree: every function component is called with its props
 * until only host elements and text remain.
 * @param node - an element, text, or an array of them.
 * @returns the expanded tree.
 */
export function render(node) {
  if (Array.isArray(node)) return node.map(render)
  if (node === null || typeof node !== 'object' || node.props === undefined) return node
  if (typeof node.type === 'function') return render(node.type(node.props))
  return { ...node, props: { ...node.props, children: render(node.props.children) } }
}

/**
 * Every host element carrying one attribute, depth-first.
 * @param tree - an expanded tree.
 * @param attribute - the attribute name.
 */
export function elementsWith(tree, attribute) {
  const found = []
  const visit = node => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child)
      return
    }
    if (node === null || typeof node !== 'object' || node.props === undefined) return
    if (node.props[attribute] !== undefined) found.push(node)
    visit(node.props.children)
  }
  visit(tree)
  return found
}

/**
 * All text under a node, concatenated.
 * @param node - an expanded tree.
 */
export function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node !== 'object') return String(node)
  return textOf(node.props?.children)
}

/**
 * A feed the page can read, holding a fixed state.
 * @param state - the `FeedState` to serve.
 */
export function fakeFeed(state) {
  const calls = { retain: 0, release: 0, stop: 0, refresh: 0, watchTask: null }
  return {
    calls,
    getState: () => state,
    subscribe: () => () => {},
    refresh: async () => {
      calls.refresh += 1
    },
    watchTask(taskId) {
      calls.watchTask = taskId
    },
    start() {},
    stop() {
      calls.stop += 1
    },
    retain() {
      calls.retain += 1
      return () => {
        calls.release += 1
      }
    },
  }
}

/** The contract's state в†’ zone table, restated for fixtures. */
const ZONE_OF = {
  draft: 'backlog', planned: 'backlog', ready: 'ready', assigned: 'in-progress', executing: 'in-progress',
  'awaiting-review': 'review', reviewing: 'review', approved: 'review', integrating: 'review', done: 'done',
  blocked: 'blocked', 'changes-requested': 'error', failed: 'error', cancelled: 'cancelled', superseded: 'cancelled',
  'needs-attention': 'blocked',
}

/** Task zones in reading order. */
export const TASK_ZONES = ['backlog', 'ready', 'in-progress', 'review', 'blocked', 'error', 'done', 'cancelled']

/**
 * A snapshot holding one card per given state.
 * @param states - `[taskId, state, extra?]` triples.
 * @param overrides - snapshot fields to override.
 */
export function snapshotWith(states, overrides = {}) {
  const zones = TASK_ZONES.map(zone => ({
    zone,
    columnRevision: 1,
    cards: states
      .filter(([, state]) => ZONE_OF[state] === zone)
      .map(([taskId, exactState, extra = {}], index) => ({
        viewId: 'default', taskId, exactState, zone, title: `Task ${taskId}`, order: String(index),
        columnRevision: 1, boardRevision: 7, dependsOn: [], ...extra,
      })),
  }))
  return {
    viewId: 'default', boardRevision: 7, cursor: 'e.7', panelState: states.length === 0 ? 'empty' : 'ready',
    zones, generatedAt: 1_000_000, ...overrides,
  }
}
