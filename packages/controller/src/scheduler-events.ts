/**
 * Inventory of the producers behind the nine §16.2 scheduler events (§6, §10.3).
 *
 * §16.2 closes the list of events that can ask for a tick
 * (`packages/contracts/src/scheduler.ts:119-150`) and the service rejects a
 * tenth one as a programming error (`packages/scheduler/src/service.ts:511-527`,
 * the `requireKick` refusal at `:520`).
 * This module records, per event, **who would perform the transition** that
 * produces it — and it records the truth of this deployment. Steps 6 and 7 gave
 * five of the nine a producer: the attempt launch runs an admitted attempt and, on
 * its way out, either records the run's session as an idle instance (`agent.idle`)
 * or settles the attempt as failed (`agent.failed`); the review path walks a
 * settled attempt's task into `awaiting-review` (`review.requested`) and rules on
 * the claim it queued (`review.rejected`); and the integrator's finalization is
 * the transition that closes the dependencies waiting on a task
 * (`dependency.closed`). The other four are still `{ kind: 'none', why }`, and
 * {@link producedSchedulerEvents} names exactly the five.
 *
 * A producer verdict names the **transition**, not a delivery: nothing in
 * `packages/**` calls `.kick(...)`, so the events are still not handed to the
 * service, and the ticks that do run are §16.1's startup reconcile and §16.2's
 * safety reconcile. Each `why` names the path that exists and the `file:line`
 * anchor that carries it, or states that no path exists at all; the test beside
 * this module re-derives every anchor from the file it names, so a verdict cannot
 * rot into a stale claim.
 *
 * The record is **total by construction**:
 * `Readonly<Record<SchedulerEventType, SchedulerEventProducer>>` fails
 * compilation when the contract gains a tenth event, so an event can never be
 * silently absent here. Only a new verdict may be added — never a producer that
 * does not exist.
 *
 * **Map for future producers, not existing producers.** The platform already
 * emits events MyWork could subscribe to (anchors recorded in §6 of
 * `.work/plan-v0.3/evidence/runtime-composition-arming.md`, verified there
 * against the DSH checkout — not re-verified from this module): `agent/status`
 * (`core/agent-loop/src/agent.ts:150`), `agent/error` (`:248`),
 * `session/disposed` (`core/session/src/index.ts:1174`), `hmr/reload`
 * (`boot/hmr/src/index.ts:578`), `settings/document-updated`
 * (`settings/settings/src/index.ts:317,337`), `app-boot/config-reload`
 * (`boot/app-boot/src/index.ts:300`), `plugin-manager/changed`
 * (`boot/plugin-manager/src/index.ts:788`) — and nothing in this repository
 * subscribes to any of them: there is no `ctx.on(` and no `ctx.emit(` anywhere in
 * `packages/**`. A second carrier is wired no further: the durable outbox is
 * written (`packages/planner/src/service.ts:429`) and readable
 * (`packages/storage/src/outbox.ts:100`, `packages/storage/src/store.ts:192`),
 * but no production reader drains it. Neither surface is connected in this step,
 * and neither may be read as a producer that already exists.
 * @module
 */

import { SCHEDULER_EVENT_TYPES, type SchedulerEventType } from '@dsh-mywork/contracts'

/**
 * What performs the transition behind one event.
 *
 * `producer` names the owner and the `file:line` that performs it; `none` states
 * why no such call exists. The union has no third arm on purpose: "not checked
 * yet" is not a verdict this inventory is allowed to record.
 */
export type SchedulerEventProducer =
  | { readonly kind: 'producer'; readonly owner: string; readonly at: string }
  | { readonly kind: 'none'; readonly why: string }

/**
 * Freeze every verdict, then the record, so a reader cannot rewrite the
 * inventory it reads.
 *
 * The parameter type is what makes the record total: a caller that omits an
 * event, or adds one the contract does not list, is a compile error rather than
 * a runtime hole.
 * @param producers - the complete record of verdicts.
 * @returns the same record, with each verdict frozen as well.
 */
function frozenInventory(
  producers: Record<SchedulerEventType, SchedulerEventProducer>,
): Readonly<Record<SchedulerEventType, SchedulerEventProducer>> {
  for (const producer of Object.values(producers)) Object.freeze(producer)
  return Object.freeze(producers)
}

/**
 * Every §16.2 event, with the producer that performs its transition — or the
 * exact reason none exists. Five producers today: see the module doc.
 */
export const SCHEDULER_EVENT_PRODUCERS: Readonly<Record<SchedulerEventType, SchedulerEventProducer>> =
  frozenInventory({
    'task.created': {
      kind: 'none',
      why:
        'PRODUCER-UNREACHABLE: the capture path exists — `packages/planner/src/service.ts:576` mutates the plan through '
        + '`packages/beads-adapter/src/adapter.ts:910` — but no production caller reaches it: '
        + '`Planner.stage/submit/apply` run only in tests, and `TaskGraphPort.createTask` does not exist.',
    },
    'task.ready': {
      kind: 'none',
      why:
        'PRODUCER-UNREACHABLE: the `ready` transition now has a production writer — the reject flow reopens the '
        + 'task (`R-81б`, `packages/execution/src/review-queue.ts:2367`) — and removal of the falsifier\'s finding '
        + '`X2` is exactly this sentence rather than the old one, which said no caller anywhere targets `ready`. '
        + 'What is still absent is a production *namer* of the event: a `producer` verdict is held to an anchor '
        + 'line that carries the event literal in code, and `task.ready` is named only by the contracts union '
        + '(`packages/contracts/src/scheduler.ts:123`) and by this inventory — readiness itself is derived by the '
        + 'Beads backend (`packages/beads-adapter/src/mapping.ts:130` maps `open` to `ready`). Recorded as a '
        + 'vocabulary limitation, not a missing path.',
    },
    'dependency.closed': {
      kind: 'producer',
      owner:
        'the integration path (`integration.ts` → `Integrator.finalize` → the revision-guarded `graph.transition` to '
        + '`done` at `packages/execution/src/integrator.ts:1104`): finalizing a task is the transition that closes the '
        + 'dependencies waiting on it, and the record of the integration carries the event that transition produces',
      at: 'packages/controller/src/integration.ts:125',
    },
    'review.requested': {
      kind: 'producer',
      owner:
        'the review path (`review-launch.ts` → `ReviewLaunch.afterSettle`): a settled successful attempt walks its '
        + 'task `executing` → `awaiting-review` — the branch at `packages/core/src/task.ts:378` — and the record of '
        + 'the walk carries the event that transition produces',
      at: 'packages/controller/src/review-launch.ts:114',
    },
    'review.rejected': {
      kind: 'producer',
      owner:
        'the review path (`review-launch.ts` → `ReviewLaunch.rule` → `ReviewQueue.rejectReview`, declared at '
        + '`packages/execution/src/review-queue.ts:2093`): a refusal settles the claim as `rejected` and reopens the '
        + 'task, and the record of the ruling carries the event that settlement produces',
      at: 'packages/controller/src/review-launch.ts:115',
    },
    'agent.idle': {
      kind: 'producer',
      owner:
        'the attempt launch path (`attempt-launch.ts` → `Worker.runAttempt` → `saga.settle`): a completed run '
        + 'binds the session the runtime reported as an idle instance — the transition is the `bind` with '
        + "`resource: 'idle'` in `packages/controller/src/attempt-launch.ts`, and the correspondence it is "
        + 'recorded through is what the anchor here names',
      at: 'packages/controller/src/attempt-launch.ts:112',
    },
    'agent.failed': {
      kind: 'producer',
      owner:
        'the attempt launch path (`attempt-launch.ts` → `Worker.runAttempt` → `Worker.refuse`, the refusal at '
        + '`packages/execution/src/worker.ts:893` settling through `saga.settle`, declared at '
        + '`packages/execution/src/service.ts:1308`): a run that fails settles the attempt as `failed`, and the '
        + 'launch records the event that settlement produces',
      at: 'packages/controller/src/attempt-launch.ts:113',
    },
    'config.changed': {
      kind: 'none',
      why:
        'PRODUCER-UNREACHABLE: the only in-repository mutator of the state a tick reads is `CatalogObservation.refresh()` '
        + '(`packages/controller/src/catalog-observation.ts:134`), consumed at '
        + '`packages/controller/src/scheduler-state.ts:131`; `refresh()` has no production caller — tests are its only '
        + 'callers.',
    },
    'workspace.enabled': {
      kind: 'none',
      why:
        'NO-PRODUCER: there is no such path at all. `TeamStateStore` is read-only '
        + '(`packages/controller/src/team-state.ts:124`): it exposes `workspaces()` and `agents()` and no writer; the '
        + 'stored row is read (`packages/controller/src/team-state.ts:562`) but nothing inserts it — the module states '
        + '"This slice composes the read; it does not compose the writer" (`packages/controller/src/team-state.ts:69`).',
    },
  })

/**
 * Events whose verdict names a producer that performs the transition, in §16.2
 * order. Today `dependency.closed`, `review.requested`, `review.rejected`,
 * `agent.idle` and `agent.failed`: {@link SCHEDULER_EVENT_PRODUCERS} is the
 * evidence.
 */
export function producedSchedulerEvents(): readonly SchedulerEventType[] {
  return Object.freeze(SCHEDULER_EVENT_TYPES.filter(event => SCHEDULER_EVENT_PRODUCERS[event].kind === 'producer'))
}

/**
 * Events with no producer, in §16.2 order. Today four of them — `task.created`,
 * `task.ready`, `config.changed` and `workspace.enabled` — which is why the armed
 * scheduler is timer-only for everything but a settled attempt, a ruled review
 * and a finalized integration.
 */
export function unproducedSchedulerEvents(): readonly SchedulerEventType[] {
  return Object.freeze(SCHEDULER_EVENT_TYPES.filter(event => SCHEDULER_EVENT_PRODUCERS[event].kind === 'none'))
}
