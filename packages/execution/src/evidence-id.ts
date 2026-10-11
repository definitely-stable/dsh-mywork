/**
 * The identity funnel of this package: the one place a composed evidence identity
 * becomes one the store accepts (`R-84`, `R-90`).
 *
 * The evidence store caps an identifier at {@link EVIDENCE_ID_LIMIT} characters and
 * refuses anything outside {@link EVIDENCE_ID_SHAPE}, so a composition this layer
 * builds out of a caller's key is not automatically one the store takes. The funnel
 * lived inside the claim saga until `R-90`, and the worker derived its three artifact
 * identities by concatenation instead — which is exactly the defect: the verdict of a
 * gate is twelve characters longer than the snapshot of the same attempt, so a
 * composition that fits for one family need not fit for another, and a folded
 * 45-character attempt id already overran the verdict budget at a gate id of seven
 * characters (`typecheck`, the ordinary one). Both composers now answer through this
 * module, so one function decides the boundary for the whole package.
 * @module
 */

import { createHash } from 'node:crypto'

import { ExecutionError } from './errors.ts'

/** Longest identifier the evidence store accepts (`packages/evidence/src/metadata.ts:40`). */
export const EVIDENCE_ID_LIMIT = 64

/** Identifier shape the store accepts (`packages/evidence/src/metadata.ts:37`). */
export const EVIDENCE_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/

/** Characters of the readable head a folded identifier keeps. */
export const FOLDED_HEAD_LENGTH = 12

/** Hex characters of the 128-bit digest a folded identifier carries. */
export const FOLDED_DIGEST_LENGTH = 32

/** Head used when the composition cannot contribute a readable one. */
export const FOLDED_HEAD_FALLBACK = 'evidence'

/**
 * The identity the evidence store will accept for a composed one.
 *
 * The store caps identifiers at {@link EVIDENCE_ID_LIMIT} characters and refuses
 * anything outside {@link EVIDENCE_ID_SHAPE}, so a composition the saga builds
 * from a caller's operation id is not automatically one the store takes: the
 * recovery branch alone appends 28 characters, and `-artifact` nine more. A
 * composition that already satisfies both is returned **byte for byte**, so every
 * identity this layer minted before the funnel existed keeps its exact value; a
 * longer one is folded to a readable head plus a digest of the **full**
 * composition. The digest is taken over the whole composition rather than over
 * the head, because the head is exactly what two recoveries of one operation
 * share — folding on the head would merge the two facts into one audit row.
 *
 * The postcondition is checked here rather than trusted: a fold that produced an
 * identity the store refuses is a defect in this function, not a refusal the
 * caller can act on, so it throws here instead of letting the value fail several
 * frames later inside a transaction that then rolls back.
 * @param composed - the identity as composed by the caller.
 * @throws {ExecutionError} `invalid-input` when the folded identity is not one the store accepts.
 */
export function evidenceIdentifier(composed: string): string {
  if (composed.length <= EVIDENCE_ID_LIMIT && EVIDENCE_ID_SHAPE.test(composed)) return composed
  const replaced = [...composed.slice(0, FOLDED_HEAD_LENGTH)]
    .map(character => (/[A-Za-z0-9._:-]/.test(character) ? character : '-'))
    .join('')
  const head = replaced === '' || !/^[A-Za-z0-9]/.test(replaced) ? FOLDED_HEAD_FALLBACK : replaced
  const digest = createHash('sha256').update(composed).digest('hex').slice(0, FOLDED_DIGEST_LENGTH)
  const folded = `${head}-${digest}`
  if (folded.length > EVIDENCE_ID_LIMIT || !EVIDENCE_ID_SHAPE.test(folded)) {
    throw new ExecutionError(
      'invalid-input',
      `dsh-mywork: the identity composed from "${composed.length}" characters cannot be folded into one the evidence store accepts`,
      { details: { composed: composed.length, folded: folded.length } },
    )
  }
  return folded
}
