/**
 * T17: one consistent read snapshot for export.
 *
 * `read()` runs each statement in its own implicit transaction; `snapshot()` is
 * the read-only `BEGIN DEFERRED` companion that keeps several statements on one
 * committed state without taking the write lock.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { storage } from '../lib/fixtures.mjs'

const tempDirs = []
function tempDir(prefix = 'dsh-read-snapshot-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

async function open(dir) {
  return storage.openStore({
    path: join(dir, 'controller.sqlite'),
    migrations: storage.canonicalMigrations([storage.MYWORK_MIGRATIONS]),
  })
}

test('T17 snapshot sees one committed state while another writer commits', async () => {
  const dir = tempDir()
  const reader = await open(dir)
  const writer = await open(dir)
  try {
    writer.transaction(tx => {
      tx.run('INSERT INTO inbox_dedup (consumer, event_id, processed_at) VALUES (?, ?, ?)', 'c1', 'before', 100)
    })
    const observed = []
    const result = reader.snapshot(inner => {
      observed.push(Number(inner.get('SELECT COUNT(*) AS n FROM inbox_dedup').n))
      // A writer on another connection commits between the two reads inside the
      // snapshot. WAL lets that commit land; the snapshot must not see it.
      writer.transaction(tx => {
        tx.run('INSERT INTO inbox_dedup (consumer, event_id, processed_at) VALUES (?, ?, ?)', 'c1', 'after', 200)
      })
      observed.push(Number(inner.get('SELECT COUNT(*) AS n FROM inbox_dedup').n))
      return 'done'
    })
    assert.equal(result, 'done')
    assert.deepEqual(observed, [1, 1], 'the snapshot kept the state it started on')
    assert.equal(reader.read(inner => Number(inner.get('SELECT COUNT(*) AS n FROM inbox_dedup').n)), 2)
  } finally {
    reader.close()
    writer.close()
  }
})

test('T17 snapshot does not nest, refuses async bodies, and a closed store is refused', async () => {
  const dir = tempDir()
  const store = await open(dir)
  assert.throws(() => store.snapshot(() => store.snapshot(() => 1)), /does not nest/)
  assert.throws(() => store.transaction(tx => {
    tx.get('SELECT 1')
    return store.snapshot(() => 1)
  }), /does not nest/)
  assert.throws(() => store.snapshot(async () => 1), /synchronous/)
  store.close()
  assert.throws(() => store.snapshot(() => 1), /closed/i)
})
