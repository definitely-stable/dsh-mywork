/**
 * The decision-delivery schema (T08-D): one row per answered decision revision
 * whose attempt is still live, plus the queue bookkeeping that delivers it.
 *
 * The table is a separate record rather than columns on `human_decision` for four
 * reasons, each sufficient on its own: the decision's CHECK list is frozen by
 * contract, the decision row is immutable evidence of one transition, its store is
 * created in four places, and a delivery has a concurrency object of its own (a
 * claim lease, a probe schedule, an attempt counter) that belongs to the record
 * that needs it — a claim lease inside the row is not a second lease subsystem.
 *
 * The states and modes this migration's CHECKs admit, frozen as literals: a
 * vocabulary that grows later needs its own migration, exactly as
 * `HUMAN_DECISION_STATE_CHECK` says of its own list
 * (`packages/controller/src/human-decision-schema.ts`). The version is handed out
 * by the allocator (F-63, §15.3): this module exports a factory, never a literal
 * number.
 *
 * One CHECK worth naming, because it encodes the state machine rather than a
 * vocabulary: `accepted`/`queued`/`delivered` require the Host identity, while
 * `pending`, `unknown` and `failed` may or may not carry it. A row that was
 * acknowledged and is later found `unknown` (a probe horizon passed, or the
 * admitted answer could not resume its waiting attempt) keeps the identity that
 * proves what the Host holds — clearing it would erase the evidence an operator
 * needs, and DE-design §1.1's machine has `accepted → unknown` and
 * `queued → unknown` as legal edges.
 * @module
 */

import type { Migration, MigrationContext } from '@dsh-mywork/storage'

/** Journal name of the delivery migration. */
export const DECISION_DELIVERY_SCHEMA_NAME = 'decision-delivery'

/** Key the composition root requests the version under. */
export const DECISION_DELIVERY_ALLOCATION_KEY = 'decision-delivery'

/** Table holding one delivery per answered decision revision. */
export const DECISION_DELIVERY_TABLE = 'decision_delivery'

/**
 * The states and modes this migration's CHECKs admit, frozen as literals.
 *
 * They equal the contract's lists today, but are not derived from them: a list
 * that grows must not change the table an already numbered migration creates.
 */
const DELIVERY_STATE_CHECK = "('pending','accepted','queued','delivered','unknown','failed')"
const DELIVERY_MODE_CHECK = "('queue','steer')"

const DECISION_DELIVERY_DDL = `
CREATE TABLE ${DECISION_DELIVERY_TABLE} (
  delivery_key        TEXT    NOT NULL PRIMARY KEY,
  decision_id         TEXT    NOT NULL,
  workspace_id        TEXT    NOT NULL,
  task_id             TEXT    NOT NULL,
  attempt_id          TEXT    NOT NULL,
  run_id              TEXT    NOT NULL,
  revision            INTEGER NOT NULL CHECK (revision >= 1),
  state               TEXT    NOT NULL CHECK (state IN ${DELIVERY_STATE_CHECK}),
  mode                TEXT             CHECK (mode IN ${DELIVERY_MODE_CHECK}),
  request_id          TEXT,
  delivered_after_seq INTEGER,
  turn_seq            INTEGER,
  attempts            INTEGER NOT NULL CHECK (attempts >= 0),
  reason              TEXT,
  prompt_digest       TEXT    NOT NULL,
  controller_epoch    INTEGER NOT NULL,
  claim_token         TEXT,
  claimed_at          INTEGER,
  probe_at            INTEGER,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  CHECK (state IN ('pending','unknown','failed') OR request_id IS NOT NULL),
  CHECK (state <> 'pending' OR (mode IS NULL AND request_id IS NULL)),
  CHECK ((state IN ('unknown','failed')) = (reason IS NOT NULL)),
  UNIQUE (decision_id, revision)
) STRICT;

CREATE INDEX decision_delivery_claim ON ${DECISION_DELIVERY_TABLE} (state, created_at);
CREATE INDEX decision_delivery_decision ON ${DECISION_DELIVERY_TABLE} (decision_id);
CREATE INDEX decision_delivery_probe ON ${DECISION_DELIVERY_TABLE} (state, probe_at);
`

/**
 * Build the delivery migration for the version the allocator handed out.
 * @param version - the allocated version (F-63; never a literal).
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createDecisionDeliveryMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the decision-delivery migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: DECISION_DELIVERY_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(DECISION_DELIVERY_DDL)
    },
  })
}
