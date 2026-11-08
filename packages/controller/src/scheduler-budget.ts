/** One scheduler preflight snapshot derived from the durable request book and execution rows. */
import { EMPTY_BUDGET_CONSUMPTION, type BudgetConsumption, type ClockPort } from '@dsh-mywork/contracts'
import { systemClock } from '@dsh-mywork/core'
import { REVIEW_CLAIM_TABLE } from '@dsh-mywork/execution'
import type { SchedulerObservedReview, SchedulerObservedTask, SchedulerObservation } from '@dsh-mywork/scheduler'
import type { MyWorkStore } from '@dsh-mywork/storage'

import { ControllerRuntimeError } from './errors.ts'
import { readModelRequestBudgetProjection } from './model-request.ts'
import { REJECT_OPERATION_PREFIX } from './reject-continuation.ts'

/** Collections enriched together after task and review readiness have been observed. */
export type SchedulerBudgetObservation = Pick<SchedulerObservation, 'workers' | 'reviews' | 'workspaces'>

/** Batch budget projection; a missing or unreadable store must refuse the observation. */
export interface SchedulerBudgetSource {
  project(observation: SchedulerBudgetObservation): SchedulerBudgetObservation
}

/** Compose the ledger projection lazily, because only the leader owns controller.sqlite. */
export function createSchedulerBudgetSource(deps: {
  readonly store: () => MyWorkStore | undefined
  readonly clock?: ClockPort
}): SchedulerBudgetSource {
  const clock = deps.clock ?? systemClock
  return Object.freeze({
    project(observation: SchedulerBudgetObservation): SchedulerBudgetObservation {
      const store = deps.store()
      if (store === undefined) {
        throw new ControllerRuntimeError('state-unavailable', 'dsh-mywork: scheduler budget store is not composed')
      }
      const targets = [...observation.workers.map(candidate => ({ workspaceId: candidate.task.workspaceId, taskId: candidate.task.id })),
        ...observation.reviews.map(candidate => ({ workspaceId: candidate.workspaceId, taskId: candidate.taskId }))]
      const workspaceIds = observation.workspaces.map(workspace => workspace.workspaceId)
      try {
        // read() gives each statement its own snapshot; these tables must agree with the request book.
        return store.transaction(tx => {
          const charges = readModelRequestBudgetProjection(tx, targets, clock.now(), workspaceIds)
          const counters = new Map<string, { attempts: number; reviewLoops: number; successorAgentId?: string }>()
          for (const row of tx.all(
            `SELECT workspace_id, task_id, COUNT(*) AS attempts,
              MAX(CASE WHEN settled_at IS NULL AND substr(operation_id, 1, ?) = ? THEN agent_id END) AS successor_agent_id
             FROM attempt GROUP BY workspace_id, task_id`, REJECT_OPERATION_PREFIX.length, REJECT_OPERATION_PREFIX,
          )) {
            counters.set(key(String(row['workspace_id']), String(row['task_id'])), {
              attempts: Number(row['attempts']), reviewLoops: 0,
              ...(row['successor_agent_id'] === null ? {} : { successorAgentId: String(row['successor_agent_id']) }),
            })
          }
          for (const row of tx.all(
            `SELECT workspace_id, task_id, COUNT(*) AS reviews FROM ${REVIEW_CLAIM_TABLE}
             WHERE reviewer_id IS NOT NULL GROUP BY workspace_id, task_id`,
          )) {
            const taskKey = key(String(row['workspace_id']), String(row['task_id']))
            const count = counters.get(taskKey) ?? { attempts: 0, reviewLoops: 0 }
            counters.set(taskKey, { ...count, reviewLoops: Number(row['reviews']) })
          }
          function budgetFor(workspaceId: string, taskId: string, reusedAgentId?: string): BudgetConsumption {
            const taskKey = key(workspaceId, taskId)
            const charge = charges.tasks.get(taskKey)
            if (charge === undefined) throw new Error(`request budget projection omitted task ${taskKey}`)
            const count = counters.get(taskKey)
            // The gate charges one attempt; a durable reject successor already paid for that claim.
            const reused = reusedAgentId !== undefined && count?.successorAgentId === reusedAgentId ? 1 : 0
            return Object.freeze({ ...charge, attempts: (count?.attempts ?? 0) - reused,
              reviewLoops: count?.reviewLoops ?? 0, plannerCalls: 0, steps: 0 })
          }
          const charge = Object.freeze({ tokens: EMPTY_BUDGET_CONSUMPTION.tokens, cost: EMPTY_BUDGET_CONSUMPTION.cost })
          return Object.freeze({
            workers: Object.freeze(observation.workers.map((candidate: SchedulerObservedTask) => Object.freeze({
              ...candidate, budget: Object.freeze({ consumption: budgetFor(candidate.task.workspaceId, candidate.task.id, candidate.agentId), charge }),
            }))),
            reviews: Object.freeze(observation.reviews.map((candidate: SchedulerObservedReview) => Object.freeze({
              ...candidate, budget: Object.freeze({ consumption: budgetFor(candidate.workspaceId, candidate.taskId), charge }),
            }))),
            workspaces: Object.freeze(observation.workspaces.map(workspace => {
              const consumption = charges.workspaceDays.get(workspace.workspaceId)
              if (consumption === undefined) throw new Error(`request budget projection omitted workspace ${workspace.workspaceId}`)
              return Object.freeze({ ...workspace, ledgers: Object.freeze([
                ...workspace.ledgers.filter(ledger => ledger.scope !== 'workspace-day' && ledger.scope !== 'task'),
                Object.freeze({ scope: 'workspace-day' as const, consumption }),
              ]) })
            })),
          })
        })
      } catch (cause) {
        throw new ControllerRuntimeError('state-unavailable', 'dsh-mywork: scheduler budget projection could not be read', { cause })
      }
    },
  })
}

/** Tuple encoding avoids collisions when either identifier contains a colon. */
function key(workspaceId: string, taskId: string): string {
  return JSON.stringify([workspaceId, taskId])
}
