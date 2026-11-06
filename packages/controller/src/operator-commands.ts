/**
 * The operator command surface: `task.stop-and-cancel` (plan 24 §T08, B-37; D-46).
 *
 * One application surface, separate from `attention-commands` on purpose: the two
 * commands share no dependency shape (the attention resolution reads the board's
 * facts; the stop owns a durable intent and an owner stop), so one object holding
 * both would be the only *structural* overlap in the controller.
 *
 * The surface is thin by design: shape validation, the lease/epoch gate, the
 * in-process single-flight net and the replay branch all live in the engine
 * (`./task-stop.ts`); this module composes it once and answers the two questions a
 * board or an adapter asks — "run the command" and "does this deployment accept
 * it".
 * @module
 */

import type {
  ControllerEpoch,
  DecisionActor,
  OperationMeta,
  Result,
  TaskStopAndCancelRequest,
  TaskStopAndCancelResult,
} from '@dsh-mywork/contracts'

import { fail, MyWorkError } from '@dsh-mywork/core'
import { taskStopRequestDigest } from '@dsh-mywork/execution'

import {
  createTaskStopEngine,
  TASK_STOP_CORRELATION_ID,
  type TaskStopDeps,
  type TaskStopEngine,
  type TaskStopReconcilePass,
} from './task-stop.ts'

/** Whether this deployment can accept the operator command right now. */
export interface OperatorAvailability {
  /** True when every seam the command needs is composed and the lease is held. */
  readonly available: boolean
  /** Why it is not available; absent when it is. */
  readonly reason?: string
  /** Controller epoch the command would act under, when one is held. */
  readonly controllerEpoch?: ControllerEpoch
}

/** What the surface needs: the engine's seams, unchanged. */
export type OperatorCommandDeps = TaskStopDeps

/** The operator surface a deployment publishes. */
export interface OperatorCommands {
  /**
   * Stop one task's work and cancel the task.
   * @param input - the request and the actor the server established.
   * @param meta - operation identity carried by the result.
   */
  stopAndCancel(
    input: { readonly request: TaskStopAndCancelRequest; readonly actor: DecisionActor },
    meta: OperationMeta,
  ): Promise<Result<TaskStopAndCancelResult>>
  /** Whether this deployment accepts the command, and under which epoch. */
  available(): OperatorAvailability
  /**
   * Finish the stop intents a crash or a timeout left open.
   *
   * The recovery pass is the same code the command runs, driven from the durable
   * phases, so a safety tick and a retried request cannot disagree about where a
   * stop stands.
   * @param meta - operation identity of the pass.
   */
  reconcile(meta: OperationMeta): Promise<TaskStopReconcilePass>
}

/**
 * Build the operator surface over one set of seams.
 * @param deps - store, graph, saga, stop intents, owner stop port, and the effects.
 */
export function createOperatorCommands(deps: OperatorCommandDeps): OperatorCommands {
  const engine: TaskStopEngine = createTaskStopEngine(deps)
  /**
   * Stops this process is running right now, with the request digest they are for.
   *
   * A second request for the same operation identity **and the same body** joins
   * the first instead of racing it: the durable intent is what makes the command
   * idempotent across processes, and this map is what makes two concurrent clicks
   * in one process return one answer. Both are needed — the durable row cannot
   * tell a retry from a duplicate *while the first call is still running*. A
   * different body under the same identity is not a join: it is refused, exactly
   * as the durable row refuses it after the first call lands.
   */
  const inFlight = new Map<string, { readonly digest: string; readonly promise: Promise<Result<TaskStopAndCancelResult>> }>()

  /** The first seam whose absence makes the command unavailable. */
  function missingSeam(): { readonly reason: string } | undefined {
    if (deps.currentEpoch() === undefined) return { reason: 'lease-lost' }
    if (deps.store() === undefined) return { reason: 'store-closed' }
    if (deps.graph() === undefined) return { reason: 'graph-unavailable' }
    if (deps.saga() === undefined) return { reason: 'saga-unavailable' }
    if (deps.stops() === undefined) return { reason: 'stops-unavailable' }
    if (deps.runs() === undefined) return { reason: 'attempt-run-unavailable' }
    return undefined
  }

  return Object.freeze({
    async stopAndCancel(
      input: { readonly request: TaskStopAndCancelRequest; readonly actor: DecisionActor },
      meta: OperationMeta,
    ): Promise<Result<TaskStopAndCancelResult>> {
      const request = input?.request
      const operationId = typeof request?.operationId === 'string' ? request.operationId : undefined
      // A malformed request is the engine's refusal (and carries no identity to
      // join on), so only a usable identity takes the single-flight path.
      if (operationId === undefined || operationId === '' || typeof meta?.operationId !== 'string' || meta.operationId !== operationId) {
        return engine.stopAndCancel(request, input?.actor, meta ?? Object.freeze({ operationId: operationId ?? '', correlationId: TASK_STOP_CORRELATION_ID }))
      }
      let digest: string | undefined
      try {
        digest = taskStopRequestDigest(request)
      } catch {
        digest = undefined
      }
      const joined = inFlight.get(operationId)
      if (joined !== undefined) {
        // Same operation id, same body: one owner stop, one answer. Same id with
        // another body is a different request — joining it would report somebody
        // else's stop as this caller's, so it is refused exactly as a retry of a
        // used id is.
        if (digest === undefined || joined.digest === digest) return joined.promise
        return fail(
          new MyWorkError('OPERATION_ID_REUSED', `dsh-mywork: the operation id "${operationId}" is running a different stop`, {
            details: { operationId, reason: 'operation-id-reused' },
          }),
          meta,
        )
      }
      const running = engine.stopAndCancel(request, input.actor, meta).finally(() => {
        inFlight.delete(operationId)
      })
      // The map holds the same promise every joined caller awaits, so all of them
      // observe one result, one owner stop and one transition.
      inFlight.set(operationId, Object.freeze({ digest: digest ?? '', promise: running }))
      return running
    },

    available(): OperatorAvailability {
      const missing = missingSeam()
      const epoch = deps.currentEpoch()
      if (missing !== undefined) {
        return Object.freeze({
          available: false,
          reason: missing.reason,
          ...(epoch === undefined ? {} : { controllerEpoch: epoch }),
        })
      }
      return Object.freeze({
        available: true,
        ...(epoch === undefined ? {} : { controllerEpoch: epoch }),
      })
    },

    reconcile(meta: OperationMeta): Promise<TaskStopReconcilePass> {
      return engine.reconcile(meta)
    },
  })
}
