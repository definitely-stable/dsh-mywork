/**
 * Resolving attention from the board (T08-F2): the inspector's controls exist
 * only when the server published the command surface AND the card's capability;
 * the confirmation sheet sends exactly the published revision, epoch, trigger
 * and action; a refusal shows its code, an unknown answer is an alert settled by
 * the next snapshot, focus comes back to the card; the decision inbox lists and
 * answers the card's pending decisions through the existing owner routes.
 *
 * The store and the style module run from their TypeScript sources; the page
 * runs from the BUILT bundle, as the page module system loads it. Capabilities
 * are fixtures shaped exactly like `ResolveAttentionCapability`, so a case can
 * assert the UI renders what was published and nothing it inferred.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
  webDir,
} from './lib/web-bundle.mjs'

const contracts = await import(pathToFileURL(join(repoRoot, 'packages', 'contracts', 'lib', 'index.js')).href)
const source = path => import(pathToFileURL(join(webDir, 'src', 'client', path)).href)
const attentionModule = await source('attention.ts')
const locales = await source('locales.ts')
const stylesModule = await source('styles.ts')
const viewSource = readFileSync(join(webDir, 'src', 'client', 'view.ts'), 'utf8')
const storeSource = readFileSync(join(webDir, 'src', 'client', 'attention.ts'), 'utf8')

/** The resolve route, as the client must name it (document-relative). */
const RESOLVE_URL = 'api/mywork/v1/board/attention/resolve'
const PENDING_URL = 'api/mywork/v1/decisions/pending'
const ANSWER_URL = 'api/mywork/v1/decisions/answer'

/** One published action capability. */
const action = (name, noteRequired = name !== 'retry') => ({
  action: name,
  target: name === 'retry' ? 'ready' : name === 'abandon' ? 'cancelled' : 'failed',
  noteRequired,
})

/** A capability as the server publishes it (shape `ResolveAttentionCapability`). */
function capability(overrides = {}) {
  return {
    reason: 'attempt-stalled',
    reasonSource: 'recorded',
    expectedRevision: 7,
    controllerEpoch: 3,
    actions: [action('retry'), action('abandon')],
    missing: [],
    ...overrides,
  }
}

/** A snapshot whose one card is in `needs-attention` and carries `cap`. */
function attentionSnapshot(cap, cardExtra = {}, overrides = {}) {
  return snapshotWith([
    ['T-1', 'needs-attention', {
      attention: { reason: cap.reason, originState: 'executing' },
      capabilities: { resolveAttention: cap },
      ...cardExtra,
    }],
  ], {
    workspaceId: 'W-1',
    commands: ['task.resolve-attention'],
    ...overrides,
  })
}

/** The card of a snapshot, by id. */
const cardOf = (snapshot, taskId = 'T-1') => snapshot.zones.flatMap(zone => zone.cards).find(card => card.taskId === taskId)

/** An environment that records both calls and answers what the test says. */
function fakeEnv() {
  let next = 0
  const env = {
    posts: [],
    gets: [],
    timers: [],
    answer: { status: 200, body: { ok: true, value: { toState: 'ready', taskRevision: 8 } } },
    getAnswer: { status: 200, body: { ok: true, value: { decisions: [], controllerEpoch: 3 } } },
    async post(url, body) {
      env.posts.push({ url, body })
      if (env.answer instanceof Error) throw env.answer
      if (typeof env.answer === 'function') return env.answer(url, body)
      return env.answer
    },
    async get(url) {
      env.gets.push(url)
      if (env.getAnswer instanceof Error) throw env.getAnswer
      if (typeof env.getAnswer === 'function') return env.getAnswer(url)
      return env.getAnswer
    },
    operationId: () => `op-${(next += 1)}`,
    now: () => 5_000_000,
    setTimeout(callback, ms) {
      env.timers.push({ callback, ms })
      return env.timers.length
    },
    clearTimeout() {},
  }
  return env
}

const settle = () => new Promise(resolve => setImmediate(resolve))

/** Let a two-step answer (POST → refresh → inbox re-read) settle. */
const settleTwice = async () => {
  await settle()
  await settle()
}

/**
 * Mount the built page over one feed state and a real attention store; render
 * on demand.
 * @param state - the feed state (`{ link, now, snapshot }`); mutate `snapshot` for the next read.
 * @param env - the attention environment.
 */
function page(state, env = fakeEnv()) {
  const { require } = baselineRequire()
  const exports = loadClientBundle().factory(require)
  const context = fakeClientContext()
  const feed = fakeFeed(state)
  const attention = attentionModule.createAttention(feed, env)
  exports.mountBoard(context, feed, undefined, attention)
  const main = context.registrations.find(entry => entry.options.name === 'main')
  const instance = main.options.store.create()
  const draw = () => render({
    type: main.component,
    props: { useStore: selector => selector(instance.getSnapshot()), actions: instance.actions, ...main.options.inject() },
  })
  return { draw, feed, attention, env, instance }
}

/** Open the one card's inspector and render again. */
function inspect(p, taskId = 'T-1') {
  p.instance.actions.toggleCard(taskId)
  return p.draw()
}

/** The resolve controls the inspector footer published, in render order. */
const publishedActions = tree =>
  elementsWith(tree, 'data-mw-attention-action').map(node => node.props['data-mw-attention-action'])

/** The confirmation sheet of a rendered page. */
const dialogOf = tree => elementsWith(tree, 'data-mw-attention-dialog')[0]

/** The primary (confirming) button of the confirmation sheet. */
const confirmOf = tree => elementsWith(dialogOf(tree), 'onClick')
  .find(node => node.props.className === 'mw-button mw-button-primary')

/** The note field of the confirmation sheet. */
const noteOf = tree => elementsWith(dialogOf(tree), 'className')
  .find(node => node.props.className === 'mw-reason')

/** Click one published action in the inspector footer and render again. */
function choose(p, name) {
  const tree = inspect(p)
  const button = elementsWith(tree, 'data-mw-attention-action').find(node => node.props['data-mw-attention-action'] === name)
  assert.ok(button !== undefined, `the capability published ${name}`)
  button.props.onClick()
  return p.draw()
}

/** A key event stand-in. */
function keyEvent(key, modifiers = {}) {
  const event = { key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, prevented: false, ...modifiers }
  event.preventDefault = () => { event.prevented = true }
  return event
}

/** A change event stand-in carrying the typed text. */
const typed = value => ({ target: { value } })

// ------------------------------------------------------------ controls

test('T08-F2: no resolve controls without the published command surface and capability', () => {
  // The card is in needs-attention and the deployment accepts the command, but
  // this card was given no capability: the footer offers nothing.
  const withoutCapability = snapshotWith([['T-1', 'needs-attention', { attention: { reason: 'attempt-stalled', originState: 'executing' } }]], {
    workspaceId: 'W-1', commands: ['task.resolve-attention'],
  })
  const first = page({ link: 'live', now: 1, snapshot: withoutCapability })
  assert.deepEqual(publishedActions(inspect(first)), [], 'a card with no capability publishes no resolve action')

  // The card carries a capability, but this projection publishes no command
  // surface (a read-only board): still nothing.
  const second = page({ link: 'live', now: 1, snapshot: attentionSnapshot(capability(), {}, { commands: undefined }) })
  assert.deepEqual(publishedActions(inspect(second)), [], 'a read-only deployment publishes no resolve action')

  // The card has a capability and the command surface, but no workspace id was
  // published: a command that cannot name its workspace is not offered.
  const third = page({ link: 'live', now: 1, snapshot: attentionSnapshot(capability(), {}, { workspaceId: undefined }) })
  assert.deepEqual(publishedActions(inspect(third)), [], 'no workspace id, no command')
})

test('T08-F2: exactly the published actions render, in the server\'s order', () => {
  const cap = capability({ actions: [action('fail'), action('retry'), action('abandon')] })
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(cap) })
  const tree = inspect(p)
  assert.deepEqual(publishedActions(tree), ['fail', 'retry', 'abandon'], 'rendered from capability.actions, in its order')
  const group = elementsWith(tree, 'data-mw-attention-actions')[0]
  assert.ok(group !== undefined, 'the group is anchored when actions were published')
  assert.match(textOf(group), /Retry/, 'the action has its words')
  assert.match(textOf(group), /Cancel the work/)
})

test('T08-F2: an action the capability does not publish cannot be opened or sent', async () => {
  const env = fakeEnv()
  const cap = capability({ actions: [action('abandon')] })
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(cap) }, env)
  const card = cardOf(p.feed.getState().snapshot)
  p.attention.open(card, 'retry')
  assert.equal(p.attention.getState().sheet, undefined, 'a withheld action opens nothing')
  p.attention.open(card, 'abandon')
  assert.equal(p.attention.getState().sheet?.action, 'abandon')
  p.attention.setNote('going ahead')
  p.attention.confirm()
  await settle()
  assert.equal(env.posts.length, 1, 'only the published action is sent')
  assert.equal(env.posts[0].body.command.action, 'abandon')
})

test('T08-F2: the missing evidence is explained and the withheld action is absent', () => {
  const cap = capability({
    actions: [action('abandon')],
    missing: ['no-live-attempt', 'durable-reason'],
  })
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(cap) })
  const tree = inspect(p)
  assert.deepEqual(publishedActions(tree), ['abandon'], 'only the action the capability still allows')
  const missing = elementsWith(tree, 'data-mw-attention-missing')[0]
  assert.ok(missing !== undefined, 'the explanation is anchored')
  assert.equal(missing.props['data-mw-attention-missing'], 'no-live-attempt durable-reason', 'the tokens are machine words')
  assert.match(textOf(missing), /a finished attempt/)
  assert.match(textOf(missing), /the recorded reason/)
})

test('T08-F2: a capability that publishes no action says so instead of guessing', () => {
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(capability({ actions: [], missing: [] })) })
  const tree = inspect(p)
  assert.deepEqual(publishedActions(tree), [])
  const footer = elementsWith(tree, 'className').find(node => node.props.className === 'mw-inspector-actions')
  assert.match(textOf(footer), /No resolution is offered/)
})

// ------------------------------------------------------- the request

test('T08-F2: the note is required for a terminal action and the request carries the published revision', async () => {
  const env = fakeEnv()
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(capability()) }, env)
  let tree = choose(p, 'abandon')
  assert.equal(dialogOf(tree).props['data-mw-attention-dialog'], 'abandon', 'the sheet names the chosen action')
  assert.equal(confirmOf(tree).props.disabled, true, 'a terminal action cannot be sent without a reason')
  p.attention.confirm()
  await settle()
  assert.equal(env.posts.length, 0, 'confirming without a note sends nothing')

  noteOf(tree).props.onChange(typed('the attempt cannot be recovered'))
  tree = p.draw()
  assert.equal(confirmOf(tree).props.disabled, false, 'a typed reason opens the action')
  // Ctrl+Enter confirms without the mouse.
  noteOf(tree).props.onKeyDown(keyEvent('Enter', { ctrlKey: true }))
  await settle()
  assert.equal(env.posts.length, 1)
  assert.equal(env.posts[0].url, RESOLVE_URL, 'the resolve route, relative to the page base')
  assert.deepEqual(env.posts[0].body, {
    operationId: 'op-1',
    command: {
      taskId: 'T-1',
      workspaceId: 'W-1',
      expectedRevision: 7,
      controllerEpoch: 3,
      action: 'abandon',
      reason: 'attempt-stalled',
      note: 'the attempt cannot be recovered',
    },
  }, 'the body echoes the capability the person saw and names no actor')
})

test('T08-F2: Escape closes the sheet without resolving, and nothing is sent', async () => {
  const env = fakeEnv()
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(capability()) }, env)
  const tree = choose(p, 'retry')
  dialogOf(tree).props.onKeyDown(keyEvent('Escape'))
  assert.equal(p.attention.getState().sheet, undefined, 'Escape closes the sheet')
  await settle()
  assert.equal(env.posts.length, 0)
})

test('T08-F2: retry needs no note, and an unrecorded card\'s request names no trigger', async () => {
  const env = fakeEnv()
  const recorded = page({ link: 'live', now: 1, snapshot: attentionSnapshot(capability()) }, env)
  const tree = choose(recorded, 'retry')
  confirmOf(tree).props.onClick()
  await settle()
  assert.equal(env.posts[0].body.command.action, 'retry')
  assert.equal('note' in env.posts[0].body.command, false, 'an empty note is not sent')
  assert.equal(env.posts[0].body.command.reason, 'attempt-stalled')

  // A card whose trigger MyWork never recorded: only `abandon` is published, and
  // the request may not name a trigger it was not shown (D-08).
  const env2 = fakeEnv()
  const unrecorded = capability({ reason: undefined, reasonSource: 'unrecorded', actions: [action('abandon')], missing: ['durable-reason'] })
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(unrecorded) }, env2)
  choose(p, 'abandon')
  p.attention.setNote('stopping it')
  p.attention.confirm()
  await settle()
  assert.equal('reason' in env2.posts[0].body.command, false, 'an unrecorded card does not let the operator name a trigger')
  assert.equal(env2.posts[0].body.command.note, 'stopping it')
})

test('T08-F2: a card in flight cannot be resolved twice', async () => {
  let finish
  const env = fakeEnv()
  env.answer = () => new Promise(resolve => { finish = resolve })
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(capability()) }, env)
  const tree = choose(p, 'retry')
  confirmOf(tree).props.onClick()
  assert.deepEqual(p.attention.getState().pending, ['T-1'], 'the card is in flight')
  const shown = p.draw()
  const retry = elementsWith(shown, 'data-mw-attention-action').find(node => node.props['data-mw-attention-action'] === 'retry')
  assert.equal(retry.props.disabled, true, 'a card in flight cannot start a second resolution')
  assert.equal(retry.props['aria-busy'], 'true')
  finish({ status: 200, body: { ok: true, value: { toState: 'ready' } } })
  await settle()
  assert.deepEqual(p.attention.getState().pending, [])
})

test('T08-F2: a typed refusal closes the sheet, shows its code and re-reads the board', async () => {
  const env = fakeEnv()
  env.answer = { status: 409, body: { ok: false, error: { code: 'TASK_CONFLICT', message: 'x', details: { refusal: 'evidence-missing', missing: ['no-live-attempt'] } } } }
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(capability()) }, env)
  const tree = choose(p, 'retry')
  confirmOf(tree).props.onClick()
  await settle()
  assert.equal(p.attention.getState().sheet, undefined, 'the state the sheet was opened on is gone')
  assert.equal(p.feed.calls.refresh, 1, 'the board is re-read')
  const notice = p.attention.getState().notice
  assert.equal(notice?.kind, 'refused')
  assert.equal(notice?.code, 'evidence-missing')
  const alert = elementsWith(p.draw(), 'data-mw-attention-notice')[0]
  assert.equal(alert.props.role, 'alert', 'a refusal is an alert, not a success')
  assert.equal(alert.props['data-mw-refusal'], 'evidence-missing', 'the server\'s discriminant is shown')
  assert.match(textOf(alert), /still open/)
})

test('T08-F2: a note refusal keeps the sheet and the typed note, and says why inside it', async () => {
  const env = fakeEnv()
  env.answer = { status: 409, body: { ok: false, error: { code: 'REASON_REQUIRED', message: 'x', details: { refusal: 'note-required' } } } }
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(capability()) }, env)
  choose(p, 'abandon')
  p.attention.setNote('a reason the server did not like')
  p.attention.confirm()
  await settle()
  const sheet = p.attention.getState().sheet
  assert.equal(sheet?.note, 'a reason the server did not like', 'the typed note survives the refusal')
  assert.equal(sheet?.error, 'note-required')
  const tree = p.draw()
  assert.equal(elementsWith(tree, 'data-mw-attention-notice').length, 0, 'the refusal is not shown twice')
  const shown = elementsWith(dialogOf(tree), 'data-mw-refusal')[0]
  assert.equal(shown.props['data-mw-refusal'], 'note-required')
})

// ------------------------------------------------------- unknown answers

/** Open the sheet of the published action and confirm it. */
function confirmAction(p, name = 'retry') {
  const tree = choose(p, name)
  confirmOf(tree).props.onClick()
}

test('T08-F2: an answer that never arrived is an alert, and the next snapshot settles it', async () => {
  const state = { link: 'live', now: 1, snapshot: attentionSnapshot(capability({ actions: [action('retry')] })) }
  const env = fakeEnv()
  env.answer = new Error('the request timed out')
  const p = page(state, env)
  p.feed.refresh = async () => {
    // The server finished the command after the client gave up waiting: the
    // next board shows the state the action asked for.
    state.snapshot = snapshotWith([['T-1', 'ready']], { workspaceId: 'W-1', commands: ['task.resolve-attention'] })
  }
  confirmAction(p)
  await settle()
  const notice = p.attention.getState().notice
  assert.equal(notice?.kind, 'resolved', 'a lost reply the board already shows as resolved is announced as resolved')
  assert.equal(notice?.toState, 'ready')
  assert.deepEqual(p.attention.getState().pending, [], 'the card is no longer in flight')
})

test('T08-F2: an unconfirmed answer the board does not settle is an alert, never a success', async () => {
  const env = fakeEnv()
  env.answer = new Error('the request timed out')
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(capability()) }, env)
  confirmAction(p)
  await settle()
  assert.equal(p.attention.getState().notice?.kind, 'unknown')
  assert.equal(p.attention.getState().notice?.code, 'offline')
  const alert = elementsWith(p.draw(), 'data-mw-attention-notice')[0]
  assert.equal(alert.props.role, 'alert', 'an unknown outcome is an alert, never a success')
  assert.equal(alert.props['data-mw-attention-notice'], 'unknown')
  assert.equal(alert.props['data-mw-refusal'], 'offline')
  assert.match(textOf(alert), /not confirmed|did not arrive/i)
})

test('T08-F2: a typed state-unknown answer is an alert naming unknown-outcome (D-38)', async () => {
  const env = fakeEnv()
  env.answer = { status: 503, body: { ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'x', details: { refusal: 'unknown-outcome', stateUnknown: true } } } }
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(capability()) }, env)
  confirmAction(p)
  await settle()
  const notice = p.attention.getState().notice
  assert.equal(notice?.kind, 'unknown')
  assert.equal(notice?.code, 'unknown-outcome')
  const alert = elementsWith(p.draw(), 'data-mw-attention-notice')[0]
  assert.equal(alert.props['data-mw-refusal'], 'unknown-outcome')
  assert.match(textOf(alert), /not confirmed/i)
})

// ------------------------------------------------------------- focus

/** A document stub whose card list can be emptied when the card leaves the board. */
function focusDocument(toggle) {
  const document = {
    activeElement: null,
    present: true,
    documentElement: { lang: 'en' },
    cardNode: {
      getAttribute: name => (name === 'data-mw-card' ? 'T-1' : null),
      querySelector: selector => (selector === '.mw-card-toggle' ? toggle : null),
    },
    allStatuses: { focused: false, focus() { this.focused = true } },
    head: { appendChild() {} },
    // The stylesheet effect runs inside `mountBoard`, before the first render.
    createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: selector => (selector === '[data-mw-card]' ? (document.present ? [document.cardNode] : []) : []),
    querySelector: selector => {
      if (selector === '[data-mw-all]') return document.allStatuses
      return null
    },
  }
  return document
}

test('T08-F2: closing the resolve sheet returns focus to the card, then to all statuses when it left the board', () => {
  const original = globalThis.document
  const toggle = { focused: false, focus() { this.focused = true } }
  const document = focusDocument(toggle)
  globalThis.document = document
  try {
    const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(capability()) })
    choose(p, 'retry')
    p.attention.close()
    assert.deepEqual(p.attention.getState().returnFocus, { taskId: 'T-1', control: 'toggle' }, 'the view is asked for focus back')
    p.draw()
    assert.equal(toggle.focused, true, 'focus lands on the card when it is still on the board')
    assert.equal(p.attention.getState().returnFocus, undefined, 'and the request is answered once')

    // A cancelled card has no node: focus falls back to "all statuses".
    document.present = false
    p.attention.open(cardOf(p.feed.getState().snapshot), 'retry')
    p.attention.close()
    p.draw()
    assert.equal(document.allStatuses.focused, true, 'the fallback control takes focus when the card is gone')
  } finally {
    if (original === undefined) delete globalThis.document
    else globalThis.document = original
  }
})

// ---------------------------------------------------------- the inbox

/** One pending decision as the owner route returns it. */
function decision(overrides = {}) {
  return {
    decisionId: 'D-1',
    workspaceId: 'W-1',
    gate: 'review-approval',
    question: 'Ship the change?',
    choices: ['approve', 'reject'],
    reasonRequired: ['reject'],
    bindings: { taskId: 'T-1', attemptId: 'A-1' },
    state: 'pending',
    revision: 4,
    deadlineAt: 9_000_000,
    createdAt: 1_000,
    requestOperationId: 'op-gate',
    ...overrides,
  }
}

/** A snapshot whose card waits on a decision (`capability.decisionId`). */
const waitingSnapshot = (overrides = {}) => attentionSnapshot(capability({ decisionId: 'D-1' }), {}, overrides)

/** A page whose owner inbox answers one pending decision. */
function inboxPage(env, decisions = [decision()]) {
  env.getAnswer = { status: 200, body: { ok: true, value: { decisions, controllerEpoch: 9 } } }
  return page({ link: 'live', now: 1, snapshot: waitingSnapshot() }, env)
}

/** The evidence row of the decision inbox. */
const decisionRow = tree => elementsWith(tree, 'data-mw-decision')[0]

/** Click one answer choice of the decision inbox. */
const chooseAnswer = (tree, choice) =>
  elementsWith(tree, 'data-mw-decision-answer').find(node => node.props['data-mw-decision-answer'] === choice).props.onClick()

test('T08-F2: the inspector reads the card\'s pending decision from the owner route', async () => {
  const env = fakeEnv()
  const p = inboxPage(env)
  inspect(p)
  await settle()
  assert.equal(env.gets.length, 1, 'one read when the inspector opens')
  assert.equal(env.gets[0], `${PENDING_URL}?workspaceId=W-1&taskId=T-1`, 'the existing route, scoped to this card')
  const tree = p.draw()
  const row = decisionRow(tree)
  assert.ok(row !== undefined, 'the decision is anchored by its id')
  assert.equal(row.props['data-mw-decision'], 'D-1')
  assert.match(textOf(row), /Ship the change\?/)
  assert.deepEqual(elementsWith(row, 'data-mw-decision-answer').map(node => node.props['data-mw-decision-answer']), ['approve', 'reject'])
})

test('T08-F2: a choice that needs no reason is answered at once with the published revision and epoch', async () => {
  const env = fakeEnv()
  const p = inboxPage(env)
  inspect(p)
  await settle()
  chooseAnswer(p.draw(), 'approve')
  await settleTwice()
  assert.equal(env.posts.length, 1)
  assert.equal(env.posts[0].url, ANSWER_URL, 'the existing answer route')
  assert.deepEqual(env.posts[0].body, {
    operationId: 'op-1',
    command: {
      decisionId: 'D-1',
      workspaceId: 'W-1',
      expectedRevision: 4,
      controllerEpoch: 9,
      answer: { choice: 'approve' },
    },
  }, 'the answer echoes the decision\'s revision and the inbox\'s epoch, and names no actor')
  assert.equal(p.feed.calls.refresh, 1, 'the board is re-read after a recorded answer')
  const result = elementsWith(p.draw(), 'className').find(node => node.props.className === 'mw-decisions-result')
  assert.ok(result !== undefined, 'the answer result is shown')
  assert.match(textOf(result), /Answer recorded/)
})

test('T08-F2: a choice that needs a reason asks for it before any answer is sent', async () => {
  const env = fakeEnv()
  const p = inboxPage(env)
  inspect(p)
  await settle()
  chooseAnswer(p.draw(), 'reject')
  await settle()
  assert.equal(env.posts.length, 0, 'the server is not asked until the reason exists')
  let tree = p.draw()
  const textarea = elementsWith(decisionRow(tree), 'className').find(node => node.props.className === 'mw-reason')
  assert.ok(textarea !== undefined, 'a reason field is offered for a choice the decision marks')
  textarea.props.onChange(typed('the findings are not addressed'))
  tree = p.draw()
  const submit = elementsWith(decisionRow(tree), 'onClick').find(node => node.props.className === 'mw-button mw-button-primary')
  assert.equal(submit.props.disabled, false)
  submit.props.onClick()
  await settleTwice()
  assert.equal(env.posts.length, 1)
  assert.deepEqual(env.posts[0].body.command.answer, { choice: 'reject', reason: 'the findings are not addressed' })
})

test('T08-F2: an answer whose reply was lost is an alert, never a silent success', async () => {
  const env = fakeEnv()
  const p = inboxPage(env)
  inspect(p)
  await settle()
  env.answer = { status: 503, body: { ok: false, error: { code: 'ADAPTER_UNAVAILABLE', message: 'x' } } }
  chooseAnswer(p.draw(), 'approve')
  await settleTwice()
  const result = elementsWith(p.draw(), 'data-mw-refusal')[0]
  assert.ok(result !== undefined, 'an unconfirmed answer is an alert')
  assert.equal(result.props.role, 'alert')
  assert.match(textOf(result), /not confirmed|did not arrive/i)
  const before = env.posts.length
  p.draw()
  assert.equal(env.posts.length, before, 'the client never retries a lost answer on its own')
})

test('T08-F2: a decision closed meanwhile disappears instead of being answered again', async () => {
  const env = fakeEnv()
  const p = inboxPage(env)
  inspect(p)
  await settle()
  env.answer = { status: 409, body: { ok: false, error: { code: 'GATE_EXPIRED', message: 'x' } } }
  env.getAnswer = { status: 200, body: { ok: true, value: { decisions: [], controllerEpoch: 9 } } }
  chooseAnswer(p.draw(), 'approve')
  await settleTwice()
  assert.equal(env.posts.length, 1, 'the stale answer is not retried')
  assert.equal(env.gets.length, 2, 'the inbox is re-read instead')
  assert.doesNotMatch(textOf(p.draw()), /Answer recorded/, 'a stale answer is not reported as recorded')
})

// --------------------------------------------- provenance and the badge

test('T08-F2: an inferred trigger is marked as inferred and the card waits on a person', () => {
  const cap = capability({
    reason: 'human-gate-deadline-exceeded',
    reasonSource: 'derived',
    decisionId: 'D-1',
    actions: [action('retry'), action('abandon')],
  })
  const snapshot = attentionSnapshot(cap, { attention: undefined })
  const p = page({ link: 'live', now: 1, snapshot })
  const tree = p.draw()
  const derived = elementsWith(tree, 'data-mw-attention-derived')[0]
  assert.ok(derived !== undefined, 'the inferred hint is anchored')
  assert.equal(derived.props['data-mw-attention-derived'], 'derived')
  assert.match(textOf(derived), /inferred from the decision.s deadline/)
  const badge = elementsWith(tree, 'data-mw-waiting')[0]
  assert.ok(badge !== undefined, 'a card waiting on a decision says so')
  assert.equal(badge.props['data-mw-waiting'], 'decision', 'a machine word: no new TaskState is invented')
  assert.match(textOf(badge), /Waiting for you/)
})

test('T08-F2 limit: the badge reads the published decision, not an unpublished attempt state', () => {
  // No contract field publishes the attempt state, so the badge claims only what
  // the deployment can prove: a decision is pending for this card. A fixture
  // carrying an attempt-state-shaped field must not make a badge appear — the
  // web client never guesses "waiting-human" (T08-F2 limit, Lead-approved).
  const withoutDecision = attentionSnapshot(capability(), { attemptState: 'waiting-human', attention: undefined })
  const silent = page({ link: 'live', now: 1, snapshot: withoutDecision })
  assert.deepEqual(elementsWith(silent.draw(), 'data-mw-waiting'), [], 'an unpublished attempt state draws no badge')

  const published = attentionSnapshot(capability({ decisionId: 'D-1' }), { attention: undefined })
  const shown = page({ link: 'live', now: 1, snapshot: published })
  assert.equal(
    elementsWith(shown.draw(), 'data-mw-waiting')[0]?.props['data-mw-waiting'],
    'decision',
    'the published decision is the fact the badge reads',
  )
})

test('T08-F2 review fix: a lease-less snapshot\'s derived trigger stays inferred, never "recorded"', () => {
  // A controller that holds no lease publishes no card capability (the
  // leadership epoch is unknown), so `reasonSource` is absent. The legacy
  // placement still names the derived expired-decision trigger: the card must
  // keep the inferred hint and the inspector must not claim MyWork recorded it.
  const leaseLess = snapshotWith([
    ['T-1', 'needs-attention', { attention: { reason: 'human-gate-deadline-exceeded', decisionId: 'D-7', originState: 'assigned' } }],
  ])
  const derived = page({ link: 'live', now: 1, snapshot: leaseLess })
  const card = derived.draw()
  assert.equal(elementsWith(card, 'data-mw-attention')[0]?.props['data-mw-attention'], 'human-gate-deadline-exceeded')
  const hint = elementsWith(card, 'data-mw-attention-derived')[0]
  assert.equal(hint?.props['data-mw-attention-derived'], 'derived', 'the inferred trigger keeps its hint without a capability')
  assert.match(textOf(hint), /inferred from the decision.s deadline/)
  const inspector = textOf(elementsWith(inspect(derived), 'data-mw-inspector')[0])
  assert.match(inspector, /inferred from durable state/, 'the provenance row says derived')
  assert.doesNotMatch(inspector, /recorded by MyWork/, 'an absent capability cannot prove a recorded trigger')

  // Any other unpublished trigger is honestly "not recorded" — never "recorded
  // by MyWork" — and only the decision-deadline derivation is marked inferred.
  const other = page({
    link: 'live', now: 1,
    snapshot: snapshotWith([['T-2', 'needs-attention', { attention: { reason: 'attempt-stalled', decisionId: 'D-8' } }]]),
  })
  const otherText = textOf(elementsWith(inspect(other, 'T-2'), 'data-mw-inspector')[0])
  assert.match(otherText, /not recorded/, 'unpublished provenance is labelled unrecorded')
  assert.doesNotMatch(otherText, /recorded by MyWork/)
  assert.equal(elementsWith(other.draw(), 'data-mw-attention-derived').length, 0, 'only the expired-decision derivation is inferred')
})

test('T08-F2: a card whose trigger was never recorded says so, in the card and in the inspector', () => {
  const cap = capability({ reason: undefined, reasonSource: 'unrecorded', actions: [action('abandon')], missing: ['durable-reason'] })
  const snapshot = attentionSnapshot(cap, { attention: undefined })
  const p = page({ link: 'live', now: 1, snapshot })
  const unrecorded = elementsWith(p.draw(), 'data-mw-attention')[0]
  assert.equal(unrecorded.props['data-mw-attention'], 'unrecorded', 'the reason cell is a machine word')
  assert.match(textOf(unrecorded), /did not record why this card needs attention/)
  const inspector = elementsWith(inspect(p), 'data-mw-inspector')[0]
  assert.match(textOf(inspector), /Only cancelling is offered/)
  assert.doesNotMatch(textOf(inspector), /recorded by MyWork/)
})

test('T08-F2: a recorded trigger names its provenance in the inspector', () => {
  const p = page({ link: 'live', now: 1, snapshot: attentionSnapshot(capability()) })
  const tree = inspect(p)
  assert.match(textOf(tree), /recorded by MyWork/)
  assert.equal(elementsWith(tree, 'data-mw-attention-derived').length, 0, 'a recorded trigger is never marked inferred')
})

// --------------------------------------------------- contracts and styles

test('T08-F2: every action, evidence token and refusal the contract publishes has words', () => {
  const { en, ru } = locales.DICTIONARIES
  for (const name of contracts.ATTENTION_ACTIONS) {
    assert.ok(`attention.action.${name}` in en, `action ${name} is named in English`)
    assert.ok(`attention.action.${name}` in ru, `action ${name} is named in Russian`)
  }
  const evidence = new Set([
    ...Object.values(contracts.ATTENTION_RESOLUTION_CATALOG).flatMap(policy => policy.actions.flatMap(entry => entry.evidence)),
    ...contracts.ATTENTION_UNRECORDED_POLICY.actions.flatMap(entry => entry.evidence),
    // The integration overlay adds this token at runtime, so it is not in every
    // catalog row's static evidence list; the closed contract still names it.
    'integration-not-committed',
  ])
  assert.equal(evidence.size, 8, `guard: the evidence corpus is the closed eight tokens, found ${evidence.size}`)
  for (const token of evidence) {
    assert.ok(`attention.missing.${token}` in en, `evidence ${token} is explained in English`)
    assert.ok(`attention.missing.${token}` in ru, `evidence ${token} is explained in Russian`)
  }
  // The closed list of refusal discriminants, pinned here: a new one without
  // words is a deliberate edit in this test and in the dictionary, never a
  // silent key rendered as itself.
  assert.deepEqual([...contracts.ATTENTION_ACTIONS].sort(), ['abandon', 'fail', 'retry'])
  for (const refusal of ['not-in-attention', 'reason-mismatch', 'action-not-allowed', 'evidence-missing', 'note-required', 'integration-commit-recorded', 'foreign-workspace', 'unknown-outcome']) {
    assert.ok(`attention.refusal.${refusal}` in en, `refusal ${refusal} has English words`)
    assert.ok(`attention.refusal.${refusal}` in ru, `refusal ${refusal} has Russian words`)
  }
  assert.ok('attention.refusal.other' in en && 'attention.refusal.other' in ru)
})

test('T08-F2: no stop control is invented — only the published capability renders', () => {
  // The card's capability publishes `resolveAttention`; the stop-and-cancel
  // surface is T08-B's and is not one of the actions here. Nothing in the web
  // client may name it: the day a capability publishes it, it renders from that
  // capability, not from a hard-coded button.
  assert.equal(/task\.stop-and-cancel|stopAndCancel/.test(viewSource), false, 'view.ts never hard-codes the stop command')
  assert.equal(/task\.stop-and-cancel|stopAndCancel/.test(storeSource), false, 'the attention store never hard-codes the stop command')
  const cap = capability({ actions: [action('abandon')] })
  const snapshot = attentionSnapshot(cap, {}, { commands: ['task.resolve-attention', 'task.stop-and-cancel'] })
  const p = page({ link: 'live', now: 1, snapshot })
  assert.deepEqual(publishedActions(inspect(p)), ['abandon'], 'a command in the snapshot without a capability action renders nothing')
})

test('T08-F2: the resolve styles exist and honour the motion preference', () => {
  const css = stylesModule.BOARD_CSS
  for (const selector of ['.mw-attention-actions', '.mw-attention-missing', '.mw-attention-derived', '.mw-waiting', '.mw-decisions', '.mw-decision', '.mw-decision-choice']) {
    assert.ok(css.includes(selector), `${selector} is styled`)
  }
  // The dialog reuses the sheet's surface, so it animates only through the one
  // global reduced-motion rule (web-board asserts the rule itself).
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*animation: none !important/)
  assert.match(css, /@media \(forced-colors: active\)[\s\S]*\.mw-decision/)
  // Colour literals stay out of the bundle (B-29): the new rules use host tokens.
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false)
  assert.equal(/\b(?:rgba?|hsla?)\(/.test(css), false)
})
