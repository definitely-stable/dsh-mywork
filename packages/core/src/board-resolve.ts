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
import { isOrderKey, isTaskZone, legalDropTargets, projectTaskZone, rezoneTargetsOf } from './board.ts'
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

/**
 * Format characters, which render as nothing (zero-width space and joiners
 * U+200B-U+200D, the word joiner U+2060, the byte-order mark U+FEFF, bidi
 * marks, the soft hyphen): `\p{Cf}`.
 */
const INVISIBLE = /\p{Cf}/gu

/** Control characters, and the two Unicode line separators, which `\p{Cc}` does not cover. */
const CONTROL = /[\p{Cc}\u2028\u2029]/u

/** Whether a value is one of the sixteen task states. */
function isTaskState(value: unknown): value is TaskState {
  return typeof value === 'string' && (TASK_STATES as readonly string[]).includes(value)
}

/** Validate the observed placement and intent before either drop entry point decides a command. */
function dropIntentError(placement: BoardPlacement, intent: DropIntent): MyWorkError | undefined {
  const refuse = (code: ConstructorParameters<typeof MyWorkError>[0], message: string, details: Readonly<Record<string, unknown>>): MyWorkError =>
    new MyWorkError(code, 'dsh-mywork: ' + message, { details: { taskId: placement.taskId, ...details } })

  if (intent.taskId !== placement.taskId) {
    return refuse('CONTRACT_MISMATCH', `the drop is for task "${intent.taskId}", not "${placement.taskId}"`, {
      intentTaskId: intent.taskId,
      placementTaskId: placement.taskId,
    })
  }
  if (intent.viewId !== placement.viewId) {
    return refuse('CONTRACT_MISMATCH', `the drop is for view "${intent.viewId}", not "${placement.viewId}"`, {
      intentViewId: intent.viewId,
      viewId: placement.viewId,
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
      { viewId: placement.viewId, zone: placement.zone, expectedColumnRevision: intent.expectedColumnRevision, columnRevision: placement.columnRevision },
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
  if (intent.reason !== undefined && typeof intent.reason !== 'string') {
    return refuse('CONTRACT_MISMATCH', 'a move reason is text', { reasonType: typeof intent.reason })
  }
  if (intent.beforeTaskId === placement.taskId || intent.afterTaskId === placement.taskId) {
    return refuse('CONTRACT_MISMATCH', 'a card cannot be placed next to itself', {
      beforeTaskId: intent.beforeTaskId ?? null,
      afterTaskId: intent.afterTaskId ?? null,
    })
  }
  return undefined
}

/**
 * Resolve a drop into a board command (B-07).
 *
 * The checks run in a fixed order, and the order is part of the contract:
 *
 * 1. the intent names this card, in this card's view (`CONTRACT_MISMATCH`);
 * 2. **the placement is coherent** — its zone is the one its own state renders
 *    in — before anything is compared against it (`CONTRACT_MISMATCH`, V1 A-13);
 * 3. the card is still where the person saw it, at the zone revision they saw
 *    (`STALE_COLUMN_REVISION`);
 * 4. the intent agrees with itself: a named `toState` renders in `toZone`, the
 *    neighbours are other cards, and a `reason`, when present, is a string
 *    (`CONTRACT_MISMATCH`);
 * 5. same zone and same state is a **reorder**;
 * 6. otherwise the target state is one {@link rezoneTargetsOf} allows: `ready →
 *    in-progress` is `ADMISSION_REQUIRED`, any other illegal target is
 *    `TASK_CONFLICT` carrying `legalTargets`. Only a card in `ready` is
 *    "started by admission": `assigned` named from any other state is an
 *    ordinary illegal target, because telling a `blocked` card that it "must be
 *    admitted" would point at a command that does not apply to it;
 * 7. a target in {@link REASON_REQUIRED_TARGETS} needs a reason
 *    (`REASON_REQUIRED`), no longer than {@link REZONE_REASON_MAX_LENGTH}. The
 *    reason is stored and shown to other people, so it is cleaned first:
 *    control characters (a newline included) are refused, invisible format
 *    characters (zero-width space and joiners, the word joiner, the byte-order
 *    mark, bidi marks) are stripped, and only then is it trimmed and tested for
 *    emptiness — a reason made of nothing visible is no reason.
 *
 * **`TARGET_STATE_REQUIRED` is reserved.** With today's zone table every zone
 * holds at most one state the board owns ({@link rezoneTargetsOf}), so a drop
 * on a zone is never ambiguous and the code cannot be produced from a real
 * board; the UI maps it and the catalogue keeps it for a future zone table.
 * @param placement - the card's current placement, from the live projection.
 * @param intent - the drop the UI built.
 * @param meta - operation identity.
 */
export function resolveDropIntent(
  placement: BoardPlacement,
  intent: DropIntent,
  meta: OperationMeta,
): Result<ResolvedDrop> {
  const state = placement.exactState
  const refuse = (code: ConstructorParameters<typeof MyWorkError>[0], message: string, details: Readonly<Record<string, unknown>>): Result<ResolvedDrop> =>
    fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details: { taskId: placement.taskId, ...details } }), meta)

  const invalid = dropIntentError(placement, intent)
  if (invalid !== undefined) return fail(invalid, meta)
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
    if (state === 'ready' && (named === 'assigned' || (named === undefined && intent.toZone === 'in-progress'))) {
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

  if (typeof intent.reason === 'string' && CONTROL.test(intent.reason)) {
    return refuse('CONTRACT_MISMATCH', 'a move reason is one line of text, without control characters', {})
  }
  const reason = typeof intent.reason === 'string' ? intent.reason.replace(INVISIBLE, '').trim() : ''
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

/** Outcome of applying a drop intent to a snapshot. */
export interface PlacementChange {
  /** Placement after the move, carrying the new order key. */
  readonly placement: BoardPlacement
  /** Retained for existing consumers; a reorder never changes zones. */
  readonly fromZone?: BoardZone
  /** Zone revision after the move. */
  readonly columnRevision: Revision
}

/**
 * Apply a drop intent to one placement, enforcing the zone revision.
 *
 * The intent carries the `expectedColumnRevision` it observed; a mismatch means
 * someone else moved a card in that zone first, and the answer is
 * `STALE_COLUMN_REVISION` — the caller re-reads that zone and retries, instead
 * of having the whole board invalidated (v0.2 §5.3).
 *
 * This compatibility entry point only reorders. State changes go through
 * `resolveDropIntent` and the resulting command.
 * @param placement - the card's current placement.
 * @param intent - the resolved drop.
 * @param order - order key resolved by {@link resolveInsertion}.
 * @param meta - operation identity.
 */
export function applyDropIntent(
  placement: BoardPlacement,
  intent: DropIntent,
  order: string,
  meta: OperationMeta,
): Result<PlacementChange> {
  const invalid = dropIntentError(placement, intent)
  if (invalid !== undefined) return fail(invalid, meta)
  const expected = projectTaskZone(placement.exactState)
  // `ideas` is the one zone that holds no task. The placement's own zone is
  // never it (the coherence check above made it the zone of a task state), so
  // the only way to reach it is a drop target.
  if (!isTaskZone(intent.toZone)) {
    return fail(
      new MyWorkError('TASK_CONFLICT', `dsh-mywork: a task cannot be moved into zone "${intent.toZone}"`, {
        details: { taskId: placement.taskId, toZone: intent.toZone },
      }),
      meta,
    )
  }

  // A drop must land in the zone the card's own state renders in. The placement
  // was proven coherent above, so that zone is also the one it stands in: this
  // applies a reorder, and a state change is the rezone command's job.
  if (
    intent.toZone !== expected ||
    (intent.toState !== undefined && intent.toState !== placement.exactState)
  ) {
    return fail(
      new MyWorkError(
        'TASK_CONFLICT',
        `dsh-mywork: task "${placement.taskId}" requires a rezone command to change state or zone`,
        {
          details: {
            taskId: placement.taskId,
            exactState: placement.exactState,
            toZone: intent.toZone,
            expectedZone: expected,
            legalTargets: [...legalDropTargets(placement.exactState)],
          },
        },
      ),
      meta,
    )
  }

  // The key is what the zone is ordered by, so a value outside the base-62
  // alphabet would sort by code unit yet be unusable for the next insertion.
  if (!isOrderKey(order)) {
    return fail(
      new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: "${order}" is not a usable base-62 order key`, {
        details: { taskId: placement.taskId, order, zone: intent.toZone },
      }),
      meta,
    )
  }

  const next: BoardPlacement = Object.freeze({
    ...placement,
    zone: intent.toZone,
    order,
    columnRevision: placement.columnRevision + 1,
  })
  return ok(
    Object.freeze({
      placement: next,
      columnRevision: next.columnRevision,
    }),
    meta,
  )
}
