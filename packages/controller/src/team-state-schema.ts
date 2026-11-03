/**
 * The team-state schema: where the controller keeps the teams it was told about
 * (§13.4 durable identities, §14 pools and roles, §16.2/§16.4 workspace
 * configuration).
 *
 * Two tables, one row per declaration, and no third place where the same fact
 * lives:
 *
 * - `team_workspace` — one workspace the deployment declared, in exactly the
 *   shape `SchedulerWorkspaceState` reads. A row that is missing a required
 *   field cannot be inserted (the columns are `NOT NULL`), so the reader never
 *   has to decide what a missing `budget` or `ledgers` means; there is no
 *   default to invent and no "unknown" that could be read as zero.
 * - `team_agent` — one durable identity with the role and blueprint it resolved.
 *   `identity`, `role`, and `blueprint` are stored as documents because they are
 *   read whole and immutable, exactly like `review_claim.evidence`.
 *
 * A field the contract makes optional is a **nullable** column, and `NULL` means
 * "the declarer stated nothing" — which is a different fact from `[]` or `{}`
 * and is read back as an absent field, never as an empty one.
 *
 * The version this migration carries is **handed out by the allocator** (F-63,
 * §15.3), so this module exports a factory and not a migration: a literal here
 * would be a second place that numbers migrations. The composition root asks
 * {@link TeamStateAllocationKey} for the number and registers what
 * {@link createTeamStateMigration} returns.
 *
 * @module
 */

import type { Migration, MigrationContext } from '@dsh-mywork/storage'

/** Journal name of the migration that creates the team-state tables. */
export const TEAM_STATE_SCHEMA_NAME = 'team-state'

/**
 * Key the composition root requests the version under (F-63).
 *
 * Exported so the allocator's book and this module cannot drift: the number is
 * requested for this name and for no other.
 */
export const TEAM_STATE_ALLOCATION_KEY = 'team-state'

/** Table holding one declared workspace per row. */
export const TEAM_WORKSPACE_TABLE = 'team_workspace'

/** Table holding one declared durable agent identity per row. */
export const TEAM_AGENT_TABLE = 'team_agent'

/**
 * Columns of {@link TEAM_WORKSPACE_TABLE} in stored order.
 *
 * Runtime data, so a reader names the columns it expects and refuses a row it
 * cannot read instead of reading around a missing one. `agent_ids`, `limits`,
 * and `scheduling` are the contract's optional fields: `NULL` is "not declared".
 */
export const TEAM_WORKSPACE_FIELDS: readonly string[] = Object.freeze([
  'workspace_id',
  'enabled',
  'agent_ids',
  'root',
  'harness_policy',
  'pools',
  'roles',
  'limits',
  'scheduling',
  'budget',
  'ledgers',
])

/** Columns of {@link TEAM_AGENT_TABLE} in stored order. */
export const TEAM_AGENT_FIELDS: readonly string[] = Object.freeze([
  'agent_id',
  'identity',
  'role',
  'blueprint',
])

/**
 * Harness policies as a SQL list: a policy this build does not know cannot
 * reach a row, and a policy the CHECK refuses cannot be read as an unstated one
 * (§31). Frozen as the literal the migration first shipped with, equal to
 * `HARNESS_POLICIES` today: a list that grows must not change the table an
 * already numbered migration creates, so a new policy needs its own migration
 * (`tests/team-state.test.mjs` fails until it has one).
 */
export const HARNESS_POLICY_CHECK = "('read-only', 'workspace-write', 'danger-full-access')"

/**
 * The team-state DDL.
 *
 * `enabled` is `INTEGER` because a STRICT table has no boolean type, and the
 * CHECK confines it to the two values a boolean can be read back from. The
 * `identity`/`role`/`blueprint` documents carry no id columns of their own: the
 * row key (`agent_id`) is the identity, and the reader refuses a row whose
 * documents disagree with it rather than keeping a second copy of one fact.
 */
const TEAM_STATE_DDL = `
CREATE TABLE ${TEAM_WORKSPACE_TABLE} (
  workspace_id   TEXT    NOT NULL PRIMARY KEY,
  enabled        INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  agent_ids      TEXT,
  root           TEXT    NOT NULL,
  harness_policy TEXT    NOT NULL CHECK (harness_policy IN ${HARNESS_POLICY_CHECK}),
  pools          TEXT    NOT NULL,
  roles          TEXT    NOT NULL,
  limits         TEXT,
  scheduling     TEXT,
  budget         TEXT    NOT NULL,
  ledgers        TEXT    NOT NULL
) STRICT;

CREATE TABLE ${TEAM_AGENT_TABLE} (
  agent_id  TEXT NOT NULL PRIMARY KEY,
  identity  TEXT NOT NULL,
  role      TEXT NOT NULL,
  blueprint TEXT NOT NULL
) STRICT;
`

/**
 * Build the team-state migration for the version the allocator handed out.
 * @param version - the allocated version this migration brings the database to.
 * @returns a frozen migration the composition root registers with the store.
 * @throws {TypeError} when the version is not the positive integer an allocator
 *   hands out — a malformed number is a composition mistake, and it must not
 *   reach `openStore`.
 */
export function createTeamStateMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the team-state migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: TEAM_STATE_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(TEAM_STATE_DDL)
    },
  })
}
