/**
 * Panel dictionaries (B-29): a closed key set in Russian and English.
 *
 * The platform's locale service owns the active language; this module only
 * supplies the words. The platform ships eight built-in locales
 * (`de,en,es,fr,ja,pt,ru,zh`, P-14 / W1 05) and MyWork writes two dictionaries:
 *
 *   - `ru` is **native** — Russian readers get the Russian dictionary;
 *   - `en` is the **declared fallback** — every other platform locale
 *     (`de,es,fr,ja,pt,zh`) deliberately shares the English dictionary, and an
 *     unsupported language also resolves to English. The fallback is a policy
 *     statement in {@link DICTIONARIES}, not an accidental miss in a lookup.
 *
 * A key outside the dictionary is a compile error, and at runtime it is
 * rendered as the key itself — visibly wrong rather than silently empty.
 * @module
 */

import type {
  AttentionAction,
  AttentionEvidence,
  AttentionRefusalReason,
  BoardFactProvenance,
  EvidenceDisplayKind,
  NeedsAttentionReason,
  RezoneTarget,
  TaskState,
} from '@dsh-mywork/contracts'
import type { BoardLane } from './board/lanes.ts'
import type { DropRefusal } from './board/moves.ts'

/** Locale namespace the dictionaries are registered under. */
export const NS = 'dsh-mywork.web'

/**
 * The eight built-in platform locales (DSH 0.2.2, W1 05). The registration
 * payload below carries words for each of them, so the fallback is declared per
 * platform locale instead of being discovered when a lookup misses.
 */
export const PLATFORM_LOCALES = ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'] as const

/** One of the platform's built-in locales. */
export type PlatformLocale = (typeof PLATFORM_LOCALES)[number]

/** Locale every non-native language resolves to: the panel must never blank. */
export const FALLBACK_LANGUAGE: PlatformLocale = 'en'

/** Languages MyWork writes natively; all other platform locales use the fallback. */
export const NATIVE_LOCALES = ['en', 'ru'] as const

/** One dictionary: every key the panel renders. */
export interface Dictionary {
  readonly 'entry.label': string
  readonly 'board.title': string
  readonly 'board.subtitle': string
  readonly 'status.live': string
  readonly 'status.connecting': string
  readonly 'status.reconnecting': string
  readonly 'status.offline': string
  readonly 'status.error': string
  readonly 'status.reconnecting.detail': string
  readonly 'status.retryAt': string
  readonly 'status.retrySoon': string
  readonly 'state.error.title': string
  readonly 'state.error.body': string
  readonly 'status.revision': string
  readonly 'status.updated': string
  readonly 'flow.all': string
  readonly 'flow.previous': string
  readonly 'flow.next': string
  readonly 'card.priority.short': string
  readonly 'details.title': string
  readonly 'details.move': string
  readonly 'flow.label': string
  readonly 'flow.total': string
  readonly 'flow.exits': string
  readonly 'lane.empty': string
  readonly 'lane.stale': string
  readonly 'lane.count': string
  readonly 'lane.focus': string
  readonly 'lane.unfocus': string
  readonly 'card.attempts': string
  readonly 'card.priority': string
  readonly 'card.role': string
  readonly 'card.holder': string
  readonly 'card.waiting': string
  readonly 'card.dependsOn': string
  readonly 'card.finished': string
  readonly 'details.state': string
  readonly 'details.holder': string
  /** T10 review fix F7: distinct labels for the three attempt rows. */
  readonly 'details.activeAttempt': string
  readonly 'details.attemptId': string
  readonly 'details.attemptStatus': string
  readonly 'details.epic': string
  readonly 'card.expand': string
  readonly 'card.collapse': string
  readonly 'banner.degraded.title': string
  readonly 'banner.degraded.body': string
  readonly 'banner.degraded.never': string
  readonly 'banner.partial.body': string
  readonly 'banner.reconcile.body': string
  readonly 'banner.recovery.title': string
  readonly 'banner.recovery.body': string
  readonly 'banner.paused.title': string
  readonly 'banner.paused.body': string
  readonly 'banner.retry': string
  readonly 'state.loading': string
  readonly 'state.unavailable.title': string
  readonly 'state.unavailable.body': string
  readonly 'state.offline.title': string
  readonly 'state.offline.body': string
  readonly 'state.empty.title': string
  readonly 'state.empty.body': string
  readonly 'boardFail.notMounted.title': string
  readonly 'boardFail.notMounted.body': string
  readonly 'boardFail.degraded.title': string
  readonly 'boardFail.degraded.body': string
  readonly 'boardFail.unauthorized.title': string
  readonly 'boardFail.unauthorized.body': string
  readonly 'boardFail.forbidden.title': string
  readonly 'boardFail.forbidden.body': string
  readonly 'boardFail.locked.title': string
  readonly 'boardFail.locked.body': string
  readonly 'boardFail.timeout.title': string
  readonly 'boardFail.timeout.body': string
  readonly 'time.now': string
  readonly 'time.minutes': string
  readonly 'time.hours': string
  readonly 'time.days': string
  readonly 'card.reason': string
  readonly 'move.open': string
  readonly 'move.hint': string
  readonly 'move.title': string
  readonly 'move.to': string
  readonly 'move.reason': string
  readonly 'move.cancel': string
  readonly 'move.confirm': string
  readonly 'move.none': string
  readonly 'move.targets': string
  readonly 'move.needsReason': string
  readonly 'move.leavesBoard': string
  readonly 'move.order': string
  readonly 'move.up': string
  readonly 'move.down': string
  readonly 'notice.moved': string
  readonly 'notice.reordered': string
  readonly 'move.keys': string
  readonly 'move.sending': string
  readonly 'notice.refused': string
  readonly 'notice.partial': string
  readonly 'move.final': string
  readonly 'notice.dismiss': string
  // Resolving a card that needs a human (T08-F2). The action names, the missing
  // evidence and the refusal discriminants are typed records below, so a new
  // catalogue row or token is a compile error until it has words.
  readonly 'attention.actions.title': string
  readonly 'attention.note': string
  readonly 'attention.note.required': string
  readonly 'attention.cancel': string
  readonly 'attention.confirm': string
  readonly 'attention.sending': string
  readonly 'attention.resolved': string
  readonly 'attention.refused': string
  readonly 'attention.unknown': string
  readonly 'attention.unknown.body': string
  readonly 'attention.unrecorded': string
  readonly 'attention.unrecorded.body': string
  readonly 'attention.missing.title': string
  readonly 'attention.none': string
  readonly 'attention.reason': string
  readonly 'attention.source': string
  readonly 'attention.source.recorded': string
  readonly 'attention.source.derived': string
  readonly 'attention.source.unrecorded': string
  readonly 'attention.decisionId': string
  readonly 'attention.derived': string
  readonly 'attention.integration-committed': string
  readonly 'attention.waiting': string
  readonly 'attention.decision.title': string
  readonly 'attention.decision.loading': string
  readonly 'attention.decision.question': string
  readonly 'attention.decision.answer': string
  readonly 'attention.decision.reason': string
  readonly 'attention.decision.recorded': string
  readonly 'attention.decision.none': string
  readonly 'attention.decision.unavailable': string
  // Card details and live session links (T10). The fact-state words, the
  // evidence display classes and the provenance names are typed records below,
  // so a new state or source is a compile error until it has words.
  readonly 'card.session': string
  readonly 'session.open': string
  readonly 'session.active': string
  readonly 'session.inactive': string
  readonly 'session.state.available': string
  readonly 'session.state.loading': string
  readonly 'session.state.archived': string
  readonly 'session.state.unavailable': string
  readonly 'session.state.unverified': string
  readonly 'session.reason.live': string
  readonly 'session.reason.attempt-settled': string
  readonly 'session.reason.session-gone': string
  readonly 'session.reason.liveness-unknown': string
  readonly 'session.reason.inactive': string
  readonly 'details.attemptCount': string
  readonly 'details.attemptState': string
  readonly 'details.live': string
  readonly 'details.settled': string
  readonly 'details.review': string
  readonly 'details.reviewState': string
  readonly 'details.decision': string
  readonly 'details.decisionState': string
  readonly 'details.decisionChoice': string
  readonly 'details.integration': string
  readonly 'details.integrationState': string
  readonly 'details.integrationHead': string
  readonly 'details.provenance': string
  readonly 'details.provenance.attempt': string
  readonly 'details.provenance.review': string
  readonly 'details.provenance.decision': string
  readonly 'details.provenance.integration': string
  readonly 'details.provenance.evidence': string
  readonly 'details.provenance.sessions': string
  readonly 'evidence.title': string
  readonly 'evidence.load': string
  readonly 'evidence.loading': string
  readonly 'evidence.refused': string
  readonly 'evidence.unavailable': string
  readonly 'evidence.at': string
  readonly 'deepLink.notFound': string
  readonly 'deepLink.archived': string
  readonly 'deepLink.absent': string
  // Multiselect, bulk moves, and search/filter (T12).
  readonly 'selection.count': string
  readonly 'selection.scope': string
  readonly 'selection.scopeAll': string
  readonly 'selection.limit': string
  readonly 'selection.truncated': string
  readonly 'selection.selectAll': string
  readonly 'selection.clear': string
  readonly 'selection.cleared': string
  readonly 'selection.toggle': string
  readonly 'selection.announced': string
  readonly 'bulk.move': string
  readonly 'bulk.title': string
  readonly 'bulk.none': string
  readonly 'bulk.sending': string
  readonly 'bulk.retry': string
  readonly 'bulk.dismiss': string
  readonly 'bulk.summary': string
  readonly 'bulk.outcome.succeeded': string
  readonly 'bulk.outcome.replayed': string
  readonly 'bulk.outcome.refused': string
  readonly 'bulk.outcome.unknown': string
  readonly 'search.label': string
  readonly 'search.placeholder': string
  readonly 'search.clear': string
  readonly 'search.empty': string
}

/** Refusal codes the panel words (see `KNOWN_REFUSALS`), plus the catch-all. */
export type RefusalCode =
  | 'STALE_COLUMN_REVISION'
  | 'STALE_REVISION'
  | 'TASK_CONFLICT'
  | 'ADMISSION_REQUIRED'
  | 'TARGET_STATE_REQUIRED'
  | 'REASON_REQUIRED'
  | 'ADAPTER_UNAVAILABLE'
  | 'CONTRACT_MISMATCH'
  | 'LEASE_LOST'
  | 'auth'
  | 'offline'
  | 'partial'
  | 'other'

/** Every dictionary key. */
export type DictionaryKey = keyof Dictionary

type LaneWords = Readonly<Record<`lane.${BoardLane}`, string>>
type LaneHints = Readonly<Record<`lane.${BoardLane}.hint`, string>>
type StateWords = Readonly<Record<`state.${TaskState}`, string>>
type AttentionWords = Readonly<Record<`attention.${NeedsAttentionReason}`, string>>
type AttentionActionWords = Readonly<Record<`attention.action.${AttentionAction}`, string>>
type AttentionMissingWords = Readonly<Record<`attention.missing.${AttentionEvidence}`, string>>
type AttentionRefusalWords = Readonly<Record<`attention.refusal.${AttentionRefusalReason | 'other'}`, string>>
type DropWords = Readonly<Record<`drop.${DropRefusal}`, string>>
type RefusalWords = Readonly<Record<`refusal.${RefusalCode}`, string>>
type ReasonHints = Readonly<Record<`move.reason.${RezoneTarget}`, string>>

/** The attempt lifecycle's words (T10): one per §18.2 state. */
type AttemptStateWords = Readonly<Record<
  | 'attemptState.created' | 'attemptState.leased' | 'attemptState.starting' | 'attemptState.running'
  | 'attemptState.waiting-human' | 'attemptState.settling' | 'attemptState.completed' | 'attemptState.failed'
  | 'attemptState.timed-out' | 'attemptState.cancelled' | 'attemptState.revoked' | 'attemptState.stale',
  string
>>
/** The review lifecycle's words (T10): one per §18.3 state. */
type ReviewStateWords = Readonly<Record<
  | 'reviewState.queued' | 'reviewState.claimed' | 'reviewState.reviewing' | 'reviewState.approved'
  | 'reviewState.rejected' | 'reviewState.needs-evidence' | 'reviewState.escalated' | 'reviewState.cancelled',
  string
>>
/** The decision lifecycle's words (T10): one per decision state. */
type DecisionStateWords = Readonly<Record<
  'decisionState.pending' | 'decisionState.answered' | 'decisionState.expired' | 'decisionState.cancelled',
  string
>>
/** The integration ledger's words (T10): one per ledger state, shown as-is. */
type IntegrationStateWords = Readonly<Record<
  | 'integrationState.landing' | 'integrationState.landed' | 'integrationState.gated'
  | 'integrationState.cancelled' | 'integrationState.done' | 'integrationState.needs-attention',
  string
>>
/** The evidence display classes (T10): one word per class. */
type EvidenceKindWords = Readonly<Record<`evidence.kind.${EvidenceDisplayKind}`, string>>
/** The fact provenance names (T10): one word per owning source. */
type ProvenanceWords = Readonly<Record<`provenance.${BoardFactProvenance}`, string>>

/** The full word set of one language. */
export type Words = Dictionary
  & LaneWords
  & LaneHints
  & StateWords
  & AttentionWords
  & AttentionActionWords
  & AttentionMissingWords
  & AttentionRefusalWords
  & DropWords
  & RefusalWords
  & ReasonHints
  & AttemptStateWords
  & ReviewStateWords
  & DecisionStateWords
  & IntegrationStateWords
  & EvidenceKindWords
  & ProvenanceWords

/** Any key of {@link Words}. */
export type WordKey = keyof Words

const en: Words = {
  'entry.label': 'My Work',
  'board.title': 'My Work',
  'board.subtitle': 'Tasks, progress and decisions',
  'status.live': 'Live',
  'status.connecting': 'Connecting',
  'status.reconnecting': 'Reconnecting',
  'status.offline': 'Not reachable',
  'status.error': 'Permanent error',
  'status.reconnecting.detail': 'attempt {n}',
  'status.retryAt': 'last try {t}',
  'status.retrySoon': 'retrying shortly',
  'state.error.title': 'MyWork refused the board request',
  'state.error.body': 'The controller answered with a permanent error (for example an expired token or a foreign origin). Fix the cause, then retry.',
  'status.revision': 'Revision {n}',
  'status.updated': 'Updated {t}',
  'flow.all': 'All statuses',
  'flow.previous': 'Scroll to previous columns',
  'flow.next': 'Scroll to next columns',
  'card.priority.short': 'Priority {n}',
  'details.title': 'Task details',
  'details.move': 'Change status',
  'flow.label': 'Task flow',
  'flow.total': '{n} tasks',
  'flow.exits': 'Off the flow',
  'lane.empty': 'Nothing here',
  'lane.stale': 'As of the snapshot',
  'lane.count': '{n} in {lane}',
  'lane.focus': 'Show only {lane}',
  'lane.unfocus': 'Show all lanes',
  'card.attempts': '{n} attempts',
  'card.priority': 'Priority {n} of {max}',
  'card.role': 'Role',
  'card.holder': 'Held by {who}',
  'card.waiting': 'Waits on {n}',
  'card.dependsOn': 'Depends on',
  'card.finished': 'Finished {t}',
  'details.state': 'State',
  'details.holder': 'Held by',
  'details.activeAttempt': 'Active attempt',
  'details.attemptId': 'Attempt id',
  'details.attemptStatus': 'Attempt status',
  'details.epic': 'Epic',
  'card.expand': 'Show details',
  'card.collapse': 'Hide details',
  'banner.degraded.title': 'Showing the last snapshot',
  'banner.degraded.body': 'The task graph is not answering. Cards are as of {t} and may be out of date.',
  'banner.degraded.never': 'The task graph is not answering, and nothing has been read from it yet.',
  'banner.partial.body': 'This task graph cannot list every task. Running, reviewed and finished work is missing.',
  'banner.reconcile.body': 'MyWork and the task graph disagree. Cards are as of {t} until reconciliation finishes.',
  'banner.recovery.title': 'Recovering',
  'banner.recovery.body': 'The controller is restoring attempts after a restart.',
  'banner.paused.title': 'Admission paused',
  'banner.paused.body': 'No new attempts start until admission resumes. Running work continues.',
  'banner.retry': 'Retry now',
  'state.loading': 'Loading the board',
  'state.unavailable.title': 'No task graph connected',
  'state.unavailable.body': 'MyWork is running, but no task-graph adapter is registered for this workspace. Connect Beads and the board fills in on its own.',
  'state.offline.title': 'The board cannot reach MyWork',
  'state.offline.body': 'The controller did not answer. Check that the MyWork plugin is enabled, then retry.',
  'state.empty.title': 'No tasks on this board',
  'state.empty.body': 'The task graph is connected. Cancelled and replaced tasks stay in its history; other tasks appear here.',
  'boardFail.notMounted.title': 'MyWork is not mounted here',
  'boardFail.notMounted.body': 'The controller half of MyWork is not mounted in this profile, so the board route does not exist. Enable the MyWork controller row, then retry.',
  'boardFail.degraded.title': 'The board cannot be read',
  'boardFail.degraded.body': 'The snapshot route failed on the host side. The panel is not empty — it is unavailable. Retry after the controller recovers.',
  'boardFail.unauthorized.title': 'Sign in to see the board',
  'boardFail.unauthorized.body': 'The board route refused the request with 401. Sign in to this GUI session, then retry.',
  'boardFail.forbidden.title': 'This page may not read the board',
  'boardFail.forbidden.body': 'The board route refused the request with 403 — this browser or origin is not allowed. Check the Host/Origin fence, then retry.',
  'boardFail.locked.title': 'The board is locked',
  'boardFail.locked.body': 'The host answered 423: admission is paused or another controller owns the board. Retry when the lock is released.',
  'boardFail.timeout.title': 'The board did not answer in time',
  'boardFail.timeout.body': 'The capability probe timed out before the snapshot route answered. Check that the GUI host is running, then retry.',
  'time.now': 'just now',
  'time.minutes': '{n} min ago',
  'time.hours': '{n} h ago',
  'time.days': '{n} d ago',
  'card.reason': 'Why',
  'move.open': 'Move “{title}”',
  'move.hint': 'Move (M) · reorder with Alt+↑ / Alt+↓',
  'move.title': 'Move card',
  'move.to': 'To {state}',
  'move.reason': 'Reason for the move',
  'move.reason.planned': 'What it waits for before it can start',
  'move.reason.ready': 'Why it can start now',
  'move.reason.blocked': 'What it is waiting on — another task, a decision, a key…',
  'move.reason.cancelled': 'Why it is no longer needed',
  'move.cancel': 'Cancel',
  'move.confirm': 'Move',
  'move.none': 'This card moves with its run, its review or its own command, not by hand. It can still be reordered.',
  'move.targets': 'Where to',
  'move.needsReason': 'needs a reason',
  'move.leavesBoard': 'Leaves the board',
  'move.order': 'Order in the lane',
  'move.up': 'Move up',
  'move.down': 'Move down',
  'notice.moved': '“{title}” is now {state}',
  'notice.reordered': '“{title}” moved to position {n} of {of}',
  'move.keys': 'M opens the move menu. Alt+Up and Alt+Down reorder the card in its lane.',
  'move.sending': 'Moving…',
  'notice.refused': '“{title}” did not move',
  'notice.partial': '“{title}” changed state, but not its place',
  'move.final': 'This card is finished: nothing moves it any more. It can still be reordered.',
  'drop.final': 'A finished card stays where it is.',
  'refusal.partial': 'Its state changed in the task graph, but MyWork could not save its place or the reason. It now sits at the end of its lane.',
  'notice.dismiss': 'Dismiss',
  'attention.actions.title': 'Resolve',
  'attention.action.retry': 'Retry',
  'attention.action.abandon': 'Cancel the work',
  'attention.action.fail': 'Record as failed',
  'attention.note': 'Why (recorded in the audit)',
  'attention.note.required': 'This action needs a reason',
  'attention.cancel': 'Cancel',
  'attention.confirm': 'Confirm',
  'attention.sending': 'Sending…',
  'attention.resolved': '“{title}” is now {state}',
  'attention.refused': '“{title}” was not resolved',
  'attention.unknown': 'Not confirmed',
  'attention.unknown.body': 'The answer did not arrive. The board settles it on the next read.',
  'attention.unrecorded': 'MyWork did not record why this card needs attention',
  'attention.unrecorded.body': 'Only cancelling is offered, because it needs no reason. Recovery must record the trigger.',
  'attention.missing.title': 'Not available yet:',
  'attention.none': 'No resolution is offered for this card right now.',
  'attention.reason': 'Why it needs attention',
  'attention.source': 'Trigger',
  'attention.source.recorded': 'recorded by MyWork',
  'attention.source.derived': 'inferred from durable state',
  'attention.source.unrecorded': 'not recorded',
  'attention.decisionId': 'Decision',
  'attention.derived': 'inferred from the decision’s deadline',
  'attention.integration-committed': 'Integration already recorded a commit',
  'attention.waiting': 'Waiting for you',
  'attention.decision.title': 'Waiting for you',
  'attention.decision.loading': 'Loading decisions…',
  'attention.decision.question': 'Question',
  'attention.decision.answer': 'Answer',
  'attention.decision.reason': 'Why',
  'attention.decision.recorded': 'Answer recorded',
  'attention.decision.none': 'No open decision',
  'attention.decision.unavailable': 'The inbox is unavailable',
  'attention.missing.durable-reason': 'the recorded reason',
  'attention.missing.no-live-attempt': 'a finished attempt',
  'attention.missing.no-live-review': 'a closed review',
  'attention.missing.no-open-integration': 'a settled integration',
  'attention.missing.no-pending-decision': 'an answered decision',
  'attention.missing.decision-terminal': 'a closed decision',
  'attention.missing.review-terminal': 'a closed review',
  'attention.missing.integration-not-committed': 'no commit in the repository',
  'attention.refusal.not-in-attention': 'The card no longer needs attention — another command already resolved it.',
  'attention.refusal.reason-mismatch': 'The reason on screen is not the one MyWork recorded.',
  'attention.refusal.action-not-allowed': 'This trigger does not allow that action.',
  'attention.refusal.evidence-missing': 'Something this action needs is still open.',
  'attention.refusal.note-required': 'This action needs a reason.',
  'attention.refusal.integration-commit-recorded': 'Integration already recorded a commit; cancelling would misstate the repository. Resume-integration is not available in this build.',
  'attention.refusal.foreign-workspace': 'This card belongs to another workspace.',
  'attention.refusal.unknown-outcome': 'The answer was not confirmed. The board will show the result as soon as it is read again.',
  'attention.refusal.other': 'The action was refused.',
  'drop.read-only': 'This board is read-only: MyWork has no store or no task graph to write to.',
  'drop.admission': 'Work is started from Ready by admission, never by dragging.',
  'drop.locked': 'Its run, review or attention trigger moves this card.',
  'drop.illegal': 'Not a move this card can make from its state.',
  'refusal.STALE_COLUMN_REVISION': 'The board changed under you. It has been re-read — try again.',
  'refusal.STALE_REVISION': 'The task changed in the task graph first. The board has been re-read.',
  'refusal.TASK_CONFLICT': 'Not a move this task can make from its state.',
  'refusal.ADMISSION_REQUIRED': 'Work is started from Ready by admission, never by dragging.',
  'refusal.TARGET_STATE_REQUIRED': 'This lane holds more than one state — choose which one.',
  'refusal.REASON_REQUIRED': 'This move needs a reason.',
  'refusal.ADAPTER_UNAVAILABLE': 'The board cannot write right now: the task graph or MyWork’s store is not available.',
  'refusal.CONTRACT_MISMATCH': 'The board could not understand this move. Reload the page and try again.',
  'refusal.LEASE_LOST': 'Another MyWork controller owns the board now. The board has been re-read.',
  'refusal.auth': 'Your DSH session has expired or is not allowed here. Reload the page to sign in again.',
  'refusal.offline': 'MyWork did not answer, so whether the move landed is unknown. The board has been re-read.',
  'refusal.other': 'The move was refused.',
  'lane.queue': 'Queue',
  'lane.ready': 'Ready',
  'lane.active': 'In progress',
  'lane.review': 'Review',
  'lane.error': 'Needs attention',
  'lane.done': 'Done',
  'lane.closed': 'Closed',
  'lane.queue.hint': 'Planned or waiting on another task',
  'lane.ready.hint': 'Free to start',
  'lane.active.hint': 'An agent is working on it',
  'lane.review.hint': 'Being judged or merged',
  'lane.error.hint': 'Failed, rejected or waiting for you',
  'lane.done.hint': 'Accepted and complete',
  'lane.closed.hint': 'Cancelled or replaced',
  'state.draft': 'Draft',
  'state.planned': 'Planned',
  'state.ready': 'Ready',
  'state.assigned': 'Assigned',
  'state.executing': 'Executing',
  'state.awaiting-review': 'Awaiting review',
  'state.reviewing': 'Reviewing',
  'state.approved': 'Approved',
  'state.integrating': 'Integrating',
  'state.done': 'Done',
  'state.blocked': 'Blocked',
  'state.changes-requested': 'Changes requested',
  'state.failed': 'Failed',
  'state.cancelled': 'Cancelled',
  'state.superseded': 'Superseded',
  'state.needs-attention': 'Needs attention',
  'attention.reconciliation-divergence': 'MyWork and the task graph disagree about this task',
  'attention.adapter-unavailable-with-live-attempt': 'The task graph went away while an attempt was running',
  'attention.budget-exhausted': 'The budget ran out',
  'attention.human-gate-deadline-exceeded': 'A human decision is overdue',
  'attention.retry-budget-exhausted': 'Every retry is used up',
  'attention.dependency-unresolvable-after-void': 'A dependency was voided and cannot be met',
  'attention.lease-lost-without-successor': 'The controller lost its lease and nobody took over',
  'attention.attempt-stalled': 'The attempt stopped making progress',
  'attention.claim-recovery-refused': 'An interrupted claim could not be recovered',
  'attention.attempt-recovery-refused': 'A lapsed attempt could not be settled',
  'attention.attempt-end-unknown': 'A run stopped without saying how it ended',
  'attention.review-failed': 'The reviewer could not judge the change; a person must decide',
  'attention.review-escalated': 'The reviewer asked a person to decide',
  'attention.decision-delivery-unknown': 'A decision answer could not be delivered to its attempt',
  // Card details and live session links (T10).
  'card.session': 'Session',
  'session.open': 'Open session',
  'session.active': 'live now',
  'session.inactive': 'not live',
  'session.state.available': 'open the session',
  'session.state.loading': 'the session list is still loading',
  'session.state.archived': 'the session is archived',
  'session.state.unavailable': 'the Host does not list this session',
  'session.state.unverified': 'session navigation is unavailable on this page',
  'session.reason.live': 'the session is live for an unsettled attempt',
  'session.reason.attempt-settled': 'the attempt already settled',
  'session.reason.session-gone': 'the Host no longer reports the session live',
  'session.reason.liveness-unknown': 'this deployment cannot verify session liveness',
  'session.reason.inactive': 'not the live link',
  'details.attemptCount': 'Attempts',
  'details.attemptState': 'Attempt state',
  'details.live': 'live',
  'details.settled': 'settled',
  'details.review': 'Latest review',
  'details.reviewState': 'Review state',
  'details.decision': 'Latest decision',
  'details.decisionState': 'Decision state',
  'details.decisionChoice': 'Decision choice',
  'details.integration': 'Integration',
  'details.integrationState': 'Integration state',
  'details.integrationHead': 'Integrated head',
  'details.provenance': 'Where these facts came from',
  'details.provenance.attempt': 'Attempt',
  'details.provenance.review': 'Review',
  'details.provenance.decision': 'Decision',
  'details.provenance.integration': 'Integration',
  'details.provenance.evidence': 'Evidence',
  'details.provenance.sessions': 'Sessions',
  'evidence.title': 'Evidence',
  'evidence.load': 'Load body',
  'evidence.loading': 'Loading…',
  'evidence.refused': 'The server refused this body.',
  'evidence.unavailable': 'Not retrievable',
  'evidence.at': '{{t}}',
  'deepLink.notFound': 'That task is not on this board snapshot. It may be archived or outside the visible zones.',
  'deepLink.archived': 'That task is archived in the task graph, so it has no card on this board snapshot.',
  'deepLink.absent': 'That task does not exist in the task graph. Check the link or the workspace.',
  'attemptState.created': 'created',
  'attemptState.leased': 'leased',
  'attemptState.starting': 'starting',
  'attemptState.running': 'running',
  'attemptState.waiting-human': 'waiting for a person',
  'attemptState.settling': 'settling',
  'attemptState.completed': 'completed',
  'attemptState.failed': 'failed',
  'attemptState.timed-out': 'timed out',
  'attemptState.cancelled': 'cancelled',
  'attemptState.revoked': 'revoked',
  'attemptState.stale': 'stale',
  'reviewState.queued': 'queued',
  'reviewState.claimed': 'claimed',
  'reviewState.reviewing': 'reviewing',
  'reviewState.approved': 'approved',
  'reviewState.rejected': 'rejected',
  'reviewState.needs-evidence': 'needs evidence',
  'reviewState.escalated': 'escalated',
  'reviewState.cancelled': 'cancelled',
  'decisionState.pending': 'pending',
  'decisionState.answered': 'answered',
  'decisionState.expired': 'expired',
  'decisionState.cancelled': 'cancelled',
  'integrationState.landing': 'landing',
  'integrationState.landed': 'landed',
  'integrationState.gated': 'gated',
  'integrationState.cancelled': 'cancelled',
  'integrationState.done': 'done',
  'integrationState.needs-attention': 'needs attention',
  'evidence.kind.diff': 'diff',
  'evidence.kind.test': 'test',
  'evidence.kind.log': 'log',
  'evidence.kind.review': 'review',
  'evidence.kind.build': 'build',
  'evidence.kind.document': 'document',
  'evidence.kind.receipt': 'receipt',
  'evidence.kind.citation': 'citation',
  'evidence.kind.image': 'image',
  'evidence.kind.plan': 'plan',
  'evidence.kind.gate': 'gate',
  'evidence.kind.vcs': 'commit',
  'evidence.kind.benchmark': 'benchmark',
  'evidence.kind.checkpoint': 'checkpoint',
  'evidence.kind.other': 'other',
  'provenance.review-queue': 'review queue',
  'provenance.human-decisions': 'owner decisions',
  'provenance.integration-ledger': 'integration ledger',
  'provenance.instance-bindings': 'session bindings',
  'provenance.liveness-unknown': 'session bindings (liveness unavailable)',
  'provenance.unavailable': 'unavailable',
  'selection.count': '{n} selected',
  'selection.scope': 'Scope: {scope}',
  'selection.scopeAll': 'Multiple lanes',
  'selection.limit': 'Batch limit: {max} cards',
  'selection.truncated': 'Selected first {max} of {total} cards (batch limit)',
  'selection.selectAll': 'Select all in {lane}',
  'selection.clear': 'Clear selection',
  'selection.cleared': 'Selection cleared.',
  'selection.toggle': 'Select “{title}”',
  'selection.announced': '{n} selected ({scope})',
  'bulk.move': 'Move selected ({n})',
  'bulk.title': 'Move {n} cards',
  'bulk.none': 'No common move target is legal for all selected cards.',
  'bulk.sending': 'Moving {n} cards…',
  'bulk.retry': 'Retry failed',
  'bulk.dismiss': 'Dismiss results',
  'bulk.summary': 'Bulk move to {state}: {succeeded} moved, {replayed} replayed, {refused} refused, {unknown} unconfirmed.',
  'bulk.outcome.succeeded': 'Moved',
  'bulk.outcome.replayed': 'Already applied',
  'bulk.outcome.refused': 'Refused',
  'bulk.outcome.unknown': 'Unconfirmed',
  'search.label': 'Filter tasks',
  'search.placeholder': 'Filter by title or id (/)',
  'search.clear': 'Clear filter',
  'search.empty': 'No tasks match “{query}”.',
}

const ru: Words = {
  'entry.label': 'Моя работа',
  'board.title': 'Моя работа',
  'board.subtitle': 'Задачи, ход работы и решения',
  'status.live': 'В эфире',
  'status.connecting': 'Подключение',
  'status.reconnecting': 'Переподключение',
  'status.offline': 'Нет связи',
  'status.error': 'Постоянная ошибка',
  'status.reconnecting.detail': 'попытка {n}',
  'status.retryAt': 'последняя попытка {t}',
  'status.retrySoon': 'повтор в ближайшее время',
  'state.error.title': 'MyWork отклонил запрос доски',
  'state.error.body': 'Контроллер ответил постоянной ошибкой (например, истёк токен или чужой origin). Устраните причину и повторите.',
  'status.revision': 'Ревизия {n}',
  'status.updated': 'Обновлено {t}',
  'flow.all': 'Все статусы',
  'flow.previous': 'Прокрутить к предыдущим колонкам',
  'flow.next': 'Прокрутить к следующим колонкам',
  'card.priority.short': 'Приоритет {n}',
  'details.title': 'Детали задачи',
  'details.move': 'Изменить статус',
  'flow.label': 'Поток задач',
  'flow.total': 'Задач: {n}',
  'flow.exits': 'Вне потока',
  'lane.empty': 'Пусто',
  'lane.stale': 'По снимку',
  'lane.count': '{lane}: {n}',
  'lane.focus': 'Показать только «{lane}»',
  'lane.unfocus': 'Показать все полосы',
  'card.attempts': 'Попыток: {n}',
  'card.priority': 'Приоритет {n} из {max}',
  'card.role': 'Роль',
  'card.holder': 'Держит {who}',
  'card.waiting': 'Ждёт задач: {n}',
  'card.dependsOn': 'Зависит от',
  'card.finished': 'Завершена {t}',
  'details.state': 'Состояние',
  'details.holder': 'Исполнитель',
  'details.activeAttempt': 'Активная попытка',
  'details.attemptId': 'Идентификатор попытки',
  'details.attemptStatus': 'Статус попытки',
  'details.epic': 'Эпик',
  'card.expand': 'Подробнее',
  'card.collapse': 'Свернуть',
  'banner.degraded.title': 'Показан последний снимок',
  'banner.degraded.body': 'Граф задач не отвечает. Карточки — на {t} и могут устареть.',
  'banner.degraded.never': 'Граф задач не отвечает, и из него ещё ничего не прочитано.',
  'banner.partial.body': 'Этот граф задач не умеет перечислять все задачи. Выполняемые, проверяемые и завершённые не видны.',
  'banner.reconcile.body': 'MyWork и граф задач расходятся. Карточки — на {t}, пока идёт сверка.',
  'banner.recovery.title': 'Восстановление',
  'banner.recovery.body': 'Контроллер восстанавливает попытки после перезапуска.',
  'banner.paused.title': 'Приём работы приостановлен',
  'banner.paused.body': 'Новые попытки не стартуют, пока приём не возобновлён. Идущая работа продолжается.',
  'banner.retry': 'Повторить',
  'state.loading': 'Загружаю доску',
  'state.unavailable.title': 'Граф задач не подключён',
  'state.unavailable.body': 'MyWork работает, но для этого рабочего пространства не зарегистрирован адаптер графа задач. Подключите Beads — доска заполнится сама.',
  'state.offline.title': 'Доска не достучалась до MyWork',
  'state.offline.body': 'Контроллер не ответил. Проверьте, что плагин MyWork включён, и повторите.',
  'state.empty.title': 'На доске пока нет задач',
  'state.empty.body': 'Граф задач подключён. Отменённые и заменённые задачи остаются в его истории; остальные появляются здесь.',
  'boardFail.notMounted.title': 'MyWork здесь не смонтирован',
  'boardFail.notMounted.body': 'Хостовая половина MyWork не смонтирована в этом профиле, поэтому маршрута доски нет. Включите строку контроллера MyWork и повторите.',
  'boardFail.degraded.title': 'Доску не удаётся прочитать',
  'boardFail.degraded.body': 'Маршрут снимка доски отказал на стороне хоста. Панель не пустая — она недоступна. Повторите, когда контроллер восстановится.',
  'boardFail.unauthorized.title': 'Войдите, чтобы увидеть доску',
  'boardFail.unauthorized.body': 'Маршрут доски отказал с кодом 401. Войдите в эту сессию GUI и повторите.',
  'boardFail.forbidden.title': 'Этой странице нельзя читать доску',
  'boardFail.forbidden.body': 'Маршрут доски отказал с кодом 403 — этот браузер или origin не разрешён. Проверьте Host/Origin-фенс и повторите.',
  'boardFail.locked.title': 'Доска заблокирована',
  'boardFail.locked.body': 'Хост ответил 423: приём приостановлен или доской владеет другой контроллер. Повторите, когда блокировка снимется.',
  'boardFail.timeout.title': 'Доска не ответила вовремя',
  'boardFail.timeout.body': 'Проба возможностей не дождалась ответа маршрута снимка. Проверьте, что хост GUI запущен, и повторите.',
  'time.now': 'только что',
  'time.minutes': '{n} мин назад',
  'time.hours': '{n} ч назад',
  'time.days': '{n} дн назад',
  'card.reason': 'Почему',
  'move.open': 'Переместить «{title}»',
  'move.hint': 'Переместить (M) · порядок — Alt+↑ / Alt+↓',
  'move.title': 'Перемещение карточки',
  'move.to': 'В «{state}»',
  'move.reason': 'Причина переноса',
  'move.reason.planned': 'Чего она ждёт, прежде чем можно начать',
  'move.reason.ready': 'Почему её уже можно начинать',
  'move.reason.blocked': 'Чего ждёт задача — другую задачу, решение, ключ…',
  'move.reason.cancelled': 'Почему она больше не нужна',
  'move.cancel': 'Отмена',
  'move.confirm': 'Переместить',
  'move.none': 'Эту карточку двигает её попытка, проверка или отдельная команда, а не перетаскивание. Порядок в полосе менять можно.',
  'move.targets': 'Куда',
  'move.needsReason': 'нужна причина',
  'move.leavesBoard': 'Убирает с доски',
  'move.order': 'Порядок в полосе',
  'move.up': 'Выше',
  'move.down': 'Ниже',
  'notice.moved': '«{title}» теперь в состоянии «{state}»',
  'notice.reordered': '«{title}» — теперь на месте {n} из {of}',
  'move.keys': 'M открывает меню перемещения. Alt+Вверх и Alt+Вниз меняют порядок карточки в полосе.',
  'move.sending': 'Перемещаю…',
  'notice.refused': '«{title}» не перемещена',
  'notice.partial': '«{title}» сменила состояние, но не место',
  'move.final': 'Эта карточка завершена: её уже ничто не двигает. Порядок в полосе менять можно.',
  'drop.final': 'Завершённая карточка остаётся на месте.',
  'refusal.partial': 'Состояние в графе задач сменилось, но MyWork не сохранил её место и причину. Карточка теперь в конце полосы.',
  'notice.dismiss': 'Скрыть',
  'attention.actions.title': 'Решить',
  'attention.action.retry': 'Повторить',
  'attention.action.abandon': 'Отменить работу',
  'attention.action.fail': 'Записать как неудачную',
  'attention.note': 'Причина (попадёт в аудит)',
  'attention.note.required': 'Для этого действия нужна причина',
  'attention.cancel': 'Отмена',
  'attention.confirm': 'Подтвердить',
  'attention.sending': 'Отправляем…',
  'attention.resolved': '«{title}» теперь в состоянии «{state}»',
  'attention.refused': '«{title}» не решена',
  'attention.unknown': 'Не подтверждено',
  'attention.unknown.body': 'Ответ не пришёл. Доска уточнит результат при следующем чтении.',
  'attention.unrecorded': 'MyWork не записал, почему карточке нужно внимание',
  'attention.unrecorded.body': 'Доступна только отмена: она не требует причины. Триггер должна записать процедура восстановления.',
  'attention.missing.title': 'Пока недоступно:',
  'attention.none': 'Сейчас для этой карточки нет доступных действий.',
  'attention.reason': 'Почему нужно внимание',
  'attention.source': 'Триггер',
  'attention.source.recorded': 'записан MyWork',
  'attention.source.derived': 'выведен из устойчивого состояния',
  'attention.source.unrecorded': 'не записан',
  'attention.decisionId': 'Решение',
  'attention.derived': 'выведено из срока решения',
  'attention.integration-committed': 'Интеграция уже записала коммит',
  'attention.waiting': 'Ждёт вашего решения',
  'attention.decision.title': 'Ждёт вашего решения',
  'attention.decision.loading': 'Загружаю решения…',
  'attention.decision.question': 'Вопрос',
  'attention.decision.answer': 'Ответить',
  'attention.decision.reason': 'Причина',
  'attention.decision.recorded': 'Ответ записан',
  'attention.decision.none': 'Открытых решений нет',
  'attention.decision.unavailable': 'Входящие недоступны',
  'attention.missing.durable-reason': 'записанная причина',
  'attention.missing.no-live-attempt': 'завершённая попытка',
  'attention.missing.no-live-review': 'закрытое ревью',
  'attention.missing.no-open-integration': 'завершённая интеграция',
  'attention.missing.no-pending-decision': 'отвеченное решение',
  'attention.missing.decision-terminal': 'закрытое решение',
  'attention.missing.review-terminal': 'закрытое ревью',
  'attention.missing.integration-not-committed': 'отсутствие коммита в репозитории',
  'attention.refusal.not-in-attention': 'Карточке больше не нужно внимание — её уже решила другая команда.',
  'attention.refusal.reason-mismatch': 'Причина на экране не совпадает с записанной в MyWork.',
  'attention.refusal.action-not-allowed': 'Этот триггер не допускает такое действие.',
  'attention.refusal.evidence-missing': 'Что-то, что нужно для этого действия, ещё открыто.',
  'attention.refusal.note-required': 'Для этого действия нужна причина.',
  'attention.refusal.integration-commit-recorded': 'Интеграция уже записала коммит; отмена исказила бы состояние репозитория. Возобновление интеграции в этой сборке недоступно.',
  'attention.refusal.foreign-workspace': 'Эта карточка из другого рабочего пространства.',
  'attention.refusal.unknown-outcome': 'Ответ не подтверждён. Доска покажет результат, как только прочитает его снова.',
  'attention.refusal.other': 'Действие отклонено.',
  'drop.read-only': 'Доска только для чтения: у MyWork нет хранилища или графа задач для записи.',
  'drop.admission': 'Работу запускает допуск из «Готово к старту», а не перетаскивание.',
  'drop.locked': 'Эту карточку двигает её попытка, проверка или триггер внимания.',
  'drop.illegal': 'Из её состояния так переместить нельзя.',
  'refusal.STALE_COLUMN_REVISION': 'Доска успела измениться. Она перечитана — попробуйте ещё раз.',
  'refusal.STALE_REVISION': 'Задача уже изменилась в графе задач. Доска перечитана.',
  'refusal.TASK_CONFLICT': 'Из её состояния так переместить нельзя.',
  'refusal.ADMISSION_REQUIRED': 'Работу запускает допуск из «Готово к старту», а не перетаскивание.',
  'refusal.TARGET_STATE_REQUIRED': 'В этой полосе несколько состояний — выберите одно.',
  'refusal.REASON_REQUIRED': 'Для такого перемещения нужна причина.',
  'refusal.ADAPTER_UNAVAILABLE': 'Доска сейчас не может записывать: граф задач или хранилище MyWork недоступны.',
  'refusal.CONTRACT_MISMATCH': 'Доска не поняла это перемещение. Перезагрузите страницу и попробуйте снова.',
  'refusal.LEASE_LOST': 'Доской теперь владеет другой контроллер MyWork. Доска перечитана.',
  'refusal.auth': 'Сеанс DSH истёк или здесь не разрешён. Перезагрузите страницу, чтобы войти снова.',
  'refusal.offline': 'MyWork не ответил, поэтому неизвестно, прошло ли перемещение. Доска перечитана.',
  'refusal.other': 'Перемещение отклонено.',
  'lane.queue': 'Очередь',
  'lane.ready': 'К запуску',
  'lane.active': 'В работе',
  'lane.review': 'Проверка',
  'lane.error': 'Требует внимания',
  'lane.done': 'Завершено',
  'lane.closed': 'Закрыто',
  'lane.queue.hint': 'Запланировано или ждёт другую задачу',
  'lane.ready.hint': 'Можно начинать',
  'lane.active.hint': 'Над задачей работает агент',
  'lane.review.hint': 'Оценивается или вливается',
  'lane.error.hint': 'Упало, отклонено или ждёт вас',
  'lane.done.hint': 'Принято и завершено',
  'lane.closed.hint': 'Отменено или заменено',
  'state.draft': 'Черновик',
  'state.planned': 'Запланирована',
  'state.ready': 'Готова',
  'state.assigned': 'Назначена',
  'state.executing': 'Выполняется',
  'state.awaiting-review': 'Ждёт проверки',
  'state.reviewing': 'На проверке',
  'state.approved': 'Одобрена',
  'state.integrating': 'Вливается',
  'state.done': 'Готово',
  'state.blocked': 'Заблокирована',
  'state.changes-requested': 'Нужны правки',
  'state.failed': 'Упала',
  'state.cancelled': 'Отменена',
  'state.superseded': 'Заменена',
  'state.needs-attention': 'Нужно внимание',
  'attention.reconciliation-divergence': 'MyWork и граф задач по-разному видят эту задачу',
  'attention.adapter-unavailable-with-live-attempt': 'Граф задач пропал во время попытки',
  'attention.budget-exhausted': 'Бюджет исчерпан',
  'attention.human-gate-deadline-exceeded': 'Решение человека просрочено',
  'attention.retry-budget-exhausted': 'Все повторы израсходованы',
  'attention.dependency-unresolvable-after-void': 'Зависимость аннулирована и не может быть выполнена',
  'attention.lease-lost-without-successor': 'Контроллер потерял аренду, и никто её не принял',
  'attention.attempt-stalled': 'Попытка перестала продвигаться',
  'attention.claim-recovery-refused': 'Прерванный захват задачи не удалось восстановить',
  'attention.attempt-recovery-refused': 'Просроченную попытку не удалось закрыть',
  'attention.attempt-end-unknown': 'Прогон остановился, но неизвестно, чем он закончился',
  'attention.review-failed': 'Ревьюер не смог оценить изменение; решает человек',
  'attention.review-escalated': 'Ревьюер попросил человека принять решение',
  'attention.decision-delivery-unknown': 'Ответ человека не удалось доставить в попытку',
  // Детали карточки и живые ссылки на сессии (T10).
  'card.session': 'Сессия',
  'session.open': 'Открыть сессию',
  'session.active': 'идёт сейчас',
  'session.inactive': 'не активна',
  'session.state.available': 'открыть сессию',
  'session.state.loading': 'список сессий ещё загружается',
  'session.state.archived': 'сессия в архиве',
  'session.state.unavailable': 'хост не знает эту сессию',
  'session.state.unverified': 'навигация по сессиям недоступна на этой странице',
  'session.reason.live': 'сессия жива, попытка не завершена',
  'session.reason.attempt-settled': 'попытка уже завершена',
  'session.reason.session-gone': 'хост больше не считает сессию живой',
  'session.reason.liveness-unknown': 'эта поставка не может проверить живость сессии',
  'session.reason.inactive': 'не живая ссылка',
  'details.attemptCount': 'Попыток',
  'details.attemptState': 'Состояние попытки',
  'details.live': 'идёт',
  'details.settled': 'завершена',
  'details.review': 'Последнее ревью',
  'details.reviewState': 'Состояние ревью',
  'details.decision': 'Последнее решение',
  'details.decisionState': 'Состояние решения',
  'details.decisionChoice': 'Выбор решения',
  'details.integration': 'Интеграция',
  'details.integrationState': 'Состояние интеграции',
  'details.integrationHead': 'Влитый head',
  'details.provenance': 'Откуда взяты сведения',
  'details.provenance.attempt': 'Попытка',
  'details.provenance.review': 'Ревью',
  'details.provenance.decision': 'Решение',
  'details.provenance.integration': 'Интеграция',
  'details.provenance.evidence': 'Evidence',
  'details.provenance.sessions': 'Сессии',
  'evidence.title': 'Evidence',
  'evidence.load': 'Загрузить тело',
  'evidence.loading': 'Загрузка…',
  'evidence.refused': 'Сервер отказал в этом теле.',
  'evidence.unavailable': 'Недоступно',
  'evidence.at': '{{t}}',
  'deepLink.notFound': 'Задача не найдена на этом снимке доски. Возможно, она в архиве или вне видимых зон.',
  'deepLink.archived': 'Задача в архиве графа, поэтому на этом снимке доски для неё нет карточки.',
  'deepLink.absent': 'Такой задачи нет в графе. Проверьте ссылку или рабочую область.',
  'attemptState.created': 'создана',
  'attemptState.leased': 'арендована',
  'attemptState.starting': 'запускается',
  'attemptState.running': 'выполняется',
  'attemptState.waiting-human': 'ждёт человека',
  'attemptState.settling': 'завершается',
  'attemptState.completed': 'завершена',
  'attemptState.failed': 'упала',
  'attemptState.timed-out': 'просрочена',
  'attemptState.cancelled': 'отменена',
  'attemptState.revoked': 'отозвана',
  'attemptState.stale': 'устарела',
  'reviewState.queued': 'в очереди',
  'reviewState.claimed': 'взята ревьюером',
  'reviewState.reviewing': 'на проверке',
  'reviewState.approved': 'одобрена',
  'reviewState.rejected': 'отклонена',
  'reviewState.needs-evidence': 'нужны доказательства',
  'reviewState.escalated': 'эскалирована',
  'reviewState.cancelled': 'отменена',
  'decisionState.pending': 'ждёт ответа',
  'decisionState.answered': 'отвечено',
  'decisionState.expired': 'просрочено',
  'decisionState.cancelled': 'отменено',
  'integrationState.landing': 'вливается',
  'integrationState.landed': 'влито',
  'integrationState.gated': 'на гейтах',
  'integrationState.cancelled': 'отменена',
  'integrationState.done': 'завершена',
  'integrationState.needs-attention': 'нужно внимание',
  'evidence.kind.diff': 'diff',
  'evidence.kind.test': 'тест',
  'evidence.kind.log': 'лог',
  'evidence.kind.review': 'ревью',
  'evidence.kind.build': 'сборка',
  'evidence.kind.document': 'документ',
  'evidence.kind.receipt': 'квитанция',
  'evidence.kind.citation': 'ссылка',
  'evidence.kind.image': 'изображение',
  'evidence.kind.plan': 'план',
  'evidence.kind.gate': 'гейт',
  'evidence.kind.vcs': 'коммит',
  'evidence.kind.benchmark': 'бенчмарк',
  'evidence.kind.checkpoint': 'чекпойнт',
  'evidence.kind.other': 'другое',
  'provenance.review-queue': 'очередь ревью',
  'provenance.human-decisions': 'решения владельца',
  'provenance.integration-ledger': 'журнал интеграций',
  'provenance.instance-bindings': 'привязки сессий',
  'provenance.liveness-unknown': 'привязки сессий (живость недоступна)',
  'provenance.unavailable': 'недоступно',
  'selection.count': 'Выбрано: {n}',
  'selection.scope': 'Область: {scope}',
  'selection.scopeAll': 'Несколько полос',
  'selection.limit': 'Лимит пакета: {max} карточек',
  'selection.truncated': 'Выбраны первые {max} из {total} карточек (лимит пакета)',
  'selection.selectAll': 'Выбрать все в «{lane}»',
  'selection.clear': 'Снять выбор',
  'selection.cleared': 'Выбор снят.',
  'selection.toggle': 'Выбрать «{title}»',
  'selection.announced': 'Выбрано: {n} ({scope})',
  'bulk.move': 'Переместить выбранные ({n})',
  'bulk.title': 'Переместить карточки ({n})',
  'bulk.none': 'Нет общего допустимого состояния для всех выбранных карточек.',
  'bulk.sending': 'Перемещаю карточки ({n})…',
  'bulk.retry': 'Повторить неудачные',
  'bulk.dismiss': 'Скрыть результаты',
  'bulk.summary': 'Пакетное перемещение в «{state}»: перенесено {succeeded}, повторено {replayed}, отклонено {refused}, не подтверждено {unknown}.',
  'bulk.outcome.succeeded': 'Перемещена',
  'bulk.outcome.replayed': 'Уже применено',
  'bulk.outcome.refused': 'Отклонена',
  'bulk.outcome.unknown': 'Не подтверждена',
  'search.label': 'Фильтр задач',
  'search.placeholder': 'Поиск по названию или id (/)',
  'search.clear': 'Сбросить фильтр',
  'search.empty': 'По запросу «{query}» задач не найдено.',
}

/**
 * Normalize a language id to one of the platform's locales, or to the fallback.
 *
 * Accepts the BCP-47-ish ids the page hands over: `ru-RU`/`ru_RU`/`RU` → `ru`,
 * `de-DE` → `de`; an unsupported language (`nl`) → {@link FALLBACK_LANGUAGE}.
 * @param language - the language id (`document.documentElement.lang`, or the locale service's).
 * @returns the platform locale that owns the words.
 */
export function languageOf(language: string): PlatformLocale {
  const base = language.trim().toLowerCase().split(/[-_]/)[0] ?? ''
  return (PLATFORM_LOCALES as readonly string[]).includes(base) ? (base as PlatformLocale) : FALLBACK_LANGUAGE
}

/**
 * The dictionary for one language id, with the module's fallback policy applied:
 * `ru` is native, everything else (including unsupported ids) is English.
 * @param language - the language id.
 * @returns the dictionary object the translate path reads.
 */
export function dictionaryFor(language: string): Words {
  return languageOf(language) === 'ru' ? ru : en
}

/**
 * Dictionaries by language id, as the locale service registers them.
 *
 * The payload covers exactly the eight built-in platform locales (P-14): `ru` is
 * native, `en` is its own dictionary, and every other locale is the English
 * dictionary **by reference**. That reference equality is the policy made
 * visible: a `de`/`fr`/`ja`/`es`/`pt`/`zh` reader gets English deliberately, not
 * because a per-locale dictionary happened to be missing.
 */
export const DICTIONARIES: Readonly<Record<PlatformLocale, Words>> = Object.freeze({
  de: en,
  en,
  es: en,
  fr: en,
  ja: en,
  pt: en,
  ru,
  zh: en,
})

/** A translate function: key plus named parameters. */
export type Translate = (key: WordKey, params?: Readonly<Record<string, string | number>>) => string

/**
 * Fill `{name}` placeholders.
 * @param template - the dictionary entry.
 * @param params - named values.
 */
export function format(template: string, params?: Readonly<Record<string, string | number>>): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const value = params[name]
    return value === undefined ? whole : String(value)
  })
}

/**
 * A translate function over one fixed dictionary; the fallback when the page
 * has no locale service, and the one tests use. The fallback policy of this
 * module applies here too: only Russian gets the Russian dictionary, every other
 * language — platform locale or unsupported — gets English.
 * @param language - the language id to resolve words for.
 */
export function staticTranslate(language: string): Translate {
  const words = dictionaryFor(language)
  return (key, params) => format(words[key] ?? key, params)
}
