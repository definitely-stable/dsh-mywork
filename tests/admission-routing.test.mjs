/**
 * The admission router: one scheduler decision routed into the §9 claim path
 * through the ADR020 gate (§10.1, §6, §7; step-4 criteria 1, 2, 3, 7, 9 of §11).
 *
 * What is under test is this module's own contract, not the saga's: every input
 * is read from the source the design names, the order of the reads is the
 * design's order (the gate first, and a closed gate touches nothing else), the
 * operation key is a function of the decision rather than of the tick, every
 * refusal is a recorded entry with a typed code, and no shape a deployment can
 * produce rejects the call a tick makes.
 *
 * The tests read the built controller exactly as a consumer does, so a bundle
 * that forgot to publish the module fails here instead of passing on sources.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { adapterTesting, repoRoot, taskFixture } from './lib/fixtures.mjs'

const controllerEntry = join(repoRoot, 'packages', 'controller', 'lib', 'index.js')
if (!existsSync(controllerEntry)) {
  throw new Error('admission routing tests: missing controller build; run "pnpm run build" first')
}
const controller = await import(pathToFileURL(controllerEntry).href)

/** Clock reading every router under test starts from. */
const NOW = 1_000
/** Task every fixture decision names. */
const TASK = 'T-1'
/** Workspace every fixture decision names. */
const WORKSPACE = 'W-1'
/** Agent every worker fixture decision names. */
const AGENT = 'Neo-1'
/** Review a review fixture decision names. */
const REVIEW = 'R-1'
/** Revision the graph answers for `TASK` unless a test moves it. */
const REVISION = 7
/** The §7 key of the fixture decision, spelled out rather than computed. */
const OPERATION = `scheduler-claim:${TASK}:r${REVISION}:${AGENT}`

/**
 * One admission, complete enough for the router.
 * @param overrides - fields to replace.
 */
function admissionFixture(overrides = {}) {
  return Object.freeze({
    kind: 'worker',
    workspaceId: WORKSPACE,
    pool: 'workers',
    roleId: 'backend-developer',
    agentId: AGENT,
    blueprintId: 'backend-developer-default',
    taskId: TASK,
    rank: Object.freeze({ priority: 0, agingMs: 0, agingBonus: 0, score: 0 }),
    budgetScopes: Object.freeze([]),
    ...overrides,
  })
}

/**
 * The plan a decision belongs to.
 *
 * The router is documented to read the plan's `kick` and nothing else; the proxy
 * turns any other read into a thrown error, so that claim is tested rather than
 * assumed.
 * @param kick - the kick the plan carries.
 */
function planFixture(kick = Object.freeze({ source: 'reconcile' })) {
  return new Proxy(Object.freeze({ kick }), {
    get(target, property, receiver) {
      if (property !== 'kick') throw new Error(`the router read plan.${String(property)}`)
      return Reflect.get(target, property, receiver)
    },
  })
}

/**
 * The task the graph answers with: the fixture task at revision 7.
 * @param overrides - fields to replace.
 */
function taskAnswer(overrides = {}) {
  return taskFixture({ id: TASK, revision: REVISION, ...overrides })
}

/**
 * A task graph double that counts its reads.
 * @param answer - the task to answer with, an `Error` to throw, or a function of
 *   the requested id.
 */
function graphDouble(answer = taskAnswer()) {
  const reads = []
  return {
    reads,
    get: async id => {
      reads.push(id)
      if (answer instanceof Error) throw answer
      return typeof answer === 'function' ? answer(id) : answer
    },
  }
}

/**
 * A graph that answers every task with its own id at revision 7, so a test that
 * admits several tasks at once is never answered about the first one.
 */
function graphForEveryTask() {
  return graphDouble(id => taskFixture({ id, revision: REVISION }))
}

/**
 * A §9 claim double that keeps every command it was handed.
 * @param answer - the `Result` to answer with, an `Error` to throw, or a function
 *   of the command.
 */
function claimsDouble(answer = acceptedClaim()) {
  const commands = []
  return {
    commands,
    claim: async command => {
      commands.push(command)
      if (answer instanceof Error) throw answer
      return typeof answer === 'function' ? answer(command) : answer
    },
  }
}

/**
 * The `Result` §9 answers an accepted claim with.
 * @param overrides - `ClaimOutcome` fields to replace.
 */
function acceptedClaim(overrides = {}) {
  return Object.freeze({
    ok: true,
    value: Object.freeze({
      operationId: OPERATION,
      state: 'claimed',
      taskId: TASK,
      attemptId: `attempt-${OPERATION}`,
      fence: 17,
      ...overrides,
    }),
    meta: Object.freeze({ operationId: OPERATION, correlationId: 'scheduler-claim' }),
  })
}

/**
 * A typed refusal, as the saga reports a lost race or a stale revision (§42).
 * @param code - the §42 code.
 * @param message - the message the saga recorded.
 */
function refusedClaim(code, message = `dsh-mywork: ${code}`) {
  return Object.freeze({
    ok: false,
    error: Object.freeze({ code, message, details: Object.freeze({}) }),
    meta: Object.freeze({ operationId: OPERATION, correlationId: 'scheduler-claim' }),
  })
}

/**
 * A router over doubles, composed the way the composition root composes it.
 * @param overrides - dependencies to replace. `claims` is the port itself, or
 *   `undefined` for a passive controller, and is always resolved lazily.
 */
function buildRouter(overrides = {}) {
  const { claims, ...rest } = overrides
  // A test that names no saga gets a working one; `claims: undefined` is how a
  // test asks for a controller that has no saga at all.
  const port = 'claims' in overrides ? claims : claimsDouble()
  return controller.createAdmissionRouting({
    claims: () => port,
    graph: graphForEveryTask(),
    admitting: () => true,
    clock: new adapterTesting.FakeClock(NOW),
    ...rest,
  })
}

test('the controller surface publishes the router (§10.1)', () => {
  assert.equal(
    typeof controller.createAdmissionRouting,
    'function',
    'packages/controller/src/index.ts must re-export createAdmissionRouting',
  )
  assert.equal(
    typeof controller.schedulerClaimOperationId,
    'function',
    'the §7 key is part of the surface the composition root needs',
  )
  assert.equal(controller.ADMISSION_ROUTING_CAPACITY, 64, 'the default window is the §10.1 constant')
  assert.equal(controller.DEFAULT_ATTEMPT_LEASE_MS, 900_000, 'the default attempt lease is 15 minutes (§10.1)')
  assert.deepEqual(
    controller.ADMISSION_ROUTING_CODES,
    ['ADAPTER_UNAVAILABLE', 'CLAIM_PATH_UNAVAILABLE', 'CLAIM_FAILED', 'CLAIM_UNROUTED_KIND'],
    'the codes the router names itself, in the frozen order',
  )
  assert.equal(Object.isFrozen(controller.ADMISSION_ROUTING_CODES), true, 'the code list cannot be rewritten')
})

test('a new router is empty and reports the window it will keep', () => {
  const routing = buildRouter()

  assert.equal(typeof routing.admit, 'object', 'the sink is the port object, like the journal\'s')
  assert.equal(typeof routing.admit.admit, 'function')
  assert.equal(routing.admit.admit.length, 2, 'admit(admission, plan), like SchedulerAdmitPort')
  assert.deepEqual(routing.entries(), [])
  assert.deepEqual(routing.stats(), {
    routed: 0,
    deferred: 0,
    refused: 0,
    unrouted: 0,
    heldByGate: 0,
    byCode: {},
    retained: 0,
    dropped: 0,
    capacity: 64,
  })
  assert.equal(Object.isFrozen(routing.entries()), true, 'the window is frozen even when empty')
  assert.equal(Object.isFrozen(routing.stats()), true, 'the counters are a frozen snapshot')
  assert.equal(Object.isFrozen(routing.stats().byCode), true, 'the code counters are frozen too')
})

test('the operation key is the §7 key and a pure function of the decision', () => {
  const key = controller.schedulerClaimOperationId({ taskId: TASK, expectedRevision: REVISION, agentId: AGENT })

  assert.equal(key, OPERATION)
  assert.equal(
    controller.schedulerClaimOperationId({ taskId: TASK, expectedRevision: REVISION, agentId: AGENT }),
    key,
    'the same decision mints the same key, however often it is asked',
  )
  assert.notEqual(
    controller.schedulerClaimOperationId({ taskId: TASK, expectedRevision: REVISION + 1, agentId: AGENT }),
    key,
    'another revision is another decision',
  )
  assert.notEqual(
    controller.schedulerClaimOperationId({ taskId: TASK, expectedRevision: REVISION, agentId: 'Neo-2' }),
    key,
    'another agent is another decision',
  )
  assert.notEqual(
    controller.schedulerClaimOperationId({ taskId: 'T-2', expectedRevision: REVISION, agentId: AGENT }),
    key,
    'another task is another decision',
  )
})

test('the gate is read first, and a closed gate holds the decision with no other read or write (criterion 5)', async () => {
  const graph = graphDouble()
  const claims = claimsDouble()
  let open = false
  let readsWhenAsked = undefined
  const routing = controller.createAdmissionRouting({
    claims: () => claims,
    graph,
    admitting: () => {
      readsWhenAsked = graph.reads.length
      return open
    },
    clock: new adapterTesting.FakeClock(NOW),
  })

  await routing.admit.admit(admissionFixture(), planFixture())

  const [entry] = routing.entries()
  assert.equal(entry.outcome, 'deferred')
  assert.equal(entry.reason, 'admission-held')
  assert.equal('code' in entry, false, 'a held decision is not a refusal')
  assert.equal('operationId' in entry, false, 'nothing was minted for it')
  assert.equal(entry.taskId, TASK)
  assert.equal(entry.kind, 'worker')
  assert.equal(readsWhenAsked, 0, 'the gate is consulted before any revision is read')
  assert.deepEqual(graph.reads, [], 'a held decision reads no revision')
  assert.equal(claims.commands.length, 0, 'a held decision never reaches the saga')
  assert.deepEqual(routing.stats(), {
    routed: 0,
    deferred: 1,
    refused: 0,
    unrouted: 0,
    heldByGate: 1,
    byCode: {},
    retained: 1,
    dropped: 0,
    capacity: 64,
  })

  // The gate is asked again on every decision, so opening it routes the next one.
  open = true
  await routing.admit.admit(admissionFixture(), planFixture())
  assert.deepEqual(routing.entries().map(candidate => candidate.outcome), ['deferred', 'routed'])
  assert.equal(routing.stats().heldByGate, 1, 'only the decision the closed gate held is counted as held')
})

test('the gate is asked before the kind and before the saga (the §10.1 order)', async () => {
  const graph = graphDouble()
  const claims = claimsDouble()
  const seen = []
  const routing = controller.createAdmissionRouting({
    claims: () => {
      seen.push('claims')
      return claims
    },
    graph,
    admitting: () => {
      seen.push('gate')
      return true
    },
    clock: new adapterTesting.FakeClock(NOW),
  })

  await routing.admit.admit(admissionFixture({ kind: 'review', reviewId: REVIEW, agentId: 'Rev-1' }), planFixture())

  assert.deepEqual(seen, ['gate'], 'a review is refused before the saga is resolved')
  assert.deepEqual(graph.reads, [], 'and before any revision is read')
})

test('a review decision is unrouted, never claimed (criterion 7)', async () => {
  const graph = graphDouble()
  const claims = claimsDouble()
  const routing = buildRouter({ graph, claims })

  await routing.admit.admit(admissionFixture({ kind: 'review', reviewId: REVIEW, agentId: 'Rev-1' }), planFixture())

  const [entry] = routing.entries()
  assert.equal(entry.outcome, 'unrouted')
  assert.equal(entry.code, 'CLAIM_UNROUTED_KIND')
  assert.equal(entry.reason, 'review-not-claimed-through-saga')
  assert.equal(entry.reviewId, REVIEW, 'the review the decision named is kept on the record')
  assert.equal(entry.agentId, 'Rev-1')
  assert.equal(claims.commands.length, 0, 'the §9 saga is not the review path (§6)')
  assert.deepEqual(graph.reads, [])
  assert.deepEqual(routing.stats(), {
    routed: 0,
    deferred: 0,
    refused: 0,
    unrouted: 1,
    heldByGate: 0,
    byCode: { CLAIM_UNROUTED_KIND: 1 },
    retained: 1,
    dropped: 0,
    capacity: 64,
  })
})

test('without a §9 saga the decision is refused CLAIM_PATH_UNAVAILABLE, and the graph is never read (criterion 7)', async () => {
  const graph = graphDouble()
  const routing = buildRouter({ claims: undefined, graph })

  await routing.admit.admit(admissionFixture(), planFixture())

  const [entry] = routing.entries()
  assert.equal(entry.outcome, 'refused')
  assert.equal(entry.code, 'CLAIM_PATH_UNAVAILABLE')
  assert.equal('operationId' in entry, false, 'a passive controller mints nothing')
  assert.deepEqual(graph.reads, [], 'the path is refused before a revision is read, so a refusal costs nothing')
  assert.deepEqual(routing.stats().byCode, { CLAIM_PATH_UNAVAILABLE: 1 })
})

test('a graph that throws is refused ADAPTER_UNAVAILABLE with the thrown message as the reason', async () => {
  const graph = graphDouble(new Error('dsh-mywork: no adapter registry is mounted, so no task graph can be resolved'))
  const claims = claimsDouble()
  const routing = buildRouter({ graph, claims })

  await routing.admit.admit(admissionFixture(), planFixture())

  const [entry] = routing.entries()
  assert.equal(entry.outcome, 'refused')
  assert.equal(entry.code, 'ADAPTER_UNAVAILABLE')
  assert.equal(entry.reason, 'dsh-mywork: no adapter registry is mounted, so no task graph can be resolved')
  assert.deepEqual(graph.reads, [TASK], 'the read was attempted for the decision\'s own task')
  assert.equal(claims.commands.length, 0, 'an unread revision is never claimed')
  assert.deepEqual(routing.stats().byCode, { ADAPTER_UNAVAILABLE: 1 })
})

test('a graph answer the router cannot use is refused CONTRACT_MISMATCH, never keyed on', async () => {
  const cases = [
    ['a task about another id', taskFixture({ id: 'T-9', revision: REVISION }), /instead of "T-1"/],
    ['a task without an id', { revision: REVISION }, /without an id/],
    ['a revision that is not a revision', taskFixture({ id: TASK, revision: 'seven' }), /revision seven/],
    ['a task without a revision', { id: TASK }, /revision undefined/],
    ['a negative revision', taskFixture({ id: TASK, revision: -1 }), /revision -1/],
    ['not a task at all', 'T-1', /a string instead of a task/],
    ['not even an object', null, /null instead of a task/],
  ]

  for (const [label, answer, pattern] of cases) {
    const claims = claimsDouble()
    const routing = buildRouter({ graph: graphDouble(answer), claims })

    await routing.admit.admit(admissionFixture(), planFixture())

    const [entry] = routing.entries()
    assert.equal(entry.outcome, 'refused', label)
    assert.equal(entry.code, 'CONTRACT_MISMATCH', label)
    assert.match(entry.reason, pattern, label)
    assert.equal('operationId' in entry, false, `${label}: no key is built out of a broken answer`)
    assert.equal(claims.commands.length, 0, `${label}: nothing is claimed`)
  }
})

test('a routed decision hands §9 the decision\'s own inputs, the graph\'s revision, and the default lease (criteria 1, 2)', async () => {
  const graph = graphDouble()
  const claims = claimsDouble()
  const routing = buildRouter({ graph, claims, epoch: () => 3 })

  await routing.admit.admit(admissionFixture(), planFixture())

  assert.equal(claims.commands.length, 1, 'one decision is one claim')
  const command = claims.commands[0]
  assert.equal(command.taskId, TASK, 'the task comes from the decision')
  assert.equal(command.workspaceId, WORKSPACE, 'the workspace comes from the decision')
  assert.equal(command.claimant, AGENT, 'the claimant is the agent the decision named (owner decision 3)')
  assert.equal(command.agentId, AGENT, 'and so is the agent of the attempt')
  assert.equal(command.expectedRevision, REVISION, 'the revision comes from the graph, not from a constant')
  assert.equal(command.leaseMs, 900_000, 'the lease window is the §10.1 default')
  assert.equal(command.meta.operationId, OPERATION)
  assert.equal(command.meta.correlationId, 'scheduler-claim')
  assert.equal(command.meta.expectedRevision, REVISION, 'the minted meta carries the observed revision')
  assert.equal(command.meta.controllerEpoch, 3, 'and the controller epoch when the deployment has one')

  const [entry] = routing.entries()
  assert.equal(entry.outcome, 'routed')
  assert.equal(entry.operationId, OPERATION)
  assert.equal(entry.attemptId, `attempt-${OPERATION}`, 'the attempt the saga created is on the record')
  assert.equal(entry.fence, 17, 'and so is its fence')
  assert.equal('code' in entry, false, 'a routed decision is not a refusal')
  assert.equal(entry.at, NOW, 'the reading comes from the injected clock')
  assert.deepEqual(entry.kick, { source: 'reconcile' }, 'the kick is kept as the plan carried it')
  assert.equal(entry.taskId, TASK)
  assert.equal(entry.workspaceId, WORKSPACE)
  assert.equal(entry.agentId, AGENT)
  assert.equal(entry.kind, 'worker')
  assert.equal(Object.isFrozen(entry), true)
  assert.deepEqual(routing.stats(), {
    routed: 1,
    deferred: 0,
    refused: 0,
    unrouted: 0,
    heldByGate: 0,
    byCode: {},
    retained: 1,
    dropped: 0,
    capacity: 64,
  })
})

test('a deployment lease window is the one the claim carries', async () => {
  const claims = claimsDouble()
  const routing = buildRouter({ claims, leaseMs: 4_000 })

  await routing.admit.admit(admissionFixture(), planFixture())

  assert.equal(claims.commands[0].leaseMs, 4_000, 'the option, not the constant, reaches the saga')
})

test('an absent epoch leaves the field out of the minted meta', async () => {
  const claims = claimsDouble()
  const absent = buildRouter({ claims, epoch: () => undefined })
  const missing = buildRouter({ claims: claimsDouble() })

  await absent.admit.admit(admissionFixture(), planFixture())
  await missing.admit.admit(admissionFixture(), planFixture())

  assert.equal('controllerEpoch' in absent.stats() === false, true, 'the snapshot is not about the epoch')
  assert.equal('controllerEpoch' in claims.commands[0].meta, false, 'a resolver that answers nothing sets nothing')
})

test('the same decision routed twice mints one key: two admits, one operationId (criterion 3)', async () => {
  const claims = claimsDouble()
  const routing = buildRouter({ claims })

  await routing.admit.admit(admissionFixture(), planFixture())
  await routing.admit.admit(admissionFixture(), planFixture())

  const keys = routing.entries().map(entry => entry.operationId)
  assert.deepEqual(keys, [OPERATION, OPERATION], 'the key is a function of the decision, not of the tick')
  assert.equal(
    controller.schedulerClaimOperationId({ taskId: TASK, expectedRevision: REVISION, agentId: AGENT }),
    keys[0],
    'and it is the key the surface computes',
  )
  assert.deepEqual(
    claims.commands.map(command => command.meta.operationId),
    [OPERATION, OPERATION],
    'the saga is asked twice for the same operation, which is its own idempotence contract (§7)',
  )
  assert.equal(routing.stats().routed, 2, 'both decisions were routed; it is the key that makes them one claim')
})

test('a moved revision is a different decision: another key, another claim (criterion 4)', async () => {
  const revisions = { [TASK]: REVISION }
  const graph = graphDouble(id => taskFixture({ id, revision: revisions[id] }))
  const claims = claimsDouble()
  const routing = buildRouter({ graph, claims })

  await routing.admit.admit(admissionFixture(), planFixture())
  revisions[TASK] = REVISION + 1
  await routing.admit.admit(admissionFixture(), planFixture())

  assert.deepEqual(
    routing.entries().map(entry => entry.operationId),
    [OPERATION, `scheduler-claim:${TASK}:r${REVISION + 1}:${AGENT}`],
    'the revision is what makes the second claim a new one',
  )
  assert.equal(claims.commands[1].expectedRevision, REVISION + 1)
})

test('a saga refusal passes through with the saga\'s own code and message (criterion 7)', async () => {
  const claims = claimsDouble(refusedClaim('TASK_CONFLICT', 'dsh-mywork: the task is already leased'))
  const routing = buildRouter({ claims })

  await routing.admit.admit(admissionFixture(), planFixture())

  const [entry] = routing.entries()
  assert.equal(entry.outcome, 'refused')
  assert.equal(entry.code, 'TASK_CONFLICT', 'the saga\'s code, not one of the router\'s own')
  assert.equal(entry.reason, 'dsh-mywork: the task is already leased')
  assert.equal(entry.operationId, OPERATION, 'the key stays on the record: the saga may have written an intent')
  assert.deepEqual(routing.stats().byCode, { TASK_CONFLICT: 1 })
})

test('a saga that throws is refused CLAIM_FAILED, and the tick is never taken down (criterion 9)', async () => {
  const claims = claimsDouble(new Error('dsh-mywork: the intent row already exists'))
  const routing = buildRouter({ claims })

  await assert.doesNotReject(
    async () => {
      await routing.admit.admit(admissionFixture(), planFixture())
    },
    'a throwing saga is an outcome, not a tick failure (§8)',
  )

  const [entry] = routing.entries()
  assert.equal(entry.outcome, 'refused')
  assert.equal(entry.code, 'CLAIM_FAILED')
  assert.equal(entry.reason, 'dsh-mywork: the intent row already exists')
  assert.equal(entry.operationId, OPERATION, 'the key is recorded so the intent it may have written stays findable')
})

test('a saga answer that is neither an outcome nor a refusal is contained as CLAIM_FAILED', async () => {
  for (const answer of [() => undefined, () => null, () => 'no', () => ({}), () => ({ ok: 'yes' })]) {
    const routing = buildRouter({ claims: claimsDouble(answer) })

    await routing.admit.admit(admissionFixture(), planFixture())

    const [entry] = routing.entries()
    assert.equal(entry.outcome, 'refused')
    assert.equal(entry.code, 'CLAIM_FAILED')
    assert.match(entry.reason, /neither an outcome nor a refusal/)
    assert.equal(entry.operationId, OPERATION)
  }
})

test('a refusal without a readable code is still recorded as a refusal', async () => {
  const routing = buildRouter({ claims: claimsDouble(() => ({ ok: false, error: { message: 'no code' }, meta: {} })) })

  await routing.admit.admit(admissionFixture(), planFixture())

  const [entry] = routing.entries()
  assert.equal(entry.outcome, 'refused')
  assert.equal(entry.code, 'CLAIM_FAILED')
  assert.equal(entry.reason, 'no code')
})

test('a gate that cannot be read fails closed: refused, with no saga and no graph touched', async () => {
  const graph = graphDouble()
  const claims = claimsDouble()
  const routing = buildRouter({
    graph,
    claims,
    admitting: () => {
      throw new Error('dsh-mywork: the lease runtime is unreachable')
    },
  })

  await routing.admit.admit(admissionFixture(), planFixture())

  const [entry] = routing.entries()
  assert.equal(entry.outcome, 'refused')
  assert.equal(entry.code, 'CLAIM_FAILED')
  assert.match(entry.reason, /the admission gate could not be read/)
  assert.deepEqual(graph.reads, [], 'an unreadable gate is not an open gate')
  assert.equal(claims.commands.length, 0)
})

test('every shape a deployment can produce is a recorded outcome, never a rejected admit (§6, §8)', async () => {
  const shapes = [
    ['a closed gate', { admitting: () => false }, admissionFixture()],
    [
      'a gate that throws',
      {
        admitting: () => {
          throw new Error('gate down')
        },
      },
      admissionFixture(),
    ],
    ['a review decision', {}, admissionFixture({ kind: 'review', reviewId: REVIEW, agentId: 'Rev-1' })],
    ['no saga', { claims: undefined }, admissionFixture()],
    ['a graph that throws', { graph: graphDouble(new Error('adapter unavailable')) }, admissionFixture()],
    ['a malformed task', { graph: graphDouble({ id: 'T-9', revision: REVISION }) }, admissionFixture()],
    ['a refusing saga', { claims: claimsDouble(refusedClaim('STALE_REVISION')) }, admissionFixture()],
    ['a throwing saga', { claims: claimsDouble(new Error('saga down')) }, admissionFixture()],
    ['an unreadable saga answer', { claims: claimsDouble(() => undefined) }, admissionFixture()],
  ]

  for (const [label, deps, admission] of shapes) {
    const routing = buildRouter(deps)

    await assert.doesNotReject(routing.admit.admit(admission, planFixture()), `${label} must not reject`)

    const entries = routing.entries()
    assert.equal(entries.length, 1, `${label} is exactly one recorded outcome`)
    assert.ok(entries[0].reason.length > 0, `${label} states why`)
    assert.equal(routing.stats().retained, 1, label)
  }
})

test('the ring keeps the last 64 outcomes oldest first, and byCode counts every code ever recorded', async () => {
  // Every even index is refused by the saga, so the window evicts six refusals
  // that the counters must still know about.
  const claims = claimsDouble(command => (
    Number(command.taskId.slice(2)) % 2 === 0 ? refusedClaim('TASK_CONFLICT') : acceptedClaim()
  ))
  const graph = graphForEveryTask()
  const routing = buildRouter({ graph, claims })

  for (let index = 1; index <= 70; index += 1) {
    await routing.admit.admit(admissionFixture({ taskId: `T-${index}` }), planFixture())
  }

  assert.deepEqual(routing.stats(), {
    routed: 35,
    deferred: 0,
    refused: 35,
    unrouted: 0,
    heldByGate: 0,
    byCode: { TASK_CONFLICT: 35 },
    retained: 64,
    dropped: 6,
    capacity: 64,
  })

  const entries = routing.entries()
  assert.equal(entries.length, 64)
  assert.deepEqual(
    entries.map(entry => entry.taskId),
    Array.from({ length: 64 }, (_, offset) => `T-${7 + offset}`),
    'the tail survives, oldest first, and the evicted head is gone',
  )
  assert.equal(Object.isFrozen(entries), true)
  assert.ok(entries.every(entry => Object.isFrozen(entry)), 'every retained entry is frozen')
  assert.notEqual(routing.entries(), entries, 'a reader gets a fresh array, not the ring itself')
  assert.equal(routing.stats().dropped, routing.stats().retained !== 64 ? -1 : 6, 'the window is full')
})

test('the window evicts exactly at its boundary: the first outcome goes when the 65th arrives', async () => {
  const routing = buildRouter()

  for (let index = 1; index <= 65; index += 1) {
    await routing.admit.admit(admissionFixture({ taskId: `T-${index}` }), planFixture())
  }

  assert.deepEqual(routing.stats(), {
    routed: 65,
    deferred: 0,
    refused: 0,
    unrouted: 0,
    heldByGate: 0,
    byCode: {},
    retained: 64,
    dropped: 1,
    capacity: 64,
  })
  assert.equal(routing.entries()[0].taskId, 'T-2', 'the first decision fell out of the window')
  assert.equal(routing.entries()[63].taskId, 'T-65')
})

test('a reader cannot mutate the window, a retained entry, or a snapshot', async () => {
  const routing = buildRouter()
  await routing.admit.admit(admissionFixture(), planFixture())
  await routing.admit.admit(admissionFixture({ taskId: 'T-2' }), planFixture())

  const entries = routing.entries()
  assert.throws(() => entries.push(entries[0]), TypeError, 'the array is frozen')
  assert.throws(() => { entries[0] = entries[1] }, TypeError, 'a slot cannot be rewritten')
  assert.throws(() => { entries[0].reason = 'rewritten' }, TypeError, 'an entry cannot be rewritten')

  const stats = routing.stats()
  assert.throws(() => { stats.routed = 99 }, TypeError, 'a snapshot cannot be rewritten')
  assert.throws(() => { stats.byCode.TASK_CONFLICT = 1 }, TypeError, 'the code counters cannot be rewritten')

  assert.deepEqual(routing.entries().map(entry => entry.taskId), ['T-1', 'T-2'], 'the router is unchanged')
  assert.equal(routing.stats().routed, 2)
})

test('the router reads the plan\'s kick and nothing else of the plan', async () => {
  const routing = buildRouter()

  // The proxy throws on any read other than `kick`, so reaching the assertion
  // below is the proof: the plan needs no other field, and none is touched.
  await routing.admit.admit(admissionFixture(), planFixture())

  assert.deepEqual(routing.entries()[0].kick, { source: 'reconcile' })
})

test('the router reads the decision\'s named fields and no others', async () => {
  const read = new Set()
  const admission = new Proxy(admissionFixture(), {
    get(target, property, receiver) {
      if (typeof property === 'string') read.add(property)
      return Reflect.get(target, property, receiver)
    },
  })
  const routing = buildRouter()

  await routing.admit.admit(admission, planFixture())

  assert.deepEqual(
    [...read].filter(property => property !== 'then').sort(),
    // `reviewId` is read to decide whether the entry carries it; nothing else of
    // the decision is touched, and nothing is invented from it.
    ['agentId', 'kind', 'reviewId', 'taskId', 'workspaceId'],
    'every input is read from the decision, and nothing else is invented from it',
  )
})

test('a recording path that fails loses the record, never the tick (§8 containment)', async () => {
  // The reviewer's probe, kept as a regression test: the clock the entry stamps is
  // the first thing `record` reads, so a clock that dies takes the outcome with it.
  // The claim has already happened by then, so the loss is real — and `admit`
  // still resolves, because a rejected sink fails the tick and `runTick` never
  // sends the rest of that plan (`packages/scheduler/src/service.ts:410-429`).
  const claims = claimsDouble()
  const deadClock = {
    now: () => {
      throw new Error('clock died')
    },
    sleep: async () => {},
  }
  const routing = controller.createAdmissionRouting({
    claims: () => claims,
    graph: graphForEveryTask(),
    admitting: () => true,
    clock: deadClock,
  })

  await assert.doesNotReject(
    async () => {
      await routing.admit.admit(admissionFixture(), planFixture())
    },
    'a clock that cannot be read must not reject the sink',
  )

  assert.equal(claims.commands.length, 1, 'the claim happened: what is lost is the record, not the work')
  assert.deepEqual(routing.entries(), [], 'and the outcome is not observable in this one case')
  assert.equal(routing.stats().retained, 0)
  assert.equal(routing.stats().routed, 0)
  assert.equal(routing.stats().capacity, 64, 'the router itself is still usable')
})

test('a diagnostic stream that is gone loses the line, never the record or the tick', async () => {
  const routing = controller.createAdmissionRouting({
    claims: () => claimsDouble(),
    graph: graphForEveryTask(),
    admitting: () => true,
    clock: new adapterTesting.FakeClock(NOW),
    diagnostics: true,
  })

  const original = process.stderr.write
  process.stderr.write = () => {
    throw new Error('EPIPE')
  }
  try {
    await assert.doesNotReject(
      async () => {
        await routing.admit.admit(admissionFixture(), planFixture())
      },
      'a broken stream must not reject the sink',
    )
  } finally {
    process.stderr.write = original
  }

  // The ring and the counters are written before the line is, so the outcome
  // survives a stream that cannot take it: only the diagnostic is lost.
  assert.equal(routing.entries().length, 1, 'the outcome is recorded')
  assert.equal(routing.stats().routed, 1, 'and counted')
  assert.deepEqual(routing.stats().byCode, {})
})

test('diagnostics write one line per recorded outcome, with the §10.1 prefix', async () => {
  const claims = claimsDouble(command => (
    command.taskId === 'T-bad'
      ? refusedClaim('TASK_CONFLICT', 'first line\nsecond line')
      : acceptedClaim()
  ))
  const graph = graphForEveryTask()
  const routing = controller.createAdmissionRouting({
    claims: () => claims,
    graph,
    admitting: () => true,
    clock: new adapterTesting.FakeClock(NOW),
    diagnostics: true,
  })

  const lines = []
  const original = process.stderr.write
  process.stderr.write = chunk => {
    lines.push(String(chunk))
    return true
  }
  try {
    await routing.admit.admit(admissionFixture(), planFixture())
    await routing.admit.admit(admissionFixture({ taskId: 'T-bad' }), planFixture())
    await routing.admit.admit(admissionFixture({ taskId: 'T-2' }), planFixture())
  } finally {
    process.stderr.write = original
  }

  assert.equal(lines.length, 3, 'one line per recorded outcome, never one per tick')
  for (const line of lines) {
    assert.match(line, /^dsh-mywork: admission routing /, 'the §10.1 prefix, and nothing before it')
    assert.equal(line.indexOf('\n'), line.length - 1, 'exactly one line, even for a multi-line message')
    for (const family of [
      'controller mounted ',
      'reconciled ',
      'controller stopped ',
      'scheduler armed ',
      'scheduler not armed ',
      'scheduler disarmed ',
    ]) {
      assert.equal(
        line.includes(`dsh-mywork: ${family}`),
        false,
        'no diagnostic line may collide with a family scripts/smoke.mjs pins',
      )
    }
  }
  assert.match(lines[0], /^dsh-mywork: admission routing routed /)
  assert.match(lines[0], new RegExp(`operation=${OPERATION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(lines[1], /^dsh-mywork: admission routing refused /)
  assert.match(lines[1], /code=TASK_CONFLICT/)
  assert.match(lines[1], /reason=first line\\nsecond line/)
  assert.match(lines[2], /task=T-2/)
})

test('diagnostics stay silent unless they are asked for', async () => {
  const routing = buildRouter()
  const lines = []
  const original = process.stderr.write
  process.stderr.write = chunk => {
    lines.push(String(chunk))
    return true
  }
  try {
    await routing.admit.admit(admissionFixture(), planFixture())
  } finally {
    process.stderr.write = original
  }

  assert.deepEqual(lines, [], 'the routing says nothing on the shared channel by default')
})

test('a composition that cannot work is refused at construction, not at the first decision (§12)', () => {
  const clock = new adapterTesting.FakeClock(NOW)
  const base = { claims: () => undefined, graph: graphDouble(), admitting: () => true, clock }

  for (const leaseMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => controller.createAdmissionRouting({ ...base, leaseMs }),
      error => error instanceof TypeError && /lease/.test(error.message),
      `leaseMs ${String(leaseMs)} must be refused`,
    )
  }
  assert.equal(
    controller.createAdmissionRouting({ ...base, leaseMs: 1 }).stats().capacity,
    64,
    'one millisecond is a lease, however short',
  )

  assert.throws(() => controller.createAdmissionRouting({ ...base, graph: {} }), TypeError, 'a graph without get()')
  assert.throws(() => controller.createAdmissionRouting({ ...base, graph: null }), TypeError, 'a null graph')
  assert.throws(() => controller.createAdmissionRouting({ ...base, admitting: true }), TypeError, 'admitting that is not a function')
  assert.throws(() => controller.createAdmissionRouting({ ...base, claims: {} }), TypeError, 'a claims resolver that is not a function')
  assert.throws(() => controller.createAdmissionRouting({ ...base, clock: { sleep: async () => {} } }), TypeError, 'a clock without now()')
  assert.throws(() => controller.createAdmissionRouting({ ...base, clock: null }), TypeError, 'a null clock')
  assert.throws(() => controller.createAdmissionRouting({ ...base, epoch: 3 }), TypeError, 'an epoch that is not a resolver')
  assert.throws(() => controller.createAdmissionRouting({}), TypeError, 'no dependencies at all')
  assert.throws(() => controller.createAdmissionRouting(null), TypeError, 'a null dependency object')
})

// ---------------------------------------------------------------------------
// Full T09: the routing is where the composed §9 claim is issued, so it is where
// the task's readable work type must reach the ClaimCommand (ADR028; plan 28 §B2;
// slice-B review finding F2). Without this the composed claim would mint an
// attempt with no plan (absent ⇒ `code`) and every non-Git worker admission would
// mismatch the row it came from.
// ---------------------------------------------------------------------------

test('T09: the §9 ClaimCommand carries the task’s readable work type', async () => {
  const claims = claimsDouble()
  const routing = controller.createAdmissionRouting({
    claims: () => claims,
    graph: graphDouble(taskAnswer({ workType: 'research' })),
    admitting: () => true,
    clock: new adapterTesting.FakeClock(NOW),
  })

  await routing.admit.admit(admissionFixture(), planFixture())

  assert.equal(routing.entries().at(-1).outcome, 'routed', 'the decision was routed to the §9 claim')
  assert.equal(claims.commands.length, 1, 'the saga was asked exactly once')
  const command = claims.commands[0]
  assert.equal(command.taskId, TASK)
  assert.equal(command.workType, 'research', 'the plan is decided from the task the routing already read')
  // The rest of the command is unchanged: the plan is an addition, not a rewrite.
  assert.equal(command.workspaceId, WORKSPACE)
  assert.equal(command.claimant, AGENT)
  assert.equal(command.expectedRevision, REVISION)
})

test('T09: an explicit code type travels, an absent type stays absent, and an unreadable marker is not passed', async () => {
  // An explicit `code` is a readable value and travels as itself (absent and `code`
  // resolve to the same plan, but the durable row records what was decided).
  const codeClaims = claimsDouble()
  const code = controller.createAdmissionRouting({
    claims: () => codeClaims,
    graph: graphDouble(taskAnswer({ workType: 'code' })),
    admitting: () => true,
    clock: new adapterTesting.FakeClock(NOW),
  })
  await code.admit.admit(admissionFixture(), planFixture())
  assert.equal(codeClaims.commands[0].workType, 'code')

  // No work type at all: nothing is invented — absent means `code` downstream, and
  // the command states the absence by omitting the field.
  const absentClaims = claimsDouble()
  const absent = controller.createAdmissionRouting({
    claims: () => absentClaims,
    graph: graphDouble(taskAnswer()),
    admitting: () => true,
    clock: new adapterTesting.FakeClock(NOW),
  })
  await absent.admit.admit(admissionFixture(), planFixture())
  assert.equal('workType' in absentClaims.commands[0], false, 'absent stays absent: no plan is invented from the default')

  // An unreadable card carries the projection's per-card marker and **no** work type.
  // The composed sink's precheck refuses that decision before the routing runs, so
  // the routing deliberately passes nothing rather than guessing a plan for it.
  const marker = 'metadata "mw.work_type" = "qa" is not one of the six ADR028 work types'
  const unreadableClaims = claimsDouble()
  const unreadable = controller.createAdmissionRouting({
    claims: () => unreadableClaims,
    graph: graphDouble(taskAnswer({ workTypeProblem: marker })),
    admitting: () => true,
    clock: new adapterTesting.FakeClock(NOW),
  })
  await unreadable.admit.admit(admissionFixture(), planFixture())
  assert.equal('workType' in unreadableClaims.commands[0], false, 'the routing never guesses a plan for an unreadable card')
})
