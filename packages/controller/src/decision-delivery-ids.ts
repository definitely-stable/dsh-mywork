/**
 * The derived identities of one decision delivery (T08-D, plan 24 §T08 `:412`).
 *
 * Two identities are derived here and nowhere else:
 *
 * - **The delivery key** names the one delivery an answered decision owes its
 *   waiting session. It is a pure function of `(decisionId, revision)`, so a
 *   replayed answer (Q-14) derives the same key and the table's primary key plus
 *   `UNIQUE(decision_id, revision)` refuse a second row.
 * - **The Host request identity** is what the continuation is admitted under. It
 *   deliberately does **not** reuse the attempt's own identity
 *   (`deliveryRequestId(runId)` → `dsh-mywork-<runId>`): the platform dedups a
 *   prompt against the identity it already admitted (DSH
 *   `api/session-controller/src/commands.ts:330`, `:602-613`), so reusing the
 *   attempt's id would swallow the continuation as a duplicate with a green
 *   `accepted:true` and deliver it nowhere.
 *
 * Both derivations live in the controller, not in `@dsh-mywork/contracts`: that
 * package may import nothing but its own modules (`tests/boundaries.test.mjs`),
 * and a digest needs `node:crypto`.
 * @module
 */

import { createHash } from 'node:crypto'

import type { Revision } from '@dsh-mywork/contracts'

/** Prefix of every delivery key. */
export const DECISION_DELIVERY_PREFIX = 'ddo-'

/** Salt that keeps a delivery key apart from the other derived ids. */
const DELIVERY_KEY_SALT = 'decision-delivery'

/** Characters of the digest kept in the key (64-char budget, R-84 — as `gate-<32>`). */
const DELIVERY_KEY_CHARS = 32

/**
 * The one delivery an answer is owed.
 *
 * Derived from the decision and the revision its answer produced, so replaying the
 * answer (Q-14) derives the same key and the retried transaction cannot queue a
 * second delivery. A decision is answered once — `answered` is terminal
 * (`packages/contracts/src/human-decision.ts:49-53`) — so `(decisionId, revision)`
 * is unique for the life of the database.
 * @param decisionId - the answered decision.
 * @param revision - the revision the answer wrote (the answered record's revision).
 * @returns `ddo-<32 hex>`.
 */
export function decisionDeliveryKey(decisionId: string, revision: Revision): string {
  const digest = createHash('sha256').update(`${DELIVERY_KEY_SALT}:${decisionId}:${revision}`).digest('hex')
  return `${DECISION_DELIVERY_PREFIX}${digest.slice(0, DELIVERY_KEY_CHARS)}`
}

/**
 * Prefix of the Host identity an answer continuation is admitted under.
 *
 * Deliberately a *different* prefix from the attempt's own
 * (`DSH_REQUEST_ID_PREFIX = 'dsh-mywork-'`, `packages/controller/src/dsh-session.ts`):
 * see the module warning.
 */
export const ANSWER_DELIVERY_REQUEST_PREFIX = 'dsh-mywork-answer-'

/**
 * The Host identity one delivery is admitted under.
 *
 * **Never** `deliveryRequestId(runId)`: that id is the *attempt's* prompt, and
 * reusing it would make the continuation a repeat of the message the platform
 * already admitted — answered `{accepted:true}` and delivered nowhere. A distinct
 * id per delivery is what makes the continuation a new logical prompt; a
 * *derived* one is what makes a retry safe.
 * @param deliveryKey - the row's key.
 * @returns `dsh-mywork-answer-<32 hex>`.
 */
export function answerDeliveryRequestId(deliveryKey: string): string {
  return `${ANSWER_DELIVERY_REQUEST_PREFIX}${deliveryKey.slice(DECISION_DELIVERY_PREFIX.length)}`
}
