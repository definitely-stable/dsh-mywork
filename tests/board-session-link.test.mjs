/**
 * T10 / slice C2 acceptance: live session links and their guarded navigation.
 *
 * Two halves, one truth table. The server produces a {@link SessionLink} only
 * from the durable runtime binding, the Host's liveness answer and the attempt's
 * settledness — `active` is true only when all three prove it, and every
 * non-live link carries the reason it is not live. The browser opens a link only
 * when the Host's own session list proves membership; otherwise the chip is
 * disabled with a reason and no URL is invented.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  baselineRequire,
  elementsWith,
  fakeClientContext,
  fakeFeed,
  loadClientBundle,
  render,
  repoRoot,
  snapshotWith,
  textOf,
} from './lib/web-bundle.mjs'
import { contracts } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller', 'lib', 'index.js')).href)

// ---------------------------------------------------------------- C2 producer

/** A task the way the graph reports one. */
function task(id, state = 'executing') {
  return { id, workspaceId: 'ws', title: `title ${id}`, description: '', state, revision: 1, dependsOn: [] }
}

/** An attempt row. */
function attempt(id, taskId, overrides = {}) {
  return {
    id, taskId, workspaceId: 'ws', agentId: 'worker', state: 'running', revision: 1, fence: 1,
    controllerEpoch: 1, leaseExpiresAt: 9_000, operationId: `op-${id}`, createdAt: 100,
    ...overrides,
  }
}

/** A review queue with one task's attempts and nothing else (T10 batched reads). */
function queueWith(attempts) {
  return {
    attemptsForTasks: taskIds => new Map(taskIds.map(id => [id, attempts[id] ?? []])),
    latestClaimsForTasks: () => new Map(),
    evidenceForReviews: () => new Map(),
    approvalsForReviews: () => new Map(),
    // The T08 attention reader still reads per needs-attention card.
    queueOf: () => [],
    attemptsOf: taskId => attempts[taskId] ?? [],
  }
}

/** One reader over the fakes; `liveness === null` means the deployment has no port. */
function readerOf({ attempts, bindings, liveness }) {
  return controller.createBoardFactsReader({
    queue: () => queueWith(attempts),
    integration: () => undefined,
    decisions: () => undefined,
    bindings: () => ({ openBindings: () => bindings }),
    liveness: () => (liveness === null ? undefined : liveness),
    epoch: () => 3,
  })
}

/** The one card's session links. */
function linksOf({ attempts, bindings, liveness, state = 'executing' }) {
  return readerOf({ attempts, bindings, liveness }).readMany([task('T-1', state)]).get('T-1')
}

test('C2: an open binding, a live session and an unsettled attempt make the live link', () => {
  const entry = linksOf({
    attempts: { 'T-1': [attempt('A-1', 'T-1')] },
    bindings: [{ sessionId: 'S-1', attemptId: 'A-1', openedAt: 50 }],
    liveness: { isLive: id => id === 'S-1' },
  })
  assert.deepEqual(entry.sessions, [{
    sessionId: 'S-1',
    attemptId: 'A-1',
    active: true,
    activeReason: 'live',
    startedAt: 50,
  }], 'startedAt is the binding write clock; the role is omitted because no store records it')
  assert.equal(entry.provenance.sessions, 'instance-bindings')
})

test('C2: a settled attempt is not the live link, even while its session is live', () => {
  const entry = linksOf({
    attempts: { 'T-1': [attempt('A-1', 'T-1', { state: 'completed', settledAt: 900 })] },
    bindings: [{ sessionId: 'S-1', attemptId: 'A-1', openedAt: 50 }],
    liveness: { isLive: () => true },
  })
  assert.equal(entry.sessions[0].active, false)
  assert.equal(entry.sessions[0].activeReason, 'attempt-settled')
})

test('C2: a binding whose session the Host no longer reports is not a live link', () => {
  const entry = linksOf({
    attempts: { 'T-1': [attempt('A-1', 'T-1')] },
    bindings: [{ sessionId: 'S-1', attemptId: 'A-1', openedAt: 50 }],
    liveness: { isLive: () => false },
  })
  assert.equal(entry.sessions[0].active, false)
  assert.equal(entry.sessions[0].activeReason, 'session-gone')
})

test('C2: without a liveness port the link is never claimed live, and never called gone', () => {
  const entry = linksOf({
    attempts: { 'T-1': [attempt('A-1', 'T-1')] },
    bindings: [{ sessionId: 'S-1', attemptId: 'A-1', openedAt: 50 }],
    liveness: null,
  })
  assert.equal(entry.sessions[0].active, false, 'active is never true without proof')
  assert.equal(entry.sessions[0].activeReason, 'liveness-unknown', 'unknown is not reported as gone')
  assert.equal(entry.provenance.sessions, 'liveness-unknown')
})

test('C2: a binding of another task attempt is never attributed to this card', () => {
  const entry = linksOf({
    attempts: { 'T-1': [attempt('A-1', 'T-1')] },
    // The binding names A-2, which is not this task's attempt; and one binding has
    // no attempt at all (a session that is not a run of this card).
    bindings: [
      { sessionId: 'S-foreign', attemptId: 'A-2', openedAt: 10 },
      { sessionId: 'S-review', openedAt: 20 },
    ],
    liveness: { isLive: () => true },
  })
  assert.equal(Object.hasOwn(entry, 'sessions'), false, 'a foreign or unbound session is not this card link')
})

test('C2: links are bounded and newest first', () => {
  // Review fix F6: three open bindings, so the bound is non-vacuous — with two
  // bindings and a bound of two this test could not fail.
  const entry = linksOf({
    attempts: {
      'T-1': [
        attempt('A-1', 'T-1'),
        attempt('A-2', 'T-1', { createdAt: 200 }),
        attempt('A-3', 'T-1', { createdAt: 300 }),
      ],
    },
    bindings: [
      { sessionId: 'S-old', attemptId: 'A-1', openedAt: 50 },
      { sessionId: 'S-mid', attemptId: 'A-2', openedAt: 300 },
      { sessionId: 'S-new', attemptId: 'A-3', openedAt: 500 },
    ],
    liveness: { isLive: () => true },
  })
  assert.equal(entry.sessions.length, contracts.BOARD_CARD_SESSIONS_MAX, 'the third link is dropped')
  assert.deepEqual(entry.sessions.map(link => link.sessionId), ['S-new', 'S-mid'], 'the two newest survive')
})

test('C2: a throwing liveness answer degrades one link, not the family', () => {
  const entry = linksOf({
    attempts: { 'T-1': [attempt('A-1', 'T-1')] },
    bindings: [{ sessionId: 'S-1', attemptId: 'A-1', openedAt: 50 }],
    liveness: {
      isLive() {
        throw new Error('registry unavailable')
      },
    },
  })
  assert.equal(entry.sessions[0].active, false)
  assert.equal(entry.sessions[0].activeReason, 'liveness-unknown')
})

// ---------------------------------------------------------------- C3 client

/** A client root context with optional Host services. */
function contextWith(services) {
  return fakeClientContext({ services })
}

/** The bundle's exports, loaded the way the page module system loads them. */
function bundleExports() {
  return loadClientBundle().factory(baselineRequire().require)
}

/** The Host service triple the navigation reads. */
function hostServices({ ids = [], archived = [], phase = 'ready', workspaceState = 'ready', openSession = () => {} } = {}) {
  const calls = []
  return {
    calls,
    services: {
      sessions: { list: { getSnapshot: () => ({ ids, byId: {}, phase }) } },
      workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: archived, phase: 'ready', state: workspaceState }) } },
      uiWorkspace: {
        openSession(sessionId) {
          calls.push(sessionId)
          openSession(sessionId)
        },
      },
    },
  }
}

test('C3: a session the Host lists and has not archived is openable', () => {
  const host = hostServices({ ids: ['S-1'] })
  const navigation = bundleExports().createSessionNavigation(contextWith(host.services))
  assert.equal(navigation.state('S-1'), 'available')
  assert.equal(navigation.open('S-1'), true)
  assert.deepEqual(host.calls, ['S-1'], 'opening goes through the supported Host navigation')
})

test('C3: a session the Host does not list is disabled, not opened', () => {
  const host = hostServices({ ids: [] })
  const navigation = bundleExports().createSessionNavigation(contextWith(host.services))
  assert.equal(navigation.state('S-1'), 'unavailable')
  assert.equal(navigation.open('S-1'), false)
  assert.deepEqual(host.calls, [], 'no navigation is attempted for an unproven session')
})

test('C3: archived, loading and failed-workspace states are their own disabled reasons', () => {
  const archived = hostServices({ ids: ['S-1'], archived: ['S-1'] })
  assert.equal(bundleExports().createSessionNavigation(contextWith(archived.services)).state('S-1'), 'archived')
  const loading = hostServices({ ids: ['S-1'], phase: 'pending' })
  assert.equal(bundleExports().createSessionNavigation(contextWith(loading.services)).state('S-1'), 'loading')
  const failed = hostServices({ ids: ['S-1'], workspaceState: 'error' })
  assert.equal(bundleExports().createSessionNavigation(contextWith(failed.services)).state('S-1'), 'unavailable')
})

test('C3: without the Host services the chip is unverified and nothing is invented', () => {
  const navigation = bundleExports().createSessionNavigation(contextWith({}))
  assert.equal(navigation.state('S-1'), 'unverified')
  assert.equal(navigation.open('S-1'), false)
  // A context with no `get` at all (an older page) mounts exactly as before.
  const plain = fakeClientContext()
  assert.equal(bundleExports().createSessionNavigation(plain).state('S-1'), 'unverified')
})

test('C3: a Host navigation that throws for an unknown session is a refusal, not a crash', () => {
  const host = hostServices({
    ids: ['S-1'],
    openSession() {
      throw new Error('sessions.retain: unknown session')
    },
  })
  const navigation = bundleExports().createSessionNavigation(contextWith(host.services))
  assert.equal(navigation.open('S-1'), false)
})

/** Mount the real page over a fixed snapshot and return its rendered tree. */
function pageWith(services, snapshot) {
  const exports = bundleExports()
  const context = contextWith(services)
  exports.mountBoard(context, fakeFeed({ link: 'live', now: 1, snapshot }))
  const main = context.registrations.find(entry => entry.options.name === 'main')
  const instance = main.options.store.create()
  const draw = () => render({
    type: main.component,
    props: { useStore: selector => selector(instance.getSnapshot()), actions: instance.actions, ...main.options.inject() },
  })
  return { draw, instance }
}

/** A snapshot with one card carrying one session link. */
function snapshotWithSession(overrides = {}) {
  return snapshotWith([['T-1', 'ready', {
    sessions: [{ sessionId: 'S-1', active: true, activeReason: 'live', startedAt: 50 }],
    ...overrides,
  }]])
}

test('C3: the inspector chip opens a proven session and is disabled otherwise', () => {
  const host = hostServices({ ids: ['S-1'] })
  const page = pageWith(host.services, snapshotWithSession())
  page.instance.actions.toggleCard('T-1')
  const tree = page.draw()
  const inspector = elementsWith(tree, 'data-mw-inspector')[0]
  assert.equal(elementsWith(tree, 'data-mw-inspector').length, 1, 'still exactly one inspector')
  const chip = elementsWith(inspector, 'data-mw-session')[0]
  assert.ok(chip, 'the inspector shows the session link the server published')
  assert.equal(chip.props['data-mw-session-state'], 'available')
  const button = elementsWith(chip, 'className').find(node => node.props.className === 'mw-button mw-session-open')
  assert.equal(button.props.disabled, false)
  button.props.onClick()
  assert.deepEqual(host.calls, ['S-1'])

  // The Host no longer lists the session: the same chip is disabled with a reason.
  const gone = pageWith(hostServices({ ids: [] }).services, snapshotWithSession())
  gone.instance.actions.toggleCard('T-1')
  const goneChip = elementsWith(gone.draw(), 'data-mw-session')[0]
  assert.equal(goneChip.props['data-mw-session-state'], 'unavailable')
  const goneButton = elementsWith(goneChip, 'className').find(node => node.props.className === 'mw-button mw-session-open')
  assert.equal(goneButton.props.disabled, true)
  assert.match(textOf(goneChip), /Host does not list this session/)
})

test('C3: the plugin mounts and renders without any Host session services', () => {
  const page = pageWith({}, snapshotWithSession())
  page.instance.actions.toggleCard('T-1')
  const tree = page.draw()
  const chip = elementsWith(tree, 'data-mw-session')[0]
  assert.ok(chip, 'the server-published link still renders')
  assert.equal(chip.props['data-mw-session-state'], 'unverified', 'but the page says it cannot verify it')
  const button = elementsWith(chip, 'className').find(node => node.props.className === 'mw-button mw-session-open')
  assert.equal(button.props.disabled, true)
})

test('C3: the board card carries only a marker for a live session, not a second navigation', () => {
  const page = pageWith({}, snapshotWithSession())
  const tree = page.draw()
  const cards = elementsWith(tree, 'data-mw-card')
  assert.equal(cards.length, 1)
  assert.equal(elementsWith(cards[0], 'data-mw-card-session').length, 1, 'the card marks the live link')
  assert.equal(elementsWith(cards[0], 'data-mw-session').length, 0, 'the navigable chip is the inspector only')
})
