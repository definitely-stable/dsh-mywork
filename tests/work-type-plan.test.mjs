/**
 * Work-type plans and the publish/receipt vocabulary: full T09's contract and
 * pure-core half (ADR028; plan 28 §A), including the A-review fixes.
 *
 * The accepted T09 milestone declared six work types but executed only `code`.
 * Full T09 makes all six runnable by deciding a **plan** for the task's work
 * type before the claim (`WorkTypePlan`), publishing evidence and receipts
 * instead of landing a Git commit for the five non-Git types. This suite pins
 * the half of that change that is data and pure functions:
 *
 * - **A1 plans.** `WORK_TYPE_PLANS` is a literal transcription of the four
 *   ADR028 columns as the contract resolves them — one frozen row per type
 *   derived from `FINISH_CRITERIA` — plus the declared execution plans
 *   (`isolated-session` and `no-worktree` for `non-git-ops`), a total
 *   `resolveWorkTypePlan` (absent ⇒ `code`), and the `WorkAcceptancePort`
 *   contract a composition supplies.
 * - **A2 publish vocabulary (carrier rule).** The closed four
 *   `PublishEvidenceKind`s, the four content-bearing frozen payload schemas, the
 *   **carrier rule** (`command.body` = UTF-8 JSON serialization of the typed
 *   payload = the stored artifact bytes; the payload carries no `contentHash` —
 *   the hash is output identity), the serializer and body-bound helper, the
 *   command/`PublishedEvidence`/`ArtifactPublication`/deliverable envelopes, the
 *   closed deliverable/publication kind sets, and the `ArtifactPublishPort` the
 *   non-Git integrators read their publication through.
 * - **A3 gates.** `HUMAN_GATES` gains `work-acceptance` by append only: the five
 *   §28 gates keep their meaning and their position.
 * - **A5 resolvers.** All six work types are runnable; no readable plan is
 *   refused while a malformed value is refused as unreadable; a durable/observed
 *   plan mismatch (with SQLite `NULL` treated as absent) is a typed
 *   `CAPABILITY_UNSUPPORTED`; a decision state maps onto
 *   `FinishAcceptanceState`; and `deliverableKindFor` is the single mapping from
 *   a work type to the closed deliverable kind it publishes.
 *
 * A4 (`AttemptRecord.workType`/`ClaimCommand.workType`) is a type-only change:
 * the build and the typecheck are its test, and the durable write/read is slice
 * B's suite. Nothing here mounts the controller or touches a store — every
 * assertion fails if the shipped built contract bundle drifts.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { contracts, core } from './lib/fixtures.mjs'

/** A lowercase hex SHA-256, the shape of an artifact/publication output identity. */
const HASH = 'a'.repeat(64)

/** The server-established actor every payload and publication carries. */
const OWNER = Object.freeze({ kind: 'owner', id: 'owner-1' })

// ---------------------------------------------------------------------------
// A1. The work-type plan vocabulary and the ADR028 plan table
// ---------------------------------------------------------------------------

test('WORK_TYPE_EXECUTIONS closes the execution vocabulary at the plans this deployment runs', () => {
  assert.deepEqual([...contracts.WORK_TYPE_EXECUTIONS], ['isolated-session', 'no-worktree'])
  assert.ok(Object.isFrozen(contracts.WORK_TYPE_EXECUTIONS), 'the execution vocabulary is closed')

  assert.equal(contracts.isWorkTypeExecution('isolated-session'), true)
  assert.equal(contracts.isWorkTypeExecution('no-worktree'), true)
  // No hidden execution plan exists outside the closed vocabulary: not a session-only
  // variant, not an operator/no-run plan, not a spelling of either plan.
  for (const value of ['session-only', 'operator', 'no-run', 'isolated', 'ISOLATED-SESSION', 'NO-WORKTREE', '', null, undefined, 0, {}]) {
    assert.equal(contracts.isWorkTypeExecution(value), false, `${String(value)} must not be an execution plan`)
  }
})

test('WORK_TYPE_PLANS is the ADR028 table as one frozen plan per work type', () => {
  assert.deepEqual(Object.keys(contracts.WORK_TYPE_PLANS), [...contracts.WORK_TYPES], 'one row per type, ADR order')
  assert.ok(Object.isFrozen(contracts.WORK_TYPE_PLANS))

  const EXPECTED = {
    code: {
      workType: 'code',
      execution: 'isolated-session',
      integration: 'git-merge',
      acceptance: 'on-integration',
      requiredEvidence: ['diff', 'test-report'],
    },
    research: {
      workType: 'research',
      execution: 'isolated-session',
      integration: 'artifact-publish',
      acceptance: 'always',
      requiredEvidence: ['worker-report', 'review-verdict'],
    },
    analysis: {
      workType: 'analysis',
      execution: 'isolated-session',
      integration: 'artifact-publish',
      acceptance: 'always',
      requiredEvidence: ['worker-report', 'review-verdict'],
    },
    document: {
      workType: 'document',
      execution: 'isolated-session',
      integration: 'artifact-publish',
      acceptance: 'always',
      requiredEvidence: ['worker-report', 'design-doc'],
    },
    manual: {
      workType: 'manual',
      execution: 'isolated-session',
      integration: 'manual-receipt',
      acceptance: 'always',
      requiredEvidence: ['manual-receipt'],
    },
    'non-git-ops': {
      workType: 'non-git-ops',
      execution: 'no-worktree',
      integration: 'none',
      acceptance: 'always',
      requiredEvidence: ['worker-report'],
    },
  }

  for (const [workType, expected] of Object.entries(EXPECTED)) {
    const plan = contracts.WORK_TYPE_PLANS[workType]
    assert.deepEqual(
      { ...plan, requiredEvidence: [...plan.requiredEvidence] },
      expected,
      `${workType} plan`,
    )
    assert.ok(Object.isFrozen(plan), `${workType} plan is frozen`)
    assert.ok(Object.isFrozen(plan.requiredEvidence), `${workType} evidence list is frozen`)
    // The row's shape is closed: no field can appear without a declared name.
    assert.deepEqual(Object.keys(plan), [...contracts.WORK_TYPE_PLAN_FIELDS], `${workType} plan fields`)
  }

  // Each plan is derived from the criteria table rather than restating it, so a
  // future criteria edit cannot leave two conflicting statements of one truth.
  for (const workType of contracts.WORK_TYPES) {
    const plan = contracts.WORK_TYPE_PLANS[workType]
    const criteria = contracts.FINISH_CRITERIA[workType]
    assert.equal(plan.workType, workType, `${workType}: the row names its own work type`)
    assert.equal(plan.integration, criteria.integrationStrategy, `${workType}: integration is the criteria's`)
    assert.equal(plan.acceptance, criteria.humanAcceptance, `${workType}: acceptance is the criteria's`)
    assert.deepEqual(plan.requiredEvidence, criteria.requiredEvidence, `${workType}: evidence is the criteria's`)
    // Every plan declares an execution the closed vocabulary knows, and this
    // deployment runs it — the six types are all executable by construction.
    assert.ok(contracts.WORK_TYPE_EXECUTIONS.includes(plan.execution), `${workType}: declared execution`)
    assert.ok(core.RUNNABLE_WORK_TYPE_EXECUTIONS.includes(plan.execution), `${workType}: runnable execution`)
  }
})

test('resolveWorkTypePlan is total: a declared type resolves its row, absent and unreadable resolve code', () => {
  for (const workType of contracts.WORK_TYPES) {
    assert.equal(contracts.resolveWorkTypePlan(workType), contracts.WORK_TYPE_PLANS[workType], `${workType} resolves its row`)
  }
  assert.equal(contracts.resolveWorkTypePlan(undefined), contracts.WORK_TYPE_PLANS.code, 'absent means code')
  // Total, and the same back-compatibility rule `resolveFinishCriteria` states:
  // an unreadable value never throws and never invents a plan.
  for (const value of ['nonsense', '', null, 42, {}, []]) {
    const plan = contracts.resolveWorkTypePlan(value)
    assert.equal(plan, contracts.WORK_TYPE_PLANS.code, `${JSON.stringify(value)} resolves the code plan`)
  }
})

test('the accepted finish-criteria contract is intact beside the plans', () => {
  assert.deepEqual(Object.keys(contracts.FINISH_CRITERIA), [...contracts.WORK_TYPES])
  assert.equal(contracts.resolveFinishCriteria(undefined), contracts.FINISH_CRITERIA.code)
  for (const workType of contracts.WORK_TYPES) {
    assert.equal(contracts.resolveFinishCriteria(workType), contracts.FINISH_CRITERIA[workType])
  }
  assert.deepEqual([...contracts.FINISH_ACCEPTANCE_STATES], ['none', 'pending', 'answered', 'expired'])
  assert.ok(Object.isFrozen(contracts.FINISH_ACCEPTANCE_STATES))
  // `FinishCriteriaFacts` keeps its closed field list; `verified` is additive.
  assert.deepEqual([...contracts.FINISH_CRITERIA_FACTS_FIELDS], ['present', 'acceptance', 'verified'])
})

test('WorkAcceptanceState carries the decision id and one closed acceptance state', () => {
  assert.deepEqual([...contracts.WORK_ACCEPTANCE_STATE_FIELDS], ['decisionId', 'state'])
  assert.ok(Object.isFrozen(contracts.WORK_ACCEPTANCE_STATE_FIELDS))

  // The full shape C2 must honour: a projected decision id plus one of the four
  // acceptance states. A record with both keys names exactly the declared fields.
  const answered = { decisionId: 'd-1', state: 'answered' }
  assert.deepEqual([...Object.keys(answered)].sort(), [...contracts.WORK_ACCEPTANCE_STATE_FIELDS].sort())
  assert.ok(contracts.FINISH_ACCEPTANCE_STATES.includes(answered.state))
  // `decisionId` is optional: the honest "none" has no decision to name.
  const none = { state: 'none' }
  assert.deepEqual(Object.keys(none), ['state'])
  for (const key of Object.keys(none)) assert.ok(contracts.WORK_ACCEPTANCE_STATE_FIELDS.includes(key))
  // The acceptance vocabulary is closed: no fifth state and no invented
  // rejection state on top of `cancelled`.
  assert.equal(contracts.FINISH_ACCEPTANCE_STATES.includes('approved'), false)
  assert.equal(contracts.FINISH_ACCEPTANCE_STATES.includes('rejected'), false)
})

// ---------------------------------------------------------------------------
// A2. The publish/receipt vocabulary and its carrier rule
// ---------------------------------------------------------------------------

test('PUBLISH_EVIDENCE_KINDS is exactly the four artifact kinds a publish may carry, closed', () => {
  assert.deepEqual(
    [...contracts.PUBLISH_EVIDENCE_KINDS],
    ['design-doc', 'manual-receipt', 'command-receipt', 'web-citation'],
  )
  assert.ok(Object.isFrozen(contracts.PUBLISH_EVIDENCE_KINDS))
  assert.equal(new Set(contracts.PUBLISH_EVIDENCE_KINDS).size, 4)

  for (const kind of contracts.PUBLISH_EVIDENCE_KINDS) {
    assert.equal(contracts.isPublishEvidenceKind(kind), true, `${kind} is a publish kind`)
    // Every publish kind is an existing ArtifactKind; publishing adds no kind.
    assert.ok(contracts.ARTIFACT_KINDS.includes(kind), `${kind} is a declared artifact kind`)
  }
  // The closure is real: other artifact kinds (including the worker's report and
  // the code path's diff) are not publishable evidence.
  for (const value of ['diff', 'worker-report', 'test-report', 'screenshot', 'design_doc', '', null, undefined, 0]) {
    assert.equal(contracts.isPublishEvidenceKind(value), false, `${String(value)} must not be publishable`)
  }
  // The accepted artifact vocabulary was not re-ordered or re-interpreted by A.
  assert.equal(contracts.ARTIFACT_KINDS.length, 17)
  assert.deepEqual(contracts.ARTIFACT_KINDS.slice(-4), ['design-doc', 'manual-receipt', 'command-receipt', 'web-citation'])
})

test('DELIVERABLE_KINDS and PUBLICATION_KINDS are closed and relate to the publish kinds', () => {
  assert.deepEqual(
    [...contracts.DELIVERABLE_KINDS],
    ['diff', 'worker-report', 'design-doc', 'manual-receipt'],
    'exactly the non-undefined deliverableKindFor outputs',
  )
  assert.ok(Object.isFrozen(contracts.DELIVERABLE_KINDS))
  assert.equal(contracts.isDeliverableKind('worker-report'), true)
  for (const value of ['command-receipt', 'web-citation', 'commit', 'none', '', null, undefined, 42]) {
    assert.equal(contracts.isDeliverableKind(value), false, `${String(value)} must not be a deliverable kind`)
  }

  assert.deepEqual(
    [...contracts.PUBLICATION_KINDS],
    ['design-doc', 'manual-receipt', 'command-receipt', 'web-citation', 'worker-report'],
    'the four evidence kinds plus the research/analysis deliverable, in ledger order',
  )
  assert.ok(Object.isFrozen(contracts.PUBLICATION_KINDS))
  assert.equal(contracts.isPublicationKind('worker-report'), true)
  for (const value of ['diff', 'commit', 'test-report', 'none', '', null, undefined, 42]) {
    assert.equal(contracts.isPublicationKind(value), false, `${String(value)} must not be a publication kind`)
  }
  // The relation the ledger and the command must agree on: every publishable
  // evidence kind is a publication kind, and every one is a declared artifact kind.
  for (const kind of contracts.PUBLISH_EVIDENCE_KINDS) {
    assert.ok(contracts.PUBLICATION_KINDS.includes(kind), `${kind} may be recorded as a publication`)
  }
  for (const kind of contracts.PUBLICATION_KINDS) {
    assert.ok(contracts.ARTIFACT_KINDS.includes(kind), `${kind} is a declared artifact kind`)
  }
  // The core mapping and the contract's closed deliverable set are one truth.
  const mapped = contracts.WORK_TYPES.map(workType => core.deliverableKindFor(workType)).filter(kind => kind !== undefined)
  assert.ok(mapped.length > 0, 'the core mapping is not empty')
  for (const kind of mapped) {
    assert.ok(contracts.DELIVERABLE_KINDS.includes(kind), `${kind} (mapped by core) is a declared deliverable kind`)
  }
})

test('a deliverable request needs both memberships; the publication recorder checks the narrower one', () => {
  // N5: two memberships at two seams. The contract closes a deliverable request
  // to DELIVERABLE_KINDS (the deliverableKindFor codomain); the implementation
  // that records a publication additionally requires PUBLICATION_KINDS, which
  // is exactly what the ledger's frozen kind CHECK lists.
  for (const kind of contracts.DELIVERABLE_KINDS) {
    assert.equal(contracts.isDeliverableKind(kind), true, `${kind} is a deliverable kind`)
  }
  const publishable = contracts.DELIVERABLE_KINDS.filter(kind => contracts.PUBLICATION_KINDS.includes(kind))
  assert.deepEqual(
    [...publishable],
    ['worker-report', 'design-doc', 'manual-receipt'],
    'the intersection is the set a publication recorder may publish',
  )
  // `diff` is the one deliverable kind the recorder refuses: `code` completes
  // through Git, so a diff publication would be a second completion path.
  assert.equal(contracts.isDeliverableKind('diff'), true)
  assert.equal(contracts.PUBLICATION_KINDS.includes('diff'), false)
  assert.equal(contracts.isPublicationKind('diff'), false)
  // Every publication-kind member is also a declared artifact kind.
  for (const kind of contracts.PUBLICATION_KINDS) {
    assert.ok(contracts.ARTIFACT_KINDS.includes(kind), `${kind} is a declared artifact kind`)
  }
})

test('each publish kind has its own frozen schema id and a content-bearing closed payload', () => {
  const SCHEMAS = {
    'design-doc': contracts.DESIGN_DOC_SCHEMA,
    'manual-receipt': contracts.MANUAL_RECEIPT_SCHEMA,
    'command-receipt': contracts.COMMAND_RECEIPT_SCHEMA,
    'web-citation': contracts.WEB_CITATION_SCHEMA,
  }
  for (const [kind, schema] of Object.entries(SCHEMAS)) {
    assert.equal(typeof schema, 'string')
    assert.match(schema, /^mywork\.publish\.[a-z-]+\/v1$/, `${kind} schema id is versioned`)
    assert.equal(contracts.PUBLISH_EVIDENCE_SCHEMAS[kind], schema, `${kind} schema is reachable by kind`)
  }
  assert.equal(new Set(Object.values(SCHEMAS)).size, 4, 'no two kinds share a schema id')
  assert.deepEqual(Object.keys(contracts.PUBLISH_EVIDENCE_SCHEMAS), [...contracts.PUBLISH_EVIDENCE_KINDS])

  // The payload is where the deliverable travels. The acceptance criteria of the
  // A-review fix (F1): each kind carries real content fields, not an envelope.
  const EXPECTED_FIELDS = {
    'design-doc': ['schema', 'taskId', 'attemptId', 'operationId', 'actor', 'title', 'body', 'at'],
    'manual-receipt': ['schema', 'taskId', 'attemptId', 'operationId', 'actor', 'checklist', 'note', 'at'],
    'command-receipt': ['schema', 'taskId', 'attemptId', 'operationId', 'actor', 'command', 'result', 'at'],
    'web-citation': ['schema', 'taskId', 'attemptId', 'operationId', 'actor', 'url', 'content', 'at'],
  }
  for (const [kind, expected] of Object.entries(EXPECTED_FIELDS)) {
    assert.deepEqual([...contracts.PUBLISH_EVIDENCE_PAYLOAD_FIELDS[kind]], expected, `${kind} payload fields are closed`)
    assert.ok(Object.isFrozen(contracts.PUBLISH_EVIDENCE_PAYLOAD_FIELDS[kind]), `${kind} field list is frozen`)
    // F1 removed the self-reference: no input payload carries its own hash.
    assert.equal(expected.includes('contentHash'), false, `${kind} must not take a contentHash input`)
  }
  assert.deepEqual([...contracts.DESIGN_DOC_FIELDS], EXPECTED_FIELDS['design-doc'])
  assert.deepEqual([...contracts.MANUAL_RECEIPT_FIELDS], EXPECTED_FIELDS['manual-receipt'])
  assert.deepEqual([...contracts.COMMAND_RECEIPT_FIELDS], EXPECTED_FIELDS['command-receipt'])
  assert.deepEqual([...contracts.WEB_CITATION_FIELDS], EXPECTED_FIELDS['web-citation'])
  assert.deepEqual(
    [...contracts.PUBLISH_EVIDENCE_TRACE_FIELDS],
    ['schema', 'taskId', 'attemptId', 'operationId', 'actor', 'at'],
    'the shared envelope is the trace, not the content',
  )
})

test('an artifact/publication hash is output identity, and the body bound is exported', () => {
  assert.equal(contracts.PUBLISH_CONTENT_HASH_LENGTH, 64)
  assert.ok(contracts.PUBLISH_CONTENT_HASH_PATTERN instanceof RegExp)
  assert.equal(contracts.PUBLISH_CONTENT_HASH_PATTERN.global, false, 'the pattern is safe to reuse for every check')
  for (const hash of [HASH, '0'.repeat(64), 'f'.repeat(64), '0123456789abcdef'.repeat(4)]) {
    assert.equal(contracts.isPublishContentHash(hash), true, `${hash} is an output-identity hash`)
    assert.equal(contracts.PUBLISH_CONTENT_HASH_PATTERN.test(hash), true)
  }
  for (const value of [
    HASH.toUpperCase(),
    'a'.repeat(63),
    'a'.repeat(65),
    `0x${'a'.repeat(62)}`,
    'g'.repeat(64),
    '',
    null,
    undefined,
    42,
    {},
  ]) {
    assert.equal(contracts.isPublishContentHash(value), false, `${String(value)} must not be an output hash`)
  }

  // The body bound is a contract-exported number the publisher (slice C)
  // enforces; the helper makes the "never empty, never oversized" rule checkable.
  // It is the board evidence-body read bound (256 KiB, T10) as well; the
  // composition test below proves the per-field caps fit inside it.
  assert.equal(contracts.PUBLISH_EVIDENCE_BODY_MAX_BYTES, 256 * 1024)
  assert.ok(Number.isSafeInteger(contracts.PUBLISH_EVIDENCE_BODY_MAX_BYTES))
  const body = new Uint8Array([1, 2, 3])
  assert.equal(contracts.isWithinPublishBodyBound(body), true)
  assert.equal(contracts.isWithinPublishBodyBound(new Uint8Array(0)), false, 'an empty body is not a document')
  assert.equal(contracts.isWithinPublishBodyBound(new Uint8Array(contracts.PUBLISH_EVIDENCE_BODY_MAX_BYTES)), true)
  assert.equal(contracts.isWithinPublishBodyBound(new Uint8Array(contracts.PUBLISH_EVIDENCE_BODY_MAX_BYTES + 1)), false)
  for (const value of [null, undefined, '', 'body', [1, 2], 42, {}]) {
    assert.equal(contracts.isWithinPublishBodyBound(value), false, `${String(value)} is not a body`)
  }
})

test('the payload bounds are exported positive integers', () => {
  const BOUNDS = {
    PUBLISH_EVIDENCE_BODY_MAX_BYTES: 256 * 1024,
    PUBLISH_ID_MAX_LENGTH: 256,
    PUBLISH_ACTOR_ID_MAX_LENGTH: 256,
    PUBLISH_MAX_CHECKLIST_ITEMS: 32,
    PUBLISH_MAX_LIST_ITEM_LENGTH: 1_000,
    PUBLISH_MAX_COMMAND_LENGTH: 2_000,
    PUBLISH_MAX_RESULT_LENGTH: 16_000,
    PUBLISH_MAX_DOCUMENT_TITLE_LENGTH: 200,
    PUBLISH_MAX_DOCUMENT_LENGTH: 32_000,
    PUBLISH_MAX_NOTE_LENGTH: 2_000,
    PUBLISH_MAX_URL_LENGTH: 2_000,
    PUBLISH_MAX_CITATION_CONTENT_LENGTH: 16_000,
  }
  for (const [name, expected] of Object.entries(BOUNDS)) {
    const value = contracts[name]
    assert.equal(value, expected, `${name} is the declared bound`)
    assert.ok(Number.isSafeInteger(value) && value > 0, `${name} is a positive integer`)
  }
})

// ---------------------------------------------------------------------------
// The carrier rule: serialize the payload, validate it, hash the exact bytes
// ---------------------------------------------------------------------------

/** A valid payload of one kind, with the content fields its kind requires. */
function validPayload(kind, overrides = {}) {
  const content = {
    'design-doc': { title: 'Design of the migration', body: '# Design\n\nShip the additive migration.' },
    'manual-receipt': { checklist: ['checked the migration', 'checked the rollback'], note: 'attested by the operator' },
    'command-receipt': { command: 'node --version', result: 'v24.22.1' },
    'web-citation': { url: 'https://example.test/source', content: 'quoted passage the claim rests on' },
  }[kind]
  return {
    schema: contracts.PUBLISH_EVIDENCE_SCHEMAS[kind],
    taskId: 'T-1',
    operationId: 'op-1',
    actor: OWNER,
    ...content,
    at: 1_000,
    ...overrides,
  }
}

/** Problem codes a payload answers with, for one kind. */
function codesOf(kind, payload) {
  return contracts.publishEvidencePayloadProblems(kind, payload).map(problem => problem.code)
}

test('the byte bound composes with the per-field character caps (worst-case multibyte fits)', () => {
  // N1: the two layering numbers must compose. A schema-valid payload at its
  // character caps, encoded as worst-case multibyte UTF-8, has to fit the byte
  // bound the publisher enforces — otherwise a valid document could never be
  // published. The bound is also the board's evidence-body read bound (T10), so
  // a published document the board cannot serve would be an incoherent layer.
  assert.equal(
    contracts.PUBLISH_EVIDENCE_BODY_MAX_BYTES,
    256 * 1024,
    'the application-command body bound equals the board evidence-body read bound (256 KiB)',
  )
  // '漢' is one UTF-16 code unit and three UTF-8 bytes: the worst per-code-unit
  // cost for a non-escaped character (JSON escaping is bounded by the same
  // character caps and is proven below).
  const CJK = '漢'
  const atCaps = {
    'design-doc': validPayload('design-doc', {
      title: CJK.repeat(contracts.PUBLISH_MAX_DOCUMENT_TITLE_LENGTH),
      body: CJK.repeat(contracts.PUBLISH_MAX_DOCUMENT_LENGTH),
    }),
    'manual-receipt': validPayload('manual-receipt', {
      checklist: Array.from(
        { length: contracts.PUBLISH_MAX_CHECKLIST_ITEMS },
        () => CJK.repeat(contracts.PUBLISH_MAX_LIST_ITEM_LENGTH),
      ),
      note: CJK.repeat(contracts.PUBLISH_MAX_NOTE_LENGTH),
    }),
    'command-receipt': validPayload('command-receipt', {
      command: CJK.repeat(contracts.PUBLISH_MAX_COMMAND_LENGTH),
      result: CJK.repeat(contracts.PUBLISH_MAX_RESULT_LENGTH),
    }),
    'web-citation': validPayload('web-citation', {
      url: 'https://example.test/' + CJK.repeat(contracts.PUBLISH_MAX_URL_LENGTH - 'https://example.test/'.length),
      content: CJK.repeat(contracts.PUBLISH_MAX_CITATION_CONTENT_LENGTH),
    }),
  }
  const MIN_CONTENT_BYTES = {
    'design-doc': contracts.PUBLISH_MAX_DOCUMENT_LENGTH * 3,
    'manual-receipt': (contracts.PUBLISH_MAX_CHECKLIST_ITEMS * contracts.PUBLISH_MAX_LIST_ITEM_LENGTH
      + contracts.PUBLISH_MAX_NOTE_LENGTH) * 3,
    'command-receipt': contracts.PUBLISH_MAX_RESULT_LENGTH * 3,
    'web-citation': contracts.PUBLISH_MAX_CITATION_CONTENT_LENGTH * 3,
  }
  for (const kind of contracts.PUBLISH_EVIDENCE_KINDS) {
    const payload = atCaps[kind]
    assert.deepEqual(
      contracts.publishEvidencePayloadProblems(kind, payload),
      [],
      `${kind}: a payload at its character caps is schema-valid`,
    )
    const body = contracts.serializePublishEvidenceBody(payload)
    assert.ok(body.byteLength >= MIN_CONTENT_BYTES[kind], `${kind}: the composition case really is at the caps`)
    assert.equal(contracts.isWithinPublishBodyBound(body), true, `${kind}: the worst-case multibyte body fits the byte bound`)
  }
  // The worst single case is the document body; show the margin explicitly
  // rather than only the boolean the helper answers.
  const worst = contracts.serializePublishEvidenceBody(atCaps['design-doc'])
  assert.ok(worst.byteLength >= 3 * contracts.PUBLISH_MAX_DOCUMENT_LENGTH, 'three bytes per CJK code unit')
  assert.ok(worst.byteLength < contracts.PUBLISH_EVIDENCE_BODY_MAX_BYTES, 'and it stays under the 256 KiB envelope')
  // JSON escaping is the other worst case and is bounded by the same caps: a
  // 32 000-unit control-character document serializes to at most six bytes per
  // unit, still under the envelope.
  const escaped = contracts.serializePublishEvidenceBody(validPayload('design-doc', {
    title: '\u0001'.repeat(contracts.PUBLISH_MAX_DOCUMENT_TITLE_LENGTH),
    body: '\u0001'.repeat(contracts.PUBLISH_MAX_DOCUMENT_LENGTH),
  }))
  assert.ok(escaped.byteLength >= 6 * contracts.PUBLISH_MAX_DOCUMENT_LENGTH, 'the escaping worst case is six bytes per unit')
  assert.equal(contracts.isWithinPublishBodyBound(escaped), true, 'the escaping worst case also fits')
  // Refusal boundary: exactly the bound is a legal body, one byte over is not.
  assert.equal(contracts.isWithinPublishBodyBound(new Uint8Array(contracts.PUBLISH_EVIDENCE_BODY_MAX_BYTES)), true)
  assert.equal(contracts.isWithinPublishBodyBound(new Uint8Array(contracts.PUBLISH_EVIDENCE_BODY_MAX_BYTES + 1)), false)
})

test('the carrier rule: the serialized payload is the artifact body and its hash is the output identity', () => {
  for (const kind of contracts.PUBLISH_EVIDENCE_KINDS) {
    const payload = validPayload(kind)
    const body = contracts.serializePublishEvidenceBody(payload)

    // The bytes are the JSON document of the typed payload (the encoder is
    // canonical — object keys sorted; pinned by the next test).
    assert.ok(body instanceof Uint8Array, `${kind}: body is bytes`)
    assert.deepEqual(JSON.parse(new TextDecoder().decode(body)), payload, `${kind}: the body parses to the payload document`)
    // The publisher validates the parsed payload and hashes the exact bytes it
    // stores; the hash is output identity, never an input field.
    assert.deepEqual(contracts.publishEvidencePayloadProblems(kind, JSON.parse(new TextDecoder().decode(body))), [], `${kind}: valid`)
    assert.equal(contracts.isWithinPublishBodyBound(body), true, `${kind}: body is within the bound`)
    const hash = createHash('sha256').update(body).digest('hex')
    assert.equal(contracts.isPublishContentHash(hash), true, `${kind}: the computed hash fits the output shape`)
    // The output carrier is the contract's declared closed `PublishedEvidence`
    // shape, and the artifact reference is the declared closed ref (the hash is
    // output identity; the payload itself has no hash field).
    assert.deepEqual([...contracts.PUBLISHED_EVIDENCE_FIELDS], ['artifact', 'publication'])
    assert.deepEqual([...contracts.ARTIFACT_REF_FIELDS], ['artifactId', 'hash'])
  }
  // The optional `attemptId` is simply absent from the serialized document when
  // the evidence is task-level; JSON drops it instead of writing null.
  const body = contracts.serializePublishEvidenceBody(validPayload('design-doc'))
  assert.equal(new TextDecoder().decode(body).includes('attemptId'), false)
})

test('the serializer is canonical: key order does not change the bytes', () => {
  // N4: same payload, keys inserted in a different order (including the actor's
  // keys). The canonical encoder sorts object keys recursively, so the bytes —
  // and therefore the artifact hash — are reproducible from the typed payload.
  const first = validPayload('manual-receipt', { attemptId: 'A-1' })
  const second = {
    at: first.at,
    note: first.note,
    actor: { id: first.actor.id, kind: first.actor.kind },
    operationId: first.operationId,
    attemptId: first.attemptId,
    taskId: first.taskId,
    schema: first.schema,
    checklist: [...first.checklist],
  }
  const a = contracts.serializePublishEvidenceBody(first)
  const b = contracts.serializePublishEvidenceBody(second)
  assert.deepEqual(a, b, 'two key orders of one payload serialize to identical bytes')
  assert.equal(contracts.isWithinPublishBodyBound(a), true)
  // The canonical bytes still parse to the same document and validate.
  assert.deepEqual(JSON.parse(new TextDecoder().decode(a)), JSON.parse(new TextDecoder().decode(b)))
  assert.deepEqual(
    contracts.publishEvidencePayloadProblems('manual-receipt', JSON.parse(new TextDecoder().decode(b))),
    [],
  )
  // Array order is content (a checklist's order is part of the receipt), so it is
  // deliberately preserved rather than sorted.
  const reversed = { ...first, checklist: [...first.checklist].reverse() }
  assert.notEqual(new TextDecoder().decode(contracts.serializePublishEvidenceBody(reversed)), new TextDecoder().decode(a))
})

test('publishEvidencePayloadProblems accepts the four kinds and names every closed-field violation', () => {
  for (const kind of contracts.PUBLISH_EVIDENCE_KINDS) {
    assert.deepEqual(contracts.publishEvidencePayloadProblems(kind, validPayload(kind)), [], `${kind}: a valid payload is accepted`)
  }

  for (const payload of [null, undefined, 'payload', 42, [], true]) {
    assert.deepEqual(codesOf('design-doc', payload), ['not-an-object'], `${JSON.stringify(payload)} is not a payload`)
  }

  // Every required content field of every kind is required: dropping it is a
  // missing-field, never an accepted envelope.
  const REQUIRED_CONTENT = {
    'design-doc': ['title', 'body'],
    'manual-receipt': ['checklist'],
    'command-receipt': ['command', 'result'],
    'web-citation': ['url', 'content'],
  }
  for (const kind of contracts.PUBLISH_EVIDENCE_KINDS) {
    for (const field of REQUIRED_CONTENT[kind]) {
      const payload = validPayload(kind)
      delete payload[field]
      assert.ok(codesOf(kind, payload).includes('missing-field'), `${kind}: absent ${field} is refused`)
    }
    // The self-reference is refused too: a payload carrying its own hash now has
    // an unknown field, because the hash is output identity only (A-review F1).
    assert.ok(codesOf(kind, validPayload(kind, { contentHash: HASH })).includes('unknown-field'), `${kind}: no contentHash input`)
    // A field of another kind is an unknown field here: the shape is per-kind.
    const foreign = kind === 'design-doc' ? { command: 'ls' } : { title: 'not mine' }
    assert.ok(codesOf(kind, validPayload(kind, foreign)).includes('unknown-field'), `${kind}: foreign field refused`)
  }

  // The envelope is shared and checked for every kind.
  assert.ok(codesOf('design-doc', validPayload('design-doc', { schema: contracts.MANUAL_RECEIPT_SCHEMA })).includes('schema-mismatch'))
  assert.ok(codesOf('design-doc', validPayload('design-doc', { actor: { kind: 'worker', id: 'w-1' } })).includes('bad-actor'))
  assert.ok(codesOf('design-doc', validPayload('design-doc', { actor: { ...OWNER, extra: true } })).includes('bad-actor'))
  assert.ok(codesOf('design-doc', validPayload('design-doc', { taskId: 42 })).includes('wrong-type'))
  assert.ok(codesOf('design-doc', validPayload('design-doc', { taskId: '' })).includes('empty-value'))
  assert.ok(codesOf('design-doc', validPayload('design-doc', { at: -1 })).includes('wrong-type'))
  assert.ok(codesOf('design-doc', validPayload('design-doc', { attemptId: 42 })).includes('wrong-type'))
  assert.ok(codesOf('design-doc', validPayload('design-doc', { attemptId: 'A-1' })).length === 0, 'attemptId is optional but valid')

  // Each kind's content fields are validated as data: type, emptiness and bound.
  assert.ok(codesOf('design-doc', validPayload('design-doc', { title: 7 })).includes('wrong-type'))
  assert.ok(codesOf('design-doc', validPayload('design-doc', { title: '' })).includes('empty-value'))
  assert.ok(codesOf('design-doc', validPayload('design-doc', { title: 'x'.repeat(contracts.PUBLISH_MAX_DOCUMENT_TITLE_LENGTH + 1) })).includes('too-long'))
  assert.ok(codesOf('design-doc', validPayload('design-doc', { body: '' })).includes('empty-value'))
  assert.ok(codesOf('design-doc', validPayload('design-doc', { body: 'x'.repeat(contracts.PUBLISH_MAX_DOCUMENT_LENGTH + 1) })).includes('too-long'))
  assert.ok(codesOf('manual-receipt', validPayload('manual-receipt', { checklist: [] })).includes('bad-list'))
  assert.ok(codesOf('manual-receipt', validPayload('manual-receipt', { checklist: [''] })).includes('bad-list'))
  assert.ok(codesOf('manual-receipt', validPayload('manual-receipt', {
    checklist: Array.from({ length: contracts.PUBLISH_MAX_CHECKLIST_ITEMS + 1 }, (_, index) => `item ${index}`),
  })).includes('too-many-items'))
  assert.ok(codesOf('manual-receipt', validPayload('manual-receipt', { note: '' })).includes('empty-value'))
  assert.ok(codesOf('manual-receipt', validPayload('manual-receipt', { note: 'x'.repeat(contracts.PUBLISH_MAX_NOTE_LENGTH + 1) })).includes('too-long'))
  assert.ok(codesOf('manual-receipt', validPayload('manual-receipt', { note: undefined })).length === 0, 'note is optional')
  assert.ok(codesOf('command-receipt', validPayload('command-receipt', { command: '' })).includes('empty-value'))
  assert.ok(codesOf('command-receipt', validPayload('command-receipt', { command: 'x'.repeat(contracts.PUBLISH_MAX_COMMAND_LENGTH + 1) })).includes('too-long'))
  assert.ok(codesOf('command-receipt', validPayload('command-receipt', { result: 42 })).includes('wrong-type'))
  assert.ok(codesOf('command-receipt', validPayload('command-receipt', { result: '' })).length === 0, 'a command may print nothing')
  assert.ok(codesOf('command-receipt', validPayload('command-receipt', { result: 'x'.repeat(contracts.PUBLISH_MAX_RESULT_LENGTH + 1) })).includes('too-long'))
  assert.ok(codesOf('web-citation', validPayload('web-citation', { url: 'ftp://example.test/source' })).includes('bad-url'))
  assert.ok(codesOf('web-citation', validPayload('web-citation', { url: 'not a url' })).includes('bad-url'))
  assert.ok(codesOf('web-citation', validPayload('web-citation', { url: '' })).includes('empty-value'))
  assert.ok(codesOf('web-citation', validPayload('web-citation', { url: 'x'.repeat(contracts.PUBLISH_MAX_URL_LENGTH + 1) })).includes('too-long'))
  assert.ok(codesOf('web-citation', validPayload('web-citation', { content: '' })).includes('empty-value'))
  assert.ok(codesOf('web-citation', validPayload('web-citation', { content: 'x'.repeat(contracts.PUBLISH_MAX_CITATION_CONTENT_LENGTH + 1) })).includes('too-long'))

  // Every verdict names a declared field (except the whole-payload verdict) and a
  // declared problem code, and has the closed problem shape.
  const broken = {
    'design-doc': validPayload('design-doc', { extra: 'not allowed' }),
    'manual-receipt': validPayload('manual-receipt', { checklist: [] }),
    'command-receipt': validPayload('command-receipt', { command: '' }),
    'web-citation': validPayload('web-citation', { url: 'ftp://x' }),
  }
  for (const kind of contracts.PUBLISH_EVIDENCE_KINDS) {
    const problems = contracts.publishEvidencePayloadProblems(kind, broken[kind])
    assert.ok(problems.length > 0, `${kind}: the broken payload is refused`)
    for (const problem of problems) {
      if (problem.code !== 'unknown-field') {
        assert.ok(contracts.PUBLISH_EVIDENCE_PAYLOAD_FIELDS[kind].includes(problem.field), `${kind}: ${problem.field} is declared`)
      }
      assert.ok(contracts.PUBLISH_PAYLOAD_PROBLEM_CODES.includes(problem.code), `${problem.code} is a declared code`)
      assert.deepEqual(Object.keys(problem), [...contracts.PUBLISH_PAYLOAD_PROBLEM_FIELDS], 'a problem has its closed shape')
    }
  }
  assert.ok(codesOf('design-doc', broken['design-doc']).includes('unknown-field'))
  assert.ok(codesOf('manual-receipt', broken['manual-receipt']).includes('bad-list'))
  assert.ok(codesOf('command-receipt', broken['command-receipt']).includes('empty-value'))
  assert.ok(codesOf('web-citation', broken['web-citation']).includes('bad-url'))
})

test('the publish command, published evidence, publication and deliverable request keep closed shapes', () => {
  // The application command the server-handled publish takes: operation identity,
  // the evidence identity, committed kind/media/body, and an optional CAS witness.
  assert.deepEqual(
    [...contracts.PUBLISH_EVIDENCE_COMMAND_FIELDS],
    ['operationId', 'taskId', 'attemptId', 'kind', 'contentType', 'body', 'expectedTaskRevision'],
  )
  assert.ok(Object.isFrozen(contracts.PUBLISH_EVIDENCE_COMMAND_FIELDS))

  assert.deepEqual([...contracts.PUBLISHED_EVIDENCE_FIELDS], ['artifact', 'publication'])
  assert.ok(Object.isFrozen(contracts.PUBLISHED_EVIDENCE_FIELDS))

  // F3: the publication record the ledger actually writes. Closed fields, the
  // task-level row expressible (`attemptId` optional), the CAS witness and the
  // server-established publisher present.
  assert.deepEqual(
    [...contracts.PUBLICATION_FIELDS],
    ['publishId', 'operationId', 'taskId', 'attemptId', 'kind', 'artifactId', 'hash', 'version', 'taskRevision', 'actor', 'createdAt'],
  )
  assert.ok(Object.isFrozen(contracts.PUBLICATION_FIELDS))

  assert.deepEqual(
    [...contracts.DELIVERABLE_PUBLISH_REQUEST_FIELDS],
    ['operationId', 'taskId', 'attemptId', 'workspaceId', 'kind'],
  )
  assert.ok(Object.isFrozen(contracts.DELIVERABLE_PUBLISH_REQUEST_FIELDS))

  // A record of the declared shape serialises to exactly its closed field list.
  const publication = {
    publishId: 'pub-1',
    operationId: 'op-1',
    taskId: 'T-1',
    attemptId: 'A-1',
    kind: 'worker-report',
    artifactId: 'art-1',
    hash: HASH,
    version: 1,
    taskRevision: 4,
    actor: OWNER,
    createdAt: 1_000,
  }
  assert.deepEqual([...Object.keys(publication)].sort(), [...contracts.PUBLICATION_FIELDS].sort())
  assert.equal(contracts.isPublicationKind(publication.kind), true)
  assert.equal(contracts.isPublishContentHash(publication.hash), true)
  assert.equal(contracts.FINISH_ACCEPTANCE_STATES.includes('approved'), false)

  // A task-level publication is the same shape without the attempt.
  const { attemptId, ...taskLevel } = publication
  assert.ok(attemptId !== undefined)
  assert.deepEqual(
    [...Object.keys(taskLevel)].sort(),
    [...contracts.PUBLICATION_FIELDS.filter(field => field !== 'attemptId')].sort(),
  )

  // The deliverable request names a source artifact kind, never bytes, and the
  // kind is a member of the closed deliverable set.
  const deliverable = { operationId: 'op-1', taskId: 'T-1', attemptId: 'A-1', workspaceId: 'W-1', kind: 'design-doc' }
  assert.deepEqual([...Object.keys(deliverable)].sort(), [...contracts.DELIVERABLE_PUBLISH_REQUEST_FIELDS].sort())
  assert.equal(contracts.isDeliverableKind(deliverable.kind), true)

  // The command's body is the serialized payload; the field list names it and
  // the optional CAS witness, and `PublishedEvidence` carries output identity.
  const command = {
    operationId: 'op-1',
    taskId: 'T-1',
    kind: 'design-doc',
    contentType: 'application/json',
    body: contracts.serializePublishEvidenceBody(validPayload('design-doc')),
  }
  assert.deepEqual([...Object.keys(command)].sort(), ['body', 'contentType', 'kind', 'operationId', 'taskId'])
  assert.equal(contracts.isWithinPublishBodyBound(command.body), true)
  assert.equal(contracts.PUBLISH_EVIDENCE_COMMAND_FIELDS.includes('expectedTaskRevision'), true)
  const published = { artifact: { artifactId: 'art-1', hash: HASH }, publication }
  assert.deepEqual(Object.keys(published).sort(), [...contracts.PUBLISHED_EVIDENCE_FIELDS].sort())
})

// ---------------------------------------------------------------------------
// A3. The work-acceptance gate is appended, never re-interpreted
// ---------------------------------------------------------------------------

test('HUMAN_GATES gains work-acceptance by append only', () => {
  const ACCEPTED_BEFORE = ['dependency-upgrade', 'schema-migration', 'security-change', 'release', 'production-access']
  assert.deepEqual(
    [...contracts.HUMAN_GATES],
    [...ACCEPTED_BEFORE, 'work-acceptance'],
    'the accepted five keep their position and work-acceptance is appended',
  )
  assert.ok(Object.isFrozen(contracts.HUMAN_GATES))
  assert.deepEqual(contracts.HUMAN_GATES.slice(0, ACCEPTED_BEFORE.length), ACCEPTED_BEFORE, 'append-only')
  assert.equal(new Set(contracts.HUMAN_GATES).size, contracts.HUMAN_GATES.length, 'no duplicate gate')
  // No existing gate meaning moved: the domain implication table still names
  // only production, and the acceptance gate is not implied by a domain.
  assert.deepEqual({ ...contracts.DOMAIN_IMPLIED_GATES }, { production: 'production-access' })
  assert.equal(contracts.DOMAIN_IMPLIED_GATES.production, 'production-access')
  for (const gate of ACCEPTED_BEFORE) assert.ok(contracts.HUMAN_GATES.includes(gate))
})

// ---------------------------------------------------------------------------
// A5. The pure resolvers
// ---------------------------------------------------------------------------

test('all six declared work types are runnable this deployment and malformed values are not', () => {
  assert.deepEqual([...core.RUNNABLE_WORK_TYPES], [...contracts.WORK_TYPES], 'the six ADR028 types, in ADR order')
  assert.ok(Object.isFrozen(core.RUNNABLE_WORK_TYPES))
  assert.deepEqual([...core.RUNNABLE_WORK_TYPE_EXECUTIONS], ['isolated-session', 'no-worktree'])
  assert.ok(Object.isFrozen(core.RUNNABLE_WORK_TYPE_EXECUTIONS))

  assert.equal(core.isRunnableWorkType(undefined), true, 'absent means code')
  assert.equal(core.isRunnableWorkType(null), true, 'SQLite NULL means code')
  assert.equal(core.isRunnableWorkType(''), true, "the empty string means code (the Beads projection's rule)")
  for (const workType of contracts.WORK_TYPES) {
    assert.equal(core.isRunnableWorkType(workType), true, `${workType} is runnable`)
  }
  // A malformed value is not a runnable plan: it is refused as unreadable by the
  // plan guard, never silently treated as `code` (A-review F2).
  for (const value of ['qa', 42, {}]) {
    assert.equal(core.isRunnableWorkType(value), false, `${JSON.stringify(value)} is not runnable`)
  }
  assert.equal(core.isRunnableWorkTypeExecution('isolated-session'), true)
  assert.equal(core.isRunnableWorkTypeExecution('no-worktree'), true)
  for (const value of ['session-only', 'operator', 'no-run', null, undefined]) {
    assert.equal(core.isRunnableWorkTypeExecution(value), false, `${String(value)} is not runnable`)
  }
})

test('no readable plan is refused, while a malformed work type is a typed unreadable refusal', () => {
  // F2: absent and the six readable plans are not refused. Absent is all three
  // storage spellings — undefined, SQLite NULL, and the empty string — the same
  // rule the Beads projection applies to the reserved metadata key (N3).
  assert.equal(core.workTypePlanRefusal(undefined), undefined, 'absent resolves the code plan, which runs')
  assert.equal(core.workTypePlanRefusal(null), undefined, 'SQLite NULL means code')
  assert.equal(core.workTypePlanRefusal(''), undefined, "the empty string means code (the Beads projection's rule)")
  for (const workType of contracts.WORK_TYPES) {
    assert.equal(core.workTypePlanRefusal(workType), undefined, `${workType}: its plan runs here`)
  }

  // A malformed non-empty value has no plan: the guard refuses it with the
  // unreadable reason, distinct from the not-runnable reason a plan-execution
  // guard emits.
  for (const value of ['qa', 'nonsense', 'documentation']) {
    const refusal = core.workTypePlanRefusal(value)
    assert.notEqual(refusal, undefined, `${JSON.stringify(value)} is refused`)
    assert.equal(refusal.code, 'CAPABILITY_UNSUPPORTED', `${JSON.stringify(value)}: typed code`)
    assert.equal(refusal.details.reason, 'work-type-unreadable', `${JSON.stringify(value)}: unreadable reason`)
    assert.equal(refusal.details.workType, value)
    assert.match(refusal.message, /unreadable work type/)
    assert.ok(Object.isFrozen(refusal), 'the refusal is frozen')
  }
  // A non-string defensive value is refused the same way rather than answered
  // "runnable"; no caller can turn it into a plan by calling this guard.
  const nonString = core.workTypePlanRefusal(42)
  assert.notEqual(nonString, undefined)
  assert.equal(nonString.details.reason, 'work-type-unreadable')

  // The runnable execution set the guard compares against is itself closed.
  assert.deepEqual([...core.RUNNABLE_WORK_TYPE_EXECUTIONS], ['isolated-session', 'no-worktree'])
})

test('workTypePlanMismatch compares the durable attempt plan with the observed task plan', () => {
  // Absent means code on both sides: a pre-T09 attempt row (undefined OR the
  // SQLite NULL a nullable column reads back as) and an absent task type are the
  // same plan, and a `code`/absent pair is never a mismatch (A-review F4).
  assert.equal(core.workTypePlanMismatch(undefined, undefined, undefined, undefined), undefined)
  assert.equal(core.workTypePlanMismatch(null, undefined, null, undefined), undefined)
  assert.equal(core.workTypePlanMismatch('code', undefined, null, undefined), undefined)
  assert.equal(core.workTypePlanMismatch(null, undefined, 'code', undefined), undefined)
  for (const workType of contracts.WORK_TYPES) {
    assert.equal(core.workTypePlanMismatch(workType, undefined, workType, undefined), undefined, `${workType}: same plan`)
  }
  // Only a non-empty string outside the six is unreadable; absent values are
  // absent in all three spellings (undefined, NULL, and — the Beads projection's
  // third "no work type" spelling — the empty string), never metadata errors (N3).
  assert.equal(core.workTypePlanMismatch('', undefined, undefined, undefined), undefined)
  assert.equal(core.workTypePlanMismatch('', undefined, '', undefined), undefined)
  assert.equal(core.workTypePlanMismatch('', undefined, 'code', undefined), undefined)
  assert.equal(core.workTypePlanMismatch(42, undefined, null, undefined), undefined)

  // A genuine plan change between claim and resume is a typed refusal that names
  // both plans, so an operator can see which one moved.
  const mismatch = core.workTypePlanMismatch('research', undefined, 'analysis', undefined)
  assert.notEqual(mismatch, undefined)
  assert.equal(mismatch.code, 'CAPABILITY_UNSUPPORTED')
  assert.equal(mismatch.details.reason, 'work-type-plan-mismatch')
  assert.equal(mismatch.details.durableWorkType, 'research')
  assert.equal(mismatch.details.observedWorkType, 'analysis')
  assert.match(mismatch.message, /does not match/)
  assert.ok(Object.isFrozen(mismatch))

  // Absent/NULL on either side defaults to `code`, so a type appearing or
  // vanishing is a mismatch both ways.
  for (const [durable, observed] of [
    [undefined, 'research'],
    [null, 'research'],
    ['research', undefined],
    ['research', null],
    ['code', 'manual'],
    ['manual', 'code'],
    ['document', 'research'],
  ]) {
    const refusal = core.workTypePlanMismatch(durable, undefined, observed, undefined)
    assert.notEqual(refusal, undefined, `${String(durable)} vs ${String(observed)} is a mismatch`)
    assert.equal(refusal.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refusal.details.reason, 'work-type-plan-mismatch')
  }

  // An unreadable work type (the projection's per-card problem marker, or a
  // non-empty value outside the closed six) is its own reason: no plan can be
  // compared.
  for (const [durable, durableProblem, observed, observedProblem] of [
    [undefined, undefined, undefined, 'metadata "mw.work_type" = "qa" is not one of the six ADR028 work types'],
    ['research', 'metadata "mw.work_type" = "qa" is not one of the six ADR028 work types', undefined, undefined],
    [undefined, 'attempt row carries an unreadable plan', 'document', undefined],
    ['qa', undefined, 'code', undefined],
    ['code', undefined, 'docs', undefined],
  ]) {
    const refusal = core.workTypePlanMismatch(durable, durableProblem, observed, observedProblem)
    assert.notEqual(refusal, undefined, `${JSON.stringify([durable, durableProblem, observed, observedProblem])} is unreadable`)
    assert.equal(refusal.code, 'CAPABILITY_UNSUPPORTED')
    assert.equal(refusal.details.reason, 'work-type-unreadable')
    assert.match(refusal.message, /unreadable work type/)
    assert.ok(Object.isFrozen(refusal))
  }
})

test('acceptanceFromDecision projects the four decision states onto the finish acceptance states', () => {
  const EXPECTED = {
    pending: 'pending',
    answered: 'answered',
    expired: 'expired',
    cancelled: 'none',
  }
  for (const [decision, acceptance] of Object.entries(EXPECTED)) {
    assert.equal(core.acceptanceFromDecision(decision), acceptance, `${decision} -> ${acceptance}`)
  }
  // No decision at all is the honest `none` (a work type may need no acceptance,
  // or none was ever requested); it is not `pending` and not `expired`.
  assert.equal(core.acceptanceFromDecision(undefined), 'none')
  assert.equal(core.acceptanceFromDecision(null), 'none')
  // Total over the closed decision states and mapping into the closed projection.
  assert.deepEqual([...contracts.HUMAN_DECISION_STATES], ['pending', 'answered', 'expired', 'cancelled'])
  for (const state of contracts.HUMAN_DECISION_STATES) {
    assert.ok(contracts.FINISH_ACCEPTANCE_STATES.includes(core.acceptanceFromDecision(state)))
  }
  // A value outside the closed decision states is never invented into `answered`.
  assert.equal(core.acceptanceFromDecision('approved'), 'none')
})

test('deliverableKindFor is the single work-type-to-deliverable mapping, all six covered', () => {
  const EXPECTED = {
    code: 'diff',
    research: 'worker-report',
    analysis: 'worker-report',
    document: 'design-doc',
    manual: 'manual-receipt',
    'non-git-ops': undefined,
  }
  for (const [workType, kind] of Object.entries(EXPECTED)) {
    const mapped = core.deliverableKindFor(workType)
    assert.equal(mapped, kind, `${workType} -> ${String(kind)}`)
    if (mapped !== undefined) {
      // The mapping's codomain is the contract's closed deliverable set.
      assert.ok(contracts.DELIVERABLE_KINDS.includes(mapped), `${mapped} is a declared deliverable kind`)
    }
  }
  assert.equal(core.deliverableKindFor(undefined), 'diff', 'absent means code')
  assert.equal(core.deliverableKindFor(null), 'diff', 'SQLite NULL means code')
  assert.equal(core.deliverableKindFor('non-git-ops'), undefined)
  // Total for unreadable input too: it resolves the code plan rather than throwing.
  for (const value of ['qa', '', 42, {}]) {
    assert.equal(core.deliverableKindFor(value), 'diff', `${JSON.stringify(value)} resolves code`)
  }
})

// ---------------------------------------------------------------------------
// Frozen / append-only invariants
// ---------------------------------------------------------------------------

test('every closed table and vocabulary this slice adds is frozen and append-only', () => {
  for (const [name, value] of [
    ['WORK_TYPES', contracts.WORK_TYPES],
    ['WORK_TYPE_EXECUTIONS', contracts.WORK_TYPE_EXECUTIONS],
    ['WORK_TYPE_PLAN_FIELDS', contracts.WORK_TYPE_PLAN_FIELDS],
    ['WORK_TYPE_PLANS', contracts.WORK_TYPE_PLANS],
    ['FINISH_CRITERIA', contracts.FINISH_CRITERIA],
    ['FINISH_ACCEPTANCE_STATES', contracts.FINISH_ACCEPTANCE_STATES],
    ['WORK_ACCEPTANCE_STATE_FIELDS', contracts.WORK_ACCEPTANCE_STATE_FIELDS],
    ['HUMAN_GATES', contracts.HUMAN_GATES],
    ['ARTIFACT_KINDS', contracts.ARTIFACT_KINDS],
    ['PUBLISH_EVIDENCE_KINDS', contracts.PUBLISH_EVIDENCE_KINDS],
    ['DELIVERABLE_KINDS', contracts.DELIVERABLE_KINDS],
    ['PUBLICATION_KINDS', contracts.PUBLICATION_KINDS],
    ['PUBLISH_EVIDENCE_SCHEMAS', contracts.PUBLISH_EVIDENCE_SCHEMAS],
    ['PUBLISH_EVIDENCE_PAYLOAD_FIELDS', contracts.PUBLISH_EVIDENCE_PAYLOAD_FIELDS],
    ['PUBLISH_EVIDENCE_TRACE_FIELDS', contracts.PUBLISH_EVIDENCE_TRACE_FIELDS],
    ['PUBLISH_PAYLOAD_PROBLEM_FIELDS', contracts.PUBLISH_PAYLOAD_PROBLEM_FIELDS],
    ['PUBLISH_PAYLOAD_PROBLEM_CODES', contracts.PUBLISH_PAYLOAD_PROBLEM_CODES],
    ['PUBLISH_EVIDENCE_COMMAND_FIELDS', contracts.PUBLISH_EVIDENCE_COMMAND_FIELDS],
    ['PUBLISHED_EVIDENCE_FIELDS', contracts.PUBLISHED_EVIDENCE_FIELDS],
    ['PUBLICATION_FIELDS', contracts.PUBLICATION_FIELDS],
    ['DELIVERABLE_PUBLISH_REQUEST_FIELDS', contracts.DELIVERABLE_PUBLISH_REQUEST_FIELDS],
    ['RUNNABLE_WORK_TYPES', core.RUNNABLE_WORK_TYPES],
    ['RUNNABLE_WORK_TYPE_EXECUTIONS', core.RUNNABLE_WORK_TYPE_EXECUTIONS],
  ]) {
    assert.ok(Object.isFrozen(value), `${name} is frozen`)
  }

  // Frozen is enforced, not decorative: an attempted append/replacement of a
  // plan row throws instead of silently changing the contract mid-process.
  assert.throws(() => {
    contracts.WORK_TYPE_PLANS.code = contracts.FINISH_CRITERIA.research
  }, TypeError)
  assert.throws(() => {
    contracts.HUMAN_GATES.push('extra-gate')
  }, TypeError)
  assert.equal(contracts.WORK_TYPE_PLANS.code.workType, 'code', 'the failed mutation left the table intact')
  assert.equal(contracts.HUMAN_GATES.length, 6, 'the failed push left the vocabulary intact')
})

test('the evaluator still grades the six accepted criteria rows unchanged', () => {
  const ledgerMeta = (operationId = 'op-1') => ({
    operationId,
    correlationId: 'corr-1',
  })
  // `code` is satisfied by its two evidence kinds; its acceptance is the
  // integration approval and is not a fact the evaluator asks for.
  const code = core.evaluateFinishCriteria(
    'code',
    { present: ['diff', 'test-report'], acceptance: 'none' },
    ledgerMeta(),
  )
  assert.equal(code.ok, true)
  // An `always` type with its evidence but no answered acceptance is still
  // refused — the evaluator's rule did not weaken when the plans became
  // runnable.
  const research = core.evaluateFinishCriteria(
    'research',
    { present: ['worker-report', 'review-verdict'], acceptance: 'pending' },
    ledgerMeta(),
  )
  assert.equal(research.ok, false)
  assert.equal(research.error.code, 'FINISH_CRITERIA_UNMET')
  assert.equal(research.error.details.humanAcceptance.missing, true)
  const answered = core.evaluateFinishCriteria(
    'research',
    { present: ['worker-report', 'review-verdict'], acceptance: 'answered' },
    ledgerMeta(),
  )
  assert.equal(answered.ok, true)
})
