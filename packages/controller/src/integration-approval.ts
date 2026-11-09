/**
 * The production carrier of the integration's human approval (`T05-D2a`).
 *
 * `IntegrationApprovalPort` (`packages/execution/src/integrator.ts`) is where the
 * integrator files and reads the human gate that stands **before** any Git
 * effect. This module implements it over the durable `HumanDecision` entity of
 * T07-C (`D14`, `MW-030`, ADR-034): the request is a row in MyWork's database,
 * not an HTTP call and not a blocking prompt, so an integration can wait for a
 * person across restarts without holding a session open (`Q-19`, §28).
 *
 * Four rules make the port a gate rather than a formality:
 *
 * - **The decision is one per operation.** Its id is deterministic —
 *   `gate-<32 hex>` of the operation id — so a retried `integrate` asks the same
 *   question instead of filing a second one. The request first *reads* that id:
 *   a decision already filed for the operation is returned, never re-opened,
 *   which is what makes a crash between "asked" and "recorded the marker"
 *   cheap rather than a duplicate.
 * - **The category is the existing catalogue.** The gate is `'release'`: landing
 *   an approved change into the shared target branch is the point where the
 *   deployment releases the work, and ADR-034 freezes the §28 vocabulary — no
 *   sixth value is invented here.
 * - **The answer is consumed against the artifact it was asked about.** `read`
 *   verifies the decision's workspace, task, attempt and gate and binds it to the
 *   operation's `approvedHeadSha` and (when the deployment declares one) the
 *   current configuration revision. A decision bound to another head or another
 *   configuration is `STALE_APPROVAL`, not an approval.
 * - **A missing store or a missing decision is `ADAPTER_UNAVAILABLE`.** The gate
 *   fails closed: an integration that cannot read its approval cannot run.
 *
 * The deadline is a declared policy constant, {@link
 * DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS}, anchored to the moment the request
 * is filed. Wiring it to a per-workspace declaration is a deliberate later step.
 * @module
 */

import { createHash } from 'node:crypto'

import type {
  ClockPort,
  ControllerEpoch,
  GitCallOptions,
  HumanDecision,
  HumanDecisionRequest,
  MyWorkErrorCode,
  OperationMeta,
  Result,
  Revision,
  WorkspaceId,
} from '@dsh-mywork/contracts'
import { MyWorkError, fail, ok } from '@dsh-mywork/core'
import {
  staleApprovalCode,
  type IntegrationApproval,
  type IntegrationApprovalPort,
  type IntegrationApprovalState,
  type IntegrationOperationRecord,
} from '@dsh-mywork/execution'
import type { MyWorkStore } from '@dsh-mywork/storage'

import { createHumanDecisionStore } from './human-decision-store.ts'

/**
 * Lifetime of one integration approval request: 24 hours.
 *
 * A declared policy constant, not a workspace declaration yet: the value is
 * exported so a composed acceptance test can advance a fake clock past it, and so
 * a later T05-A-style policy can replace the constant without changing this
 * module's shape.
 */
export const DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS = 24 * 60 * 60 * 1000

/** §28 category of the integration gate: the release of approved work. */
export const INTEGRATION_APPROVAL_GATE = 'release' as const

/** The answers a person may give to the integration gate. */
export const INTEGRATION_APPROVAL_CHOICES: readonly string[] = Object.freeze(['approve', 'reject'])

/** Answers that must carry a reason; a rejection is an explanation, not a shrug. */
export const INTEGRATION_APPROVAL_REASON_REQUIRED: readonly string[] = Object.freeze(['reject'])

/** Prefix of every deterministic approval decision id. */
export const INTEGRATION_APPROVAL_DECISION_PREFIX = 'gate-'

/** Characters of the operation-id digest kept in the decision id (64-char budget, R-84). */
const DECISION_FINGERPRINT_CHARS = 32

/** Salt that keeps the approval decision id apart from the conflict one. */
const APPROVAL_DECISION_SALT = 'integration-approval'

/**
 * The durable decision id of one integration operation's approval.
 *
 * Derived from the operation id alone — which is itself derived from the review
 * identity by the integration continuation — so every retry of the same
 * integration asks the same durable question.
 * @param operationId - the integration operation's own idempotency key.
 * @returns `gate-<32 hex>`.
 */
export function integrationApprovalDecisionId(operationId: string): string {
  const digest = createHash('sha256').update(`${APPROVAL_DECISION_SALT}:${operationId}`).digest('hex')
  return `${INTEGRATION_APPROVAL_DECISION_PREFIX}${digest.slice(0, DECISION_FINGERPRINT_CHARS)}`
}

/**
 * The subset of the T07-C decision store these carriers write and read through.
 *
 * Structural, so the deployment may hand either `createHumanDecisionStore(...)`
 * or any object with the same two methods. `requestDecision` is the write half;
 * `getDecision` is the read the T07-C **commands** surface does not expose (it
 * only lists pending decisions), and this port cannot consume an answer without
 * it.
 */
export interface IntegrationDecisionStore {
  /**
   * Open a decision; the same request under the same operation id answers the
   * record it opened.
   * @param request - what to ask.
   * @param meta - operation identity of the request.
   */
  requestDecision(request: HumanDecisionRequest, meta: OperationMeta): Result<HumanDecision>
  /** One decision, or `undefined` when there is none or its row is unreadable. */
  getDecision(decisionId: string): HumanDecision | undefined
}

/** Everything the approval carrier reads and writes through. */
export interface IntegrationApprovalDeps {
  /**
   * The open controller store, resolved per call.
   *
   * A resolver rather than an instance: the store exists only while this
   * controller leads, and the approval port outlives one leadership. `undefined`
   * is `ADAPTER_UNAVAILABLE`, never "no decision yet".
   */
  readonly store: () => MyWorkStore | undefined
  /** Time source of the request (the deadline is anchored to it) and of the store's writes. */
  readonly clock: Pick<ClockPort, 'now'>
  /**
   * Epoch of the controller holding the lease now; `undefined` when none does.
   *
   * Read by {@link IntegrationApprovalPort.request} **before it writes**: when
   * this getter is provided and answers `undefined`, the request is refused
   * `LEASE_LOST` and nothing is filed — a superseded controller must not stamp a
   * decision the new leader will not honour. When the getter is absent (unit
   * tests, a legacy composition) there is no lease to compare against and the
   * check is skipped. `.read` never needs the lease, and the answer path belongs
   * to T07-C's commands. The getter is also passed to the store this module
   * builds, whose answer methods need it.
   */
  readonly currentEpoch?: () => ControllerEpoch | undefined
  /**
   * The decision store to write through; when absent the carrier builds one over
   * {@link IntegrationApprovalDeps.store}, `clock` and `currentEpoch`.
   */
  readonly decisions?: IntegrationDecisionStore
  /**
   * Current configuration revision of a workspace, when the deployment declares
   * one. Absent means the gate is not bound to configuration; a getter that
   * returns a number binds the request and makes a later revision
   * `STALE_APPROVAL`.
   */
  readonly configRevision?: (workspaceId: WorkspaceId) => Revision | undefined
  /**
   * Lifetime of the request in milliseconds; {@link
   * DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS} when absent.
   */
  readonly deadlineMs?: number
}

/** The question a person answers, phrased for the operation it gates. */
function questionOf(operation: IntegrationOperationRecord): string {
  return `Ship attempt "${operation.attemptId}" of task "${operation.taskId}" into the target branch? `
    + `the reviewed head is ${operation.approvedHeadSha}.`
}

/** A refusal of this carrier's own, in the §42 vocabulary. */
function refusal<T>(
  code: MyWorkErrorCode,
  message: string,
  details: Readonly<Record<string, unknown>>,
  meta: OperationMeta,
): Result<T> {
  return fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details: Object.freeze(details) }), meta)
}

/** One line describing a thrown value, for a refusal's message. */
function messageOf(error: unknown): string {
  return String((error as { readonly message?: unknown } | undefined)?.message ?? error)
}

/**
 * The identity checks a decision must pass to be *this operation's* approval.
 *
 * `headSha` and `configRevision` are deliberately **not** here: they are the
 * artifact checks of {@link read}, and a request must be allowed to return an
 * already-filed decision so that `read` can report the drift honestly instead of
 * the request failing with a different code.
 * @param decision - the stored record.
 * @param operation - the operation it claims to approve.
 * @param meta - operation identity carried by a refusal.
 * @returns a refusal naming the first mismatch, or `undefined`.
 */
function ownershipRefusal(
  decision: HumanDecision,
  operation: IntegrationOperationRecord,
  meta: OperationMeta,
): Result<never> | undefined {
  const workspaceId = operation.workspaceId as WorkspaceId
  if (decision.workspaceId !== workspaceId) {
    return refusal('CONTRACT_MISMATCH', `decision "${decision.decisionId}" belongs to workspace "${String(decision.workspaceId)}", not "${String(workspaceId)}"`, {
      decisionId: decision.decisionId,
      reason: 'foreign-workspace',
    }, meta)
  }
  if (decision.gate !== INTEGRATION_APPROVAL_GATE) {
    return refusal('CONTRACT_MISMATCH', `decision "${decision.decisionId}" is a "${decision.gate}" gate, not the integration gate`, {
      decisionId: decision.decisionId,
      gate: decision.gate,
      reason: 'foreign-gate',
    }, meta)
  }
  if (decision.bindings.taskId !== operation.taskId) {
    return refusal('CONTRACT_MISMATCH', `decision "${decision.decisionId}" is about task "${decision.bindings.taskId}", not "${operation.taskId}"`, {
      decisionId: decision.decisionId,
      reason: 'foreign-task',
    }, meta)
  }
  if (decision.bindings.attemptId !== operation.attemptId) {
    return refusal('CONTRACT_MISMATCH', `decision "${decision.decisionId}" is about attempt "${String(decision.bindings.attemptId)}", not "${operation.attemptId}"`, {
      decisionId: decision.decisionId,
      reason: 'foreign-attempt',
    }, meta)
  }
  return undefined
}

/**
 * Map a stored decision on the operation's artifact to the port's vocabulary.
 *
 * A `pending` decision whose deadline has passed reports `expired` even when the
 * expiry sweep has not revised the row yet: the answer is refused by the store
 * from that instant on, and a gate whose state depended on the sweep's position
 * in a tick would be a race. The sweep then writes the record's expiry.
 * @param decision - the stored record, already checked against the operation.
 * @param now - current clock reading.
 * @param meta - operation identity carried by a refusal.
 */
function stateOf(
  decision: HumanDecision,
  now: number,
  meta: OperationMeta,
): Result<IntegrationApprovalState> {
  switch (decision.state) {
    case 'pending':
      return ok(now >= decision.deadlineAt ? 'expired' : 'pending', meta)
    case 'expired':
      return ok('expired', meta)
    case 'cancelled':
      return ok('cancelled', meta)
    case 'answered': {
      const choice = decision.answer?.choice
      if (choice === 'approve') return ok('approved', meta)
      if (choice === 'reject') return ok('rejected', meta)
      return refusal('CONTRACT_MISMATCH', `decision "${decision.decisionId}" was answered with "${String(choice)}", which the integration gate does not offer`, {
        decisionId: decision.decisionId,
        choice: choice ?? null,
        reason: 'unknown-choice',
      }, meta)
    }
    default:
      return refusal('ADAPTER_UNAVAILABLE', `decision "${decision.decisionId}" is stored in a shape this build cannot read`, {
        decisionId: decision.decisionId,
        reason: 'decision-unreadable',
      }, meta)
  }
}

/**
 * Create the carrier of the integration's human approval.
 * @param deps - the store, the clock, and the optional deployment bindings.
 * @returns the approval port the integrator files and reads through.
 * @throws {TypeError} when a dependency is missing or not the shape it declares;
 *   a composition mistake must fail where it is wired, not as an integration.
 */
export function createIntegrationApproval(deps: IntegrationApprovalDeps): IntegrationApprovalPort {
  if (typeof deps?.store !== 'function') {
    throw new TypeError('dsh-mywork: an integration approval needs a store resolver')
  }
  if (deps.clock === null || typeof deps.clock !== 'object' || typeof deps.clock.now !== 'function') {
    throw new TypeError('dsh-mywork: an integration approval needs a clock with now()')
  }
  if (deps.decisions !== undefined && (
    deps.decisions === null
    || typeof deps.decisions.requestDecision !== 'function'
    || typeof deps.decisions.getDecision !== 'function'
  )) {
    throw new TypeError('dsh-mywork: an integration approval decision store needs requestDecision() and getDecision()')
  }
  if (deps.configRevision !== undefined && typeof deps.configRevision !== 'function') {
    throw new TypeError('dsh-mywork: an integration approval configRevision must be a function when given')
  }
  const deadlineMs = deps.deadlineMs ?? DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) {
    throw new TypeError(
      `dsh-mywork: the integration approval deadline must be a positive integer, received ${String(deps.deadlineMs)}`,
    )
  }
  const clock = deps.clock
  const configRevision = deps.configRevision
  const epochOf = deps.currentEpoch

  /** Resolve the open store, answering the deployment's own refusal when it is not open. */
  function openStore(meta: OperationMeta): Result<MyWorkStore> {
    const store = deps.store()
    return store === undefined
      ? refusal('ADAPTER_UNAVAILABLE', 'the controller store is not open, so the integration approval cannot be read', {
          reason: 'store-unavailable',
        }, meta)
      : ok(store, meta)
  }

  /**
   * Fail closed when the deployment states its lease and this controller is not
   * the writer.
   *
   * A request is a durable write, and only the controller holding the lease may
   * make it: T07-C's own commands refuse `LEASE_LOST` before touching the store,
   * and the approval port has to answer with the same code so a superseded
   * controller cannot stamp a decision the new leader will not honour. A
   * deployment that states no epoch (unit tests, a legacy composition) is not
   * gated: there is nothing to compare against.
   */
  function leaseRefusal(meta: OperationMeta): Result<never> | undefined {
    if (epochOf === undefined) return undefined
    let epoch: ControllerEpoch | undefined
    try {
      epoch = epochOf()
    } catch (error) {
      return refusal('LEASE_LOST', `the controller lease could not be read: ${messageOf(error)}`, {
        reason: 'lease-lost',
      }, meta)
    }
    if (epoch === undefined) {
      return refusal('LEASE_LOST', 'no controller holds the lease, so no integration approval is filed', {
        reason: 'lease-lost',
      }, meta)
    }
    return undefined
  }

  /** The decision store to use: the injected one, or one built over the open store. */
  function decisionsOf(store: MyWorkStore): IntegrationDecisionStore {
    return deps.decisions ?? createHumanDecisionStore({
      store,
      clock,
      currentEpoch: deps.currentEpoch ?? (() => undefined),
    })
  }

  /** Read the deterministic decision without throwing out of the port. */
  function readDecision(
    store: IntegrationDecisionStore,
    decisionId: string,
    meta: OperationMeta,
  ): Result<HumanDecision | undefined> {
    try {
      return ok(store.getDecision(decisionId), meta)
    } catch (error) {
      return refusal('ADAPTER_UNAVAILABLE', `the integration approval "${decisionId}" could not be read: ${messageOf(error)}`, {
        decisionId,
        reason: 'decision-unreadable',
      }, meta)
    }
  }

  return Object.freeze({
    async request(
      operation: IntegrationOperationRecord,
      meta: OperationMeta,
      _options?: GitCallOptions,
    ): Promise<Result<string>> {
      const opened = openStore(meta)
      if (!opened.ok) return opened
      // Full T09 (plan 28 §D1): the release approval is the Git path's human gate. A
      // non-Git operation records no Git head to bind a release decision to; the
      // integrator never asks for one on that path (the human gate there is the work
      // acceptance), and a caller that does is refused here instead of filing a
      // decision whose `headSha` binding would have to be `null`.
      if (operation.approvedHeadSha === null) {
        return refusal('TASK_CONFLICT', `integration "${operation.operationId}" records no Git head, so it has no release approval to file`, {
          operationId: operation.operationId,
          reason: 'non-git-release-gate',
        }, meta)
      }
      // The request is a durable write: only the lease holder may file it.
      const lease = leaseRefusal(meta)
      if (lease !== undefined) return lease
      const decisions = decisionsOf(opened.value)
      const decisionId = integrationApprovalDecisionId(operation.operationId)

      // Idempotent per operation. A decision already filed — by this retry, by
      // the crash that lost its marker, or by the winner of a race — is the
      // question this operation asked; asking again would either duplicate it or
      // surface the store's replay machinery as an error.
      const existing = readDecision(decisions, decisionId, meta)
      if (!existing.ok) return existing
      if (existing.value !== undefined) {
        const owned = ownershipRefusal(existing.value, operation, meta)
        return owned !== undefined ? owned : ok(decisionId, meta)
      }

      const workspaceId = operation.workspaceId as WorkspaceId
      let boundRevision: Revision | undefined
      try {
        boundRevision = configRevision?.(workspaceId)
      } catch (error) {
        return refusal('ADAPTER_UNAVAILABLE', `the configuration revision of workspace "${String(workspaceId)}" could not be read: ${messageOf(error)}`, {
          workspaceId,
          reason: 'config-revision-unavailable',
        }, meta)
      }

      const request: HumanDecisionRequest = Object.freeze({
        decisionId,
        workspaceId,
        gate: INTEGRATION_APPROVAL_GATE,
        question: questionOf(operation),
        choices: INTEGRATION_APPROVAL_CHOICES,
        reasonRequired: INTEGRATION_APPROVAL_REASON_REQUIRED,
        deadlineAt: clock.now() + deadlineMs,
        bindings: Object.freeze({
          taskId: operation.taskId as HumanDecision['bindings']['taskId'],
          attemptId: operation.attemptId,
          headSha: operation.approvedHeadSha,
          ...(boundRevision === undefined ? {} : { configRevision: boundRevision }),
        }),
      })

      let filed: Result<HumanDecision>
      try {
        filed = decisions.requestDecision(request, meta)
      } catch (error) {
        return refusal('ADAPTER_UNAVAILABLE', `the integration approval "${decisionId}" could not be filed: ${messageOf(error)}`, {
          decisionId,
          reason: 'decision-unwritable',
        }, meta)
      }
      if (!filed.ok) {
        // A racing writer may have opened the same deterministic decision between
        // the read above and this write; the record it wrote is this operation's
        // answer to the question, not an error of the caller.
        if (filed.error.code === 'TASK_CONFLICT' || filed.error.code === 'OPERATION_ID_REUSED') {
          const raced = readDecision(decisions, decisionId, meta)
          if (!raced.ok) return raced
          if (raced.value !== undefined) {
            const owned = ownershipRefusal(raced.value, operation, meta)
            return owned !== undefined ? owned : ok(decisionId, meta)
          }
        }
        return filed
      }
      const owned = ownershipRefusal(filed.value, operation, meta)
      return owned !== undefined ? owned : ok(filed.value.decisionId, meta)
    },

    async read(
      operation: IntegrationOperationRecord,
      meta: OperationMeta,
      _options?: GitCallOptions,
    ): Promise<Result<IntegrationApproval>> {
      const opened = openStore(meta)
      if (!opened.ok) return opened
      // Full T09 (plan 28 §D1): a non-Git operation has no release approval, and
      // reading one returns the same typed refusal the request path answers with.
      if (operation.approvedHeadSha === null) {
        return refusal('TASK_CONFLICT', `integration "${operation.operationId}" records no Git head, so it has no release approval to read`, {
          operationId: operation.operationId,
          reason: 'non-git-release-gate',
        }, meta)
      }
      const decisions = decisionsOf(opened.value)
      const decisionId = operation.decisionMarker === null || operation.decisionMarker === ''
        ? integrationApprovalDecisionId(operation.operationId)
        : operation.decisionMarker

      const found = readDecision(decisions, decisionId, meta)
      if (!found.ok) return found
      if (found.value === undefined) {
        return refusal('ADAPTER_UNAVAILABLE', `the human approval "${decisionId}" of integration "${operation.operationId}" is not stored`, {
          operationId: operation.operationId,
          decisionId,
          reason: 'decision-missing',
        }, meta)
      }
      const decision = found.value

      const owned = ownershipRefusal(decision, operation, meta)
      if (owned !== undefined) return owned

      // The answer is consumed against the artifact it was asked about: a
      // decision bound to another head cannot approve this landing.
      if (decision.bindings.headSha !== operation.approvedHeadSha) {
        return refusal(staleApprovalCode(), `decision "${decisionId}" approves head "${String(decision.bindings.headSha)}", while integration "${operation.operationId}" is bound to "${operation.approvedHeadSha}"`, {
          operationId: operation.operationId,
          decisionId,
          reason: 'head-mismatch',
          boundHeadSha: decision.bindings.headSha ?? null,
          approvedHeadSha: operation.approvedHeadSha,
        }, meta)
      }

      // A configuration the deployment changed after the question was asked is a
      // new deployment, and the answer belongs to the old one.
      const bound = decision.bindings.configRevision
      if (bound !== undefined) {
        if (configRevision === undefined) {
          return refusal(staleApprovalCode(), `decision "${decisionId}" is bound to configuration revision ${String(bound)}, which this deployment cannot read`, {
            operationId: operation.operationId,
            decisionId,
            reason: 'config-revision-unreadable',
            boundConfigRevision: bound,
          }, meta)
        }
        let current: Revision | undefined
        try {
          current = configRevision(operation.workspaceId as WorkspaceId)
        } catch (error) {
          return refusal('ADAPTER_UNAVAILABLE', `the configuration revision of workspace "${operation.workspaceId}" could not be read: ${messageOf(error)}`, {
            workspaceId: operation.workspaceId,
            reason: 'config-revision-unavailable',
          }, meta)
        }
        if (current !== bound) {
          return refusal(staleApprovalCode(), `decision "${decisionId}" was asked under configuration revision ${String(bound)}, while the workspace is at ${String(current)}`, {
            operationId: operation.operationId,
            decisionId,
            reason: 'config-revision-moved',
            boundConfigRevision: bound,
            currentConfigRevision: current ?? null,
          }, meta)
        }
      }

      const state = stateOf(decision, clock.now(), meta)
      if (!state.ok) return state
      return ok(Object.freeze({ decisionId: decision.decisionId, state: state.value }), meta)
    },
  })
}
