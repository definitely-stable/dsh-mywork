/**
 * The Artifact-Store-backed gate sink (architecture §19, §32; MW-023, E-14).
 *
 * The runner stores the log of every gate as evidence *before* its verdict is
 * returned, and it refuses to invent the identity that evidence is stored under:
 * only the caller knows how a repeated run on one head is meant to accumulate
 * (`runner.ts`, {@link GateArtifactSink}). This module is that caller.
 * {@link createArtifactGateSink} adapts any `put` port shaped like the §32
 * Artifact Store, so the composition root keeps wiring the store it already owns
 * and the gate runner gains no dependency on the evidence layer.
 *
 * Three properties are deliberate.
 *
 * - **Identity is the log's own digest.** The id is {@link GATE_LOG_ARTIFACT_PREFIX}
 *   plus the SHA-256 the runner computed over the rendered log, truncated to the
 *   Store's identifier bound. A repeated run that produced the same bytes
 *   restates one artifact instead of minting a second, while two attempts of one
 *   workspace in two worktrees — whose logs differ in the `cwd` line, before they
 *   differ anywhere the work differs — cannot collide on one id, because the bytes
 *   differ and the store refuses an id reused with other evidence. The tail that
 *   the bound cuts off is not missed silently either: a truncated-digest
 *   collision is an `artifact-conflict`, never a merged artifact.
 * - **The record is closed by the contract.** The request carries exactly the
 *   fields §32 declares, so nothing the runner knows but the schema does not
 *   declare can travel into the evidence. `startedAt` and `settledAt` are
 *   readings of the gate run, not of the write, and the artifact's own clock
 *   reading belongs to the store: neither has a field here, and neither is
 *   invented inside the log, whose digest is the verdict's identity.
 * - **A log is `gate-result` evidence, and is not a verdict.** The kind is the one
 *   the §19 vocabulary names. The record names no attempt — the sink is not told
 *   one — and `readGateResults` (`packages/execution/src/gates-admission.ts`)
 *   reads the verdicts of an attempt by that column, so a log can never be read
 *   back as a verdict. The verdict references the returned {@link ArtifactRef}.
 * @module
 */

import type { ArtifactKind, ArtifactPutRequest, ArtifactRef } from '@dsh-mywork/contracts'

import { GateError } from './errors.ts'
import type { GateArtifactInput, GateArtifactSink } from './runner.ts'

/** Prefix every artifact id this sink mints carries. */
export const GATE_LOG_ARTIFACT_PREFIX = 'gate-log-'

/**
 * Kind a gate log is stored under.
 *
 * §19 stores the output of every gate — including a gate whose process never
 * started — as the evidence its verdict points at, and this is the kind the
 * contract names for it (`ArtifactKind`, `gate-result`).
 */
export const GATE_LOG_ARTIFACT_KIND: ArtifactKind = 'gate-result'

/** Media type of a rendered gate log: the runner's output is text. */
export const GATE_LOG_CONTENT_TYPE = 'text/plain'

/**
 * Length of every artifact id this sink mints.
 *
 * The §32 Artifact Store refuses an identifier longer than this
 * (`packages/evidence/src/metadata.ts`, `readId`), and the sink cannot ask the
 * structural `put` port what its bound is, so the id is built to fit rather than
 * handed over and refused.
 */
export const GATE_LOG_ARTIFACT_ID_LENGTH = 64

/** Hex characters of the log digest the id keeps, so the id fits the bound above. */
const DIGEST_CHARS_IN_ID = GATE_LOG_ARTIFACT_ID_LENGTH - GATE_LOG_ARTIFACT_PREFIX.length

/** Lowercase hex SHA-256, as the runner computes it (`sha256OfLog`). */
const SHA256_PATTERN = /^[0-9a-f]{64}$/

/**
 * Where a gate's log is stored, structurally.
 *
 * This is deliberately not `@dsh-mywork/evidence`: the gate runner reaches no
 * layer, and the Artifact Store satisfies this shape on its own (`put` returns a
 * record carrying `ref`). The request is the contract's own
 * {@link ArtifactPutRequest}, so the sink cannot widen the record either.
 */
export interface GateArtifactPutPort {
  /**
   * Store one artifact.
   * @param request - the §32 record to store.
   * @returns the stored identity, carrying the hash the store verified.
   */
  put(request: ArtifactPutRequest): { readonly ref: ArtifactRef }
}

/**
 * Identity of the artifact one rendered gate log is stored under.
 *
 * Derived from the log's digest alone, so it is stable across processes and
 * independent of when the gate ran: the same bytes under the same id are the
 * same evidence, and the store answers the second write with `created: false`
 * instead of a second artifact.
 * @param sha256 - lowercase hex SHA-256 of the rendered log.
 * @returns the artifact id, exactly {@link GATE_LOG_ARTIFACT_ID_LENGTH} characters.
 * @throws {GateError} `invalid-spec` when the digest is not a lowercase hex SHA-256,
 *   because an id built from anything else would be refused by the store with a
 *   message about the artifact rather than about the gate log.
 */
export function gateLogArtifactId(sha256: string): string {
  if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) {
    throw new GateError('invalid-spec', 'dsh-mywork: a gate log needs the SHA-256 of its rendered bytes', {
      details: { sha256: typeof sha256 === 'string' ? sha256 : typeof sha256 },
    })
  }
  return `${GATE_LOG_ARTIFACT_PREFIX}${sha256.slice(0, DIGEST_CHARS_IN_ID)}`
}

/**
 * Build the sink the composition root injects as `AttemptGatePortOptions.artifacts`.
 *
 * The returned sink is a pure adapter: it derives the log's identity, hands the
 * closed §32 record to the injected port, and answers with the identity the store
 * verified. A refusal of the store — a malformed workspace id, a reused id with
 * other bytes — travels out unchanged, because a gate whose evidence was not
 * stored must not be answered with a verdict that points at nothing.
 * @param put - a port shaped like the Artifact Store's write side.
 * @returns the sink `runGate` stores every log through.
 * @throws {GateError} `invalid-spec` when the port carries no `put` function, so a
 *   miswired composition fails where it is wired instead of inside the first gate.
 */
export function createArtifactGateSink(put: GateArtifactPutPort): GateArtifactSink {
  if (put === undefined || put === null || typeof put.put !== 'function') {
    throw new GateError('invalid-spec', 'dsh-mywork: a gate artifact sink needs a put port for its logs')
  }
  const port: GateArtifactPutPort = put
  return Object.freeze({
    async store(input: GateArtifactInput): Promise<ArtifactRef> {
      const stored = port.put({
        artifactId: gateLogArtifactId(input.sha256),
        kind: GATE_LOG_ARTIFACT_KIND,
        workspaceId: input.workspaceId,
        // The one correlation the sink can honestly name: every gate of one
        // attempt answers for the same head, and the head is what the verdicts of
        // this run are about. The attempt and its task are not the sink's to
        // claim, and a second-hand guess would be a false correlation.
        correlationId: `${GATE_LOG_ARTIFACT_PREFIX}${input.headSha}`,
        contentType: GATE_LOG_CONTENT_TYPE,
        bytes: new TextEncoder().encode(input.log),
      })
      return stored.ref
    },
  })
}
