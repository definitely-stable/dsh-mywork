/**
 * Compile-time proof that a rezone cannot name a state the board does not own
 * (B-06 step 1 (г)).
 *
 * Not part of the published entry: `tsdown` builds `index.ts` only, while the
 * package's `typecheck` covers every file under `src`, so each
 * `@ts-expect-error` below fails the build the moment the line it guards starts
 * to compile. `tests/board-rezone.test.mjs` pins that these guards exist.
 * @module
 */

import type { RezoneTarget } from './board.ts'

/** A state the board owns compiles. */
export const ownedTarget: RezoneTarget = 'blocked'

// @ts-expect-error `done` is produced by integration, never by a drop.
export const doneTarget: RezoneTarget = 'done'

// @ts-expect-error `assigned` is reachable only through admission.
export const admittedTarget: RezoneTarget = 'assigned'

// @ts-expect-error `needs-attention` is entered with a trigger, never by a drop.
export const attentionTarget: RezoneTarget = 'needs-attention'
