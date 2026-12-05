/**
 * The binding migration: the number comes from the allocator, the journal records
 * it under the schema's own name, and the table it creates is the STRICT table
 * the contract describes.
 *
 * A literal version in the module would be a second place numbering migrations
 * (F-63), and the durable table is the schema every later reader is written
 * against, so three facts are pinned here:
 *
 * - the version in `schema_migrations` is the number `allocate()` handed out, for
 *   two books that allocate in a different order — so the number cannot be a
 *   constant that happens to match one of them;
 * - the module source carries no `version: <digit>` at all, and a version that is
 *   not the positive integer an allocator hands out is refused with a `TypeError`
 *   before it can reach `openStore`;
 * - the table is the one the migration creates — it does not exist without the
 *   migration — and it is STRICT, with exactly the binding columns, the primary
 *   key on `session_id`, the unique `instance_id`, and only the two optional
 *   facts nullable.
 */

import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  evidence,
  execution,
  lease,
  planner,
  repoRoot,
  storage,
} from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)

/** Root every scenario below works in; never the user's home. */
const workRoot = join(repoRoot, '.tmp', 'instance-migration')

/** The base migration set the composition root assembles (F-18/F-29). */
const baseMigrations = storage.canonicalMigrations([
  storage.MYWORK_MIGRATIONS,
  evidence.EVIDENCE_MIGRATIONS,
  lease.LEASE_MIGRATIONS,
  planner.PLAN_MUTATION_MIGRATIONS,
  execution.CLAIM_SAGA_MIGRATIONS,
])

/** A fresh scenario directory. */
function scenario(name) {
  const dir = join(workRoot, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Open one migrated controller database.
 *
 * `keys` are allocated in the order given, so a scenario can put the binding
 * migration at a different position in the sequence and watch the number the
 * journal records follow the allocator rather than the source text.
 */
async function withDatabase(name, keys, body) {
  const dir = scenario(name)
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  try {
    const allocator = controller.createMigrationAllocator(book)
    const allocated = keys.map(key => ({ key, version: allocator.allocate({ key }) }))
    const migrations = allocated.map(({ key, version }) => (key === controller.TEAM_STATE_ALLOCATION_KEY
      ? controller.createTeamStateMigration(version)
      : controller.createInstanceBindingMigration(version)))
    const store = await storage.openStore({
      path: join(dir, 'controller.sqlite'),
      migrations: storage.canonicalMigrations([baseMigrations, migrations]),
    })
    try {
      const binding = allocated.find(entry => entry.key === controller.INSTANCE_BINDING_ALLOCATION_KEY)
      await body({ dir, store, version: binding.version, allocated })
    } finally {
      store.close()
    }
  } finally {
    book.close()
  }
}

/** The version the journal records for the binding migration. */
function journalVersion(store) {
  const rows = store.migrations.filter(row => row.name === controller.INSTANCE_BINDING_SCHEMA_NAME)
  assert.equal(rows.length, 1, 'the journal records the binding migration exactly once')
  return rows[0].version
}

/** The binding table's row in `sqlite_master`, or `undefined` when it is absent. */
function tableEntry(store) {
  return store.read(reader => reader.get(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    controller.INSTANCE_BINDING_TABLE,
  ))
}

/** The columns of the binding table, as SQLite reports them, in stored order. */
function tableColumns(store) {
  const table = controller.INSTANCE_BINDING_TABLE
  // The name is a plain identifier of this build, not caller input; assert it so
  // the pragma below cannot be quoted into something else.
  assert.match(table, /^[a-z_][a-z0-9_]*$/, 'the table name is a plain identifier')
  return store.read(reader => reader.all(`SELECT * FROM pragma_table_info('${table}')`))
}

/** Insert one fully valid binding row through raw SQL. */
function insertRow(store, values) {
  store.transaction(tx => tx.run(
    `INSERT INTO ${controller.INSTANCE_BINDING_TABLE} `
      + '(session_id, instance_id, agent_id, workspace_id, resource_state, resource_producer, opened_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?)',
    values.sessionId,
    values.instanceId,
    'Neo-1',
    'W-1',
    values.resourceState ?? 'idle',
    values.resourceProducer ?? 'instance-lifecycle',
    values.openedAt ?? 1_000,
  ))
}

test('the allocator numbers the migration, and the journal names it under the schema name', async () => {
  await withDatabase('journal', [controller.INSTANCE_BINDING_ALLOCATION_KEY], ({ store, version }) => {
    assert.equal(controller.INSTANCE_BINDING_SCHEMA_NAME, 'instance-binding')
    assert.equal(controller.INSTANCE_BINDING_ALLOCATION_KEY, 'instance-binding')
    assert.equal(controller.INSTANCE_BINDING_TABLE, 'runtime_binding')
    assert.ok(
      Number.isSafeInteger(version) && version >= 1,
      `expected an allocated version, received ${String(version)}`,
    )
    assert.equal(journalVersion(store), version, 'the journal records the number the allocator handed out')
    assert.ok(
      store.migrations.some(row => row.name === controller.INSTANCE_BINDING_SCHEMA_NAME),
      'and it records it by the schema name, not by a number alone',
    )

    // The positive control: the tables opened with the allocated migration are
    // readable, so the journal row above is not the only evidence the migration ran.
    assert.deepEqual(controller.createInstanceBindingStore(store).allBindings(), [])
  })
})

test('two books that allocate in a different order record different numbers', async () => {
  const readings = []
  for (const [name, keys] of [
    ['order-team-first', [controller.TEAM_STATE_ALLOCATION_KEY, controller.INSTANCE_BINDING_ALLOCATION_KEY]],
    ['order-binding-first', [controller.INSTANCE_BINDING_ALLOCATION_KEY, controller.TEAM_STATE_ALLOCATION_KEY]],
  ]) {
    await withDatabase(name, keys, ({ store, version }) => {
      readings.push({ version, journal: journalVersion(store) })
    })
  }
  assert.equal(readings.length, 2)
  assert.equal(readings[0].journal, readings[0].version, 'the first book records its own allocation')
  assert.equal(readings[1].journal, readings[1].version, 'the second book records its own allocation')
  assert.ok(
    readings[0].version > readings[1].version,
    `the number follows the allocation order, received ${String(readings[0].version)} and ${String(readings[1].version)}`,
  )
})

test('the module carries no version of its own, so the number can only come from the allocator', () => {
  const path = join(repoRoot, 'packages', 'controller', 'src', 'instance-binding-schema.ts')
  const source = readFileSync(path, 'utf8')
  assert.ok(source.length > 0, 'the schema module is not empty')
  assert.ok(source.includes('createInstanceBindingMigration'), 'the file read is the migration module')
  assert.match(source, /\bversion\b/, 'the module does take the allocated version')
  assert.deepEqual(
    source.match(/\bversion\s*:\s*\d/g) ?? [],
    [],
    'a literal version in the module would be a second place numbering migrations (F-63)',
  )
})

test('a version that is not the allocator\'s is refused before it reaches the store', () => {
  for (const version of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2, '1', undefined, null]) {
    assert.throws(
      () => controller.createInstanceBindingMigration(version),
      TypeError,
      `createInstanceBindingMigration(${String(version)}) must be refused`,
    )
  }

  // The positive control: a number an allocator could hand out is accepted and
  // carried, so the refusals above are about the argument.
  const accepted = controller.createInstanceBindingMigration(7)
  assert.equal(accepted.version, 7)
  assert.equal(accepted.name, controller.INSTANCE_BINDING_SCHEMA_NAME)
  assert.equal(typeof accepted.up, 'function')
})

test('the migration is what creates the table, and the table is STRICT with exactly the binding columns', async () => {
  const dir = scenario('table')
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  try {
    const path = join(dir, 'controller.sqlite')

    // Before the migration runs the table does not exist, so "it exists" below is
    // the migration's doing and not something the base set already brought.
    const base = await storage.openStore({ path, migrations: baseMigrations })
    try {
      assert.equal(tableEntry(base), undefined, 'the binding table is absent without this migration')
    } finally {
      base.close()
    }

    const version = controller.createMigrationAllocator(book)
      .allocate({ key: controller.INSTANCE_BINDING_ALLOCATION_KEY })
    const store = await storage.openStore({
      path,
      migrations: storage.canonicalMigrations([baseMigrations, [controller.createInstanceBindingMigration(version)]]),
    })
    try {
      assert.equal(journalVersion(store), version)

      const entry = tableEntry(store)
      assert.ok(entry !== undefined, 'the migrated database has the binding table')
      assert.equal(entry.name, controller.INSTANCE_BINDING_TABLE)
      assert.match(entry.sql, /\bSTRICT\b/i, 'the DDL declares the table STRICT')

      const listed = store.read(reader => reader.get(
        'SELECT name, type, ncol, strict FROM pragma_table_list WHERE name = ?',
        controller.INSTANCE_BINDING_TABLE,
      ))
      assert.ok(listed !== undefined)
      assert.equal(listed.type, 'table')
      assert.equal(listed.strict, 1, 'SQLite reports the table as STRICT')
      assert.equal(listed.ncol, controller.INSTANCE_BINDING_FIELDS.length, 'no hidden extra column')

      const columns = tableColumns(store)
      assert.equal(columns.length, controller.INSTANCE_BINDING_FIELDS.length)
      assert.deepEqual(
        columns.map(column => column.name).sort(),
        [...controller.INSTANCE_BINDING_FIELDS].sort(),
        'the stored columns are exactly the fields the contract names',
      )
      for (const field of controller.INSTANCE_BINDING_FIELDS) {
        assert.ok(
          columns.some(column => column.name === field),
          `${field} must be a column of the binding table`,
        )
      }

      const byName = new Map(columns.map(column => [column.name, column]))
      assert.equal(byName.get('session_id').pk, 1, 'one live session is one binding: session_id is the key')
      assert.deepEqual(
        columns.filter(column => column.notnull === 0).map(column => column.name).sort(),
        ['attempt_id', 'closed_at'],
        'only "not stated" and "still open" may be NULL; every other fact is required',
      )

      const uniqueIndexes = store.read(reader => reader.all(
        `SELECT * FROM pragma_index_list('${controller.INSTANCE_BINDING_TABLE}')`,
      )).filter(index => index.unique === 1)
      const covered = uniqueIndexes.map(index => ({
        names: store.read(reader => reader.all(
          `SELECT * FROM pragma_index_info('${String(index.name).replaceAll("'", "''")}')`,
        )).map(row => row.name),
      }))
      assert.ok(
        covered.some(index => index.names.length === 1 && index.names[0] === 'instance_id'),
        'instance_id is UNIQUE: an instance belongs to one session',
      )
    } finally {
      store.close()
    }
  } finally {
    book.close()
  }
})

test('the STRICT table enforces its types and its keys at write time', async () => {
  await withDatabase('constraints', [controller.INSTANCE_BINDING_ALLOCATION_KEY], ({ store }) => {
    const table = controller.INSTANCE_BINDING_TABLE

    // STRICT is a claim about behaviour, not about the DDL text: a value of the
    // wrong storage class must be refused, which is what affinity would allow.
    assert.throws(
      () => store.transaction(tx => tx.run(
        `INSERT INTO ${table} (session_id, instance_id, agent_id, workspace_id, resource_state, resource_producer, opened_at) `
          + 'VALUES (?, ?, ?, ?, ?, ?, ?)',
        'S-typed',
        'I-typed',
        'Neo-1',
        'W-1',
        'idle',
        'instance-lifecycle',
        'yesterday',
      )),
      error => /INTEGER column/.test(String(error.message)),
      'a STRICT table refuses a TEXT value in its INTEGER column',
    )

    insertRow(store, { sessionId: 'S-key', instanceId: 'I-key' })
    assert.throws(
      () => insertRow(store, { sessionId: 'S-key', instanceId: 'I-other' }),
      error => /session_id/.test(String(error.message)),
      'a second binding for one session is refused by the primary key',
    )
    assert.throws(
      () => insertRow(store, { sessionId: 'S-other', instanceId: 'I-key' }),
      error => /instance_id/.test(String(error.message)),
      'and one instance cannot be bound to two sessions',
    )
    assert.equal(
      store.read(reader => reader.all(`SELECT session_id FROM ${table}`)).length,
      1,
      'the refused writes left exactly the one row that was accepted',
    )
  })
})

test('an already-deployed database gains the table by migration instead of being rebuilt', async () => {
  const dir = scenario('upgrade')
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  try {
    const path = join(dir, 'controller.sqlite')
    const allocator = controller.createMigrationAllocator(book)

    // The deployment's own list, as the composition root builds it: the base set
    // plus one number per allocated schema (F-63b).
    const full = controller.myworkDatabaseMigrations(allocator)
    const binding = full.find(migration => migration.name === controller.INSTANCE_BINDING_SCHEMA_NAME)
    const teamState = full.find(migration => migration.name === controller.TEAM_STATE_SCHEMA_NAME)
    assert.ok(binding !== undefined, 'this build has a binding migration to deploy')
    assert.ok(teamState !== undefined, 'and the deployment it upgrades already recorded team-state')
    const bindingVersion = binding.version
    const teamStateVersion = teamState.version
    assert.ok(
      bindingVersion > teamStateVersion,
      `the new migration is numbered after the deployed ones, received ${String(bindingVersion)} after ${String(teamStateVersion)}`,
    )

    // The database as it exists before this slice: everything the deployment runs
    // today, minus the migrations this build adds. Twenty-eight have been added since
    // the instance binding — the binding itself, the attempt-worktree schema that
    // step 6 allocated, the integration-operation schema step 7 allocated, the
    // board-projection schema of stage 5 (B-12), the human-decision schema (T07),
    // the durable memory schema (T06), the two waiting-human rebuilds (T07-B), the
    // declaration history and the configuration layers (T05-A), the two
    // request-book migrations (T05-C), the request pricing migration (T05-C tails),
    // the review-run book (T05-D1), its escalation acknowledgement (T05-D2b review
    // fix), the durable wait record (T08-C), the stop intent (T08-B), the
    // integration-cancelled rebuild (T08-B) the decision-delivery table (T08-D),
    // cache accounting/call lifecycle (T05-C), the full-T09 quartet: the
    // durable `attempt.work_type` column, the `work-acceptance` gate rebuild, the
    // `artifact_publish` ledger, and the `integration-work-types` ledger rebuild,
    // and the campaign-32 trio: `artifact-import`, `audit-retention`, `legal-hold`.
    // All twenty-eight are withheld from the deployed set and all twenty-eight are
    // expected to appear, by migration, in the upgrade below.
    const without = new Set([
      controller.INSTANCE_BINDING_SCHEMA_NAME,
      controller.ATTEMPT_WORKTREE_SCHEMA_NAME,
      controller.INTEGRATION_SCHEMA_NAME,
      controller.BOARD_PROJECTION_SCHEMA_NAME,
      controller.HUMAN_DECISION_SCHEMA_NAME,
      'memory-records',
      controller.ATTEMPT_WAIT_SCHEMA_NAME,
      controller.RUNTIME_BINDING_WAIT_SCHEMA_NAME,
      controller.TEAM_DECLARATION_SCHEMA_NAME,
      controller.CONFIG_LAYER_SCHEMA_NAME,
      controller.MODEL_REQUEST_SCHEMA_NAME,
      controller.MODEL_REQUEST_EVENTS_SCHEMA_NAME,
      controller.MODEL_REQUEST_PRICING_SCHEMA_NAME,
      controller.MODEL_REQUEST_ACCOUNTING_SCHEMA_NAME,
      controller.MODEL_REQUEST_CALL_SCHEMA_NAME,
      controller.REVIEW_RUN_SCHEMA_NAME,
      controller.REVIEW_RUN_ESCALATION_SCHEMA_NAME,
      controller.ATTEMPT_WAIT_RECORD_SCHEMA_NAME,
      controller.TASK_STOP_INTENT_SCHEMA_NAME,
      controller.INTEGRATION_CANCEL_SCHEMA_NAME,
      controller.DECISION_DELIVERY_SCHEMA_NAME,
      'attempt-work-type',
      controller.WORK_ACCEPTANCE_GATE_SCHEMA_NAME,
      controller.ARTIFACT_PUBLISH_SCHEMA_NAME,
      controller.INTEGRATION_WORK_TYPES_SCHEMA_NAME,
      controller.ARTIFACT_IMPORT_SCHEMA_NAME,
      controller.LEGAL_HOLD_SCHEMA_NAME,
      'audit-retention',
    ])
    const deployed = storage.canonicalMigrations([
      full.filter(migration => !without.has(migration.name)),
    ])
    assert.equal(deployed.length, full.length - 28)
    assert.deepEqual(
      deployed.slice(controller.MYWORK_DATABASE_MIGRATIONS.length).map(migration => migration.name),
      ['background-job', 'artifact-retention', 'review-claim', 'team-state'],
      'the deployment upgraded here is the one running the allocated migrations that predate this slice',
    )

    const before = await storage.openStore({ path, migrations: deployed })
    let deployedJournal
    try {
      assert.equal(before.schemaVersion, teamStateVersion, 'the deployed database stands at the team-state version')
      assert.equal(tableEntry(before), undefined, 'the binding table is not there before the upgrade')
      assert.equal(
        before.migrations.filter(row => row.name === controller.INSTANCE_BINDING_SCHEMA_NAME).length,
        0,
        'and the journal records no binding migration',
      )
      assert.equal(before.migrations.length, deployed.length, 'every deployed migration is recorded')
      assert.equal(before.migrations[before.migrations.length - 1].name, controller.TEAM_STATE_SCHEMA_NAME)
      assert.equal(before.migrations[before.migrations.length - 1].version, teamStateVersion)
      deployedJournal = before.migrations.map(row => `${row.name}@${row.version}`)
    } finally {
      before.close()
    }

    // The same file, opened by the build that carries the new migrations.
    const after = await storage.openStore({ path, migrations: full })
    try {
      assert.equal(
        after.schemaVersion,
        full[full.length - 1].version,
        'the upgrade moved the schema version to the last allocated number',
      )
      assert.equal(
        after.read(reader => reader.get(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'attempt_worktree'`,
        )) !== undefined,
        true,
        'and the attempt-worktree schema step 6 allocated was applied by the same upgrade',
      )
      assert.equal(
        after.read(reader => reader.get(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'integration_operation'`,
        )) !== undefined,
        true,
        'and the integration-operation schema step 7 allocated was applied by the same upgrade',
      )
      assert.equal(
        after.read(reader => reader.get(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'board_placement'`,
        )) !== undefined,
        true,
        'and the board-projection schema of stage 5 was applied by the same upgrade',
      )
      // Full T09 (plan 28 §D3): the same upgrade carries the four non-Git
      // migrations, and their effects are visible in the upgraded database.
      assert.equal(
        after.read(reader => {
          const attempt = reader.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'attempt'")
          return attempt !== undefined && String(attempt['sql']).includes('work_type')
        }),
        true,
        'the durable attempt.work_type column the launched attempt carries was added by the upgrade',
      )
      assert.equal(
        after.read(reader => reader.get(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'artifact_publish'`,
        )) !== undefined,
        true,
        'and the artifact_publish ledger was created by the upgrade',
      )
      const humanDecisionSql = after.read(reader =>
        String(reader.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'human_decision'")?.['sql'] ?? ''))
      assert.match(humanDecisionSql, /'work-acceptance'/, 'the human-decision gate CHECK was widened on the upgraded table')
      const integrationSql = after.read(reader =>
        String(reader.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'integration_operation'")?.['sql'] ?? ''))
      assert.match(integrationSql, /'artifact-publish'/, 'the integration ledger admits the non-Git strategies on the upgraded table')
      assert.match(integrationSql, /base_sha\s+TEXT(?![^,]*NOT NULL)/, 'and its Git binding is nullable for a non-Git operation')
      const journal = after.migrations.filter(row => row.name === controller.INSTANCE_BINDING_SCHEMA_NAME)
      assert.equal(journal.length, 1, 'exactly one binding migration is recorded')
      assert.equal(journal[0].version, bindingVersion, 'at the number the allocator handed out, under the schema name')
      assert.equal(after.migrations.length, full.length, 'and the upgrade added rows, not a rebuilt journal')
      assert.deepEqual(
        after.migrations.slice(0, deployedJournal.length).map(row => `${row.name}@${row.version}`),
        deployedJournal,
        'every migration the deployment had recorded survives the upgrade unchanged',
      )

      const entry = tableEntry(after)
      assert.ok(entry !== undefined, 'the upgrade created the binding table')
      assert.match(entry.sql, /\bSTRICT\b/i, 'the table it created is the STRICT one')
      assert.deepEqual(
        tableColumns(after).map(column => column.name).sort(),
        [...controller.INSTANCE_BINDING_FIELDS].sort(),
      )
      assert.equal(
        after.read(reader => reader.all(`SELECT session_id FROM ${controller.INSTANCE_BINDING_TABLE}`)).length,
        0,
        'an upgrade invents no rows: the new table starts empty',
      )
      // The store opens over the upgraded table, so the empty read above is a
      // fact about the deployed database and not about a table nobody can read.
      assert.deepEqual(controller.createInstanceBindingStore(after).allBindings(), [])
    } finally {
      after.close()
    }
  } finally {
    book.close()
  }
})
