/**
 * `storage.rebuildTable` (T07-B): what it carries through a rebuild, and the
 * shapes it refuses whole rather than half-rebuild.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'

import { storage } from './lib/fixtures.mjs'
import { tempDir } from './lib/board-state.mjs'

const WIDEN = { table: 'parent', rewrite: sql => storage.replaceOnce(sql, "('a','b')", "('a','b','c')") }

/** A store whose first migration lays `ddl` down, and whose second runs `rebuild`. */
async function rebuilt(ddl, seed, rebuild = WIDEN) {
  const path = join(tempDir(), 'rebuild.sqlite')
  const base = { version: 1, name: 'fixture', up: context => context.exec(ddl) }
  const first = await storage.openStore({ path, migrations: [base] })
  first.transaction(tx => tx.exec(seed))
  first.close()
  return storage.openStore({ path, migrations: [base, { version: 2, name: 'rebuild', up: context => storage.rebuildTable(context, rebuild) }] })
}

/** Open a store whose rebuild must be refused for the reason `pattern` names. */
async function refusal(ddl, seed, pattern, rebuild = WIDEN) {
  await assert.rejects(
    rebuilt(ddl, seed, rebuild),
    error => /stays at version 1/.test(error.message) && error.cause?.code === 'migration-failed' && pattern.test(error.cause.message),
  )
}

const PARENT = "CREATE TABLE parent (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL CHECK (kind IN ('a','b')));"

test('a rebuild keeps the AUTOINCREMENT high-water mark, so a deleted id is never handed out again', async () => {
  const store = await rebuilt(PARENT, "INSERT INTO parent (kind) VALUES ('a'), ('b'), ('a'); DELETE FROM parent WHERE id = 3;")
  try {
    store.transaction(tx => tx.run("INSERT INTO parent (kind) VALUES ('c')"))
    assert.deepEqual(store.read(reader => reader.all('SELECT id, kind FROM parent ORDER BY id')).map(row => ({ ...row })), [
      { id: 1, kind: 'a' },
      { id: 2, kind: 'b' },
      { id: 4, kind: 'c' },
    ])
  } finally {
    store.close()
  }
})

test('a child that is referenced in turn is refused, so its own children never cascade away', async () => {
  await refusal(
    `${PARENT}
     CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id));
     CREATE TABLE grandchild (id INTEGER PRIMARY KEY, child_id INTEGER NOT NULL REFERENCES child(id) ON DELETE CASCADE);`,
    "INSERT INTO parent (kind) VALUES ('a'); INSERT INTO child VALUES (1, 1); INSERT INTO grandchild VALUES (1, 1);",
    /child "child" is referenced in turn/,
  )
})

test('a self-reference, a view and a foreign trigger naming the table are refused', async () => {
  await refusal(
    "CREATE TABLE parent (id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('a','b')), up INTEGER REFERENCES parent(id));",
    "INSERT INTO parent VALUES (1, 'a', NULL);",
    /references itself/,
  )
  await refusal(`${PARENT} CREATE VIEW parent_kinds AS SELECT kind FROM parent;`, '', /view or another table's trigger/)
  await refusal(
    `${PARENT}
     CREATE TABLE other (id INTEGER PRIMARY KEY);
     CREATE TRIGGER other_touch AFTER INSERT ON other BEGIN UPDATE "parent" SET kind = kind; END;`,
    '',
    /view or another table's trigger/,
  )
})

test('a rewrite that changes the columns, and a scaffolding name in use, are refused', async () => {
  await refusal(PARENT, '', /changes its columns/, {
    table: 'parent',
    rewrite: sql => sql.replace('kind TEXT', 'label TEXT').replace("kind IN ('a','b')", "label IN ('a','b','c')"),
  })
  await refusal(`${PARENT} CREATE TABLE parent__rebuild (id INTEGER);`, '', /scaffolding names are taken/)
})

test('a name that only contains the table name is not a mention of it', async () => {
  const store = await rebuilt(
    `${PARENT}
     CREATE TABLE parent_note (id INTEGER PRIMARY KEY, parent_id INTEGER);
     CREATE TRIGGER parent_note_touch AFTER INSERT ON parent_note BEGIN UPDATE parent_note SET parent_id = parent_id; END;`,
    "INSERT INTO parent (kind) VALUES ('a');",
  )
  try {
    store.transaction(tx => tx.run("INSERT INTO parent (kind) VALUES ('c')"))
  } finally {
    store.close()
  }
})
