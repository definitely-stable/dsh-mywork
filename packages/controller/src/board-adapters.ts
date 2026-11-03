/**
 * The Null task-board adapter (B-17, §36, §39): the declaration a deployment
 * registers when it has no board to offer.
 *
 * It declares every board capability `false` and refuses every call with
 * `CAPABILITY_UNSUPPORTED`. It does not answer an empty snapshot: an empty board
 * claims "there is no work", and a deployment without a board knows nothing of
 * the sort — the panel shows `unavailable` instead (ADR017, B-16).
 * @module
 */

import { capabilityUnsupported, portContractVersion, type AdapterRegistration } from '@dsh-mywork/adapter-sdk'
import { TASK_BOARD_CAPABILITIES, type TaskBoardPort } from '@dsh-mywork/contracts'

/** Adapter id of the Null task board. */
export const NULL_TASK_BOARD_ADAPTER_ID = 'null-task-board'

/** Every board capability, declared unsupported. */
export const NULL_TASK_BOARD_CAPABILITIES: Readonly<Record<string, boolean>> = Object.freeze(
  Object.fromEntries(TASK_BOARD_CAPABILITIES.map(capability => [capability, false])),
)

/** The port behind the Null adapter: each method refuses with the capability it lacks. */
function nullTaskBoard(): TaskBoardPort {
  const refuse = (capability: keyof TaskBoardPort): Promise<never> => Promise.reject(capabilityUnsupported(
    `dsh-mywork: this deployment has no task board; "${capability}" is not supported`,
    { adapterId: NULL_TASK_BOARD_ADAPTER_ID, missing: [capability] },
  ))
  return Object.freeze({
    snapshot: () => refuse('snapshot'),
    move: () => refuse('move'),
  })
}

/** The Null adapter's registration, for `myworkAdapters` or a conformance run. */
export function nullTaskBoardRegistration(): AdapterRegistration<TaskBoardPort, undefined> {
  return Object.freeze({
    kind: 'task-board' as const,
    id: NULL_TASK_BOARD_ADAPTER_ID,
    contractVersion: portContractVersion('task-board'),
    capabilities: NULL_TASK_BOARD_CAPABILITIES,
    create: nullTaskBoard,
  })
}
