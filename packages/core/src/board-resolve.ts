/**
 * The drop resolver (B-07): `DropIntent → board command`, or a typed refusal.
 *
 * The one function between a gesture and the domain. It reads a card's current
 * placement and the intent the UI built, and answers either the command the
 * drop means — a reorder inside the zone, or a rezone into one named state — or
 * why the drop is refused, with what the caller needs to repair it (the legal
 * targets, the candidate states). It writes nothing and computes no order key:
 * the neighbours are resolved against the live zone by the command service.
 *
 * The state machine is not restated here. Which states a drop may reach is
 * {@link rezoneTargetsOf}, the same source the snapshot's `moves` and the UI's
 * highlighting read, so the three cannot disagree.
 * @module
 */

import {
  REASON_REQUIRED_TARGETS,
  REZONE_REASON_MAX_LENGTH,
  TASK_STATES,
  ZONE_BY_STATE,
  type BoardPlacement,
  type BoardZone,
  type DropIntent,
  type OperationMeta,
  type Result,
  type Revision,
  type RezoneTarget,
  type TaskId,
  type TaskState,
} from '@dsh-mywork/contracts'
import { isTaskZone, legalDropTargets, projectTaskZone, rezoneTargetsOf } from './board.ts'
import { MyWorkError, fail, ok } from './errors.ts'

/** Where in the target zone the card lands; both absent means "at the end". */
export interface DropPosition {
  /** Card the moved card lands before. */
  readonly beforeTaskId?: TaskId
  /** Card the moved card lands after. */
  readonly afterTaskId?: TaskId
}

/** A drop that keeps the card's state and only moves it inside its zone. */
export interface ResolvedReorder extends DropPosition {
  /** The command. */
  readonly command: 'board.reorder'
  /** Card that moves. */
  readonly taskId: TaskId
  /** The zone it stays in. */
  readonly zone: BoardZone
  /** Its state, unchanged. */
  readonly state: TaskState
  /** Zone revision the drop was decided against. */
  readonly expectedColumnRevision: Revision
}

/** A drop that changes the card's state and places it in the target zone. */
export interface ResolvedRezone extends DropPosition {
  /** The command. */
  readonly command: 'board.rezone'
  /** Card that moves. */
  readonly taskId: TaskId
  /** State the card leaves. */
  readonly fromState: TaskState
  /** State the card reaches: one the board owns. */
  readonly toState: RezoneTarget
  /** Zone the card leaves. */
  readonly fromZone: BoardZone
  /** Zone the card lands in. */
  readonly zone: BoardZone
  /** Reason given for the move, trimmed; present when one was required or given. */
  readonly reason?: string
  /** Zone revision of the source zone the drop was decided against. */
  readonly expectedColumnRevision: Revision
}

/** What a drop resolves into. */
export type ResolvedDrop = ResolvedReorder | ResolvedRezone

/** Whether a value is one of the sixteen task states. */
function isTaskState(value: unknown): value is TaskState {
  return typeof value === 'string' && (TASK_STATES as readonly string[]).includes(value)
}

/**
 * Resolve a drop into a board command (B-07).
 *
 * The checks run in a fixed order, and the order is part of the contract:
 *
 * 1. the intent names this card (`CONTRACT_MISMATCH`);
 * 2. **the placement is coherent** — its zone is the one its own state renders
 *    in — before anything is compared against it (`CONTRACT_MISMATCH`, V1 A-13);
 * 3. the card is still where the person saw it, at the zone revision they saw
 *    (`STALE_COLUMN_REVISION`);
 * 4. the intent agrees with itself: a named `toState` renders in `toZone`, and
 *    the neighbours are other cards (`CONTRACT_MISMATCH`);
 * 5. same zone and same state is a **reorder**;
 * 6. otherwise the target state is one {@link rezoneTargetsOf} allows: `ready →
 *    in-progress` is `ADMISSION_REQUIRED`, any other illegal target is
 *    `TASK_CONFLICT` carrying `legalTargets`, and a zone with more than one
 *    candidate and no named state is `TARGET_STATE_REQUIRED` carrying them;
 * 7. a target in {@link REASON_REQUIRED_TARGETS} needs a reason
 *    (`REASON_REQUIRED`), no longer than {@link REZONE_REASON_MAX_LENGTH}.
 * @param placement - the card's current placement, from the live projection.
 * @param intent - the drop the UI built.
 * @param meta - operation identity.
 */
export function resolveDropIntent(
  placement: BoardPlacement,
  intent: DropIntent,
  meta: OperationMeta,
): Result<ResolvedDrop> {
  const refuse = (code: ConstructorParameters<typeof MyWorkError>[0], message: string, details: Readonly<Record<string, unknown>>): Result<ResolvedDrop> =>
    fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details: { taskId: placement.taskId, ...details } }), meta)

  if (intent.taskId !== placement.taskId) {
    return refuse('CONTRACT_MISMATCH', `the drop is for task "${intent.taskId}", not "${placement.taskId}"`, {
      intentTaskId: intent.taskId,
    })
  }
  const state = placement.exactState
  const ownZone = projectTaskZone(state)
  if (placement.zone !== ownZone) {
    return refuse(
      'CONTRACT_MISMATCH',
      `placement of "${placement.taskId}" claims zone "${placement.zone}" but its state "${state}" renders in "${ownZone}"`,
      { zone: placement.zone, exactState: state, expected: ownZone },
    )
  }
  if (intent.fromZone !== placement.zone) {
    return refuse('STALE_COLUMN_REVISION', `task "${placement.taskId}" is in zone "${placement.zone}", not "${intent.fromZone}"`, {
      zone: placement.zone,
      fromZone: intent.fromZone,
    })
  }
  if (intent.expectedColumnRevision !== placement.columnRevision) {
    return refuse(
      'STALE_COLUMN_REVISION',
      `zone "${placement.zone}" moved on (expected revision ${String(intent.expectedColumnRevision)}, current ${String(placement.columnRevision)})`,
      { zone: placement.zone, expectedColumnRevision: intent.expectedColumnRevision, columnRevision: placement.columnRevision },
    )
  }
  if (intent.toState !== undefined && !isTaskState(intent.toState)) {
    return refuse('CONTRACT_MISMATCH', `"${String(intent.toState)}" is not a task state`, { toState: intent.toState })
  }
  if (intent.toState !== undefined && ZONE_BY_STATE[intent.toState] !== intent.toZone) {
    return refuse(
      'CONTRACT_MISMATCH',
      `state "${intent.toState}" renders in zone "${ZONE_BY_STATE[intent.toState]}", not in the drop zone "${intent.toZone}"`,
      { toState: intent.toState, toZone: intent.toZone },
    )
  }
  if (intent.beforeTaskId === placement.taskId || intent.afterTaskId === placement.taskId) {
    return refuse('CONTRACT_MISMATCH', 'a card cannot be placed next to itself', {
      beforeTaskId: intent.beforeTaskId ?? null,
      afterTaskId: intent.afterTaskId ?? null,
    })
  }
  const position: DropPosition = {
    ...(intent.beforeTaskId === undefined ? {} : { beforeTaskId: intent.beforeTaskId }),
    ...(intent.afterTaskId === undefined ? {} : { afterTaskId: intent.afterTaskId }),
  }

  if (intent.toZone === placement.zone && (intent.toState === undefined || intent.toState === state)) {
    return ok(
      Object.freeze({
        command: 'board.reorder',
        taskId: placement.taskId,
        zone: placement.zone,
        state,
        expectedColumnRevision: intent.expectedColumnRevision,
        ...position,
      }),
      meta,
    )
  }

  if (!isTaskZone(intent.toZone)) {
    return refuse('TASK_CONFLICT', `a task cannot be moved into zone "${intent.toZone}"`, {
      toZone: intent.toZone,
      legalTargets: [...legalDropTargets(state)],
    })
  }
  const allowed = rezoneTargetsOf(state)
  const candidates = allowed.filter(target => ZONE_BY_STATE[target] === intent.toZone)
  const named = intent.toState
  if (named !== undefined ? !(allowed as readonly TaskState[]).includes(named) : candidates.length === 0) {
    // Starting work is admission, never a drop: say so instead of "illegal".
    if (named === 'assigned' || (named === undefined && intent.toZone === 'in-progress' && state === 'ready')) {
      return refuse('ADMISSION_REQUIRED', `task "${placement.taskId}" is started from "ready" by admission, not by a drop`, {
        exactState: state,
        toZone: intent.toZone,
        legalTargets: [...legalDropTargets(state)],
      })
    }
    return refuse(
      'TASK_CONFLICT',
      `task "${placement.taskId}" is "${state}" and cannot be moved to ${named === undefined ? `zone "${intent.toZone}"` : `"${named}"`}`,
      {
        exactState: state,
        toZone: intent.toZone,
        ...(named === undefined ? {} : { toState: named }),
        legalTargets: [...legalDropTargets(state)],
        rezoneTargets: [...allowed],
      },
    )
  }
  if (named === undefined && candidates.length > 1) {
    return refuse('TARGET_STATE_REQUIRED', `zone "${intent.toZone}" admits more than one state for "${state}"; name one`, {
      exactState: state,
      toZone: intent.toZone,
      candidates: [...candidates],
    })
  }
  const toState = (named ?? candidates[0]) as RezoneTarget

  const reason = typeof intent.reason === 'string' ? intent.reason.trim() : ''
  if (reason.length > REZONE_REASON_MAX_LENGTH) {
    return refuse('CONTRACT_MISMATCH', `a move reason is at most ${String(REZONE_REASON_MAX_LENGTH)} characters`, {
      length: reason.length,
    })
  }
  if (REASON_REQUIRED_TARGETS.includes(toState) && reason === '') {
    return refuse('REASON_REQUIRED', `moving task "${placement.taskId}" to "${toState}" needs a reason`, { toState })
  }
  return ok(
    Object.freeze({
      command: 'board.rezone',
      taskId: placement.taskId,
      fromState: state,
      toState,
      fromZone: placement.zone,
      zone: intent.toZone,
      ...(reason === '' ? {} : { reason }),
      expectedColumnRevision: intent.expectedColumnRevision,
      ...position,
    }),
    meta,
  )
}
