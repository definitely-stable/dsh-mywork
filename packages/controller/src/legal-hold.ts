/**
 * Operator surface of the legal-hold table (D-31-2).
 *
 * Adding a hold is protective and idempotent per `(target, reason, createdAt)`
 * is not required: two holds on one artifact are allowed, and releasing one
 * leaves the other. Releasing is a one-way mark — the row stays for the record.
 * @module
 */

import { createHash, randomUUID } from 'node:crypto'

import { MyWorkError } from '@dsh-mywork/core'
import type { MyWorkStore, SqlRow } from '@dsh-mywork/storage'

import {
  LEGAL_HOLD_TABLE,
  LEGAL_HOLD_TARGET_KINDS,
  type LegalHoldTargetKind,
} from './legal-hold-schema.ts'

/** One durable legal hold. */
export interface LegalHold {
  readonly holdId: string
  readonly targetKind: LegalHoldTargetKind
  readonly targetId: string
  readonly reason: string
  readonly createdAt: number
  readonly releasedAt?: number
}

/** Inputs of {@link addLegalHold}. */
export interface AddLegalHoldInput {
  readonly targetKind: LegalHoldTargetKind
  readonly targetId: string
  readonly reason: string
  readonly now: number
  /** Deterministic id for tests and scripted holds; absent means a random one. */
  readonly holdId?: string
}

function textOf(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    throw new TypeError(`dsh-mywork: legal hold ${field} must be a non-empty string of at most ${maxLength} characters`)
  }
  return value
}

function rowOf(row: SqlRow): LegalHold {
  return Object.freeze({
    holdId: String(row['hold_id']),
    targetKind: String(row['target_kind']) as LegalHoldTargetKind,
    targetId: String(row['target_id']),
    reason: String(row['reason']),
    createdAt: Number(row['created_at']),
    ...(row['released_at'] === null || row['released_at'] === undefined
      ? {}
      : { releasedAt: Number(row['released_at']) }),
  })
}

function holdIdOf(input: AddLegalHoldInput): string {
  if (input.holdId !== undefined) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.holdId)) {
      throw new TypeError('dsh-mywork: legal hold id must be 1-128 identifier characters')
    }
    return input.holdId
  }
  const digest = createHash('sha256')
    .update(`${input.targetKind}\0${input.targetId}\0${input.reason}\0${input.now}\0${randomUUID()}`)
    .digest('hex')
  return `hold-${digest.slice(0, 32)}`
}

/**
 * Add one active legal hold.
 * @param store - open controller store carrying the legal-hold table.
 * @param input - target, reason, clock reading and optional id.
 * @throws {TypeError} for a malformed target, reason or clock reading.
 */
export function addLegalHold(store: MyWorkStore, input: AddLegalHoldInput): LegalHold {
  if (!LEGAL_HOLD_TARGET_KINDS.includes(input?.targetKind)) {
    throw new TypeError(`dsh-mywork: legal hold target kind must be one of ${LEGAL_HOLD_TARGET_KINDS.join(', ')}`)
  }
  const targetId = textOf(input.targetId, 'targetId', 256)
  const reason = textOf(input.reason, 'reason', 1024)
  if (!Number.isSafeInteger(input.now) || input.now < 0) {
    throw new TypeError('dsh-mywork: a legal hold needs a non-negative safe clock reading')
  }
  const holdId = holdIdOf(input)
  return store.transaction(tx => {
    tx.run(
      `INSERT INTO ${LEGAL_HOLD_TABLE} (hold_id, target_kind, target_id, reason, created_at, released_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
      holdId,
      input.targetKind,
      targetId,
      reason,
      input.now,
    )
    return Object.freeze({ holdId, targetKind: input.targetKind, targetId, reason, createdAt: input.now })
  })
}

/**
 * Release one hold. Idempotent: releasing an already released hold answers
 * `false` and leaves the original release time in place.
 * @param store - open controller store.
 * @param holdId - the hold to release.
 * @param now - release clock reading.
 * @returns true when this call released the hold.
 */
export function releaseLegalHold(store: MyWorkStore, holdId: string, now: number): boolean {
  const id = textOf(holdId, 'holdId', 128)
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new TypeError('dsh-mywork: a legal hold release needs a non-negative safe clock reading')
  }
  return store.transaction(tx => {
    const result = tx.run(
      `UPDATE ${LEGAL_HOLD_TABLE} SET released_at = ? WHERE hold_id = ? AND released_at IS NULL AND created_at <= ?`,
      now,
      id,
      now,
    )
    return result === 1
  })
}

/**
 * List holds, newest first. Active holds only unless `includeReleased` is set.
 * @param store - open controller store.
 * @param options - include released holds.
 */
export function listLegalHolds(store: MyWorkStore, options: { readonly includeReleased?: boolean } = {}): readonly LegalHold[] {
  return store.read(reader => Object.freeze(
    reader.all(
      `SELECT hold_id, target_kind, target_id, reason, created_at, released_at
       FROM ${LEGAL_HOLD_TABLE} ${options.includeReleased === true ? '' : 'WHERE released_at IS NULL'}
       ORDER BY created_at DESC, hold_id`,
    ).map(rowOf),
  ))
}

/**
 * Throw a typed refusal when the legal-hold table is absent, so retention never
 * treats a missing policy table as "no holds".
 * @param store - open controller store.
 */
export function assertLegalHoldSchema(store: MyWorkStore): void {
  const present = store.read(reader => reader.get(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
    LEGAL_HOLD_TABLE,
  ) !== undefined)
  if (!present) {
    throw new MyWorkError('CONTRACT_MISMATCH', 'dsh-mywork: the legal-hold table is missing; retention cannot prove that no hold protects a record', {
      details: { reason: 'legal-hold-schema-missing' },
    })
  }
}
