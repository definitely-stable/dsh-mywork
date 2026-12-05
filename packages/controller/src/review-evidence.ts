/**
 * The production evidence door of one deployment (§19, §32, R-74; plan 24 T05-A).
 *
 * The review path admits a review only on a package of stored artifacts
 * (`ReviewEvidenceInput`), and until this module the seam that assembles it was
 * injected by tests only, so a deployment that isolated its attempts still had no
 * review path. The run's own references already reach the seam — the worker's
 * report, the frozen context snapshot, the gate results — and each one is checked
 * against the artifact store here: it must be stored, unchanged, and recorded for
 * this attempt. What no run produces is the `diff` (design §6.4), and this module
 * produces it from the attempt's own checkout:
 *
 * - the head is read the way the gates and the worker's pin read it (`R-73`);
 * - the reviewed hash is the git port's `diffHash` between the registration's base
 *   and that head — the computation `approveReview` repeats before it lets an
 *   approval land. They describe one change only when the approval is handed the
 *   attempt's own checkout and base; the review launch passes the caller's
 *   worktree through and does not yet bind it to the registration;
 * - the patch is stored as a `diff` artifact, its bytes must hash to that same
 *   value, and the head is read again after the patch: a checkout that moved while
 *   it was read is refused, never recorded as evidence of a change nobody reviewed.
 *   The patch is git's output decoded as UTF-8, as `diffHash` hashes it: bytes that
 *   are not UTF-8 are stored normalized, not verbatim.
 * @module
 */

import { createHash } from 'node:crypto'

import {
  resolveWorkTypePlan,
  type Artifact,
  type ArtifactKind,
  type ArtifactRef,
  type AttemptId,
  type OperationMeta,
  type Result,
  type ReviewedArtifact,
  type WorkType,
} from '@dsh-mywork/contracts'
import { MyWorkError, fail, ok } from '@dsh-mywork/core'
import { evidenceIdentifier, isEvidenceError, type ArtifactStore } from '@dsh-mywork/evidence'
import { nonDiffReviewedArtifact, type ReviewEvidenceInput } from '@dsh-mywork/execution'
import type { HeadReader } from '@dsh-mywork/gate-runner'
import { runGit } from '@dsh-mywork/worktree-adapter'

import type { AttemptIsolation } from './app.ts'
import type { ReviewEvidencePort, ReviewEvidenceRequest } from './review-launch.ts'

/** Media type of a stored patch. */
export const REVIEW_DIFF_CONTENT_TYPE = 'text/x-diff'

/** Prefix of a review diff's artifact id. */
const REVIEW_DIFF_ARTIFACT_PREFIX = 'review-diff-'

/**
 * Identity of the diff artifact of one attempt's change.
 *
 * Derived from the attempt and the full diff hash, and folded to the evidence
 * store's key budget like the run's other artifact ids: the same change assembled
 * twice is one artifact, and two changes never share one.
 * @param attemptId - attempt whose checkout the diff was read from.
 * @param diffHash - the git port's hash of the patch.
 */
export function reviewDiffArtifactId(attemptId: string, diffHash: string): string {
  return evidenceIdentifier(`${REVIEW_DIFF_ARTIFACT_PREFIX}${attemptId}-${diffHash}`)
}

/** What {@link createProductionReviewEvidence} needs. */
export interface ProductionReviewEvidenceDeps {
  /** The deployment's isolation: the attempt's registration and the git port (required for `git-merge`). */
  readonly isolation?: AttemptIsolation
  /** Reader of a checkout's head, the one the gates and the worker's pin use (required for `git-merge`). */
  readonly readHead?: HeadReader
  /** The artifact store, resolved per call: it exists only while this controller leads. */
  readonly artifacts: () => ArtifactStore | undefined
  /** Durable work type lookup for the attempt being assembled, when available. */
  readonly workTypeOf?: (attemptId: AttemptId) => WorkType | undefined
}

/** Answer with one typed refusal. */
function refusal<T>(code: MyWorkError['code'], message: string, details: Readonly<Record<string, unknown>>, meta: OperationMeta): Result<T> {
  return fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details }), meta)
}

/** The message of a thrown value. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The patch between two commits, as the git port hashes it.
 *
 * The arguments repeat `diffHash` (`worktree-adapter/src/git.ts`) on purpose: the
 * stored bytes are checked against the port's hash, so a drift between the two is
 * a refusal rather than a stored patch of a different change.
 */
const DIFF_ARGS = (base: string, head: string): readonly string[] =>
  ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '--full-index', '--binary', base, head]

/**
 * Compose the production evidence door over the deployment's isolation.
 * @param deps - the isolation, its head reader, and the artifact store resolver.
 * @returns the seam the review path assembles its packages through.
 */
export function createProductionReviewEvidence(deps: ProductionReviewEvidenceDeps): ReviewEvidencePort {

  /** The run's references grouped by kind, each checked against the store. */
  function classify(
    store: ArtifactStore,
    request: ReviewEvidenceRequest,
  ): Result<ReadonlyMap<ArtifactKind, readonly ArtifactRef[]>> {
    const { attemptId, meta } = request
    const byKind = new Map<ArtifactKind, ArtifactRef[]>()
    for (const ref of request.artifactRefs) {
      let artifact: Artifact | undefined
      try {
        artifact = store.find(ref.artifactId)
      } catch (error) {
        // Stored bytes that no longer match their own hash are a broken record, not
        // an outage: the queue names it the same way (`readArtifactRef`).
        if (isEvidenceError(error) && error.code === 'hash-mismatch') {
          return refusal('CONTRACT_MISMATCH', `artifact "${ref.artifactId}" no longer matches its stored hash: ${error.message}`, {
            attemptId,
            artifactId: ref.artifactId,
            reason: 'artifact-hash-mismatch',
          }, meta)
        }
        return refusal('ADAPTER_UNAVAILABLE', `the artifact store could not be read: ${describe(error)}`, { attemptId, reason: 'store-unavailable' }, meta)
      }
      if (artifact === undefined || artifact.ref.hash !== ref.hash) {
        return refusal('CONTRACT_MISMATCH', `attempt "${attemptId}" names artifact "${ref.artifactId}", which is not stored with that hash`, {
          attemptId,
          artifactId: ref.artifactId,
          reason: artifact === undefined ? 'artifact-not-stored' : 'artifact-hash-mismatch',
        }, meta)
      }
      // A reference of another attempt would be evidence about someone else's work.
      if (artifact.metadata.attemptId !== attemptId) {
        return refusal('CONTRACT_MISMATCH', `artifact "${ref.artifactId}" was recorded for ${artifact.metadata.attemptId === undefined ? 'no attempt' : `attempt "${artifact.metadata.attemptId}"`}, not for attempt "${attemptId}"`, {
          attemptId,
          artifactId: ref.artifactId,
          reason: 'artifact-foreign',
        }, meta)
      }
      const held = byKind.get(artifact.metadata.kind) ?? []
      held.push(Object.freeze({ artifactId: ref.artifactId, hash: ref.hash }))
      byKind.set(artifact.metadata.kind, held)
    }
    return ok(byKind, meta)
  }

  /** The one reference of a kind the package requires, or a refusal naming it. */
  function single(byKind: ReadonlyMap<ArtifactKind, readonly ArtifactRef[]>, kind: ArtifactKind, request: ReviewEvidenceRequest, required: boolean): Result<ArtifactRef | undefined> {
    const refs = byKind.get(kind) ?? []
    if (refs.length > 1 || (required && refs.length === 0)) {
      return refusal('CONTRACT_MISMATCH', `attempt "${request.attemptId}" carries ${refs.length} ${kind} artifacts; a review package takes ${required ? 'exactly one' : 'at most one'}`, {
        attemptId: request.attemptId,
        kind,
        count: refs.length,
      }, request.meta)
    }
    return ok(refs[0], request.meta)
  }

  /**
   * Read, check and store the diff of the attempt's checkout.
   *
   * No transaction spans the git calls: the store's own `put` runs after them.
   */
  async function diffOf(
    store: ArtifactStore,
    isolation: AttemptIsolation,
    readHead: HeadReader,
    request: ReviewEvidenceRequest,
  ): Promise<Result<{ readonly reviewed: ReviewedArtifact; readonly ref: ArtifactRef }>> {
    const { attemptId, meta } = request
    let headSha: string
    let diffHash: string
    let bytes: Buffer
    try {
      const registration = await isolation.worktrees.resolve(attemptId, meta)
      if (!registration.ok) return fail(registration.error, meta)
      const { path, baseSha } = registration.value
      headSha = await readHead(path)
      const hashed = await isolation.git.diffHash(path, baseSha, headSha, meta)
      if (!hashed.ok) return fail(hashed.error, meta)
      diffHash = hashed.value
      const patch = await runGit(DIFF_ARGS(baseSha, headSha), path)
      if (!patch.started || patch.code !== 0) {
        return refusal('ADAPTER_UNAVAILABLE', `the diff of attempt "${attemptId}" could not be read: ${patch.stderr.trim()}`, { attemptId, path, baseSha, headSha }, meta)
      }
      bytes = Buffer.from(patch.stdout, 'utf8')
      // The head read again: a commit that landed while the diff was read makes the
      // head above one the checkout no longer stands on.
      const after = await readHead(path)
      if (after !== headSha || createHash('sha256').update(bytes).digest('hex') !== diffHash) {
        return refusal('TASK_CONFLICT', `the checkout of attempt "${attemptId}" moved while its diff was read`, {
          attemptId,
          path,
          reason: 'worktree-moved',
        }, meta)
      }
    } catch (error) {
      return refusal('ADAPTER_UNAVAILABLE', `the diff of attempt "${attemptId}" could not be read: ${describe(error)}`, { attemptId }, meta)
    }
    const artifactId = reviewDiffArtifactId(attemptId, diffHash)
    const reviewed: ReviewedArtifact = Object.freeze({ headSha, diffHash })
    try {
      const { ref } = store.put({
        artifactId,
        kind: 'diff',
        workspaceId: request.workspaceId,
        correlationId: meta.correlationId,
        contentType: REVIEW_DIFF_CONTENT_TYPE,
        bytes,
        taskId: request.taskId,
        attemptId,
      })
      return ok(Object.freeze({ reviewed, ref }), meta)
    } catch (error) {
      if (!isEvidenceError(error)) {
        return refusal('ADAPTER_UNAVAILABLE', `the diff of attempt "${attemptId}" could not be stored: ${describe(error)}`, { attemptId, reason: 'store-unavailable' }, meta)
      }
      // The same change assembled under another correlation: the id is the change's
      // own, so a stored diff of this attempt with these bytes is this diff.
      if (error.code === 'artifact-conflict') {
        const existing = store.find(artifactId)
        if (existing !== undefined && existing.metadata.kind === 'diff' && existing.metadata.attemptId === attemptId
          && Buffer.from(existing.bytes).equals(bytes)) {
          return ok(Object.freeze({ reviewed, ref: existing.ref }), meta)
        }
      }
      return refusal('CONTRACT_MISMATCH', `the diff of attempt "${attemptId}" could not be stored: ${error.message}`, {
        attemptId,
        artifactId,
        reason: error.code,
      }, meta)
    }
  }

  return Object.freeze({
    async assemble(request: ReviewEvidenceRequest): Promise<Result<ReviewEvidenceInput>> {
      const { attemptId, meta } = request
      let store: ArtifactStore | undefined
      try {
        store = deps.artifacts()
      } catch (error) {
        return refusal('ADAPTER_UNAVAILABLE', `the artifact store could not be resolved: ${describe(error)}`, { attemptId, reason: 'store-unavailable' }, meta)
      }
      if (store === undefined) {
        return refusal('ADAPTER_UNAVAILABLE', `no artifact store is open, so the evidence of attempt "${attemptId}" cannot be assembled`, {
          attemptId,
          reason: 'store-unavailable',
        }, meta)
      }
      const classified = classify(store, request)
      if (!classified.ok) return fail(classified.error, meta)
      const workerReport = single(classified.value, 'worker-report', request, true)
      if (!workerReport.ok) return fail(workerReport.error, meta)
      const contextSnapshot = single(classified.value, 'context-snapshot', request, true)
      if (!contextSnapshot.ok) return fail(contextSnapshot.error, meta)
      const checkpoint = single(classified.value, 'checkpoint', request, false)
      if (!checkpoint.ok) return fail(checkpoint.error, meta)

      const workType = request.workType ?? deps.workTypeOf?.(attemptId)
      const plan = resolveWorkTypePlan(workType)
      const gates = Object.freeze([...(classified.value.get('gate-result') ?? [])])
      if (plan.integration !== 'git-merge') {
        const reviewed = nonDiffReviewedArtifact({
          attemptId,
          workerReport: workerReport.value as ArtifactRef,
          contextSnapshot: contextSnapshot.value as ArtifactRef,
          ...(checkpoint.value === undefined ? {} : { checkpoint: checkpoint.value }),
        })
        return ok(Object.freeze({
          reviewed,
          gates,
          workerReport: workerReport.value as ArtifactRef,
          contextSnapshot: contextSnapshot.value as ArtifactRef,
          ...(checkpoint.value === undefined ? {} : { checkpoint: checkpoint.value }),
        }), meta)
      }
      if (deps.isolation === undefined || deps.readHead === undefined) {
        return refusal('ADAPTER_UNAVAILABLE', `attempt "${attemptId}" requires worktree isolation and a head reader to assemble a code diff`, {
          attemptId,
          reason: 'isolation-unavailable',
        }, meta)
      }
      const diff = await diffOf(store, deps.isolation, deps.readHead, request)
      if (!diff.ok) return fail(diff.error, meta)
      return ok(Object.freeze({
        reviewed: diff.value.reviewed,
        diff: diff.value.ref,
        gates,
        workerReport: workerReport.value as ArtifactRef,
        contextSnapshot: contextSnapshot.value as ArtifactRef,
        ...(checkpoint.value === undefined ? {} : { checkpoint: checkpoint.value }),
      }), meta)
    },
  })
}
