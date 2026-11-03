/**
 * The frozen context of one attempt, as the model is shown it (§21.1, §21.7, §21.8).
 *
 * §21.7 makes the context snapshot the audit record of what the model was shown,
 * and that is only true when the snapshot is also what the model *is* shown. This
 * module is the one place the worker turns a stored snapshot into prompt text, and
 * it does so through the fabric's own assembly (`assembleContextPrompt`): the
 * sections, their order, the instruction/data placement, and the fence that keeps
 * provider content from closing its own section are the fabric's decisions, never a
 * second rendering made here. Nothing is re-ranked or re-selected — the snapshot
 * already decided — and a dropped candidate has no way in, because the assembly
 * reads `items` and nothing else.
 *
 * Two rules are added on top, and both are about the boundary to the session:
 *
 * - **The rendering is bounded in bytes, and the bound refuses.** The fabric bounds
 *   context in tokens, which are an estimate; the session receives bytes. A
 *   rendering above {@link CONTEXT_PAYLOAD_MAX_BYTES} is refused with
 *   `CONTEXT_BUDGET_EXCEEDED` rather than shortened, because a shortened rendering
 *   would silently drop the tail of whatever item it cut — a mandatory one
 *   included — while the snapshot kept claiming the model saw all of it.
 * - **What is shown is what is logged.** {@link renderContextSnapshot} answers with
 *   the SHA-256 and the byte length of the exact text, and
 *   {@link composeAttemptPrompt} is the only join of that text with the attempt
 *   prompt, so the hash the worker records and the prompt the session receives
 *   are computed from one value.
 * @module
 */

import { createHash } from 'node:crypto'

import type { ArtifactRef, ContextSnapshot } from '@dsh-mywork/contracts'
import { assembleContextPrompt, MyWorkError } from '@dsh-mywork/core'

/**
 * Upper bound of one rendered context block, in UTF-8 bytes.
 *
 * Half a mebibyte: four times the text a 128k-token window can hold at the usual
 * four bytes per token, so a snapshot the fabric admitted against any window this
 * deployment selects fits with room to spare, while a provider that answered with
 * a runaway body is stopped before it reaches a session.
 */
export const CONTEXT_PAYLOAD_MAX_BYTES = 512 * 1024

/** First line of every rendered context block. */
export const CONTEXT_PAYLOAD_HEADER = '# Frozen context'

/** Separator between the attempt prompt and the rendered context block. */
const PROMPT_SEPARATOR = '\n\n'

/** The model-visible rendering of one snapshot. */
export interface RenderedContext {
  /** The text appended to the attempt prompt; empty when the snapshot holds no item. */
  readonly text: string
  /** UTF-8 length of {@link text}. */
  readonly bytes: number
  /** Lowercase hex SHA-256 of the UTF-8 bytes of {@link text}. */
  readonly sha256: string
  /** How many snapshot items the rendering covers. */
  readonly items: number
}

/**
 * What the worker records about the context it handed a session.
 *
 * It travels in the body of the attempt's `worker-report`. The `context*` fields
 * are a pure function of the stored snapshot and are present whenever the run
 * read one; the `prompt*` fields are present exactly when this process handed a
 * prompt to the session — an adopted session was prompted by the process that
 * started it, and nothing here claims to know that text.
 */
export interface ContextPayloadRecord {
  /** The stored snapshot the rendering was made from. */
  readonly snapshot: ArtifactRef
  /** SHA-256 of the rendered context block. */
  readonly contextSha256: string
  /** UTF-8 length of the rendered context block. */
  readonly contextBytes: number
  /** SHA-256 of the whole prompt handed to the session. */
  readonly promptSha256?: string
  /** UTF-8 length of the whole prompt handed to the session. */
  readonly promptBytes?: number
}

/** UTF-8 length and SHA-256 of one text. */
export function textDigest(text: string): { readonly bytes: number; readonly sha256: string } {
  const encoded = new TextEncoder().encode(text)
  return Object.freeze({ bytes: encoded.byteLength, sha256: createHash('sha256').update(encoded).digest('hex') })
}

/**
 * Render one frozen snapshot into the text a session is shown.
 *
 * The block is {@link CONTEXT_PAYLOAD_HEADER} with the snapshot's revision and item
 * count, followed by the fabric's assembly of the items: instruction sections
 * first, then fenced data sections, an item without a body listed by its level,
 * uri, source, and revision. A snapshot with no item renders as the empty string,
 * so an attempt with nothing frozen keeps exactly the prompt it was admitted with.
 *
 * The function is pure and deterministic: the same snapshot renders to the same
 * bytes in every process, which is what lets a resumed attempt hand its session the
 * text the first process would have handed it.
 * @param snapshot - the attempt's frozen snapshot, as stored.
 * @param limitBytes - the byte bound; {@link CONTEXT_PAYLOAD_MAX_BYTES} by default.
 * @returns the text, its length, its hash, and the item count.
 * @throws {MyWorkError} `CONTEXT_BUDGET_EXCEEDED` when the rendering exceeds the bound.
 * @throws {TypeError} when the argument is not a context snapshot.
 */
export function renderContextSnapshot(
  snapshot: ContextSnapshot,
  limitBytes: number = CONTEXT_PAYLOAD_MAX_BYTES,
): RenderedContext {
  const assembled = assembleContextPrompt(snapshot)
  const items = snapshot.items.length
  const text = items === 0
    ? ''
    : `${CONTEXT_PAYLOAD_HEADER} (snapshot revision ${String(snapshot.revision)}, ${items} items)\n\n${assembled.text}`
  const digest = textDigest(text)
  if (digest.bytes > limitBytes) {
    throw new MyWorkError(
      'CONTEXT_BUDGET_EXCEEDED',
      `dsh-mywork: the frozen context of attempt "${String(snapshot.attemptId)}" renders to ${digest.bytes} bytes, `
        + `above the ${limitBytes}-byte bound; it is refused rather than shortened`,
      {
        details: {
          reason: 'context-payload-too-large',
          attemptId: snapshot.attemptId,
          bytes: digest.bytes,
          limitBytes,
          mandatory: snapshot.items.filter(item => item.mandatory).map(item => item.uri),
        },
      },
    )
  }
  return Object.freeze({ text, bytes: digest.bytes, sha256: digest.sha256, items })
}

/**
 * The prompt one session receives: the attempt prompt, then the frozen context.
 *
 * The order is fixed — what the agent is asked to do and where it works first,
 * the context it may draw on after — and it is the only join of the two, so the
 * hash recorded for a session is the hash of what this function answered.
 * @param attemptPrompt - the attempt prompt, as `buildAttemptPrompt` answered it.
 * @param context - the rendering of the attempt's stored snapshot.
 */
export function composeAttemptPrompt(attemptPrompt: string, context: RenderedContext): string {
  return context.text === '' ? attemptPrompt : `${attemptPrompt}${PROMPT_SEPARATOR}${context.text}`
}
