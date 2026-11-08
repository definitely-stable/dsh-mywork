import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { repoRoot, storage } from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)
const route = (provider = 'one') => ({ provider, model: 'model' })

async function fixture(name, cap = { one: 2 }) {
  const dir = join(repoRoot, '.tmp', 'model-request-call', name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const version = Math.max(...storage.MYWORK_MIGRATIONS.map(migration => migration.version)) + 1
  const migrations = storage.canonicalMigrations([
    storage.MYWORK_MIGRATIONS,
    [controller.createModelRequestMigration(version), controller.createModelRequestCallMigration(version + 1)],
  ])
  const store = await storage.openStore({ path: join(dir, 'book.sqlite'), migrations })
  let now = 100
  const clock = { now: () => now, sleep: async () => {} }
  const validations = []
  const manager = () => controller.createModelRequestCalls({
    store: () => store, clock, providerConcurrency: cap,
    validateDispatch(tx, call) {
      validations.push(call.requestKey)
      assert.ok(tx.get('SELECT request_key FROM model_request WHERE request_key = ?', call.requestKey))
    },
  })
  function request(key, workspace = 'workspace') {
    store.transaction(tx => {
      tx.run('INSERT OR IGNORE INTO model_session VALUES (?, ?, ?, ?, ?)', key, key, key, workspace, now)
      tx.run(`INSERT INTO model_request
        (request_key, session_id, owner_session_id, attempt_id, task_id, workspace_id, turn, step, state, reserved_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, 0, 'reserved', ?)`, key, key, key, key, key, workspace, now)
    })
    return key
  }
  const calls = manager()
  return { store, migrations, calls, manager, request, validations, setNow(value) { now = value },
    row(identity) { return store.read(reader => reader.get('SELECT * FROM model_request_call WHERE request_key = ? AND ordinal = ?', identity.requestKey, identity.ordinal)) },
    close() { calls.shutdown(); store.close() },
  }
}

test('call migration is frozen, allocated, and validates its identity', () => {
  assert.throws(() => controller.createModelRequestCallMigration(0), TypeError)
  const migration = controller.createModelRequestCallMigration(100)
  assert.equal(migration.name, 'model-request-call')
  assert.equal(Object.isFrozen(migration), true)
})

test('queue wait and downstream wall time are separate; close is idempotent', async () => {
  const f = await fixture('wall')
  try {
    const id = f.calls.queue({ requestKey: f.request('a'), route: route() })
    assert.equal(f.row(id).provider, 'one')
    assert.equal(f.row(id).model, 'model')
    f.setNow(130)
    await f.calls.acquire(id)
    f.setNow(200)
    f.calls.close(id, 'completed')
    f.setNow(900)
    f.calls.close(id, 'error')
    assert.equal(f.row(id).queue_wait_ms, 30)
    assert.equal(f.row(id).wall_time_ms, 70)
    assert.equal(f.row(id).outcome, 'completed')
    assert.equal(f.row(id).closed_at, 200)
  } finally { f.close() }
})

test('provider FIFO and capacity span workspaces and independent manager instances', async () => {
  const f = await fixture('fifo')
  const other = f.manager()
  try {
    const a = f.calls.queue({ requestKey: f.request('a', 'first'), route: route() })
    const b = other.queue({ requestKey: f.request('b', 'second'), route: route() })
    const c = f.calls.queue({ requestKey: f.request('c', 'third'), route: route() })
    await f.calls.acquire(a)
    let cDispatched = false
    const third = f.calls.acquire(c).then(() => { cDispatched = true })
    await other.acquire(b)
    assert.equal(cDispatched, false)
    assert.equal(f.calls.diagnostics().providers.find(p => p.provider === 'one').active, 2)
    f.calls.close(a)
    await third
    assert.equal(f.calls.diagnostics().providers.find(p => p.provider === 'one').peakConcurrency, 2)
    f.calls.close(c)
    f.calls.close(b)
  } finally { other.shutdown(); f.close() }
})

test('queue abort never dispatches and abort alone does not release an active slot', async () => {
  const f = await fixture('abort', { one: 1 })
  try {
    const activeSignal = new AbortController()
    const a = f.calls.queue({ requestKey: f.request('a'), route: route(), signal: activeSignal.signal })
    await f.calls.acquire(a)
    activeSignal.abort()
    assert.equal(f.row(a).state, 'active')
    const queuedSignal = new AbortController()
    const b = f.calls.queue({ requestKey: f.request('b'), route: route(), signal: queuedSignal.signal })
    const pending = assert.rejects(f.calls.acquire(b), /abort|cancel|closed/i)
    queuedSignal.abort()
    await pending
    assert.equal(f.row(b).outcome, 'not-dispatched')
    assert.equal(f.row(b).dispatched_at, null)
    assert.equal(f.calls.diagnostics().providers[0].active, 1)
    f.calls.close(a, 'cancelled')
    assert.equal(f.calls.diagnostics().providers[0].active, 0)
  } finally { f.close() }
})

test('abort, shutdown, and failed completion preserve durable admission across store failures', async () => {
  for (const failure of ['missing', 'closed', 'unreadable']) {
    const f = await fixture(`abort-store-${failure}`, { one: 1 })
    try {
      for (const name of ['active', 'cancelled', 'shutdown', 'reentrant', 'failed-close', 'after-close']) f.request(name)
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict'
        import { createModelRequestCalls } from './packages/controller/lib/index.js'
        import * as controller from './packages/controller/lib/index.js'
        import * as storage from './packages/storage/lib/index.js'
        const version = Math.max(...storage.MYWORK_MIGRATIONS.map(m => m.version)) + 1
        const migrations = storage.canonicalMigrations([storage.MYWORK_MIGRATIONS,
          [controller.createModelRequestMigration(version), controller.createModelRequestCallMigration(version + 1)]])
        let durable = await storage.openStore({ path: ${JSON.stringify(f.store.path)}, migrations })
        let current = durable
        const calls = createModelRequestCalls({ store: () => current,
          providerConcurrency: { one: 1 }, validateDispatch() {} })
        const route = { provider: 'one', model: 'model' }
        const activeSignal = new AbortController()
        const active = calls.queue({ requestKey: 'active', route, signal: activeSignal.signal })
        await calls.acquire(active)
        const signal = new AbortController()
        const cancelled = calls.queue({ requestKey: 'cancelled', route, signal: signal.signal })
        const shutdown = calls.queue({ requestKey: 'shutdown', route })
        if (${JSON.stringify(failure)} === 'missing') current = undefined
        else if (${JSON.stringify(failure)} === 'closed') durable.close()
        else current = { transaction() { throw new Error('store unreadable') } }
        signal.abort()
        activeSignal.abort()
        await new Promise(resolve => setTimeout(resolve, 20))
        if (${JSON.stringify(failure)} === 'closed') durable = await storage.openStore({ path: ${JSON.stringify(f.store.path)}, migrations })
        const row = id => durable.read(reader => reader.get('SELECT * FROM model_request_call WHERE request_key = ? AND ordinal = ?', id.requestKey, id.ordinal))
        assert.equal(row(cancelled).state, 'queued')
        assert.equal(row(cancelled).dispatched_at, null)
        assert.equal(row(active).state, 'active')
        current = durable
        calls.close(active, 'cancelled')
        await assert.rejects(calls.acquire(cancelled), /abort|cancel|closed/i)
        assert.equal(row(cancelled).outcome, 'not-dispatched')
        assert.equal(row(cancelled).dispatched_at, null)
        current = undefined
        assert.doesNotThrow(() => calls.shutdown())
        assert.doesNotThrow(() => calls.shutdown())
        assert.equal(row(shutdown).state, 'queued')
        current = durable
        await assert.rejects(calls.acquire(shutdown), /shutdown|closed/i)
        calls.recover()
        assert.equal(row(shutdown).outcome, 'not-dispatched')
        const reentrantSignal = new AbortController()
        const guarded = createModelRequestCalls({ store: () => durable,
          validateDispatch() { reentrantSignal.abort() } })
        const reentrant = guarded.queue({ requestKey: 'reentrant', route, signal: reentrantSignal.signal })
        await assert.rejects(guarded.acquire(reentrant), /cancel/i)
        assert.equal(row(reentrant).outcome, 'not-dispatched')
        assert.equal(row(reentrant).dispatched_at, null)
        guarded.shutdown()
        const closing = createModelRequestCalls({ store: () => current,
          providerConcurrency: { one: 1 }, validateDispatch() {} })
        const finishingSignal = new AbortController()
        const finishing = closing.queue({ requestKey: 'failed-close', route, signal: finishingSignal.signal })
        await closing.acquire(finishing)
        finishingSignal.abort()
        closing.recover()
        assert.equal(row(finishing).state, 'active')
        current = undefined
        assert.throws(() => closing.close(finishing), /store unavailable/)
        assert.equal(row(finishing).state, 'active')
        current = durable
        closing.recover()
        assert.equal(row(finishing).state, 'unknown')
        assert.equal(closing.diagnostics().providers[0].unknown, 1)
        const next = closing.queue({ requestKey: 'after-close', route })
        const waiting = closing.acquire(next)
        assert.equal(row(next).state, 'queued')
        closing.recover({ isQuiescent: call => call.requestKey === finishing.requestKey })
        await waiting
        assert.equal(row(finishing).outcome, 'recovered-quiescent')
        assert.equal(row(finishing).wall_time_ms, null)
        closing.close(next)
        closing.shutdown()
        durable.close()
      `], { cwd: repoRoot, encoding: 'utf8', timeout: 10_000 })
      assert.equal(child.status, 0, `${failure}: ${child.error ?? child.stderr}`)
    } finally { f.close() }
  }
})

test('different providers are independent and no configured cap is explicit', async () => {
  const f = await fixture('providers', { one: 1 })
  try {
    const a = f.calls.queue({ requestKey: f.request('a'), route: route() })
    const b = f.calls.queue({ requestKey: f.request('b'), route: route('two') })
    await f.calls.acquire(a)
    await f.calls.acquire(b)
    const two = f.calls.diagnostics().providers.find(p => p.provider === 'two')
    assert.equal(two.configured, null)
    assert.equal(two.enforced, false)
    f.calls.close(a)
    f.calls.close(b)
  } finally { f.close() }
})

test('retries receive new ordinals and stale close cannot release the new call', async () => {
  const f = await fixture('retry', { one: 1 })
  try {
    const key = f.request('a')
    const a = f.calls.queue({ requestKey: key, route: route() })
    await f.calls.acquire(a)
    f.calls.close(a, 'error')
    const b = f.calls.queue({ requestKey: key, route: route() })
    assert.equal(b.ordinal, a.ordinal + 1)
    await f.calls.acquire(b)
    f.calls.close(a)
    assert.equal(f.row(b).state, 'active')
    f.calls.close(b)
  } finally { f.close() }
})

test('recovery preserves unknown capacity until positive proof; current local calls stay active', async () => {
  const f = await fixture('recovery', { one: 1 })
  const restarted = f.manager()
  try {
    const a = f.calls.queue({ requestKey: f.request('a'), route: route() })
    await f.calls.acquire(a)
    f.calls.recover()
    assert.equal(f.row(a).state, 'active')
    restarted.recover()
    assert.equal(f.row(a).state, 'unknown')
    const b = restarted.queue({ requestKey: f.request('b'), route: route() })
    let dispatched = false
    const pending = restarted.acquire(b).then(() => { dispatched = true })
    await Promise.resolve()
    assert.equal(dispatched, false)
    restarted.recover({ isQuiescent: call => call.requestKey === 'a' })
    await pending
    assert.equal(f.row(a).wall_time_ms, null)
    assert.equal(f.calls.diagnostics().wallTimeComplete, false)
    restarted.close(b)
  } finally { restarted.shutdown(); f.close() }
})

test('clock reversal produces unknown duration and shutdown cancels waiting calls', async () => {
  const f = await fixture('clock', { one: 1 })
  try {
    const a = f.calls.queue({ requestKey: f.request('a'), route: route() })
    f.setNow(90)
    await f.calls.acquire(a)
    assert.equal(f.row(a).queue_wait_ms, null)
    const b = f.calls.queue({ requestKey: f.request('b'), route: route() })
    const waiting = assert.rejects(f.calls.acquire(b), /abort|cancel|closed|shutdown/i)
    f.calls.shutdown()
    await waiting
    assert.equal(f.row(a).state, 'active')
    assert.equal(f.row(b).outcome, 'not-dispatched')
    assert.throws(() => f.calls.queue({ requestKey: 'a', route: route() }), /shutdown|closed/i)
    f.setNow(80)
    f.calls.close(a, 'error')
    assert.equal(f.row(a).wall_time_ms, null)
  } finally { f.close() }
})

test('dispatch revalidates the durable reservation after waiting and refuses invalid routes', async () => {
  const f = await fixture('validation')
  const guarded = controller.createModelRequestCalls({ store: () => f.store,
    validateDispatch() { throw new Error('owner no longer current') },
  })
  try {
    const a = guarded.queue({ requestKey: f.request('a'), route: route() })
    await assert.rejects(guarded.acquire(a), /owner no longer current/)
    assert.equal(f.row(a).outcome, 'not-dispatched')
    assert.throws(() => guarded.queue({ requestKey: 'a', route: route('') }), /route|provider/i)
  } finally { guarded.shutdown(); f.close() }
})

test('a second SQLite connection cannot bypass unknown capacity after restart', async () => {
  const f = await fixture('connections', { one: 1 })
  const secondStore = await storage.openStore({ path: f.store.path, migrations: f.migrations })
  const restarted = controller.createModelRequestCalls({ store: () => secondStore,
    providerConcurrency: { one: 1 }, validateDispatch() {}, clock: { now: () => 200, sleep: async () => {} },
  })
  try {
    const a = f.calls.queue({ requestKey: f.request('a'), route: route() })
    await f.calls.acquire(a)
    f.calls.shutdown()
    restarted.recover()
    assert.equal(f.row(a).state, 'unknown')
    assert.equal(restarted.diagnostics().providers[0].unknown, 1)
    const b = restarted.queue({ requestKey: f.request('b'), route: route() })
    const waiting = restarted.acquire(b)
    assert.equal(f.row(b).state, 'queued')
    restarted.recover({ isComplete: call => call.requestKey === 'a' })
    await waiting
    assert.equal(f.row(a).closed_at, null)
    assert.equal(f.row(b).state, 'active')
    restarted.close(b)
  } finally { restarted.shutdown(); secondStore.close(); f.close() }
})

test('reservation is checked after the queue wait and no denied call reaches active', async () => {
  const f = await fixture('after-wait', { one: 1 })
  let valid = true
  const guarded = controller.createModelRequestCalls({ store: () => f.store, providerConcurrency: { one: 1 },
    validateDispatch() { if (!valid) throw new Error('reservation revoked') },
  })
  try {
    const a = f.calls.queue({ requestKey: f.request('a'), route: route() })
    await f.calls.acquire(a)
    const b = guarded.queue({ requestKey: f.request('b'), route: route() })
    const pending = assert.rejects(guarded.acquire(b), /reservation revoked/)
    valid = false
    f.calls.close(a)
    await pending
    assert.equal(f.row(b).state, 'closed')
    assert.equal(f.row(b).dispatched_at, null)
    assert.equal(f.row(b).outcome, 'not-dispatched')
  } finally { guarded.shutdown(); f.close() }
})

test('pre-aborted queues and orphaned queued rows never become dispatched', async () => {
  const f = await fixture('queued-recovery')
  const restarted = f.manager()
  try {
    const signal = new AbortController()
    signal.abort()
    const a = f.calls.queue({ requestKey: f.request('a'), route: route(), signal: signal.signal })
    await assert.rejects(f.calls.acquire(a), /cancel|closed/i)
    assert.equal(f.row(a).outcome, 'not-dispatched')
    const b = f.calls.queue({ requestKey: f.request('b'), route: route() })
    restarted.recover()
    await assert.rejects(f.calls.acquire(b), /cancel|closed/i)
    assert.equal(f.row(b).dispatched_at, null)
    assert.equal(f.row(b).outcome, 'not-dispatched')
  } finally { restarted.shutdown(); f.close() }
})

test('duplicate acquisition cannot dispatch twice and invalid configured caps are rejected', async () => {
  const f = await fixture('duplicate')
  try {
    for (const cap of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => controller.createModelRequestCalls({ store: () => f.store,
        providerConcurrency: { one: cap }, validateDispatch() {},
      }), /positive safe integers/)
    }
    const a = f.calls.queue({ requestKey: f.request('a'), route: route() })
    await f.calls.acquire(a)
    await assert.rejects(f.calls.acquire(a), /already dispatched/)
    assert.equal(f.row(a).state, 'active')
    assert.equal(f.validations.length, 1)
    f.calls.close(a)
  } finally { f.close() }
})
