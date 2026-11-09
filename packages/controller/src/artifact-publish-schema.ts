/**
 * The publication ledger (`artifact_publish`, ADR028; full T09, plan 28 §A2/§C3).
 *
 * A publication is an **act**, not a file. `artifacts` already keeps immutable,
 * hash-verified bytes (§32) and is left exactly as it is: what a non-Git result
 * needs in addition is a durable record that the deployment *published* an
 * artifact — which operation published it, at which version of the task's
 * deliverable, by whom, and against which graph revision. This table is that
 * record, and it is additive: no column of `artifacts` changes meaning, and every
 * existing evidence read keeps working.
 *
 * Three constraints are load-bearing and each answers one race:
 *
 * - `operation_id UNIQUE` is the replay identity. A retried publish command is
 *   recognised from its operation id and answers the record it already wrote,
 *   instead of publishing a second version of the same result.
 * - `UNIQUE (task_id, kind, version)` is the version CAS. The version is
 *   allocated as `MAX(version) + 1` for the task's kind inside the publishing
 *   transaction, so two writers cannot silently share a version number; a loser
 *   of a concurrent publish is refused, never merged.
 * - `UNIQUE (task_id, kind, content_hash)` makes publishing the same bytes twice
 *   idempotent: the first record stands and a re-publish answers it. The hash is
 *   the SHA-256 of the published artifact's exact bytes, so "same content" is
 *   exactly "same immutable artifact".
 *
 * `kind` is a closed CHECK, frozen as a literal, and mirrors the contract's
 * {@link PUBLICATION_KINDS}: the four operator-publishable evidence kinds
 * (`design-doc`, `manual-receipt`, `command-receipt`, `web-citation`) plus
 * `worker-report`, the deliverable kind a research/analysis publication carries
 * (`deliverableKindFor` in `@dsh-mywork/core`). `diff` is absent because the code
 * path lands through Git rather than publishing. A sixth kind is a contract
 * change with its own payload schema, not a value a caller invents.
 *
 * `actor_kind` is frozen as the closed `DecisionActor` kind list: the publisher is
 * the server-established owner (`{kind: 'owner', id}`), never a request-body
 * claim. The producing worker of an integration publication is not an actor here —
 * it travels in `attempt_id`, which is where the evidence already names it. A
 * second principal kind is a contract change and a migration of its own.
 *
 * The version is handed out by the allocator (F-63, §15.3): this module exports a
 * factory, never a literal number. The composition root appends the migration at
 * the allocator tail (slice D), so a deployed database gains the table on its next
 * open and keeps every version it already recorded.
 * @module
 */

import {
  DECISION_ACTOR_KINDS,
  PUBLICATION_KINDS,
  type DecisionActor,
  type PublicationKind,
} from '@dsh-mywork/contracts'
import type { Migration, MigrationContext } from '@dsh-mywork/storage'

/** Journal name of the publication-ledger migration. Never reused. */
export const ARTIFACT_PUBLISH_SCHEMA_NAME = 'artifact-publish'

/** Key the composition root requests the version under. */
export const ARTIFACT_PUBLISH_ALLOCATION_KEY = 'artifact-publish'

/** Table holding one row per publish act. */
export const ARTIFACT_PUBLISH_TABLE = 'artifact_publish'

/**
 * The kinds a publication may carry, in the order the CHECK literal lists them.
 *
 * The contract's closed {@link PUBLICATION_KINDS}, re-exported here so the ledger
 * schema and the runtime read the same array; the frozen CHECK literal below is
 * the migration's copy of it.
 */
export const ARTIFACT_PUBLISH_KINDS: readonly PublicationKind[] = Object.freeze([...PUBLICATION_KINDS])

/**
 * The kinds a publication may carry, frozen as the literal the migration CHECKs.
 *
 * Written out rather than composed from {@link ARTIFACT_PUBLISH_KINDS}: the
 * migration's DDL is frozen once numbered, and `tests/artifact-publish.test.mjs`
 * pins the two statements equal.
 */
export const ARTIFACT_PUBLISH_KIND_CHECK =
  "('design-doc', 'manual-receipt', 'command-receipt', 'web-citation', 'worker-report')"

/** The actor kinds a publication may carry, in the order the CHECK lists them. */
export const ARTIFACT_PUBLISH_ACTOR_KINDS: readonly DecisionActor['kind'][] = Object.freeze([...DECISION_ACTOR_KINDS])

/**
 * The actor kinds a publication may carry, frozen as the migration CHECK.
 *
 * `owner` is the server-established publisher of every publish in this build: an
 * operator attesting evidence, or the deployment owner whose integrator publishes
 * an approved deliverable. A later principal kind needs a migration, exactly as
 * the gate list does.
 */
export const ARTIFACT_PUBLISH_ACTOR_CHECK = "('owner')"

const ARTIFACT_PUBLISH_DDL = `
CREATE TABLE ${ARTIFACT_PUBLISH_TABLE} (
  publish_id     TEXT    NOT NULL PRIMARY KEY,
  operation_id   TEXT    NOT NULL UNIQUE,
  workspace_id   TEXT    NOT NULL,
  task_id        TEXT    NOT NULL,
  attempt_id     TEXT,
  kind           TEXT    NOT NULL CHECK (kind IN ${ARTIFACT_PUBLISH_KIND_CHECK}),
  artifact_id    TEXT    NOT NULL,
  content_hash   TEXT    NOT NULL CHECK (length(content_hash) = 64),
  version        INTEGER NOT NULL CHECK (version >= 1),
  task_revision  INTEGER NOT NULL CHECK (task_revision >= 1),
  actor_kind     TEXT    NOT NULL CHECK (actor_kind IN ${ARTIFACT_PUBLISH_ACTOR_CHECK}),
  actor_id       TEXT    NOT NULL,
  content_type   TEXT    NOT NULL,
  size           INTEGER NOT NULL CHECK (size >= 0),
  published_at   INTEGER NOT NULL,
  UNIQUE (task_id, kind, version),
  UNIQUE (task_id, kind, content_hash)
) STRICT;

CREATE INDEX artifact_publish_task ON ${ARTIFACT_PUBLISH_TABLE} (task_id, kind, version DESC);
CREATE INDEX artifact_publish_workspace ON ${ARTIFACT_PUBLISH_TABLE} (workspace_id, published_at);
`

/**
 * Build the publication-ledger migration for the version the allocator handed out.
 * @param version - the allocated version (F-63; never a literal).
 * @throws {TypeError} when the version is not a positive integer.
 */
export function createArtifactPublishMigration(version: number): Migration {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new TypeError(
      `dsh-mywork: the ${ARTIFACT_PUBLISH_SCHEMA_NAME} migration needs the positive version the allocator handed out, received ${String(version)}`,
    )
  }
  return Object.freeze({
    version,
    name: ARTIFACT_PUBLISH_SCHEMA_NAME,
    up(context: MigrationContext): void {
      context.exec(ARTIFACT_PUBLISH_DDL)
    },
  })
}
