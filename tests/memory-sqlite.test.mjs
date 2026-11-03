/**
 * The durable memory provider (§23.8, T06-B): the native provider's semantics
 * over MyWork's SQLite store, so retained memory, the record id sequence and
 * the §35 memory revisions survive a restart.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { adapterSdk, adapterTesting, contracts, core, memoryNative, storage } from './lib/fixtures.mjs'
import { controller, openState, tempDir } from './lib/board-state.mjs'

const NOW = 1_000
const WORKSPACE = { type: 'workspace', id: 'w1' }
const OTHER = { type: 'workspace', id: 'w2' }

/** Operation identity of a memory write. */
function meta(operationId = 'op-memory') {
  return core.defineOperationMeta({ operationId, correlationId: 'corr-memory' })
}

/** A proposal with the defaults the fabric accepts. */
function proposal(overrides = {}) {
  return {
    statement: 'A retry after the first timeout succeeded.',
    scope: WORKSPACE,
    kind: 'experience',
    sources: [{ uri: 'session:abc#turn-4', revision: '9', type: 'session' }],
    createdBy: { component: 'worker', run: 'run-1' },
    trust: 'high',
    ...overrides,
  }
}

/** A fabric that writes the workspace scope to `provider`, with its durable sources when it has them. */
function fabricOver(provider) {
  return core.createMemoryFabric({
    providers: [{ provider: provider.provider, port: provider }],
    policy: { routes: [{ match: { scope: 'workspace' }, primary: provider.provider, optional: false }], timeoutMs: 1_000, diagnosticLimit: 20 },
    ...(provider.nextId === undefined ? {} : { nextId: () => provider.nextId(), revisions: provider.revisions }),
  })
}

/** Retain through a fabric and return the stored record. */
async function retain(fabric, overrides = {}, operationId = 'op-memory') {
  const result = await fabric.retain({ proposal: proposal(overrides), meta: meta(operationId), nowMs: NOW })
  assert.equal(result.ok, true, result.message ?? '')
  return result.record
}

test('T06-B: the memory tables come from the allocator, after every schema already numbered', async () => {
  const state = await openState(tempDir())
  try {
    // Later allocations may follow it; what matters is that its number is the allocator's.
    const entry = state.store.migrations.find(migration => migration.name === memoryNative.MEMORY_SCHEMA_NAME)
    assert.ok(entry, 'the memory schema is in the journal')
    assert.equal(entry.version, state.allocator.allocate({ key: memoryNative.MEMORY_ALLOCATION_KEY }))
    const numbered = state.store.migrations.filter(migration => migration.version < entry.version)
    assert.ok(numbered.some(migration => migration.name === 'team-state'), 'it comes after the fixed schemas')
    for (const table of [memoryNative.MEMORY_RECORD_TABLE, memoryNative.MEMORY_SEQUENCE_TABLE, memoryNative.MEMORY_REVISION_TABLE]) {
      assert.ok(state.store.read(reader => reader.get("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?", table)), table)
    }
  } finally {
    state.close()
  }
})

test('T06-B: the provider passes the registry contract and the §39 memory suite', async () => {
  const state = await openState(tempDir())
  const bare = await storage.openStore({ path: `${tempDir()}/bare.sqlite`, migrations: controller.MYWORK_DATABASE_MIGRATIONS })
  const foreign = await openState(tempDir())
  try {
    const provider = memoryNative.createSqliteMemoryProvider({ store: state.store })
    // A store written by another record format: the suite expects it refused, not decoded.
    const mismatched = () => {
      const port = memoryNative.createSqliteMemoryProvider({ store: foreign.store, provider: 'foreign' })
      foreign.store.transaction(tx => tx.run(
        `INSERT OR IGNORE INTO memory_record (provider, memory_id, scope_key, kind, status, fingerprint, content_hash, retained_at, format, document)
         VALUES ('foreign', 'm-v2', ?, 'experience', 'active', 'f', 'h', 1, 'mywork.memory-record/v2', '{}')`,
        contracts.memoryScopeKey(WORKSPACE),
      ))
      return port
    }
    const registration = {
      kind: 'memory',
      id: 'native-sqlite',
      contractVersion: 'memory/v1',
      capabilities: { reflect: true, resolve: true },
      create: () => provider,
    }
    const report = await adapterSdk.runConformance({
      kind: 'memory',
      adapterId: 'native-sqlite',
      contractVersion: 'memory/v1',
      clock: new adapterTesting.FakeClock(1_000),
      checks: [
        ...adapterSdk.commonAdapterChecks({ registration, context: undefined }),
        ...adapterSdk.memoryChecks({
          provider,
          idPrefix: 'sqlite-conformance',
          // The store has no tables: an absent backend, not an empty one.
          unavailable: () => memoryNative.createSqliteMemoryProvider({ store: bare }),
          mismatched,
        }),
      ],
    })
    const failed = report.results.filter(result => result.status === 'failed')
    assert.deepEqual(failed, [], JSON.stringify(failed, undefined, 2))
    const skipped = report.results.filter(result => result.status === 'skipped').map(result => result.name)
    // Two honest skips: the provider declares no capability as false, and SQLite
    // calls run on this thread and cannot wait on a backend, so there is no
    // deadline to declare. Every other check ran, the outage and the foreign
    // record format included.
    assert.deepEqual(skipped, ['a capability declared false is refused as CAPABILITY_UNSUPPORTED', 'timeouts'])
  } finally {
    state.close()
    bare.close()
    foreign.close()
  }
})

test('T06-B: retained memory, the id sequence and the revisions survive a restart', async () => {
  const dir = tempDir()
  let state = await openState(dir)
  let first
  try {
    const provider = memoryNative.createSqliteMemoryProvider({ store: state.store })
    first = await retain(fabricOver(provider))
    assert.equal(first.id, 'mem-native-sqlite-1')
  } finally {
    state.close()
  }
  state = await openState(dir)
  try {
    const provider = memoryNative.createSqliteMemoryProvider({ store: state.store })
    const fabric = fabricOver(provider)
    const recalled = await fabric.recall({ scopes: [WORKSPACE], nowMs: NOW })
    assert.equal(recalled.ok, true)
    assert.deepEqual(recalled.records.map(record => record.id), [first.id], 'the record outlived the process')
    assert.deepEqual(await provider.resolve(first.id), first)
    // A fresh fabric over the same store mints the next id, not the first one
    // again — which the store would refuse as a conflict.
    const second = await retain(fabric, { statement: 'Pin the base commit before the worktree is created.' }, 'op-second')
    assert.equal(second.id, 'mem-native-sqlite-2')
    // Revisions continue too: the old fingerprint keeps its number, the new one gets the next.
    assert.equal(provider.revisions.revisionOf(first.fingerprint), first.revision)
    assert.equal(second.revision, first.revision + 1)
    assert.equal(provider.revisions.size(), 2)
  } finally {
    state.close()
  }
})

test('T06-B: a record\'s content is immutable, as in the native provider — the same writes, the same answers', async () => {
  const state = await openState(tempDir())
  try {
    const durable = memoryNative.createSqliteMemoryProvider({ store: state.store })
    const native = memoryNative.createNativeMemoryProvider()
    const answers = []
    for (const port of [native, durable]) {
      const fabric = fabricOver(port.nextId === undefined ? Object.assign(port, {}) : port)
      const record = await retain(fabric)
      const same = { ...record }
      const reinforced = await port.retain({ record: { ...record, reinforcedCount: record.reinforcedCount + 1 }, mode: 'reinforce' })
      await assert.rejects(port.retain({ record: { ...same, statement: 'rewritten' }, mode: 'replace' }), error => error.code === 'TASK_CONFLICT')
      await assert.rejects(port.retain({ record: { ...same, id: 'no-such' }, mode: 'replace' }), error => error.code === 'TASK_CONFLICT')
      const again = await port.retain({ record: same, mode: 'create' })
      const reflected = await port.reflect({ scope: WORKSPACE, nowMs: NOW })
      answers.push({
        created: again.created,
        reinforced: reinforced.record.reinforcedCount,
        statement: (await port.resolve(record.id)).statement,
        reflected: reflected.text,
        elsewhere: (await port.recall({ scopes: [OTHER] })).records.length,
      })
    }
    assert.deepEqual(answers[1], answers[0])
    assert.equal(answers[1].created, false)
  } finally {
    state.close()
  }
})

test('T06-B: two providers in one store keep their records and sequences apart', async () => {
  const state = await openState(tempDir())
  try {
    const left = memoryNative.createSqliteMemoryProvider({ store: state.store, provider: 'left' })
    const right = memoryNative.createSqliteMemoryProvider({ store: state.store, provider: 'right' })
    const written = await retain(fabricOver(left))
    assert.equal(written.id, 'mem-left-1')
    assert.equal(right.nextId(), 'mem-right-1')
    assert.deepEqual((await right.recall({ scopes: [WORKSPACE] })).records, [])
    await assert.rejects(right.resolve(written.id), error => error.code === 'TASK_CONFLICT')
  } finally {
    state.close()
  }
})

test('T06-B: a store that cannot answer is an outage, never an empty memory', async () => {
  const state = await openState(tempDir())
  const provider = memoryNative.createSqliteMemoryProvider({ store: state.store })
  const written = await retain(fabricOver(provider))
  state.close()
  const health = await provider.health()
  assert.equal(health.available, false)
  assert.equal(health.reason, 'store-unavailable')
  await assert.rejects(provider.recall({ scopes: [WORKSPACE] }), error => error.code === 'ADAPTER_UNAVAILABLE')
  await assert.rejects(provider.resolve(written.id), error => error.code === 'ADAPTER_UNAVAILABLE')
  assert.throws(() => provider.nextId(), error => error.code === 'ADAPTER_UNAVAILABLE')
  await assert.rejects(provider.retain({ record: written, mode: 'create' }), error => error.code === 'ADAPTER_UNAVAILABLE')
  await assert.rejects(provider.reflect({ scope: WORKSPACE, nowMs: NOW }), error => error.code === 'ADAPTER_UNAVAILABLE')
  await assert.rejects(provider.recall({ scopes: [], ids: [] }), error => error.code === 'ADAPTER_UNAVAILABLE')
  assert.throws(() => provider.revisions.revisionOf(written.fingerprint), error => error.code === 'ADAPTER_UNAVAILABLE')
  assert.throws(() => provider.revisions.size(), error => error.code === 'ADAPTER_UNAVAILABLE')
})

test('T06-B: a store without the memory schema is an outage even when nothing is asked for', async () => {
  const bare = await storage.openStore({ path: `${tempDir()}/bare.sqlite`, migrations: controller.MYWORK_DATABASE_MIGRATIONS })
  try {
    const provider = memoryNative.createSqliteMemoryProvider({ store: bare })
    await assert.rejects(provider.recall({ scopes: [], ids: [] }), error => error.code === 'ADAPTER_UNAVAILABLE')
  } finally {
    bare.close()
  }
})

test('T06-B: health reports a store that lost any one of the memory tables', async () => {
  for (const table of [memoryNative.MEMORY_SEQUENCE_TABLE, memoryNative.MEMORY_REVISION_TABLE]) {
    const state = await openState(tempDir())
    try {
      const provider = memoryNative.createSqliteMemoryProvider({ store: state.store })
      assert.equal((await provider.health()).available, true)
      state.store.transaction(tx => tx.exec(`DROP TABLE ${table}`))
      const health = await provider.health()
      assert.equal(health.available, false, table)
      assert.equal(health.reason, 'store-unavailable')
    } finally {
      state.close()
    }
  }
})

test('T06-B: a row whose document is not a record of its id is refused by every read, never returned', async () => {
  for (const document of ['null', '{}', '{"id":"mem-native-sqlite-1"}', 'other-id']) {
    const state = await openState(tempDir())
    try {
      const provider = memoryNative.createSqliteMemoryProvider({ store: state.store })
      const written = await retain(fabricOver(provider))
      const stored = document === 'other-id' ? JSON.stringify({ ...written, id: 'mem-native-sqlite-9' }) : document
      state.store.transaction(tx => tx.run('UPDATE memory_record SET document = ? WHERE memory_id = ?', stored, written.id))
      const mismatch = error => error.code === 'CONTRACT_MISMATCH'
      await assert.rejects(provider.resolve(written.id), mismatch, document)
      await assert.rejects(provider.recall({ scopes: [WORKSPACE] }), mismatch, document)
      await assert.rejects(provider.recall({ ids: [written.id] }), mismatch, document)
      await assert.rejects(provider.reflect({ scope: WORKSPACE, nowMs: NOW }), mismatch, document)
      await assert.rejects(provider.retain({ record: written, mode: 'create' }), mismatch, document)
    } finally {
      state.close()
    }
  }
})
