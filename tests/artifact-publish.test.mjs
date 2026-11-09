/**
 * Full T09 slice C — the `artifact_publish` ledger and the publish runtime.
 *
 * Two seams share one transaction shape: the operator-attested evidence command
 * (`publishEvidence`, whose body is the serialized typed payload and whose exact
 * bytes are the stored artifact) and the non-Git integrator's deliverable
 * publication (`publishDeliverable`). Both write an immutable artifact, one
 * ledger row and an `artifact.published` audit row; replay is by operation id,
 * versioning is per `(task, kind)`, and the same bytes are never published twice.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'

import { contracts, evidence, storage } from './lib/fixtures.mjs'
import { controller, manualClock, memoryGraph, tempDir } from './lib/board-state.mjs'

const OWNER = Object.freeze({ kind: 'owner', id: 'owner-1' })
const AT = 10_000
const HASH = 'a'.repeat(64)

/** Operation identity of one call. */
function meta(operationId, correlationId = 'corr-publish', overrides = {}) {
  return { operationId, correlationId, ...overrides }
}

/** The canonical migration list plus the two full-T09 controller migrations this slice adds. */
function migrationsWithFullT09(allocator) {
  const list = [...controller.myworkDatabaseMigrations(allocator)]
  const names = new Set(list.map(entry => entry.name))
  for (const [name, key, create] of [
    [controller.WORK_ACCEPTANCE_GATE_SCHEMA_NAME, controller.WORK_ACCEPTANCE_GATE_ALLOCATION_KEY, controller.createWorkAcceptanceGateMigration],
    [controller.ARTIFACT_PUBLISH_SCHEMA_NAME, controller.ARTIFACT_PUBLISH_ALLOCATION_KEY, controller.createArtifactPublishMigration],
  ]) {
    if (!names.has(name)) list.push(create(allocator.allocate({ key })))
  }
  return list
}

/** Open the controller database of `dir` with the migrations this slice ships. */
async function openFullState(dir) {
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: controller.MYWORK_DATABASE_MIGRATIONS })
  const allocator = controller.createMigrationAllocator(book)
  const migrations = migrationsWithFullT09(allocator)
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

/** A task graph with one `integrating` task at revision 3. */
function graphFixture({ taskId = 'T-1', workspaceId = 'W-1', revision = 3 } = {}) {
  return memoryGraph([
    { id: taskId, workspaceId, title: 'Publish the result', description: '', state: 'integrating', revision, dependsOn: [] },
  ])
}

/**
 * Record one attempt row the way the claim saga would have written it.
 *
 * `publishDeliverable` attributes the result to a settled attempt and refuses a
 * missing/foreign/live one (C-review F4); the default row is the settled attempt
 * A-1 the tests publish for. `INSERT OR IGNORE` keeps a reopened database (the
 * restart test) idempotent.
 */
function insertAttempt(state, overrides = {}) {
  const row = {
    attemptId: 'A-1',
    taskId: 'T-1',
    workspaceId: 'W-1',
    agentId: 'agent-1',
    state: 'completed',
    settledAt: 10_001,
    ...overrides,
  }
  state.store.transaction(tx => tx.run(
    `INSERT OR IGNORE INTO attempt
       (attempt_id, task_id, workspace_id, agent_id, state, revision, fence, controller_epoch,
        lease_expires_at, operation_id, created_at, settled_at)
     VALUES (?, ?, ?, ?, ?, 2, 1, 3, 999999, ?, 10000, ?)`,
    row.attemptId,
    row.taskId,
    row.workspaceId,
    row.agentId,
    row.state,
    `op-attempt-${row.attemptId}`,
    row.settledAt ?? null,
  ))
}

/** The publish runtime over a fresh database, with a manual clock and a movable lease epoch. */
async function harness(dir = tempDir(), options = {}) {
  const state = await openFullState(dir)
  // The finalize shape every deliverable publication is for: a settled attempt.
  insertAttempt(state)
  const clock = manualClock(AT)
  let epoch = 3
  const graph = options.graph ?? graphFixture()
  const deps = {
    store: () => (options.storeClosed === true ? undefined : state.store),
    graph: () => (options.graphClosed === true ? undefined : graph),
    clock,
    currentEpoch: () => epoch,
  }
  const publisher = controller.createEvidencePublisher(deps)
  const publication = controller.createArtifactPublication({ ...deps, publisher: options.publisher ?? OWNER })
  const artifacts = evidence.createArtifactStore(state.store, { now: () => clock.now() })
  return {
    state,
    clock,
    graph,
    publisher,
    publication,
    artifacts,
    setEpoch(value) {
      epoch = value
    },
    count(sql) {
      return Number(state.store.read(reader => reader.get(sql).n))
    },
    rows() {
      return state.store.read(reader => reader.all(
        `SELECT operation_id, task_id, attempt_id, kind, artifact_id, content_hash, version, task_revision,
                actor_kind, actor_id, content_type, size, published_at
           FROM artifact_publish ORDER BY task_id, kind, version`,
      )).map(row => ({ ...row }))
    },
    events() {
      return state.store.outbox.pending().map(record => record.envelope)
    },
    close() {
      state.close()
    },
  }
}

/** One typed publish payload, built the way the contract's carrier rule expects. */
function payloadOf(kind, identity = {}, content = {}) {
  const common = {
    schema: contracts.PUBLISH_EVIDENCE_SCHEMAS[kind],
    taskId: identity.taskId ?? 'T-1',
    ...(identity.attemptId === undefined ? { attemptId: 'A-1' } : identity.attemptId === null ? {} : { attemptId: identity.attemptId }),
    operationId: identity.operationId ?? 'op-publish-1',
    actor: identity.actor ?? OWNER,
    at: identity.at ?? AT,
  }
  switch (kind) {
    case 'design-doc':
      return { ...common, title: 'Design', body: 'The plan.', ...content }
    case 'manual-receipt':
      return { ...common, checklist: ['ran the migration', 'checked the rollback'], ...content }
    case 'command-receipt':
      return { ...common, command: 'node --version', result: 'v24.22.1', ...content }
    case 'web-citation':
      return { ...common, url: 'https://example.test/source', content: 'The quoted source.', ...content }
    default:
      throw new Error(`no fixture for ${kind}`)
  }
}

/** A well-shaped design-doc publish command whose body is the serialized payload. */
function publishCommand(overrides = {}) {
  const hasAttempt = Object.prototype.hasOwnProperty.call(overrides, 'attemptId')
  const {
    kind = 'design-doc',
    operationId = 'op-publish-1',
    taskId = 'T-1',
    attemptId = hasAttempt ? overrides.attemptId : 'A-1',
    contentType = 'application/json',
    expectedTaskRevision,
    payload = {},
    body,
  } = overrides
  // A refused-kind command still needs bytes; its body is a valid design-doc
  // document so the kind refusal is what the publisher answers with.
  const documentKind = contracts.PUBLISH_EVIDENCE_KINDS.includes(kind) ? kind : 'design-doc'
  const document = payloadOf(
    documentKind,
    { taskId, operationId, attemptId: attemptId === undefined ? null : attemptId, ...(overrides.identity ?? {}) },
    payload,
  )
  return {
    operationId,
    taskId,
    ...(attemptId === undefined ? {} : { attemptId }),
    kind,
    contentType,
    body: body ?? contracts.serializePublishEvidenceBody(document),
    ...(expectedTaskRevision === undefined ? {} : { expectedTaskRevision }),
  }
}

/** A well-shaped deliverable publication request. */
function deliverableRequest(overrides = {}) {
  return {
    operationId: 'op-integrate-1',
    taskId: 'T-1',
    attemptId: 'A-1',
    workspaceId: 'W-1',
    kind: 'design-doc',
    ...overrides,
  }
}

/** Move the fixture task to another revision, as another writer would. */
function setTaskRevision(h, revision) {
  h.graph.put({
    id: 'T-1',
    workspaceId: 'W-1',
    title: 'Publish the result',
    description: '',
    state: 'integrating',
    revision,
    dependsOn: [],
  })
}

/** The value of a successful result. */
function value(result) {
  assert.equal(result.ok, true, result.ok ? '' : `${result.error.code}: ${result.error.message}`)
  return result.value
}

/** The error of a refusal, checked against `code`. */
function refused(result, code) {
  assert.equal(result.ok, false, `expected ${code}, got a success`)
  assert.equal(result.error.code, code, result.error.message)
  return result.error
}

/** Store one source artifact directly, the way a worker or an operator-produced file would already be stored. */
function putArtifact(h, overrides = {}) {
  return h.artifacts.put({
    artifactId: 'doc-1',
    kind: 'design-doc',
    workspaceId: 'W-1',
    correlationId: 'corr-artifact',
    contentType: 'application/json',
    bytes: contracts.serializePublishEvidenceBody(payloadOf('design-doc')),
    taskId: 'T-1',
    attemptId: 'A-1',
    ...overrides,
  })
}

/** The contract list rendered the way a SQLite CHECK literal renders it. */
function sqlList(values) {
  return `(${values.map(entry => `'${entry}'`).join(', ')})`
}

test('C3: the ledger is allocated at the tail and mirrors the contract vocabularies', async () => {
  assert.deepEqual([...controller.ARTIFACT_PUBLISH_KINDS], [...contracts.PUBLICATION_KINDS])
  assert.deepEqual([...controller.ARTIFACT_PUBLISH_KINDS], [
    'design-doc',
    'manual-receipt',
    'command-receipt',
    'web-citation',
    'worker-report',
  ])
  assert.equal(controller.ARTIFACT_PUBLISH_KIND_CHECK, sqlList(contracts.PUBLICATION_KINDS))
  assert.equal(controller.ARTIFACT_PUBLISH_ACTOR_CHECK, sqlList(contracts.DECISION_ACTOR_KINDS))
  assert.deepEqual([...controller.ARTIFACT_PUBLISH_ACTOR_KINDS], ['owner'])
  assert.throws(() => controller.createArtifactPublishMigration(0), TypeError)
  assert.throws(() => controller.createWorkAcceptanceGateMigration(0), TypeError)

  const h = await harness()
  try {
    const journal = h.state.store.migrations.find(entry => entry.name === controller.ARTIFACT_PUBLISH_SCHEMA_NAME)
    assert.ok(journal, 'the ledger migration is in the journal')
    assert.equal(journal.version, h.state.allocator.allocate({ key: controller.ARTIFACT_PUBLISH_ALLOCATION_KEY }))
    const sql = h.state.store.read(reader => reader.get('SELECT sql FROM sqlite_master WHERE name = ?', controller.ARTIFACT_PUBLISH_TABLE)).sql
    assert.ok(sql.includes(`kind IN ${controller.ARTIFACT_PUBLISH_KIND_CHECK}`), sql)
    assert.ok(sql.includes(`actor_kind IN ${controller.ARTIFACT_PUBLISH_ACTOR_CHECK}`), sql)
    const indexes = h.state.store.read(reader => reader.all(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_autoindex%' ORDER BY name",
      controller.ARTIFACT_PUBLISH_TABLE,
    )).map(row => String(row.name))
    assert.deepEqual(indexes, ['artifact_publish_task', 'artifact_publish_workspace'])

    /** Insert one valid raw row, with overrides. */
    const insert = (overrides = {}) => {
      const row = {
        publish_id: 'p-1',
        operation_id: 'op-x',
        workspace_id: 'W-1',
        task_id: 'T-1',
        attempt_id: 'A-1',
        kind: 'design-doc',
        artifact_id: 'art-1',
        content_hash: HASH,
        version: 1,
        task_revision: 1,
        actor_kind: 'owner',
        actor_id: 'owner-1',
        content_type: 'application/json',
        size: 3,
        published_at: 1_000,
        ...overrides,
      }
      h.state.store.transaction(tx => tx.run(
        `INSERT INTO artifact_publish
           (publish_id, operation_id, workspace_id, task_id, attempt_id, kind, artifact_id, content_hash,
            version, task_revision, actor_kind, actor_id, content_type, size, published_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.publish_id,
        row.operation_id,
        row.workspace_id,
        row.task_id,
        row.attempt_id,
        row.kind,
        row.artifact_id,
        row.content_hash,
        row.version,
        row.task_revision,
        row.actor_kind,
        row.actor_id,
        row.content_type,
        row.size,
        row.published_at,
      ))
    }
    insert()
    // The operation id is the replay identity: reusing it under other bytes is
    // refused before any other constraint can answer.
    assert.throws(
      () => insert({ publish_id: 'p-2', version: 2, content_hash: 'b'.repeat(64) }),
      /UNIQUE constraint failed: artifact_publish\.operation_id/,
    )
    assert.throws(
      () => insert({ publish_id: 'p-3', operation_id: 'op-y', content_hash: 'c'.repeat(64) }),
      /UNIQUE constraint failed: artifact_publish\.task_id, artifact_publish\.kind, artifact_publish\.version/,
    )
    assert.throws(
      () => insert({ publish_id: 'p-4', operation_id: 'op-z', version: 2 }),
      /UNIQUE constraint failed: artifact_publish\.task_id, artifact_publish\.kind, artifact_publish\.content_hash/,
    )
    assert.throws(() => insert({ publish_id: 'p-5', operation_id: 'op-k', kind: 'diff', version: 2, content_hash: 'd'.repeat(64) }), /CHECK/i)
    assert.throws(() => insert({ publish_id: 'p-6', operation_id: 'op-a', actor_kind: 'worker', version: 2, content_hash: 'e'.repeat(64) }), /CHECK/i)
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 1)
  } finally {
    h.close()
  }
})

test('C3: publishEvidence stores the payload bytes as the artifact, with its ledger row and audit row in one act', async () => {
  const h = await harness()
  try {
    const command = publishCommand()
    const published = value(await h.publisher.publishEvidence(command, OWNER, meta('op-publish-1')))
    assert.equal(published.artifact.artifactId, controller.publishArtifactId('op-publish-1', 'design-doc'))
    assert.equal(published.artifact.hash, evidence.sha256Hex(command.body), 'the identity is the hash of the exact stored bytes')
    assert.ok(published.publication, 'the publish records its publication')
    assert.deepEqual(published.publication, {
      publishId: controller.artifactPublishId('op-publish-1'),
      operationId: 'op-publish-1',
      taskId: 'T-1',
      attemptId: 'A-1',
      kind: 'design-doc',
      artifactId: published.artifact.artifactId,
      hash: published.artifact.hash,
      version: 1,
      taskRevision: 3,
      actor: OWNER,
      createdAt: AT,
    })

    // The artifact is the immutable payload document, scoped to the task and attempt.
    const artifact = h.state.store.read(reader => evidence.findArtifact(reader, published.artifact.artifactId))
    assert.equal(artifact.metadata.kind, 'design-doc')
    assert.equal(artifact.metadata.taskId, 'T-1')
    assert.equal(artifact.metadata.attemptId, 'A-1')
    assert.equal(artifact.metadata.workspaceId, 'W-1')
    assert.equal(artifact.metadata.contentType, 'application/json')
    assert.deepEqual(artifact.bytes, command.body, 'the stored bytes are the command body exactly')
    const document = JSON.parse(new TextDecoder().decode(artifact.bytes))
    assert.equal(document.title, 'Design')
    assert.equal(document.body, 'The plan.')

    // One ledger row: version 1 of the task's design-doc, at the observed revision.
    const [row] = h.rows()
    assert.deepEqual(row, {
      operation_id: 'op-publish-1',
      task_id: 'T-1',
      attempt_id: 'A-1',
      kind: 'design-doc',
      artifact_id: published.artifact.artifactId,
      content_hash: published.artifact.hash,
      version: 1,
      task_revision: 3,
      actor_kind: 'owner',
      actor_id: 'owner-1',
      content_type: 'application/json',
      size: command.body.byteLength,
      published_at: AT,
    })

    // One audit row of the additive type, naming the artifact.
    const audits = h.state.store.read(reader => evidence.readAuditLog(reader, { type: 'artifact.published' }))
    assert.equal(audits.length, 1)
    assert.equal(audits[0].artifactId, published.artifact.artifactId)
    assert.equal(audits[0].taskId, 'T-1')
    assert.equal(audits[0].attemptId, 'A-1')
    assert.equal(audits[0].correlationId, 'corr-publish')
    assert.equal(h.events().length, 0, 'a publication is a durable fact, not a scheduler event')
  } finally {
    h.close()
  }
})

test('C3: replay by operation id answers the stored result; a reused id is refused; same bytes are idempotent', async () => {
  const h = await harness()
  try {
    const first = value(await h.publisher.publishEvidence(publishCommand(), OWNER, meta('op-publish-1')))
    assert.deepEqual(value(await h.publisher.publishEvidence(publishCommand(), OWNER, meta('op-publish-1'))), first)
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 1)
    assert.equal(h.count("SELECT COUNT(*) AS n FROM audit_events WHERE type = 'artifact.published'"), 1)
    assert.equal(h.count("SELECT COUNT(*) AS n FROM artifacts WHERE kind = 'design-doc'"), 1)

    // The same operation id with another request is a reused id, not a new version.
    refused(
      await h.publisher.publishEvidence(publishCommand({ payload: { body: 'Another document.' } }), OWNER, meta('op-publish-1')),
      'OPERATION_ID_REUSED',
    )

    // A different operation publishes a different document — the payload embeds
    // the operation identity, so its bytes are not the first publication's — and
    // that is the next version of the same kind. Re-publishing the *same bytes*
    // is the replay above; the same-bytes/different-operation case belongs to
    // `publishDeliverable`, which publishes an existing artifact rather than
    // re-serializing a payload.
    const second = value(await h.publisher.publishEvidence(publishCommand({ operationId: 'op-publish-2' }), OWNER, meta('op-publish-2')))
    assert.equal(second.publication.version, 2)
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 2)
    assert.equal(h.count("SELECT COUNT(*) AS n FROM artifacts WHERE kind = 'design-doc'"), 2)

    // Different content of the same kind is the next version again.
    const third = value(await h.publisher.publishEvidence(
      publishCommand({ operationId: 'op-publish-3', payload: { body: 'The plan, revised.' } }),
      OWNER,
      meta('op-publish-3'),
    ))
    assert.equal(third.publication.version, 3)
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 3)
  } finally {
    h.close()
  }
})

test('C3: the carrier rule — parse, validate, identity-check and bound the payload before storing', async () => {
  const h = await harness()
  try {
    // A kind outside the four publishable evidence kinds is refused even though it
    // is a publication kind (worker-report is a deliverable, not operator evidence).
    const wrongKind = refused(await h.publisher.publishEvidence(publishCommand({ kind: 'worker-report' }), OWNER, meta('op-kind')), 'CONTRACT_MISMATCH')
    assert.equal(wrongKind.details.reason, 'kind-not-allowed')
    assert.equal(refused(await h.publisher.publishEvidence(publishCommand({ kind: 'diff' }), OWNER, meta('op-kind-2')), 'CONTRACT_MISMATCH').details.field, 'kind')

    // The body must be the UTF-8 JSON document of the kind's typed payload.
    refused(
      await h.publisher.publishEvidence(publishCommand({ kind: 'manual-receipt', body: new TextEncoder().encode('not json') }), OWNER, meta('op-not-json')),
      'CONTRACT_MISMATCH',
    )
    const notObject = refused(
      await h.publisher.publishEvidence(publishCommand({ kind: 'design-doc', body: new TextEncoder().encode('[]') }), OWNER, meta('op-not-object')),
      'CONTRACT_MISMATCH',
    )
    assert.equal(notObject.details.reason, 'body-not-object')

    // The pure checker enforces the closed shape and the per-kind bounds.
    const badChecklist = refused(
      await h.publisher.publishEvidence(
        publishCommand({ kind: 'manual-receipt', payload: { checklist: [] } }),
        OWNER,
        meta('op-manual-bad'),
      ),
      'CONTRACT_MISMATCH',
    )
    assert.equal(badChecklist.details.reason, 'payload-invalid')
    assert.ok(badChecklist.details.problems.some(problem => problem.code === 'bad-list'))
    const badUrl = refused(
      await h.publisher.publishEvidence(
        publishCommand({ kind: 'web-citation', payload: { url: 'not a url' } }),
        OWNER,
        meta('op-cite-bad'),
      ),
      'CONTRACT_MISMATCH',
    )
    assert.ok(badUrl.details.problems.some(problem => problem.code === 'bad-url'))
    refused(
      await h.publisher.publishEvidence(publishCommand({ kind: 'command-receipt', payload: { command: '' } }), OWNER, meta('op-command-bad')),
      'CONTRACT_MISMATCH',
    )
    // An undeclared field is refused rather than stored.
    const unknown = refused(
      await h.publisher.publishEvidence(
        publishCommand({ kind: 'design-doc', payload: { extra: 'not declared' } }),
        OWNER,
        meta('op-unknown-field'),
      ),
      'CONTRACT_MISMATCH',
    )
    assert.ok(unknown.details.problems.some(problem => problem.code === 'unknown-field'))

    // The body's identity fields must be the command's and the server actor's.
    const wrongTask = refused(
      await h.publisher.publishEvidence(
        publishCommand({ identity: { taskId: 'T-2' } }),
        OWNER,
        meta('op-identity-task'),
      ),
      'CONTRACT_MISMATCH',
    )
    assert.equal(wrongTask.details.reason, 'payload-identity-mismatch')
    assert.deepEqual(wrongTask.details.fields, ['taskId'])
    const wrongActor = refused(
      await h.publisher.publishEvidence(
        publishCommand({ identity: { actor: { kind: 'owner', id: 'mallory' } } }),
        OWNER,
        meta('op-identity-actor'),
      ),
      'CONTRACT_MISMATCH',
    )
    assert.deepEqual(wrongActor.details.fields, ['actor'])

    // Every valid structured kind is accepted and stored as its own document.
    for (const kind of contracts.PUBLISH_EVIDENCE_KINDS) {
      const command = publishCommand({ kind, operationId: `op-${kind}` })
      const published = value(await h.publisher.publishEvidence(command, OWNER, meta(`op-${kind}`)))
      const artifact = h.state.store.read(reader => evidence.findArtifact(reader, published.artifact.artifactId))
      assert.equal(artifact.metadata.kind, kind)
      assert.deepEqual(artifact.bytes, command.body)
    }
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 4, 'the refused publishes stored nothing')
  } finally {
    h.close()
  }
})

test('C3: bounded bytes, the task-revision CAS, the lease and the server actor all fail closed', async () => {
  const h = await harness()
  try {
    const oversized = new Uint8Array(contracts.PUBLISH_EVIDENCE_BODY_MAX_BYTES + 1)
    assert.equal(refused(await h.publisher.publishEvidence(publishCommand({ body: oversized }), OWNER, meta('op-big')), 'CONTRACT_MISMATCH').details.reason, 'body-too-large')
    assert.equal(refused(await h.publisher.publishEvidence(publishCommand({ body: new Uint8Array() }), OWNER, meta('op-empty')), 'CONTRACT_MISMATCH').details.reason, 'empty-body')

    // The observed revision is a compare-and-set against the task.
    const stale = refused(await h.publisher.publishEvidence(publishCommand({ expectedTaskRevision: 2 }), OWNER, meta('op-stale')), 'STALE_REVISION')
    assert.deepEqual([stale.details.expected, stale.details.actual], [2, 3])
    const fromMeta = refused(
      await h.publisher.publishEvidence(publishCommand({ operationId: 'op-meta-stale' }), OWNER, meta('op-meta-stale', 'corr', { expectedRevision: 1 })),
      'STALE_REVISION',
    )
    assert.equal(fromMeta.details.actual, 3)
    const published = value(await h.publisher.publishEvidence(publishCommand({ expectedTaskRevision: 3 }), OWNER, meta('op-ok')))
    assert.equal(published.publication.taskRevision, 3)

    // The actor is the server's: it must be a valid established owner.
    refused(await h.publisher.publishEvidence(publishCommand({ operationId: 'op-actor' }), { kind: 'agent', id: 'mallory' }, meta('op-actor')), 'SECURITY_DENIED')
    refused(await h.publisher.publishEvidence(publishCommand({ operationId: 'op-actor-2' }), { kind: 'owner', id: '  ' }, meta('op-actor-2')), 'SECURITY_DENIED')

    // The lease fences the write.
    h.setEpoch(undefined)
    assert.equal(refused(await h.publisher.publishEvidence(publishCommand({ operationId: 'op-no-lease' }), OWNER, meta('op-no-lease')), 'LEASE_LOST').details.reason, 'lease-lost')
  } finally {
    h.close()
  }
})

test('C3: a closed store or a missing graph is ADAPTER_UNAVAILABLE, never a silent publish', async () => {
  const closedStore = await harness(tempDir(), { storeClosed: true })
  try {
    assert.equal(refused(await closedStore.publisher.publishEvidence(publishCommand(), OWNER, meta('op-closed')), 'ADAPTER_UNAVAILABLE').details.reason, 'store-unavailable')
    assert.equal(refused(await closedStore.publication.publishDeliverable(deliverableRequest(), meta('op-closed')), 'ADAPTER_UNAVAILABLE').details.reason, 'store-unavailable')
    assert.equal(refused(await closedStore.publication.publicationOf('op-closed', meta('op-closed')), 'ADAPTER_UNAVAILABLE').details.reason, 'store-unavailable')
  } finally {
    closedStore.close()
  }
  const noGraph = await harness(tempDir(), { graphClosed: true })
  try {
    assert.equal(refused(await noGraph.publisher.publishEvidence(publishCommand(), OWNER, meta('op-no-graph')), 'ADAPTER_UNAVAILABLE').details.reason, 'graph-unavailable')
    assert.equal(refused(await noGraph.publication.publishDeliverable(deliverableRequest(), meta('op-no-graph')), 'ADAPTER_UNAVAILABLE').details.reason, 'graph-unavailable')
  } finally {
    noGraph.close()
  }
})

test('C3: a task-level evidence publish records the ledger row and names no attempt', async () => {
  const h = await harness()
  try {
    const command = publishCommand({ attemptId: undefined })
    const published = value(await h.publisher.publishEvidence(command, OWNER, meta('op-task-level')))
    assert.equal(published.publication.attemptId, undefined, 'a task-level publication names no attempt')
    assert.equal(published.publication.taskId, 'T-1')
    assert.equal(h.rows()[0].attempt_id, null)
    assert.equal(h.rows()[0].task_id, 'T-1')
    const artifact = h.state.store.read(reader => evidence.findArtifact(reader, published.artifact.artifactId))
    assert.equal(artifact.metadata.attemptId, undefined)
  } finally {
    h.close()
  }
})

test('C4: publishDeliverable publishes the source artifact with a version, a replay identity and an audit', async () => {
  const h = await harness()
  try {
    putArtifact(h)
    const publication = value(await h.publication.publishDeliverable(deliverableRequest(), meta('op-integrate-1', 'corr', { expectedRevision: 3 })))
    assert.deepEqual(publication, {
      publishId: controller.artifactPublishId('op-integrate-1'),
      operationId: 'op-integrate-1',
      taskId: 'T-1',
      attemptId: 'A-1',
      kind: 'design-doc',
      artifactId: 'doc-1',
      hash: evidence.sha256Hex(contracts.serializePublishEvidenceBody(payloadOf('design-doc'))),
      version: 1,
      taskRevision: 3,
      actor: OWNER,
      createdAt: AT,
    })

    // The ledger row records the server-established publisher; the producing
    // attempt travels in attempt_id.
    const [row] = h.rows()
    assert.equal(row.actor_kind, 'owner')
    assert.equal(row.actor_id, 'owner-1')
    assert.equal(row.attempt_id, 'A-1')
    assert.equal(row.task_revision, 3)
    assert.equal(row.content_type, 'application/json')
    assert.equal(h.state.store.read(reader => evidence.readAuditLog(reader, { type: 'artifact.published' })).length, 1)
    assert.equal(h.events().length, 0)

    // publicationOf is the replay read; an unknown operation answers undefined.
    assert.deepEqual(value(await h.publication.publicationOf('op-integrate-1', meta('op-read'))), publication)
    assert.equal(value(await h.publication.publicationOf('op-never', meta('op-read-2'))), undefined)

    // Replaying the same operation answers the same record and writes nothing.
    assert.deepEqual(value(await h.publication.publishDeliverable(deliverableRequest(), meta('op-integrate-1'))), publication)
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 1)
    assert.equal(h.count("SELECT COUNT(*) AS n FROM audit_events WHERE type = 'artifact.published'"), 1)

    // The same operation with another deliverable is a conflict, never a second row.
    refused(await h.publication.publishDeliverable(deliverableRequest({ kind: 'manual-receipt' }), meta('op-integrate-1')), 'TASK_CONFLICT')
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 1)
  } finally {
    h.close()
  }
})

test('C4: versions increment per (task, kind) and the same bytes are never published twice', async () => {
  const h = await harness()
  try {
    putArtifact(h, { artifactId: 'doc-v1' })
    h.clock.advance(1)
    const first = value(await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-integrate-1' }), meta('op-integrate-1')))
    assert.equal(first.version, 1)

    h.clock.advance(1)
    putArtifact(h, { artifactId: 'doc-v2', bytes: new TextEncoder().encode('{"schema":"mywork.publish.design-doc/v1","taskId":"T-1","title":"v2","body":"The plan, revised.","operationId":"op-artifact","actor":{"kind":"owner","id":"owner-1"},"at":10000}') })
    const second = value(await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-integrate-2' }), meta('op-integrate-2')))
    assert.equal(second.version, 2)
    assert.equal(second.artifactId, 'doc-v2')

    // The same bytes as version 1, under another artifact id, are already
    // published: the first record stands and no version is invented.
    h.clock.advance(1)
    putArtifact(h, { artifactId: 'doc-v1-copy' })
    const idempotent = value(await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-integrate-3' }), meta('op-integrate-3')))
    assert.equal(idempotent.version, 1)
    assert.equal(idempotent.publishId, first.publishId)
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 2)
    assert.equal(h.count("SELECT COUNT(*) AS n FROM audit_events WHERE type = 'artifact.published'"), 2)
  } finally {
    h.close()
  }
})

test('C4: the source artifact must exist, belong to the task/attempt/workspace and be the requested kind', async () => {
  const h = await harness()
  try {
    assert.equal(
      refused(await h.publication.publishDeliverable(deliverableRequest(), meta('op-missing')), 'CONTRACT_MISMATCH').details.reason,
      'source-artifact-missing',
    )

    // Another attempt's artifact is not this attempt's source.
    putArtifact(h, { artifactId: 'doc-other-attempt', attemptId: 'A-2' })
    assert.equal(
      refused(await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-other-attempt' }), meta('op-other-attempt')), 'CONTRACT_MISMATCH').details.reason,
      'source-artifact-missing',
    )

    // The workspace scope is the task's, not the request's.
    putArtifact(h, { artifactId: 'doc-ws' })
    assert.equal(
      refused(await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-ws', workspaceId: 'W-2' }), meta('op-ws')), 'SECURITY_DENIED').details.reason,
      'foreign-workspace',
    )

    // `diff` is the code deliverable and lands through Git: never a publication.
    assert.equal(
      refused(await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-diff', kind: 'diff' }), meta('op-diff')), 'CONTRACT_MISMATCH').details.reason,
      'kind-not-allowed',
    )

    // A task-level (no attempt) artifact is a legitimate source: an operator
    // receipt may be produced outside the attempt it attests.
    putArtifact(h, { artifactId: 'receipt-task-level', kind: 'manual-receipt', attemptId: undefined })
    const taskLevel = value(await h.publication.publishDeliverable(
      deliverableRequest({ operationId: 'op-task-level', kind: 'manual-receipt' }),
      meta('op-task-level'),
    ))
    assert.equal(taskLevel.artifactId, 'receipt-task-level')
    assert.equal(taskLevel.version, 1)

    // The worker report is the research/analysis deliverable and is publishable.
    putArtifact(h, {
      artifactId: 'report-1',
      kind: 'worker-report',
      bytes: new TextEncoder().encode('{"schema":"mywork.worker-report/v1","attemptId":"A-1"}'),
    })
    const report = value(await h.publication.publishDeliverable(
      deliverableRequest({ operationId: 'op-report', kind: 'worker-report' }),
      meta('op-report'),
    ))
    assert.equal(report.kind, 'worker-report')
    assert.equal(report.version, 1, 'versions are per kind')
  } finally {
    h.close()
  }
})

test('C4: the task-revision CAS is the port\'s meta.expectedRevision', async () => {
  const h = await harness()
  try {
    putArtifact(h)
    const stale = refused(await h.publication.publishDeliverable(deliverableRequest(), meta('op-stale', 'corr', { expectedRevision: 2 })), 'STALE_REVISION')
    assert.deepEqual([stale.details.expected, stale.details.actual], [2, 3])
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 0, 'a stale publish wrote nothing')
    value(await h.publication.publishDeliverable(deliverableRequest(), meta('op-ok', 'corr', { expectedRevision: 3 })))
    assert.equal(h.rows()[0].task_revision, 3)
  } finally {
    h.close()
  }
})

test('C4: the publisher identity is established at wiring and must be the owner actor', async () => {
  assert.throws(
    () => controller.createArtifactPublication({
      store: () => undefined,
      graph: () => undefined,
      clock: manualClock(),
      publisher: { kind: 'worker', id: 'A-1' },
    }),
    TypeError,
  )
  const h = await harness(tempDir(), { publisher: { kind: 'owner', id: 'owner-9' } })
  try {
    putArtifact(h)
    const publication = value(await h.publication.publishDeliverable(deliverableRequest(), meta('op-integrate-1')))
    assert.deepEqual(publication.actor, { kind: 'owner', id: 'owner-9' })
  } finally {
    h.close()
  }
})

test('C4: a published artifact is named by the audit and therefore survives retention', async () => {
  const h = await harness()
  try {
    putArtifact(h)
    const publication = value(await h.publication.publishDeliverable(deliverableRequest(), meta('op-integrate-1')))
    h.state.store.transaction(tx => {
      evidence.markArtifactForDeletion(tx, { artifactId: publication.artifactId, markedAt: AT + 1 })
      const pruned = evidence.pruneArtifacts(tx, { olderThan: Number.MAX_SAFE_INTEGER })
      assert.equal(pruned.deleted, 0, 'an audit entry names the published artifact')
    })
    assert.ok(h.state.store.read(reader => evidence.findArtifact(reader, publication.artifactId)))
  } finally {
    h.close()
  }
})

test('C4: a publication and its artifact survive a cold restart, and the ledger replays', async () => {
  const dir = tempDir()
  let first
  let h = await harness(dir)
  try {
    putArtifact(h)
    first = value(await h.publication.publishDeliverable(deliverableRequest(), meta('op-integrate-1')))
  } finally {
    h.close()
  }
  h = await harness(dir)
  try {
    assert.deepEqual(value(await h.publication.publicationOf('op-integrate-1', meta('op-read'))), first)
    assert.deepEqual(value(await h.publication.publishDeliverable(deliverableRequest(), meta('op-integrate-1'))), first)
    const artifact = h.state.store.read(reader => evidence.findArtifact(reader, first.artifactId))
    assert.equal(artifact.ref.hash, first.hash)
  } finally {
    h.close()
  }
})

// ---------------------------------------------------------------------------
// C-review delta: cross-seam handoff (F1), identity (F3/F5), attempt scope (F4),
// replay before CAS (F6)
// ---------------------------------------------------------------------------

test('F1: a cross-seam publication of operator-published bytes returns the operator record and writes no second row', async () => {
  const h = await harness()
  try {
    // The normal `document` flow: the operator publishes the design document
    // through the evidence command, then the integrator publishes the same
    // deliverable.
    const operatorCommand = publishCommand({ operationId: 'op-operator-publish' })
    const operator = value(await h.publisher.publishEvidence(operatorCommand, OWNER, meta('op-operator-publish')))
    const integration = value(await h.publication.publishDeliverable(
      deliverableRequest({ operationId: 'op-integrate-1' }),
      meta('op-integrate-1'),
    ))
    assert.deepEqual(integration, operator.publication, 'the publication returned is the operator\'s record')
    assert.equal(integration.operationId, 'op-operator-publish')
    assert.equal(integration.version, operator.publication.version)
    assert.equal(integration.hash, operator.publication.hash)
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 1, 'no second row was minted')
    assert.equal(
      value(await h.publication.publicationOf('op-integrate-1', meta('op-read'))),
      undefined,
      'the integration operation has no row of its own — replay/finalize must use the returned publication',
    )

    // The same handoff for a `manual` receipt.
    const manualOperator = value(await h.publisher.publishEvidence(
      publishCommand({ kind: 'manual-receipt', operationId: 'op-operator-manual' }),
      OWNER,
      meta('op-operator-manual'),
    ))
    const manualIntegration = value(await h.publication.publishDeliverable(
      deliverableRequest({ operationId: 'op-integrate-manual', kind: 'manual-receipt' }),
      meta('op-integrate-manual'),
    ))
    assert.deepEqual(manualIntegration, manualOperator.publication)
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 2, 'one row per published deliverable')
    // A replay of the integration operation answers the same (operator) record again.
    assert.deepEqual(
      value(await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-integrate-1' }), meta('op-integrate-1'))),
      operator.publication,
    )
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 2)
  } finally {
    h.close()
  }
})

test('F3: the payload actor is compared field by field, so a valid {id, kind} order is accepted', async () => {
  const h = await harness()
  try {
    const command = publishCommand({ identity: { actor: { id: 'owner-1', kind: 'owner' } } })
    // The serialized document really carries the reversed key order…
    assert.equal(new TextDecoder().decode(command.body).includes('"actor":{"id":"owner-1","kind":"owner"}'), true)
    // …and the publisher accepts it: property order is not part of the schema.
    const published = value(await h.publisher.publishEvidence(command, OWNER, meta('op-reversed-actor')))
    assert.equal(published.publication.actor.id, 'owner-1')
    // A genuinely foreign actor is still refused.
    const foreign = refused(
      await h.publisher.publishEvidence(
        publishCommand({ operationId: 'op-foreign-actor', identity: { actor: { kind: 'owner', id: 'mallory' } } }),
        OWNER,
        meta('op-foreign-actor'),
      ),
      'CONTRACT_MISMATCH',
    )
    assert.deepEqual(foreign.details.fields, ['actor'])
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 1)
  } finally {
    h.close()
  }
})

test('F4: publishDeliverable refuses a missing, foreign or live attempt instead of attributing a false record', async () => {
  const h = await harness()
  try {
    putArtifact(h)

    const missing = refused(
      await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-missing-attempt', attemptId: 'A-NOPE' }), meta('op-missing-attempt')),
      'CONTRACT_MISMATCH',
    )
    assert.equal(missing.details.reason, 'attempt-not-found')

    insertAttempt(h.state, { attemptId: 'A-FOREIGN', taskId: 'T-2' })
    assert.equal(
      refused(await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-foreign-attempt', attemptId: 'A-FOREIGN' }), meta('op-foreign-attempt')), 'SECURITY_DENIED').details.reason,
      'foreign-attempt',
    )

    insertAttempt(h.state, { attemptId: 'A-FOREIGN-WS', workspaceId: 'W-2' })
    assert.equal(
      refused(await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-foreign-ws', attemptId: 'A-FOREIGN-WS' }), meta('op-foreign-ws')), 'SECURITY_DENIED').details.reason,
      'foreign-workspace',
    )

    insertAttempt(h.state, { attemptId: 'A-LIVE', state: 'running', settledAt: null })
    const live = refused(
      await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-live-attempt', attemptId: 'A-LIVE' }), meta('op-live-attempt')),
      'TASK_CONFLICT',
    )
    assert.equal(live.details.reason, 'attempt-not-settled')
    assert.equal(live.details.state, 'running')

    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 0, 'no false attribution was recorded')
    assert.equal(h.count("SELECT COUNT(*) AS n FROM audit_events WHERE type = 'artifact.published'"), 0)

    // The settled attempt still publishes.
    assert.equal(value(await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-settled-attempt' }), meta('op-settled-attempt'))).attemptId, 'A-1')
  } finally {
    h.close()
  }
})

test('F5: a payload naming a foreign operation cannot be laundered through an already-published row', async () => {
  const h = await harness()
  try {
    const firstCommand = publishCommand({ operationId: 'op-first' })
    const first = value(await h.publisher.publishEvidence(firstCommand, OWNER, meta('op-first')))

    // The bytes are already published, but they name `op-first`: publishing them
    // under `op-second` must be refused by the carrier check, not answered with
    // the first operation's record.
    const refusedIdentity = refused(
      await h.publisher.publishEvidence(
        publishCommand({ operationId: 'op-second', body: firstCommand.body }),
        OWNER,
        meta('op-second'),
      ),
      'CONTRACT_MISMATCH',
    )
    assert.equal(refusedIdentity.details.reason, 'payload-identity-mismatch')
    assert.deepEqual(refusedIdentity.details.fields, ['operationId'])
    assert.equal(h.count('SELECT COUNT(*) AS n FROM artifact_publish'), 1, 'the shortcut did not launder the foreign body')
    assert.equal(
      value(await h.publication.publicationOf('op-second', meta('op-read'))),
      undefined,
    )
    assert.deepEqual(
      value(await h.publisher.publishEvidence(firstCommand, OWNER, meta('op-first'))),
      first,
      'the true replay still answers the stored record',
    )
  } finally {
    h.close()
  }
})

test('F6: a replayed operation answers its record before the task-revision CAS (both seams)', async () => {
  const h = await harness()
  try {
    // Evidence seam: publish at revision 3, move the task on, replay with the old observation.
    const command = publishCommand({ operationId: 'op-evidence', expectedTaskRevision: 3 })
    const first = value(await h.publisher.publishEvidence(command, OWNER, meta('op-evidence')))
    setTaskRevision(h, 4)
    assert.deepEqual(
      value(await h.publisher.publishEvidence(command, OWNER, meta('op-evidence'))),
      first,
      'a replay is not refused as STALE_REVISION',
    )
    // A genuinely new publication at the stale observation is still stale.
    assert.equal(
      refused(
        await h.publisher.publishEvidence(publishCommand({ operationId: 'op-new-stale', expectedTaskRevision: 3 }), OWNER, meta('op-new-stale')),
        'STALE_REVISION',
      ).details.actual,
      4,
    )

    // Deliverable seam: same order of checks. The source artifact is a distinct,
    // newer design document (not the evidence seam's bytes), so this publication
    // gets a row of its own rather than the F1 same-content handoff.
    h.clock.advance(1)
    putArtifact(h, {
      artifactId: 'doc-f6',
      bytes: contracts.serializePublishEvidenceBody(payloadOf('design-doc', { operationId: 'op-artifact-f6' }, { title: 'F6', body: 'Distinct deliverable.' })),
    })
    const deliverable = value(await h.publication.publishDeliverable(
      deliverableRequest({ operationId: 'op-integration' }),
      meta('op-integration', 'corr', { expectedRevision: 4 }),
    ))
    setTaskRevision(h, 5)
    assert.deepEqual(
      value(await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-integration' }), meta('op-integration', 'corr', { expectedRevision: 4 }))),
      deliverable,
      'a replay is not refused as STALE_REVISION',
    )
    assert.equal(
      refused(
        await h.publication.publishDeliverable(deliverableRequest({ operationId: 'op-new-integration' }), meta('op-new-integration', 'corr', { expectedRevision: 4 })),
        'STALE_REVISION',
      ).details.actual,
      5,
    )
  } finally {
    h.close()
  }
})
