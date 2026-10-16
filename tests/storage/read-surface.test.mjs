/**
 * The lock-free read surface of the state store (R-56).
 *
 * What has to hold: `MyWorkStore.read` runs statements on the store's own
 * connection with no `BEGIN`, so a read takes no write lock — a writer holding
 * it does not block a reader, and a reader does not wait for it; the surface the
 * store hands out cannot write, neither by type nor from JavaScript, where the
 * type is not enforced; and the store's own lifecycle still owns the connection,
 * so a closed store refuses the read the same typed way every other entry point
 * does. No second connection is opened anywhere.
 *
 * The type-level half of "cannot write" is not observable from a `.mjs` test, so
 * the shape is pinned too: its only keys are `get` and `all`. A separate check
 * tries writing through both methods, because SQL with RETURNING can mutate
 * data regardless of which statement method executes it.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { storage } from '../lib/fixtures.mjs'

/** Temporary directories created by this suite, removed at the end. */
const tempDirs = []

/** A fresh temporary directory. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-storage-'))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/** Open one store over the kernel schema. */
function openStore(path) {
  return storage.openStore({ path, migrations: storage.MYWORK_MIGRATIONS })
}

/** A table this suite writes and reads, so no kernel table has to be imitated. */
const PROBE_DDL = 'CREATE TABLE read_probe (id INTEGER PRIMARY KEY, note TEXT NOT NULL) STRICT'

test('a read runs outside any transaction and returns what the body returned', async () => {
  const store = await openStore(join(tempDir(), 'state.sqlite'))
  try {
    const names = store.read(reader => reader.all('SELECT name FROM schema_migrations ORDER BY version'))
    assert.ok(names.length >= 1, 'the kernel journal is readable through the surface')
    const count = store.read(reader => reader.get('SELECT COUNT(*) AS total FROM schema_migrations'))
    assert.equal(Number(count.total), names.length, 'get reads the same database as all')
    assert.equal(store.read(() => 7), 7, 'the body value is returned unchanged')
  } finally {
    store.close()
  }
})

test('a read inside an open transaction runs there instead of being refused', async () => {
  const store = await openStore(join(tempDir(), 'state.sqlite'))
  try {
    const seen = store.transaction(tx => {
      tx.exec(PROBE_DDL)
      tx.run("INSERT INTO read_probe (id, note) VALUES (1, 'uncommitted')")
      // A read that opened a transaction of its own would be refused here
      // (`transactions do not nest`). This one runs on the connection the
      // transaction already owns, so it sees the transaction's own row.
      return store.read(reader => reader.get('SELECT note FROM read_probe WHERE id = 1'))
    })
    assert.equal(seen.note, 'uncommitted', 'the read shares the transaction connection')

    // The other half of the surface is unchanged: nesting a second *write*
    // transaction is still refused, and reads are the only thing that stopped
    // taking the lock.
    assert.throws(
      () => store.transaction(() => store.transaction(tx => tx.run('SELECT 1'))),
      error => storage.isStorageError(error) && error.code === 'transaction-conflict',
    )
  } finally {
    store.close()
  }
})

test('the surface cannot write, by shape as well as by type', async () => {
  const store = await openStore(join(tempDir(), 'state.sqlite'))
  try {
    const surface = store.read(reader => {
      assert.deepEqual(
        Object.keys(reader).sort(),
        ['all', 'get'],
        'the surface carries the two reading statements and nothing else',
      )
      assert.equal(Object.isFrozen(reader), true, 'and it is frozen, so a runtime caller cannot add one')
      return reader
    })

    assert.equal(typeof surface.all, 'function')
    assert.equal(typeof surface.get, 'function')
    for (const writing of ['run', 'exec', 'close', 'setUserVersion']) {
      assert.equal(surface[writing], undefined, `the read surface has no ${writing}`)
    }
  } finally {
    store.close()
  }
})

test('reading statements cannot mutate data even through a retained surface', async () => {
  const store = await openStore(join(tempDir(), 'state.sqlite'))
  try {
    store.transaction(tx => {
      tx.exec(PROBE_DDL)
      tx.run("INSERT INTO read_probe VALUES (1, 'original')")
    })
    const reader = store.read(surface => surface)
    for (const method of ['get', 'all']) {
      for (const sql of [
        "INSERT INTO read_probe VALUES (2, 'inserted') RETURNING id",
        "UPDATE read_probe SET note = 'changed' RETURNING id",
        'DELETE FROM read_probe RETURNING id',
      ]) {
        assert.throws(() => reader[method](sql), /readonly/i)
      }
    }
    assert.deepEqual(store.read(surface => surface.all('SELECT note FROM read_probe')).map(row => row.note), ['original'])
    store.transaction(tx => tx.run("UPDATE read_probe SET note = 'writable again'"))
    assert.equal(reader.get('SELECT note FROM read_probe').note, 'writable again', 'a refused read restores the writer mode')
    store.transaction(tx => {
      tx.run("UPDATE read_probe SET note = 'uncommitted'")
      assert.equal(reader.get('SELECT note FROM read_probe').note, 'uncommitted')
      assert.throws(() => reader.get('DELETE FROM read_probe RETURNING id'), /readonly/i)
      tx.run("UPDATE read_probe SET note = 'still writable'")
    })
    assert.equal(reader.get('SELECT note FROM read_probe').note, 'still writable')
  } finally {
    store.close()
  }
})

test('a writer holding the write lock does not block a reader', async () => {
  const path = join(tempDir(), 'state.sqlite')
  const writer = await openStore(path)
  const reader = await openStore(path)
  try {
    writer.transaction(tx => {
      tx.exec(PROBE_DDL)
      tx.run("INSERT INTO read_probe (id, note) VALUES (1, 'committed')")
    })

    const observed = writer.transaction(tx => {
      tx.run("INSERT INTO read_probe (id, note) VALUES (2, 'uncommitted')")
      // The write lock is held right now — the writer is inside its own
      // transaction on the same file. A read that opened its own write
      // transaction would wait for the lock and fail `busy` after the timeout;
      // this one reads the last committed snapshot (WAL: readers never block on
      // a writer, and a writer never blocks on a reader).
      return reader.read(statement => statement.all('SELECT id FROM read_probe ORDER BY id'))
    })
    assert.deepEqual(
      observed.map(row => Number(row.id)),
      [1],
      'the reader sees the committed snapshot while the writer holds the write lock',
    )
    assert.deepEqual(
      reader.read(statement => statement.all('SELECT id FROM read_probe ORDER BY id')).map(row => Number(row.id)),
      [1, 2],
      'and the committed write after the writer left, without any transaction on the reading side',
    )
  } finally {
    reader.close()
    writer.close()
  }
})

test('a closed store refuses the read the way every other entry point does', async () => {
  const store = await openStore(join(tempDir(), 'state.sqlite'))
  store.close()

  assert.throws(
    () => store.read(reader => reader.all('SELECT 1')),
    error => storage.isStorageError(error) && error.code === 'store-closed',
    'the read surface does not outlive the store that owns the connection',
  )
})
