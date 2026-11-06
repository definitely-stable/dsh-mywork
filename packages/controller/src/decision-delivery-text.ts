/**
 * The continuation text one answered decision owes its waiting session (T08-D).
 *
 * The text is **never stored** — it is re-rendered from the decision record when a
 * delivery is claimed — and only its digest travels in the row and in the
 * `gate.delivery.requested` intent. The digest is what lets a build that changed
 * the renderer between the answer and the delivery refuse instead of silently
 * handing the model a different instruction.
 *
 * The renderer is pure: no clock, no store, no port, and every input it reads is
 * part of the immutable evidence of the answered decision. It is bounded to
 * {@link DECISION_DELIVERY_PROMPT_MAX_BYTES} UTF-8 bytes so a maximal question
 * cannot turn a continuation into an unbounded prompt.
 * @module
 */

import { createHash } from 'node:crypto'

import type { HumanDecision } from '@dsh-mywork/contracts'

/** Longest continuation, in UTF-8 bytes. */
export const DECISION_DELIVERY_PROMPT_MAX_BYTES = 4_096

/** Appended when a rendered continuation had to be bounded. */
const TRUNCATION_MARKER = '\n[continuation truncated]'

/** UTF-8 encoder the bound is measured and enforced with. */
const UTF8 = new TextEncoder()

/**
 * Bound a text to a number of UTF-8 bytes without splitting a code point.
 *
 * A code point is the unit a model reads; cutting one in half would make the
 * continuation depend on the encoding rather than on the decision. The bound is
 * deterministic, so the digest of a bounded continuation is stable too.
 * @param text - the text to bound.
 * @param maxBytes - the byte budget, marker included when truncation happens.
 */
function boundUtf8(text: string, maxBytes: number): string {
  if (UTF8.encode(text).length <= maxBytes) return text
  const markerBytes = UTF8.encode(TRUNCATION_MARKER).length
  const budget = maxBytes - markerBytes
  const points = [...text]
  let low = 0
  let high = points.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (UTF8.encode(points.slice(0, middle).join('')).length <= budget) low = middle
    else high = middle - 1
  }
  return `${points.slice(0, low).join('')}${TRUNCATION_MARKER}`
}

/**
 * The continuation text one answered decision owes its waiting attempt.
 *
 * The answer is the whole authority of the message: the question, the closed
 * choice a person made, and the reason when one was required. The attempt is told
 * to continue rather than to ask again, because the decision it asked for is
 * answered and cannot be re-opened (`answered` is terminal).
 * @param decision - the answered decision.
 * @returns the rendered continuation, at most {@link DECISION_DELIVERY_PROMPT_MAX_BYTES} bytes.
 * @throws {TypeError} when the record is not an answered decision.
 */
export function renderAnswerContinuation(decision: HumanDecision): string {
  const answer = decision.answer
  if (decision.state !== 'answered' || answer === undefined) {
    throw new TypeError(`dsh-mywork: decision "${String(decision?.decisionId)}" is not answered, so it owes no continuation`)
  }
  const text = [
    'MyWork continuation: the human decision bound to your attempt has been answered.',
    `Decision: ${decision.decisionId}`,
    `Gate: ${decision.gate}`,
    `Question: ${decision.question}`,
    `Answer: ${answer.choice}`,
    ...(answer.reason === undefined ? [] : [`Reason: ${answer.reason}`]),
    'Continue the task from the point where this attempt yielded. '
    + 'The answer above is the authority for the question; do not ask it again.',
  ].join('\n')
  return boundUtf8(text, DECISION_DELIVERY_PROMPT_MAX_BYTES)
}

/**
 * The digest of the continuation one answered decision owes.
 *
 * Derived from the rendered UTF-8 text, so it changes exactly when the model would
 * read something else — a changed renderer between the answer transaction and the
 * delivery is detected instead of hidden.
 * @param decision - the answered decision.
 */
export function digestOfAnswerContinuation(decision: HumanDecision): string {
  return createHash('sha256').update(renderAnswerContinuation(decision), 'utf8').digest('hex')
}
