/** Owner commands over the durable decision store; no database handle survives a call. */
import type {
  ClockPort, ControllerEpoch, DecisionActor, HumanDecision, HumanDecisionCommand,
  HumanDecisionRequest, OperationMeta, Result, TaskId, WorkspaceId,
} from '@dsh-mywork/contracts'
import { MyWorkError, fail, ok, type HumanDecisionWithdrawal } from '@dsh-mywork/core'
import type { MyWorkStore } from '@dsh-mywork/storage'

import { createHumanDecisionStore, type HumanDecisionStore } from './human-decision-store.ts'

export interface HumanDecisionInbox {
  readonly decisions: readonly HumanDecision[]
  /** Absent when the lease no longer belongs to this controller. */
  readonly controllerEpoch?: ControllerEpoch
}

export interface HumanDecisionCommands {
  pending(workspaceId: WorkspaceId, meta: OperationMeta, taskId?: TaskId): Result<HumanDecisionInbox>
  request(request: HumanDecisionRequest, meta: OperationMeta): Result<HumanDecision>
  answer(command: HumanDecisionCommand, actor: DecisionActor, meta: OperationMeta): Promise<Result<HumanDecision>>
  cancel(decisionId: string, withdrawal: HumanDecisionWithdrawal, meta: OperationMeta): Result<HumanDecision>
  expire(meta: OperationMeta): Result<readonly HumanDecision[]>
}

export interface HumanDecisionCommandsOptions {
  readonly store: () => MyWorkStore | undefined
  readonly currentEpoch: () => ControllerEpoch | undefined
  readonly clock: Pick<ClockPort, 'now'>
  /** Reads the bound work from trusted state, never from a path supplied by the answer. */
  readonly readHead: (decision: HumanDecision) => Promise<string | undefined>
}

export function createHumanDecisionCommands(options: HumanDecisionCommandsOptions): HumanDecisionCommands {
  const refusal = <T>(code: 'ADAPTER_UNAVAILABLE' | 'LEASE_LOST' | 'CONTRACT_MISMATCH', message: string, meta: OperationMeta): Result<T> =>
    fail(new MyWorkError(code, `dsh-mywork: ${message}`), meta)
  const identifier = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= 128

  function resolve(meta: OperationMeta, write: boolean): Result<MyWorkStore> {
    const store = options.store()
    if (store === undefined) return refusal('ADAPTER_UNAVAILABLE', 'the decision store is not open', meta)
    if (write && options.currentEpoch() === undefined) return refusal('LEASE_LOST', 'no decision is written without the controller lease', meta)
    return ok(store, meta)
  }

  function decisions(store: MyWorkStore): HumanDecisionStore {
    return createHumanDecisionStore({ store, clock: options.clock, currentEpoch: options.currentEpoch })
  }

  return Object.freeze({
    pending(workspaceId: WorkspaceId, meta: OperationMeta, taskId?: TaskId): Result<HumanDecisionInbox> {
      if (!identifier(workspaceId) || (taskId !== undefined && !identifier(taskId))) {
        return refusal('CONTRACT_MISMATCH', 'the decision inbox needs a workspace and, when given, a task id', meta)
      }
      const opened = resolve(meta, false)
      if (!opened.ok) return opened
      const epoch = options.currentEpoch()
      return ok(Object.freeze({
        decisions: decisions(opened.value).pendingDecisions({ workspaceId, ...(taskId === undefined ? {} : { taskId }) }),
        ...(epoch === undefined ? {} : { controllerEpoch: epoch }),
      }), meta)
    },
    request(request: HumanDecisionRequest, meta: OperationMeta): Result<HumanDecision> {
      const opened = resolve(meta, true)
      return opened.ok ? decisions(opened.value).requestDecision(request, meta) : opened
    },
    async answer(command: HumanDecisionCommand, actor: DecisionActor, meta: OperationMeta): Promise<Result<HumanDecision>> {
      if (!identifier(command?.decisionId) || !identifier(command?.workspaceId)) {
        return refusal('CONTRACT_MISMATCH', 'an answer needs string decision and workspace ids of at most 128 characters', meta)
      }
      const opened = resolve(meta, true)
      if (!opened.ok) return opened
      const decision = decisions(opened.value).getDecision(command?.decisionId)
      let currentHeadSha: string | undefined
      if (decision?.state === 'pending' && decision.workspaceId === command.workspaceId && decision.bindings.headSha !== undefined) {
        try {
          currentHeadSha = await options.readHead(decision)
        } catch {
          // The store refuses an unreadable bound head, but still answers an already committed replay.
        }
      }
      if (options.store() !== opened.value) return refusal('LEASE_LOST', 'the decision store changed while reading the head', meta)
      if (options.currentEpoch() === undefined) return refusal('LEASE_LOST', 'the controller lease was lost while reading the head', meta)
      return decisions(opened.value).decideDecision(command, actor, meta, { ...(currentHeadSha === undefined ? {} : { currentHeadSha }) })
    },
    cancel(decisionId: string, withdrawal: HumanDecisionWithdrawal, meta: OperationMeta): Result<HumanDecision> {
      const opened = resolve(meta, true)
      return opened.ok ? decisions(opened.value).cancelDecision(decisionId, withdrawal, meta) : opened
    },
    expire(meta: OperationMeta): Result<readonly HumanDecision[]> {
      const opened = resolve(meta, true)
      return opened.ok ? ok(decisions(opened.value).expireDueDecisions(meta.correlationId), meta) : opened
    },
  })
}
