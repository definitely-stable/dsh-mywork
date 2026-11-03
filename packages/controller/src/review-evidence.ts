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
 *   and that head — the hash `approveReview` re-reads before it lets an approval
 *   land, so the two speak about one change;
 * - the patch is stored as a `diff` artifact, and its bytes must hash to that same
 *   value: a checkout that moved between the two reads is refused, never recorded
 *   as evidence of a change nobody reviewed.
 * @module
 */

import { createHash } from 'node:crypto'

import type { Artifact, ArtifactKind, ArtifactRef, OperationMeta, Result } from '@dsh-mywork/contracts'
import { MyWorkError, fail, ok } from '@dsh-mywork/core'
import type { ArtifactStore } from '@dsh-mywork/evidence'
import type { ReviewEvidenceInput } from '@dsh-mywork/execution'
import type { HeadReader } from '@dsh-mywork/gate-runner'
import { runGit } from '@dsh-mywork/worktree-adapter'

import type { AttemptIsolation } from './app.ts'
import type { ReviewEvidencePort, ReviewEvidenceRequest } from './review-launch.ts'

/** Media type of a stored patch. */
export const REVIEW_DIFF_CONTENT_TYPE = 'text/x-diff'

/** What {@link createProductionReviewEvidence} needs. */
export interface ProductionReviewEvidenceDeps {
  /** The deployment's isolation: the attempt's registration and the git port. */
  readonly isolation: AttemptIsolation
  /** Reader of a checkout's head, the one the gates and the worker's pin use. */
  readonly readHead: HeadReader
  /** The artifact store, resolved per call: it exists only while this controller leads. */
  readonly artifacts: () => ArtifactStore | undefined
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
  const { isolation, readHead } = deps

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

  return Object.freeze({
    async assemble(request: ReviewEvidenceRequest): Promise<Result<ReviewEvidenceInput>> {
      const { attemptId, meta } = request
      const store = deps.artifacts()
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

      const registration = await isolation.worktrees.resolve(attemptId, meta)
      if (!registration.ok) return fail(registration.error, meta)
      const { path, baseSha } = registration.value
      let headSha: string
      try {
        headSha = await readHead(path)
      } catch (error) {
        return refusal('ADAPTER_UNAVAILABLE', `the head of attempt "${attemptId}" could not be read: ${describe(error)}`, { attemptId, path }, meta)
      }
      const diffHash = await isolation.git.diffHash(path, baseSha, headSha, meta)
      if (!diffHash.ok) return fail(diffHash.error, meta)
      const patch = await runGit(DIFF_ARGS(baseSha, headSha), path)
      if (!patch.started || patch.code !== 0) {
        return refusal('ADAPTER_UNAVAILABLE', `the diff of attempt "${attemptId}" could not be read: ${patch.stderr.trim()}`, { attemptId, path, baseSha, headSha }, meta)
      }
      const bytes = Buffer.from(patch.stdout, 'utf8')
      if (createHash('sha256').update(bytes).digest('hex') !== diffHash.value) {
        return refusal('TASK_CONFLICT', `the checkout of attempt "${attemptId}" moved while its diff was read`, {
          attemptId,
          path,
          reason: 'worktree-moved',
        }, meta)
      }
      let diff: ArtifactRef
      try {
        diff = store.put({
          // Named by the change: the same diff assembled twice is one artifact.
          artifactId: `${attemptId}.diff.${diffHash.value.slice(0, 16)}`,
          kind: 'diff',
          workspaceId: request.workspaceId,
          correlationId: meta.correlationId,
          contentType: REVIEW_DIFF_CONTENT_TYPE,
          bytes,
          taskId: request.taskId,
          attemptId,
        }).ref
      } catch (error) {
        return refusal('ADAPTER_UNAVAILABLE', `the diff of attempt "${attemptId}" could not be stored: ${describe(error)}`, { attemptId, reason: 'store-unavailable' }, meta)
      }
      return ok(Object.freeze({
        reviewed: Object.freeze({ headSha, diffHash: diffHash.value }),
        diff,
        gates: Object.freeze([...(classified.value.get('gate-result') ?? [])]),
        workerReport: workerReport.value as ArtifactRef,
        contextSnapshot: contextSnapshot.value as ArtifactRef,
        ...(checkpoint.value === undefined ? {} : { checkpoint: checkpoint.value }),
      }), meta)
    },
  })
}
