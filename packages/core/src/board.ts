/**
 * Board projection and placement (architecture §8, §12; ADR017, ADR018).
 *
 * Two invariants drive everything here, and both are properties of pure
 * functions rather than of the caller:
 *
 * 1. **A card renders in exactly one zone.** {@link projectTaskZone} is total
 *    over the sixteen `TaskState`s and single-valued, and
 *    {@link assertSinglePlacement} refuses a snapshot that places one task
 *    twice.
 * 2. **Ordering is total and insert-only.** Order keys are base-62 strings, the
 *    sort is `(orderKey, taskId)`, and inserting between two neighbours rewrites
 *    one row — or reports `ORDER_RENUMBER_REQUIRED` instead of producing equal
 *    keys.
 *
 * Nothing here reads a clock, generates an id, or touches a store: a command
 * carries its own `at`, and the placement is computed from data it is given.
 * @module
 */

import {
  BOARD_ZONES,
  REASON_REQUIRED_TARGETS,
  REZONE_TARGETS,
  TASK_STATES,
  ZONE_BY_STATE,
  type BoardAttention,
  type BoardCard,
  type BoardMoves,
  type BoardPanelState,
  type BoardPlacement,
  type BoardSnapshot,
  type BoardSnapshotZone,
  type BoardZone,
  type DegradedProjection,
  type DropIntent,
  type EpochMs,
  type OperationMeta,
  type Result,
  type Revision,
  type RezoneTarget,
  type Task,
  type TaskId,
  type TaskState,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import { MyWorkError, fail, ok } from './errors.ts'
import { defineOperationMeta } from './guards.ts'
import { allowedTaskTransitions } from './task.ts'

/**
 * The zone a task state renders in (ADR018).
 *
 * Total by construction: `ZONE_BY_STATE` covers all sixteen states, so this
 * function can never return `undefined` and never needs a fallback zone. A
 * missing entry is a contract defect the type system catches at build time.
 * @param state - the task's exact domain state.
 */
export function projectTaskZone(state: TaskState): BoardZone {
  return ZONE_BY_STATE[state]
}

/** Alias of {@link projectTaskZone}, named for the reverse direction. */
export function zoneOfState(state: TaskState): BoardZone {
  return ZONE_BY_STATE[state]
}

/**
 * Whether a zone may contain task cards at all.
 *
 * `ideas` holds `Idea` entities, not tasks (ADR019), so a task placement in that
 * zone is a projection defect rather than an unusual layout.
 * @param zone - the zone to test.
 */
export function isTaskZone(zone: BoardZone): boolean {
  return zone !== 'ideas'
}

/**
 * `TaskState`s a zone displays, in `TASK_STATES` order.
 *
 * The reverse of {@link projectTaskZone}, derived from the same table so the two
 * directions cannot drift apart.
 * @param zone - the zone to inspect.
 */
export function taskStatesOfZone(zone: BoardZone): readonly TaskState[] {
  return (Object.keys(ZONE_BY_STATE) as TaskState[]).filter(state => ZONE_BY_STATE[state] === zone)
}

/** One zone of a projected snapshot. */
export interface ProjectedZone {
  /** Zone these placements belong to. */
  readonly zone: BoardZone
  /** Cards in the zone, in board order. */
  readonly placements: readonly BoardPlacement[]
  /** Revision of this zone, taken from the placements' shared column revision. */
  readonly columnRevision: Revision
}

/** A projected board: the nine zones, each with its ordered cards. */
export interface BoardProjection {
  /** View the projection was built for. */
  readonly viewId: string
  /** Snapshot revision of the whole board. */
  readonly boardRevision: Revision
  /** Zones in reading order; every one of the nine is present, empty when it has no cards. */
  readonly zones: readonly ProjectedZone[]
}

/**
 * Check that a board snapshot places every task in exactly one zone.
 *
 * The board renders one card per task; a task appearing twice would break the
 * zone counters and make a drag ambiguous, so a duplicated `taskId` is refused
 * rather than silently de-duplicated. A placement whose `zone` disagrees with
 * its own `exactState` is refused too: that is the projection quietly collapsing
 * domain states, which ADR018 exists to prevent.
 * @param placements - every placement of one snapshot.
 * @param meta - operation identity.
 */
export function assertSinglePlacement(
  placements: readonly BoardPlacement[],
  meta: OperationMeta,
): Result<readonly BoardPlacement[]> {
  const seen = new Map<TaskId, BoardZone>()
  for (const placement of placements) {
    const earlier = seen.get(placement.taskId)
    if (earlier !== undefined) {
      return fail(
        new MyWorkError(
          'TASK_CONFLICT',
          `dsh-mywork: task "${placement.taskId}" is placed in two zones ("${earlier}" and "${placement.zone}")`,
          { details: { taskId: placement.taskId, zones: [earlier, placement.zone], viewId: placement.viewId } },
        ),
        meta,
      )
    }
    const expected = projectTaskZone(placement.exactState)
    if (placement.zone !== expected) {
      return fail(
        new MyWorkError(
          'CONTRACT_MISMATCH',
          `dsh-mywork: task "${placement.taskId}" in state "${placement.exactState}" must render in zone "${expected}", not "${placement.zone}"`,
          { details: { taskId: placement.taskId, exactState: placement.exactState, zone: placement.zone, expected } },
        ),
        meta,
      )
    }
    if (!isTaskZone(placement.zone)) {
      return fail(
        new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: zone "${placement.zone}" holds ideas, not tasks`, {
          details: { taskId: placement.taskId, zone: placement.zone },
        }),
        meta,
      )
    }
    seen.set(placement.taskId, placement.zone)
  }
  return ok(Object.freeze([...placements]), meta)
}

/**
 * States a drop never changes: the card's state belongs to someone else.
 *
 * `assigned` and `executing` hold a live attempt — moving the card would leave
 * the run working on a task the board says is elsewhere; it is stopped through
 * `task.stop-and-cancel`. The four review states are moved by the review and
 * the integrator, whose checks a drag would skip. `needs-attention` is answered
 * through `task.resolve-attention`: it may still hold a slot the recovery could
 * not release (`attempt-recovery-refused`), and a drag back to `ready` would
 * admit a second run beside it. A card in any of them can still be reordered.
 */
const DROP_LOCKED_STATES: readonly TaskState[] = Object.freeze([
  'assigned',
  'executing',
  'awaiting-review',
  'reviewing',
  'approved',
  'integrating',
  'needs-attention',
])

/**
 * Zones a drag may legally drop the card into.
 *
 * A drop on the board is a `TaskState` change, so the legal targets are the
 * transitions {@link allowedTaskTransitions} permits **and** the board owns: the
 * target is a {@link RezoneTarget} and the card is not in a state another
 * subsystem moves (see {@link rezoneTargetsOf}). `ready → assigned` is therefore
 * never a drop: admitting an attempt needs the terminal, readiness and attempt
 * checks plus the `task.attempt.admitted` event, so the card is started from
 * `ready`, not dragged into `in-progress`.
 *
 * The card's own zone is always included: dropping a card back where it came
 * from is a reorder, not a state change.
 * @param state - the task's current state.
 */
export function legalDropTargets(state: TaskState): readonly BoardZone[] {
  const zones = new Set<BoardZone>([projectTaskZone(state)])
  for (const target of rezoneTargetsOf(state)) zones.add(projectTaskZone(target))
  // Reading order, so the UI and its tests see a stable list.
  return Object.freeze(BOARD_ZONES.filter(zone => zones.has(zone)))
}

/**
 * The states a drop may move a card in `state` to (B-06, B-35).
 *
 * The single source the resolver, the snapshot's {@link BoardMoves} and the UI's
 * highlighting all read: `allowedTaskTransitions(state)` restricted to the
 * {@link RezoneTarget}s, and empty for a state the board does not move.
 * @param state - the card's current state.
 * @returns the targets in {@link REZONE_TARGETS} order; empty means reorder only.
 */
export function rezoneTargetsOf(state: TaskState): readonly RezoneTarget[] {
  const reachable = allowedTaskTransitions(state)
  return Object.freeze(REZONE_TARGETS.filter(target => reachable.includes(target) && canDropInto(state, target)))
}

/**
 * Whether a direct drop may perform a state transition.
 *
 * Only into a {@link RezoneTarget}, and never out of a {@link DROP_LOCKED_STATES}
 * state. `assigned` is not a target, which is what keeps admission out of a
 * drag (ADR018, §17).
 * @param from - current state.
 * @param to - candidate target state.
 */
function canDropInto(from: TaskState, to: TaskState): boolean {
  if (DROP_LOCKED_STATES.includes(from)) return false
  return (REZONE_TARGETS as readonly TaskState[]).includes(to)
}

/**
 * The moves a writable board accepts, for the snapshot (B-35).
 *
 * Derived, never written by hand: one entry per `TaskState`, each
 * {@link rezoneTargetsOf}. A UI that highlights from it cannot drift from the
 * resolver that later accepts or refuses the drop.
 */
export function boardMoves(): BoardMoves {
  const rezoneTargets = Object.fromEntries(TASK_STATES.map(state => [state, rezoneTargetsOf(state)])) as Record<
    TaskState,
    readonly RezoneTarget[]
  >
  const targetZones = Object.fromEntries(REZONE_TARGETS.map(target => [target, projectTaskZone(target)])) as Record<
    RezoneTarget,
    BoardZone
  >
  return Object.freeze({
    rezoneTargets: Object.freeze(rezoneTargets),
    reasonRequired: REASON_REQUIRED_TARGETS,
    targetZones: Object.freeze(targetZones),
  })
}

/**
 * Columns of the base-62 alphabet used by order keys.
 *
 * `0-9A-Za-z` is ordered by code unit, so a plain string comparison orders keys
 * exactly as the alphabet does.
 */
const BASE62_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/** Position of a base-62 digit, or `-1` when the character is absent or not one. */
function digitValue(char: string | undefined): number {
  return char === undefined ? -1 : BASE62_DIGITS.indexOf(char)
}

/** The alphabet's first digit; the alphabet is a non-empty literal by construction. */
const BASE62_FIRST = '0'

/** The alphabet's middle digit: the digit an unbounded insertion appends. */
const MID_DIGIT = 'V'

/** The base-62 digit at a numeric value, clamped into the alphabet. */
function digitOf(value: number): string {
  return BASE62_DIGITS[value] ?? BASE62_FIRST
}

/**
 * Build a key that sorts strictly between two order keys (v0.2 §5.3).
 *
 * A key is read as a base-62 fraction in `(0, 1)`: `"V"` is one half, `"3"` one
 * twentieth, `"1V"` a half of one sixty-second. Under that reading the key space
 * is **dense**, so between any two distinct keys a third one always exists, and
 * a key strictly below a bound also always exists because a shorter prefix is
 * always smaller.
 *
 * The construction never truncates an existing key: it keeps the part the two
 * bounds share and appends digits. Truncating is what makes a scheme run out
 * after finitely many insertions — it walks toward `"0"` — so a key produced
 * here always has room on both sides, and each insertion rewrites exactly one
 * row, the inserted one.
 *
 * `undefined` for a bound means "no neighbour on that side": the front or the
 * end of the zone. `undefined` as a result means no key exists between the
 * bounds, which the caller reports as `ORDER_RENUMBER_REQUIRED` rather than
 * inventing an equal key.
 * @param lower - key the new key must sort after, or `undefined` at the front.
 * @param upper - key the new key must sort before, or `undefined` at the end.
 * @returns the new key, or `undefined` when no key fits between the bounds.
 */
export function midpointKey(lower: string | undefined, upper: string | undefined): string | undefined {
  if (lower !== undefined && !isOrderKey(lower)) return undefined
  if (upper !== undefined && !isOrderKey(upper)) return undefined
  if (lower !== undefined && upper !== undefined && lower >= upper) return undefined

  // The key space is the set of finite base-62 strings under lexicographic
  // order, and it is dense, so a key between two distinct keys always exists.
  //
  // The construction **extends the lower bound** instead of halving the
  // interval, and that choice is what makes the scheme scale. A key built as
  // `lower` plus digits sorts above `lower` (it is longer) and its depth can
  // grow without bound; a key placed strictly between two nearby bounds shrinks
  // the remaining gap geometrically and exhausts it in a handful of insertions.
  // Extending leaves the interval above the new key as wide as it was, so an
  // insert-heavy zone keeps working and only gives up at a genuine edge.
  //
  // `upper` therefore does one job: bounding the digits that may be appended.
  //
  // `undefined` for a bound means "no neighbour on that side": the front or the
  // end of the zone. `undefined` as the result means the two bounds are
  // adjacent, which the caller reports as `ORDER_RENUMBER_REQUIRED` rather than
  // inventing an equal key.
  if (lower === undefined) return belowKey(upper ?? MID_DIGIT)
  if (upper === undefined) return `${lower}${MID_DIGIT}`

  // `lower` is a strict prefix of `upper`: any digit below `upper`'s next one
  // may be appended. A middle digit keeps room for later insertions.
  if (upper.startsWith(lower)) {
    if (lower.length >= upper.length) return undefined
    const bound = digitValue(upper[lower.length])
    if (bound <= 0) return undefined
    return `${lower}${digitOf(Math.floor(bound / 2))}`
  }

  // Otherwise the bounds diverge before `lower` ends, so `lower` extended by any
  // digit still sorts below `upper` only if `lower`'s own next digit is already
  // below `upper`'s. Compare the first diverging digits to stay inside.
  const shared = sharedPrefixLength(lower, upper)
  const lowDigit = digitValue(lower[shared])
  const highDigit = digitValue(upper[shared])
  if (lowDigit + 1 < highDigit) {
    return `${lower.slice(0, shared)}${digitOf(Math.floor((lowDigit + highDigit) / 2))}`
  }

  // The diverging digits are adjacent: extend `lower`, which keeps the result
  // strictly above it and — because the extension only adds digits — strictly
  // below `upper`.
  return `${lower}${MID_DIGIT}`
}

/**
 * A key that sorts strictly below `upper`, or `undefined` when none exists.
 *
 * Found by taking a smaller digit at the first position where one exists and
 * padding after it, which gives the result depth to be subdivided further
 * instead of sitting immediately below the bound.
 * @param upper - the exclusive upper bound; must be a usable key.
 */
function belowKey(upper: string): string | undefined {
  for (let index = 0; index < upper.length; index += 1) {
    const digit = digitValue(upper[index])
    if (digit > 0) return `${upper.slice(0, index)}${digitOf(Math.floor(digit / 2))}${MID_DIGIT}`
  }
  return undefined // every digit is the smallest: nothing sorts below it
}

/** Length of the longest common leading run of two key strings. */
function sharedPrefixLength(left: string, right: string): number {
  let index = 0
  while (index < left.length && index < right.length && left[index] === right[index]) index += 1
  return index
}

/**
 * Whether a string is a usable order key.
 *
 * Non-empty and base-62 only: a key outside the alphabet would sort by code
 * unit but could not be subdivided on the next insert.
 * @param value - the candidate key.
 */
export function isOrderKey(value: string): boolean {
  if (value.length === 0) return false
  for (const char of value) {
    if (digitValue(char) < 0) return false
  }
  return true
}

/** One card in an ordered zone, as the ordering functions see it. */
export interface OrderedCard {
  /** Task identifier; the tie-breaker that makes the order total. */
  readonly taskId: TaskId
  /** Ordering key inside the zone. */
  readonly order: string
  /** True when the card is pinned to the front of the zone. */
  readonly pinned?: boolean
}

/**
 * Total order over cards of one zone (v0.2 §5.3).
 *
 * Pinned cards come first, then `(order, taskId)`. The `taskId` tie-breaker is
 * what makes the order **total**: two cards can never compare equal, so a
 * re-render cannot shuffle them and a test can assert an exact sequence.
 *
 * Returns a new array; the input is not mutated.
 * @param cards - cards of one zone.
 */
export function boardOrdering<T extends OrderedCard>(cards: readonly T[]): readonly T[] {
  return Object.freeze(
    [...cards].sort((left, right) => {
      const leftPinned = left.pinned === true ? 0 : 1
      const rightPinned = right.pinned === true ? 0 : 1
      if (leftPinned !== rightPinned) return leftPinned - rightPinned
      if (left.order !== right.order) return left.order < right.order ? -1 : 1
      if (left.taskId === right.taskId) return 0
      return left.taskId < right.taskId ? -1 : 1
    }),
  )
}

/** Result of resolving an insertion point into an order key. */
export type InsertionResolution =
  | {
      /** A key that fits between the neighbours. */
      readonly ok: true
      /** The new key; only the inserted row is written with it. */
      readonly order: string
    }
  | {
      /** No key fits; the zone must be renumbered explicitly. */
      readonly ok: false
      /** Always `ORDER_RENUMBER_REQUIRED`. */
      readonly code: 'ORDER_RENUMBER_REQUIRED'
    }

/**
 * Resolve an insertion between two neighbours into an order key (v0.2 §5.3).
 *
 * Order keys are not silently made equal when the space runs out: an equal key
 * would make the order non-total and let a reorder become invisible. Instead the
 * caller is told to renumber the zone, which is one explicit transaction with
 * one revision bump.
 * @param lower - card the new one goes after, or `undefined` at the front.
 * @param upper - card the new one goes before, or `undefined` at the end.
 */
export function resolveInsertion(
  lower: OrderedCard | undefined,
  upper: OrderedCard | undefined,
): InsertionResolution {
  if (lower !== undefined && upper !== undefined) {
    // Both neighbours must themselves be ordered, or the midpoint is meaningless.
    if (lower.order > upper.order) return { ok: false, code: 'ORDER_RENUMBER_REQUIRED' }
    if (lower.order === upper.order) return { ok: false, code: 'ORDER_RENUMBER_REQUIRED' }
  }
  const order = midpointKey(lower?.order, upper?.order)
  if (order === undefined || order === lower?.order || order === upper?.order) {
    return { ok: false, code: 'ORDER_RENUMBER_REQUIRED' }
  }
  return { ok: true, order }
}

/**
 * Build a fresh sequence of order keys for a zone, for the explicit renumber
 * that {@link resolveInsertion} asks for.
 *
 * Keys are uniformly spaced and every gap can be subdivided many times before
 * {@link resolveInsertion} has to ask for another renumber — the headroom is the
 * point of renumbering at all. The spacing is wide enough that a zone absorbs
 * well over a thousand successive midpoint insertions between the same two
 * neighbours, which is the durability v0.2 §5.3 asks of it.
 *
 * The resulting order is identical to the order the cards already had
 * (§5.3: renumbering must not reshuffle).
 * @param count - number of keys to produce.
 */
export function renumberKeys(count: number): readonly string[] {
  if (!Number.isInteger(count) || count < 0) return Object.freeze([])
  const keys: string[] = []
  // Four base-62 digits of headroom between consecutive keys: each gap then
  // holds on the order of 62^4 further midpoint insertions.
  const step = BASE62_DIGITS.length ** 4
  const width = encodeBase62(count * step).length
  let position = step
  for (let index = 0; index < count; index += 1) {
    keys.push(encodeBase62(position).padStart(width, BASE62_FIRST))
    position += step
  }
  return Object.freeze(keys)
}

/** Render a non-negative integer as a base-62 string. */
function encodeBase62(value: number): string {
  if (value === 0) return digitOf(0)
  let remaining = value
  let out = ''
  while (remaining > 0) {
    out = digitOf(remaining % BASE62_DIGITS.length) + out
    remaining = Math.floor(remaining / BASE62_DIGITS.length)
  }
  return out
}

/** Outcome of applying a drop intent to a snapshot. */
export interface PlacementChange {
  /** Placement after the move, carrying the new order key. */
  readonly placement: BoardPlacement
  /** The card that moved, when it had a placement before. */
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
 * The move never writes a `TaskState`: it produces the placement, and the caller
 * pairs it with the command that performs the transition.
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
  if (intent.taskId !== placement.taskId) {
    return fail(
      new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: drop intent is for task "${intent.taskId}", not "${placement.taskId}"`, {
        details: { intentTaskId: intent.taskId, placementTaskId: placement.taskId },
      }),
      meta,
    )
  }
  // The placement must be coherent before anything is compared against it
  // (V1 A-13): a row whose zone disagrees with its own state was written past
  // `assertSinglePlacement`, and every later check would be judging a lie. It is
  // refused, never repaired by the move.
  const expected = projectTaskZone(placement.exactState)
  if (placement.zone !== expected) {
    return fail(
      new MyWorkError(
        'CONTRACT_MISMATCH',
        `dsh-mywork: placement of "${placement.taskId}" claims zone "${placement.zone}" but its state "${placement.exactState}" renders in "${expected}"`,
        { details: { taskId: placement.taskId, zone: placement.zone, exactState: placement.exactState, expected } },
      ),
      meta,
    )
  }
  if (intent.fromZone !== placement.zone) {
    return fail(
      new MyWorkError(
        'STALE_COLUMN_REVISION',
        `dsh-mywork: task "${placement.taskId}" is in zone "${placement.zone}", not "${intent.fromZone}"`,
        { details: { taskId: placement.taskId, zone: placement.zone, fromZone: intent.fromZone } },
      ),
      meta,
    )
  }
  if (intent.expectedColumnRevision !== placement.columnRevision) {
    return fail(
      new MyWorkError(
        'STALE_COLUMN_REVISION',
        `dsh-mywork: zone "${placement.zone}" of view "${placement.viewId}" moved on (expected revision ${intent.expectedColumnRevision}, current ${placement.columnRevision})`,
        {
          details: {
            viewId: placement.viewId,
            zone: placement.zone,
            expectedColumnRevision: intent.expectedColumnRevision,
            columnRevision: placement.columnRevision,
          },
        },
      ),
      meta,
    )
  }
  if (intent.toZone === placement.zone && !isTaskZone(placement.zone)) {
    return fail(
      new MyWorkError('CONTRACT_MISMATCH', `dsh-mywork: zone "${placement.zone}" holds ideas, not tasks`, {
        details: { taskId: placement.taskId, zone: placement.zone },
      }),
      meta,
    )
  }
  if (intent.toZone !== placement.zone && !isTaskZone(intent.toZone)) {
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
  if (intent.toZone !== expected) {
    return fail(
      new MyWorkError(
        'TASK_CONFLICT',
        `dsh-mywork: task "${placement.taskId}" is "${placement.exactState}" and renders in zone "${expected}", not "${intent.toZone}"`,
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
      ...(intent.fromZone === intent.toZone ? {} : { fromZone: intent.fromZone }),
      columnRevision: next.columnRevision,
    }),
    meta,
  )
}

/** What the read of the task graph looked like when the board was projected. */
export type BoardReadOutcome =
  /** Every task was read. */
  | 'ok'
  /** The read threw; no current data is available. */
  | 'failed'
  /** The read answered, but a query it needed could not see every task. */
  | 'partial'

/** Facts that decide which lifecycle the board panel is in (B-10). */
export interface PanelStateInput {
  /** Whether a task graph is registered at all; `false` means no controller side exists. */
  readonly registered: boolean
  /** Outcome of the last read of the graph. */
  readonly read: BoardReadOutcome
  /** Number of cards the projection holds. */
  readonly cardCount: number
  /** True while a recovery banner is in force. */
  readonly recovery?: boolean
  /** True while admission is paused. */
  readonly paused?: boolean
}

/**
 * The lifecycle a board panel is in (B-10, v0.2 §5.17).
 *
 * The order of the rules is the whole point, and each rule closes one way of
 * lying to the user:
 *
 * 1. **Not registered is `unavailable`**, even with zero cards — "nothing
 *    connected" must never read as "no work".
 * 2. **A failed or partial read is `degraded`**, even with zero cards: a read
 *    that threw tells us nothing about how many tasks exist, so `empty` would
 *    be an invented fact. The count is consulted only after the read is trusted.
 * 3. **Recovery and pause** are banners over a trustworthy snapshot, so they
 *    rank below degradation but above the empty/ready split.
 * 4. **Only then** does the card count choose between `empty` and `ready`.
 *
 * `loading` is never produced here: it is the UI's state before any snapshot
 * exists, and `reconciliation-pending` is a degradation *reason*, not a state.
 * Pure: no clock, no I/O.
 * @param input - the facts to classify.
 */
export function panelStateFor(input: PanelStateInput): BoardPanelState {
  if (!input.registered) return 'unavailable'
  if (input.read !== 'ok') return 'degraded'
  if (input.recovery === true) return 'recovery'
  if (input.paused === true) return 'paused'
  return input.cardCount === 0 ? 'empty' : 'ready'
}

/** MyWork's own per-task facts a card shows next to what the graph reports. */
export interface BoardTaskFacts {
  /** Attempts recorded for the task so far. */
  readonly attemptCount?: number
  /** The concrete `needs-attention` trigger; ignored for any other state. */
  readonly attention?: BoardAttention
}

/**
 * A placement MyWork stored for a card (B-12): the order a person gave it and
 * the reason of its last move. Read back by the projection, never trusted over
 * the task: a row whose zone is not the one the task's state renders in now is
 * stale (the task moved without the board) and is ignored.
 */
export interface BoardStoredPlacement {
  /** Zone the row was written for. */
  readonly zone: BoardZone
  /** State the task was in when the row was written. */
  readonly exactState: TaskState
  /** Order key inside the zone. */
  readonly order: string
  /** True when the card is pinned to the front of its zone. */
  readonly pinned?: boolean
  /** Reason given for the move that wrote the row, if any. */
  readonly reason?: string
}

/** What the projector remembers about one zone between two projections. */
export interface BoardZoneMemo {
  /** Content fingerprint of the zone as last projected. */
  readonly fingerprint: string
  /** Revision of the zone as last projected. */
  readonly columnRevision: Revision
}

/**
 * Everything the projector carries from one projection to the next.
 *
 * It is the single place revisions live: a caller holds it and hands it back, so
 * the projection stays a pure function of (input, previous state) and a restart
 * that loses it only restarts the counters (the cursor epoch tells clients).
 */
export interface BoardProjectionState {
  /** Board revision of the last projection. */
  readonly boardRevision: Revision
  /** Fingerprint of the panel state, workspace and degradation last projected. */
  readonly envelopeFingerprint: string
  /** Per-zone memo. A zone absent from the last snapshot keeps its memo, so its revision never goes backwards. */
  readonly zones: Readonly<Partial<Record<BoardZone, BoardZoneMemo>>>
}

/** Input of {@link projectBoardSnapshot}. */
export interface BoardProjectionInput {
  /** View the snapshot is for. */
  readonly viewId: string
  /** Workspace the cards belong to, when known. */
  readonly workspaceId?: WorkspaceId
  /** Every task the graph reported. Duplicated ids are refused. */
  readonly tasks: readonly Task[]
  /** MyWork-side facts per task id. */
  readonly facts?: ReadonlyMap<TaskId, BoardTaskFacts>
  /**
   * Stored placements per task id (B-12). A zone with none keeps the derived
   * order (most urgent first); a zone with some shows the stored cards in their
   * stored order and the rest after them, most urgent first.
   */
  readonly placements?: ReadonlyMap<TaskId, BoardStoredPlacement>
  /** The moves the board accepts; absent for a board that cannot write. */
  readonly moves?: BoardMoves
  /** State of the previous projection of this view; absent for the first one. */
  readonly previous?: BoardProjectionState
  /** Clock reading, supplied by the caller: the projection never reads a clock. */
  readonly at: EpochMs
  /** Identifier of this projector run; a different epoch tells clients revisions restarted. */
  readonly epoch: string
  /** Whether a task graph is registered; `false` yields `unavailable` and no zones. Default `true`. */
  readonly registered?: boolean
  /** What the snapshot could not read. Its presence makes the panel `degraded`. */
  readonly degraded?: DegradedProjection
  /** A recovery banner is in force. */
  readonly recovery?: boolean
  /** Admission is paused. */
  readonly paused?: boolean
}

/** Output of {@link projectBoardSnapshot}. */
export interface BoardProjectionResult {
  /** The snapshot to serve. */
  readonly snapshot: BoardSnapshot
  /** State to hand back on the next projection. */
  readonly state: BoardProjectionState
}

/** The cursor a snapshot carries: opaque to clients, `epoch.boardRevision` to us. */
function cursorOf(epoch: string, boardRevision: Revision): string {
  return `${epoch}.${String(boardRevision)}`
}

/** Card fields that do not depend on revisions: the part a fingerprint covers. */
type CardBody = Omit<BoardCard, 'columnRevision' | 'boardRevision'>

/**
 * A short, stable digest of a text (53-bit `cyrb53`), as fixed-width hex plus
 * the text's length.
 *
 * The projector remembers one fingerprint per zone and persists it (B-12), so a
 * restart that projects the same content keeps the same revisions. Storing the
 * zone's whole JSON would write every card on every change; a digest is enough
 * to tell "changed" from "unchanged", which is all a fingerprint is for.
 * @param text - the canonical text to digest.
 */
export function fingerprintOf(text: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  const digest = 4294967296 * (2097151 & h2) + (h1 >>> 0)
  return `${digest.toString(16).padStart(14, '0')}:${text.length.toString(36)}`
}

/** One task of a zone with the key it is shown under. */
interface OrderedTask {
  readonly task: Task
  readonly order: string
  /** The stored placement the key came from, when it came from one. */
  readonly stored?: BoardStoredPlacement
}

/**
 * Order one zone's tasks and give each its key (B-12, B-13).
 *
 * Cards with a coherent stored placement come first, in stored order (pinned,
 * key, id — {@link boardOrdering}); the others follow, most urgent first. A zone
 * nobody ordered by hand keeps the derived keys of {@link renumberKeys}; in a
 * zone with stored keys the newcomers get keys that extend the largest stored
 * one, so they sort after every stored card without touching a stored row.
 * @param zone - the zone being ordered.
 * @param members - the zone's tasks.
 * @param placements - stored placements by task id, if any.
 */
function orderZone(
  zone: BoardZone,
  members: readonly Task[],
  placements: ReadonlyMap<TaskId, BoardStoredPlacement> | undefined,
): readonly OrderedTask[] {
  const placed: (OrderedCard & { readonly task: Task; readonly stored: BoardStoredPlacement })[] = []
  const loose: Task[] = []
  for (const task of members) {
    const stored = placements?.get(task.id)
    if (stored !== undefined && stored.zone === zone && isOrderKey(stored.order)) {
      placed.push({ task, taskId: task.id, order: stored.order, ...(stored.pinned === true ? { pinned: true } : {}), stored })
    } else {
      loose.push(task)
    }
  }
  const sortedLoose = [...loose].sort(byUrgency)
  const keys = renumberKeys(sortedLoose.length)
  if (placed.length === 0) return sortedLoose.map((task, index) => ({ task, order: keys[index] ?? '' }))
  const highest = placed.reduce((max, entry) => (entry.order > max ? entry.order : max), '')
  return [
    ...boardOrdering(placed).map(entry => ({ task: entry.task, order: entry.order, stored: entry.stored })),
    ...sortedLoose.map((task, index) => ({ task, order: `${highest}${keys[index] ?? ''}` })),
  ]
}

/**
 * Order tasks of one zone: most urgent first, then by id (B-13).
 *
 * `Task.priority` is "higher first" (§8; ADR023 inverts Beads' scale), so the
 * most urgent card carries the largest number, and a task without a priority
 * sorts last. The id tie-break makes the order total, which is what makes the
 * projection reproducible byte for byte.
 */
function byUrgency(left: Task, right: Task): number {
  const leftHas = left.priority !== undefined
  const rightHas = right.priority !== undefined
  if (leftHas !== rightHas) return leftHas ? -1 : 1
  if (left.priority !== right.priority) return (right.priority ?? 0) - (left.priority ?? 0)
  if (left.id === right.id) return 0
  return left.id < right.id ? -1 : 1
}

/**
 * Project tasks onto the board (B-11, B-13): a pure function of its input.
 *
 * - **Placement.** A card renders in `projectTaskZone(task.state)`; the nine
 *   zones minus `ideas` are all present, in reading order, empty when they have
 *   no cards. `assertSinglePlacement` runs over every placement and a failure
 *   (a task id twice, a zone that disagrees with its state) is thrown as the
 *   typed `MyWorkError` — a board that cannot place a task exactly once must not
 *   be served at all.
 * - **Order.** Inside a zone: the stored placements first, in stored order;
 *   then every other card, most urgent first, missing priority last, then task
 *   id (see `orderZone`). A zone nobody reordered keeps the derived keys of
 *   {@link renumberKeys}, so the order is reproducible either way.
 * - **Revisions have one writer: this function.** A zone's `columnRevision`
 *   moves only when that zone's content fingerprint (ids, states, titles, order,
 *   every displayed fact) changes; `boardRevision` moves only when some zone
 *   changed or the panel state, workspace or degradation did. Identical input
 *   therefore gives an identical revision and cursor — a read never moves them,
 *   which is what stops a client from refetching forever. Both start at 1.
 * - **Unavailable.** With `registered: false` no zone is emitted, and the zones'
 *   memos are carried forward untouched so a later reconnect continues the
 *   counters instead of restarting them.
 * @param input - tasks, facts, previous state and the caller's clock reading.
 * @throws {MyWorkError} when the placements violate the single-placement invariant.
 */
export function projectBoardSnapshot(input: BoardProjectionInput): BoardProjectionResult {
  const registered = input.registered !== false
  const facts = input.facts
  const tasks = registered ? input.tasks : []

  const bodyOf = (task: Task, order: string, stored: BoardStoredPlacement | undefined): CardBody => {
    const fact = facts?.get(task.id)
    // A reason belongs to the state it was given for: once the task left that
    // state, the old reason would explain the wrong thing.
    const moveReason = stored !== undefined && stored.exactState === task.state ? stored.reason : undefined
    // `attention` is "absent everywhere else" by contract, so a fact attached to
    // a task in any other state is dropped rather than shown.
    const attention = task.state === 'needs-attention' ? fact?.attention : undefined
    return {
      viewId: input.viewId,
      taskId: task.id,
      zone: projectTaskZone(task.state),
      exactState: task.state,
      ...(attention === undefined ? {} : { attention }),
      order,
      title: task.title,
      ...(task.priority === undefined ? {} : { priority: task.priority }),
      ...(task.roleRequirement === undefined ? {} : { roleId: task.roleRequirement }),
      ...(task.assignee === undefined ? {} : { assignee: task.assignee }),
      ...(task.activeAttemptId === undefined ? {} : { activeAttemptId: task.activeAttemptId }),
      ...(fact?.attemptCount === undefined ? {} : { attemptCount: fact.attemptCount }),
      dependsOn: Object.freeze([...task.dependsOn]),
      ...(task.epicId === undefined ? {} : { epicId: task.epicId }),
      ...(task.completedAt === undefined ? {} : { completedAt: task.completedAt }),
      ...(moveReason === undefined || moveReason === '' ? {} : { moveReason }),
    }
  }

  // Place first, order second: the single-placement check must see every task,
  // duplicated ids included, before anything is sorted.
  const grouped = new Map<BoardZone, Task[]>()
  for (const zone of BOARD_ZONES) if (isTaskZone(zone)) grouped.set(zone, [])
  for (const task of tasks) grouped.get(projectTaskZone(task.state))?.push(task)

  const bodies = new Map<BoardZone, readonly CardBody[]>()
  const flat: BoardPlacement[] = []
  for (const [zone, members] of grouped) {
    const zoneBodies = orderZone(zone, members, input.placements).map(entry => bodyOf(entry.task, entry.order, entry.stored))
    bodies.set(zone, zoneBodies)
    for (const body of zoneBodies) flat.push({ ...body, columnRevision: 0, boardRevision: 0 })
  }
  const placed = assertSinglePlacement(
    flat,
    defineOperationMeta({ operationId: 'board-projection', correlationId: input.viewId === '' ? 'board' : input.viewId }),
  )
  if (!placed.ok) {
    throw new MyWorkError(placed.error.code, placed.error.message, { details: placed.error.details })
  }

  const previous = input.previous
  const memos: Partial<Record<BoardZone, BoardZoneMemo>> = { ...previous?.zones }
  let anyZoneChanged = false
  const pending: { readonly zone: BoardZone; readonly zoneBodies: readonly CardBody[]; readonly memo: BoardZoneMemo }[] = []
  // Fingerprints first: the board revision has to be known before a card can
  // carry it, and it depends on every zone and on the envelope.
  if (registered) {
    for (const zone of BOARD_ZONES) {
      const zoneBodies = bodies.get(zone)
      if (zoneBodies === undefined) continue // `ideas`: not a task zone
      const fingerprint = fingerprintOf(JSON.stringify(zoneBodies))
      const before = memos[zone]
      const memo: BoardZoneMemo =
        before !== undefined && before.fingerprint === fingerprint
          ? before
          : Object.freeze({ fingerprint, columnRevision: (before?.columnRevision ?? 0) + 1 })
      if (memo !== before) anyZoneChanged = true
      memos[zone] = memo
      pending.push({ zone, zoneBodies, memo })
    }
  }

  const panelState = panelStateFor({
    registered,
    read: input.degraded === undefined ? 'ok' : input.degraded.reason === 'adapter-unavailable' ? 'failed' : 'partial',
    cardCount: tasks.length,
    ...(input.recovery === undefined ? {} : { recovery: input.recovery }),
    ...(input.paused === undefined ? {} : { paused: input.paused }),
  })
  // Whether the board accepts moves is part of the envelope: a board that gains
  // its store must tell a client holding the old cursor to refetch, or the
  // client would stay read-only until some card happened to change.
  const envelopeFingerprint = fingerprintOf(
    JSON.stringify([panelState, input.workspaceId ?? null, input.degraded ?? null, input.moves !== undefined]),
  )
  const changed = anyZoneChanged || previous === undefined || previous.envelopeFingerprint !== envelopeFingerprint
  const boardRevision = previous === undefined ? 1 : changed ? previous.boardRevision + 1 : previous.boardRevision

  const zones: BoardSnapshotZone[] = pending.map(({ zone, zoneBodies, memo }) =>
    Object.freeze({
      zone,
      columnRevision: memo.columnRevision,
      cards: Object.freeze(
        zoneBodies.map(body => Object.freeze({ ...body, columnRevision: memo.columnRevision, boardRevision })),
      ),
    }),
  )
  const snapshot: BoardSnapshot = Object.freeze({
    viewId: input.viewId,
    ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
    boardRevision,
    cursor: cursorOf(input.epoch, boardRevision),
    panelState,
    zones: Object.freeze(zones),
    ...(input.degraded === undefined ? {} : { degraded: input.degraded }),
    ...(input.moves === undefined ? {} : { moves: input.moves }),
    generatedAt: input.at,
  })
  const state: BoardProjectionState = Object.freeze({
    boardRevision,
    envelopeFingerprint,
    zones: Object.freeze(memos),
  })
  return Object.freeze({ snapshot, state })
}
