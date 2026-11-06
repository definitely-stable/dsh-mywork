/**
 * The board's attention commands (T08-F2): resolving a card that needs a human,
 * the confirmation sheet in front of it, the card's decision inbox, and the
 * last answer.
 *
 * Interaction state, not view state and not data. It is transient — an open
 * sheet or a typed note must not survive a reload the way the focused lane
 * does — so it lives here, in an external store read through
 * `useSyncExternalStore`, and not in the persisted slot store or in component
 * state.
 *
 * Nothing here writes a task state. What an operator may do with a card is the
 * server's answer: the capability the snapshot publishes
 * (`BoardCard.capabilities.resolveAttention`) names every action this build
 * accepts, the revision and controller epoch it was computed at, and the
 * evidence still missing. The store renders that list and never derives a
 * permission from a lane, a zone or a reason name (§T08:406). The command is
 * POSTed with a fresh `operationId`, and the card changes only when the
 * server's next snapshot says so; an answer whose reply was lost is reported as
 * unknown and settled by that snapshot, exactly as a lost move is.
 *
 * The decision inbox is a **recording** surface: it lists the card's pending
 * decisions through the existing owner routes and answers one with the
 * server-published revision and controller epoch. It does not deliver the
 * answer into a session (T08-C/D own that), so it shows the answer as recorded,
 * not as delivered.
 * @module
 */

import type {
  AttentionAction,
  AttentionRefusalReason,
  BoardCard,
  BoardSnapshot,
  ControllerEpoch,
  EpochMs,
  HumanDecision,
  ResolveAttentionRequest,
  ResolveAttentionResult,
} from '@dsh-mywork/contracts'
import type { BoardFeed } from './feed.ts'

/** Resolve-attention route, relative to the page base. */
export const ATTENTION_RESOLVE_URL = 'api/mywork/v1/board/attention/resolve'

/** The owner's scoped decision inbox: `GET …?workspaceId=…&taskId=…`. */
export const DECISIONS_PENDING_URL = 'api/mywork/v1/decisions/pending'

/** The owner's answer route: `POST {operationId, command}`. */
export const DECISIONS_ANSWER_URL = 'api/mywork/v1/decisions/answer'

/**
 * How long a resolve request may take before its outcome is reported as
 * unknown. One resolution is several task-graph commands on the server, each
 * allowed 30 s; the deadline only bounds a hung request, it does not promise
 * the answer arrives sooner.
 */
export const ATTENTION_TIMEOUT_MS = 45_000

/**
 * How long the polite "resolved" announcement stays in the live region. A
 * refusal or an unknown answer stays until dismissed or replaced: an alert that
 * vanishes on a timer can be gone before it is read.
 */
export const ATTENTION_NOTICE_MS = 8_000

/**
 * The refusal discriminants the panel has words for. Each is carried in
 * `details.refusal` by the server; a code outside this list is worded through
 * the shared refusal dictionary instead.
 */
export const ATTENTION_REFUSALS: readonly AttentionRefusalReason[] = Object.freeze([
  'not-in-attention',
  'reason-mismatch',
  'action-not-allowed',
  'evidence-missing',
  'note-required',
  'integration-commit-recorded',
  'foreign-workspace',
  'unknown-outcome',
])

/**
 * Codes the panel words through the shared `refusal.*` dictionary: the §42
 * codes the route maps a refusal onto, plus the folded client words. Anything
 * else reads as `other`.
 */
export const KNOWN_ATTENTION_CODES: readonly string[] = Object.freeze([
  'STALE_REVISION',
  'TASK_CONFLICT',
  'REASON_REQUIRED',
  'LEASE_LOST',
  'OPERATION_ID_REUSED',
  'ADAPTER_UNAVAILABLE',
  'CONTRACT_MISMATCH',
  'auth',
  'offline',
  'other',
])

/** The refusal the person can fix in the sheet itself: the note is still missing. */
const NOTE_REFUSALS: ReadonlySet<string> = new Set(['note-required', 'REASON_REQUIRED'])

/** The decision states after which an answer can no longer land; the inbox refetches. */
const STALE_ANSWER_CODES: ReadonlySet<string> = new Set(['GATE_EXPIRED', 'GATE_CANCELLED', 'GATE_ALREADY_ANSWERED'])

/** One action of the open resolve sheet: what was chosen, and the note typed for it. */
export interface AttentionSheet {
  /** Card being resolved. */
  readonly taskId: string
  /** The action the person picked in the inspector footer. */
  readonly action: AttentionAction
  /** True when the server's capability requires a note for this action. */
  readonly noteRequired: boolean
  /** The note being typed. */
  readonly note: string
  /** True while the request is in flight: the sheet stays, its buttons wait. */
  readonly sending?: boolean
  /** The refusal of the last attempt, shown inside the sheet so the typed note is not lost. */
  readonly error?: string
}

/** The last answer of the server for one resolution. */
export interface AttentionNotice {
  /** `resolved` is announced politely; `refused` and `unknown` are alerts. */
  readonly kind: 'resolved' | 'refused' | 'unknown'
  /** Card the answer is about. */
  readonly taskId: string
  /** Action that was sent. */
  readonly action: AttentionAction
  /** Refusal discriminant or folded code; for `resolved`, the state reached. */
  readonly code: string
  /** State reached, when the server said so. */
  readonly toState?: ResolveAttentionResult['toState']
  /** Clock reading of the answer; a newer notice replaces it. */
  readonly at: EpochMs
}

/** A draft answer for one decision: the chosen choice, and the reason typed so far. */
export interface InboxDraft {
  /** The choice picked; absent while the person has picked none. */
  readonly choice?: string
  /** The reason typed for it. */
  readonly reason: string
}

/** What answering one decision did, as far as the panel can tell. */
export interface InboxResult {
  /** `recorded`: the server stored the answer. `refused`/`unknown`: it may not have. */
  readonly kind: 'recorded' | 'refused' | 'unknown'
  /** Decision the result is about. */
  readonly decisionId: string
  /** Refusal discriminant or folded code, when it was not recorded. */
  readonly code?: string
}

/** The card's decision inbox, as the panel reads it. */
export interface AttentionInbox {
  /** Card the inbox was read for. */
  readonly taskId: string
  /** Workspace the read was scoped to. */
  readonly workspaceId: string
  /** True while the list is being read. */
  readonly loading: boolean
  /** The pending decisions the server returned, in its order. */
  readonly decisions: readonly HumanDecision[]
  /** Controller epoch the list was read under; an answer echoes it back. */
  readonly epoch?: ControllerEpoch
  /** Folded read failure; the block says the inbox is unavailable. */
  readonly error?: string
  /** Draft answers by decision id. */
  readonly drafts?: Readonly<Record<string, InboxDraft>>
  /** Decisions with an answer in flight. */
  readonly sending?: readonly string[]
  /** What the last answer did. */
  readonly result?: InboxResult
}

/** Where focus should go once the sheet has closed. */
export interface AttentionReturnFocus {
  /** Card whose control takes focus back. */
  readonly taskId: string
  /** The card's title control: the sheet never lives on the card itself. */
  readonly control: 'toggle'
}

/** What the components read. Replaced, never mutated. */
export interface AttentionState {
  /** Cards with a resolve request in flight. */
  readonly pending: readonly string[]
  /** The open resolve sheet. */
  readonly sheet?: AttentionSheet
  /** The last answer. */
  readonly notice?: AttentionNotice
  /** The card's decision inbox. */
  readonly inbox?: AttentionInbox
  /** Card that should take focus back, once the sheet is gone. */
  readonly returnFocus?: AttentionReturnFocus
}

/** The browser facilities the attention surface needs, injectable for tests. */
export interface AttentionEnvironment {
  /** POST a JSON body; resolves with the status and the parsed body (or `undefined`). */
  readonly post: (url: string, body: unknown) => Promise<{ readonly status: number; readonly body: unknown }>
  /** GET a JSON document; resolves with the status and the parsed body (or `undefined`). */
  readonly get: (url: string) => Promise<{ readonly status: number; readonly body: unknown }>
  /** A fresh idempotency key. */
  readonly operationId: () => string
  readonly now: () => EpochMs
  readonly setTimeout: (callback: () => void, ms: number) => unknown
  readonly clearTimeout: (handle: unknown) => void
}

/** The attention surface's public face. */
export interface AttentionHandle {
  getState(): AttentionState
  subscribe(listener: () => void): () => void
  /**
   * Open the resolve sheet for one action the card's published capability
   * offers. A card this deployment published no capability for, an action it
   * does not publish, or a snapshot without a workspace id opens nothing.
   */
  open(card: BoardCard, action: AttentionAction): void
  /** Close the sheet without resolving. */
  close(): void
  /** Type the note. */
  setNote(text: string): void
  /** Send the chosen action. `motion` is accepted for symmetry with the moves sheet; nothing here animates. */
  confirm(motion?: boolean): void
  /**
   * Read the card's pending decisions. A second call for a card already read
   * or being read does nothing unless `force` is set (the answer path forces a
   * re-read after recording one).
   */
  loadInbox(card: BoardCard, workspaceId: string, options?: { readonly force?: boolean }): void
  /** Pick a choice: sends at once unless that choice needs a reason first. */
  chooseAnswer(decision: HumanDecision, choice: string): void
  /** Type the reason of a drafted answer. */
  setAnswerReason(decisionId: string, text: string): void
  /** Send the drafted answer of one decision. */
  submitAnswer(decisionId: string): void
  /** Hide the notice; focus goes back to its card. */
  dismiss(): void
  /** The view moved focus back to the card; forget the request. */
  focusReturned(): void
  /** Cancel timers and stop watching the feed; idempotent. */
  stop(): void
}

/**
 * A fresh idempotency key. `crypto.randomUUID` exists only in secure contexts
 * (an `http://` LAN address is not one); `getRandomValues` exists everywhere a
 * board can run.
 */
function freshKey(): string {
  const crypto = globalThis.crypto
  if (typeof crypto?.randomUUID === 'function') return `mw-${crypto.randomUUID()}`
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return `mw-${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}`
}

/** The browser's own facilities. */
export function browserAttentionEnvironment(): AttentionEnvironment {
  const request = async (url: string, init: RequestInit): Promise<{ readonly status: number; readonly body: unknown }> => {
    // A request that hangs would leave the card in flight forever; past the
    // deadline its outcome is unknown, which the panel says as such.
    const abort = new AbortController()
    const timer = globalThis.setTimeout(() => abort.abort(), ATTENTION_TIMEOUT_MS)
    try {
      const response = await globalThis.fetch(url, { cache: 'no-store', credentials: 'same-origin', ...init, signal: abort.signal })
      let parsed: unknown
      try {
        parsed = await response.json()
      } catch {
        parsed = undefined
      }
      return { status: response.status, body: parsed }
    } finally {
      globalThis.clearTimeout(timer)
    }
  }
  return {
    post: (url, body) => request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    get: url => request(url, { method: 'GET' }),
    operationId: freshKey,
    now: () => Date.now(),
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: handle => globalThis.clearTimeout(handle as number),
  }
}

/** A card of a snapshot, by id. */
function cardOf(snapshot: BoardSnapshot | undefined, taskId: string): BoardCard | undefined {
  return snapshot?.zones.flatMap(zone => zone.cards).find(card => card.taskId === taskId)
}

/** The capability of a card, when the server published one. */
function capabilityOf(card: BoardCard | undefined): NonNullable<BoardCard['capabilities']>['resolveAttention'] | undefined {
  return card?.capabilities?.resolveAttention
}

/** An answer as the client folds it: what kind it is, and the closed token it names. */
interface FoldedAnswer {
  readonly kind: 'refused' | 'unknown'
  readonly code: string
}

/**
 * Fold one non-accepted HTTP answer of the resolve route onto the panel's words.
 *
 * - a discriminant in `details.refusal` is the precise refusal: its own words;
 * - an untyped `5xx` (or no answer at all) never reached the board's answer, so
 *   whether the resolution landed is unknown — `offline`;
 * - a handler crash (`internal`) is the same unknown, as in `moves.ts`;
 * - the host's own refusals mean the session, not the command: `auth`;
 * - the board's "cannot serve" is `ADAPTER_UNAVAILABLE`.
 */
function foldAnswer(status: number, body: unknown): FoldedAnswer {
  const error = (body as { error?: { code?: unknown; details?: { refusal?: unknown; stateUnknown?: unknown } } } | undefined)?.error
  if (error === undefined) return { kind: status === 0 || status >= 500 ? 'unknown' : 'refused', code: status === 0 || status >= 500 ? 'offline' : 'other' }
  const refusal = typeof error.details?.refusal === 'string' ? error.details.refusal : undefined
  if (refusal === 'unknown-outcome' || error.details?.stateUnknown === true) return { kind: 'unknown', code: 'unknown-outcome' }
  if (refusal !== undefined && (ATTENTION_REFUSALS as readonly string[]).includes(refusal)) return { kind: 'refused', code: refusal }
  const code = typeof error.code === 'string' ? error.code : ''
  if (code === 'internal') return { kind: 'unknown', code: 'offline' }
  if (code === 'unauthorized' || code === 'forbidden' || code === 'SECURITY_DENIED') return { kind: 'refused', code: 'auth' }
  if (code === 'unavailable') return { kind: 'refused', code: 'ADAPTER_UNAVAILABLE' }
  return { kind: 'refused', code: (KNOWN_ATTENTION_CODES as readonly string[]).includes(code) ? code : 'other' }
}

/** Fold one non-accepted HTTP answer of an answer command onto the panel's words. */
function foldAnswerResult(status: number, body: unknown): FoldedAnswer {
  const error = (body as { error?: { code?: unknown } } | undefined)?.error
  if (error === undefined) return { kind: status === 0 || status >= 500 ? 'unknown' : 'refused', code: status === 0 || status >= 500 ? 'offline' : 'other' }
  const code = typeof error.code === 'string' ? error.code : ''
  if (code === 'internal') return { kind: 'unknown', code: 'offline' }
  if (code === 'unauthorized' || code === 'forbidden' || code === 'SECURITY_DENIED') return { kind: 'refused', code: 'auth' }
  if (code === 'ADAPTER_UNAVAILABLE' || code === 'unavailable') return { kind: 'unknown', code: 'offline' }
  if (STALE_ANSWER_CODES.has(code)) return { kind: 'refused', code }
  return { kind: 'refused', code: 'other' }
}

/** The union of the values of an answer, as an object. */
function objectOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Readonly<Record<string, unknown>>) : undefined
}

/** The `value` of a successful envelope, if the envelope is one. */
function valueOf(status: number, body: unknown): unknown {
  if (status !== 200) return undefined
  const envelope = objectOf(body)
  return envelope?.ok === true ? envelope.value : undefined
}

/** The decisions of the pending answer, if the envelope is one. */
function inboxOf(value: unknown): { readonly decisions: readonly HumanDecision[]; readonly epoch?: ControllerEpoch } | undefined {
  const inbox = objectOf(value)
  if (inbox === undefined || !Array.isArray(inbox.decisions)) return undefined
  const epoch = typeof inbox.controllerEpoch === 'number' ? (inbox.controllerEpoch as ControllerEpoch) : undefined
  return { decisions: inbox.decisions as readonly HumanDecision[], ...(epoch === undefined ? {} : { epoch }) }
}

/**
 * Create the attention surface over a feed: the feed supplies the snapshot the
 * capability is read from, and is refreshed after every answer.
 * @param feed - the board's data feed.
 * @param env - browser facilities.
 */
export function createAttention(feed: BoardFeed, env: AttentionEnvironment): AttentionHandle {
  let state: AttentionState = Object.freeze({ pending: Object.freeze([]) })
  const listeners = new Set<() => void>()
  let noticeTimer: unknown

  const publish = (next: Partial<{ [K in keyof AttentionState]: AttentionState[K] | undefined }>): void => {
    const merged = Object.entries({ ...state, ...next }).filter(([, value]) => value !== undefined)
    state = Object.freeze(Object.fromEntries(merged)) as unknown as AttentionState
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // One broken subscriber must not starve the others.
      }
    }
  }

  const notify = (notice: AttentionNotice): void => {
    if (noticeTimer !== undefined) env.clearTimeout(noticeTimer)
    noticeTimer = undefined
    publish({ notice })
    if (notice.kind !== 'resolved') return
    noticeTimer = env.setTimeout(() => {
      noticeTimer = undefined
      if (state.notice === notice) publish({ notice: undefined })
    }, ATTENTION_NOTICE_MS)
  }

  // A sheet or an inbox about a card the board no longer shows (resolved by
  // somebody else, deleted) would otherwise come back with stale choices.
  const unwatch = feed.subscribe(() => {
    const snapshot = feed.getState().snapshot
    if (snapshot === undefined) return
    const gone = (taskId: string | undefined): boolean => taskId !== undefined && cardOf(snapshot, taskId) === undefined
    if (gone(state.sheet?.taskId) && state.sheet?.sending !== true) publish({ sheet: undefined })
    if (gone(state.inbox?.taskId)) publish({ inbox: undefined })
  })

  /** The snapshot the command is built from, or `undefined`. */
  const snapshotNow = (): BoardSnapshot | undefined => feed.getState().snapshot

  /**
   * Close the sheet and ask the view for focus back. A sheet whose request is in
   * flight is left alone: its card must not change under the person's hand.
   */
  const closeSheet = (returnFocus: boolean): void => {
    const sheet = state.sheet
    if (sheet === undefined || sheet.sending === true) return
    publish({ sheet: undefined, ...(returnFocus ? { returnFocus: Object.freeze({ taskId: sheet.taskId, control: 'toggle' as const }) } : {}) })
  }

  /** Re-read one card's inbox; `force` re-reads even when the same card is already held. */
  const load = (taskId: string, workspaceId: string, force: boolean): void => {
    const current = state.inbox
    if (!force && current !== undefined && current.taskId === taskId) return
    // A forced re-read (after an answer) keeps the drafts and the answer's own
    // result: the list is refreshed, what the person just did is not forgotten.
    const kept = current?.taskId === taskId ? current : undefined
    publish({
      inbox: Object.freeze({
        taskId,
        workspaceId,
        loading: true,
        decisions: Object.freeze([]),
        ...(kept?.drafts === undefined ? {} : { drafts: kept.drafts }),
        ...(kept?.result === undefined ? {} : { result: kept.result }),
      }),
    })
    const url = `${DECISIONS_PENDING_URL}?workspaceId=${encodeURIComponent(workspaceId)}&taskId=${encodeURIComponent(taskId)}`
    void (async () => {
      let folded: FoldedAnswer | undefined
      let inbox: { readonly decisions: readonly HumanDecision[]; readonly epoch?: ControllerEpoch } | undefined
      try {
        const answer = await env.get(url)
        const value = valueOf(answer.status, answer.body)
        inbox = inboxOf(value)
        if (inbox === undefined) folded = foldAnswerResult(answer.status, answer.body)
      } catch {
        folded = { kind: 'unknown', code: 'offline' }
      }
      // A read of another card (the person moved on) must not overwrite the newer inbox.
      const latest = state.inbox?.taskId === taskId ? state.inbox : undefined
      if (state.inbox?.taskId !== taskId) return
      if (inbox === undefined) {
        publish({
          inbox: Object.freeze({
            taskId,
            workspaceId,
            loading: false,
            decisions: Object.freeze([]),
            error: folded?.code ?? 'other',
            ...(latest?.drafts === undefined ? {} : { drafts: latest.drafts }),
            ...(latest?.result === undefined ? {} : { result: latest.result }),
          }),
        })
        return
      }
      publish({
        inbox: Object.freeze({
          taskId,
          workspaceId,
          loading: false,
          decisions: Object.freeze([...inbox.decisions]),
          ...(inbox.epoch === undefined ? {} : { epoch: inbox.epoch }),
          ...(latest?.drafts === undefined ? {} : { drafts: latest.drafts }),
          ...(latest?.result === undefined ? {} : { result: latest.result }),
        }),
      })
    })()
  }

  /** Replace one draft on the held inbox. */
  const draft = (decisionId: string, next: InboxDraft | undefined): void => {
    const inbox = state.inbox
    if (inbox === undefined) return
    const drafts = { ...(inbox.drafts ?? {}) }
    if (next === undefined) delete drafts[decisionId]
    else drafts[decisionId] = Object.freeze(next)
    const rest = { ...inbox }
    delete (rest as { drafts?: unknown }).drafts
    publish({ inbox: Object.freeze({ ...rest, ...(Object.keys(drafts).length === 0 ? {} : { drafts: Object.freeze(drafts) }) }) })
  }

  /** Mark one decision as answering (`true`) or done. */
  const sending = (decisionId: string, inFlight: boolean): void => {
    const inbox = state.inbox
    if (inbox === undefined) return
    const current = inbox.sending ?? []
    const next = inFlight ? [...current.filter(id => id !== decisionId), decisionId] : current.filter(id => id !== decisionId)
    const rest = { ...inbox }
    delete (rest as { sending?: unknown }).sending
    publish({ inbox: Object.freeze({ ...rest, ...(next.length === 0 ? {} : { sending: Object.freeze(next) }) }) })
  }

  /** Record what answering one decision did on the held inbox. */
  const result = (outcome: InboxResult | undefined): void => {
    const inbox = state.inbox
    if (inbox === undefined) return
    const rest = { ...inbox }
    delete (rest as { result?: unknown }).result
    publish({ inbox: Object.freeze({ ...rest, ...(outcome === undefined ? {} : { result: Object.freeze(outcome) }) }) })
  }

  /**
   * Send one answer. The command is built only from what the server published:
   * the decision's own revision, the inbox's controller epoch (the epoch the
   * list was read under), and the choice; a reason is sent only when the
   * decision asked for one.
   */
  const sendAnswer = async (decision: HumanDecision, choice: string, reason: string): Promise<void> => {
    const inbox = state.inbox
    if (inbox === undefined || inbox.taskId === undefined) return
    if (!decision.choices.includes(choice)) return
    if ((inbox.sending ?? []).includes(decision.decisionId)) return
    if (decision.reasonRequired.includes(choice) && reason.trim() === '') return
    // The epoch rides the inbox; a board that published an attention capability
    // names the same epoch the person's snapshot came from. Without either, the
    // answer would be decided against a leadership the client cannot name.
    const card = cardOf(snapshotNow(), inbox.taskId)
    const controllerEpoch = inbox.epoch ?? capabilityOf(card)?.controllerEpoch
    if (controllerEpoch === undefined) {
      result({ kind: 'refused', decisionId: decision.decisionId, code: 'LEASE_LOST' })
      return
    }
    sending(decision.decisionId, true)
    result(undefined)
    let folded: FoldedAnswer | undefined
    try {
      const answer = await env.post(DECISIONS_ANSWER_URL, {
        operationId: env.operationId(),
        command: {
          decisionId: decision.decisionId,
          workspaceId: inbox.workspaceId,
          expectedRevision: decision.revision,
          controllerEpoch,
          answer: { choice, ...(reason.trim() === '' ? {} : { reason: reason.trim() }) },
        },
      })
      if (valueOf(answer.status, answer.body) === undefined) folded = foldAnswerResult(answer.status, answer.body)
    } catch {
      folded = { kind: 'unknown', code: 'offline' }
    }
    try {
      await feed.refresh()
    } catch {
      // The feed reports its own failure; the answer below still stands.
    }
    if (state.inbox?.taskId !== inbox.taskId) return
    sending(decision.decisionId, false)
    if (folded === undefined) {
      draft(decision.decisionId, undefined)
      result({ kind: 'recorded', decisionId: decision.decisionId })
      load(inbox.taskId, inbox.workspaceId, true)
      return
    }
    // A decision that expired or was closed by another command is never retried
    // as the same answer: the inbox is re-read and the decision's own state says
    // what happened.
    if (STALE_ANSWER_CODES.has(folded.code)) {
      draft(decision.decisionId, undefined)
      load(inbox.taskId, inbox.workspaceId, true)
      return
    }
    result({ kind: folded.kind, decisionId: decision.decisionId, code: folded.code })
  }

  /** Find a decision of the held inbox by id. */
  const decisionNow = (decisionId: string): HumanDecision | undefined =>
    state.inbox?.decisions.find(decision => decision.decisionId === decisionId)

  const attention: AttentionHandle = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    open(card, action) {
      const snapshot = snapshotNow()
      if (snapshot?.workspaceId === undefined) return
      // What the command surface and this card's capability published, and
      // nothing else: no lane, zone or reason proves a permission here.
      if (snapshot.commands?.includes('task.resolve-attention') !== true) return
      const capability = capabilityOf(card)
      if (capability === undefined) return
      const chosen = capability.actions.find(entry => entry.action === action)
      if (chosen === undefined) return
      if (state.pending.includes(card.taskId)) return
      publish({
        sheet: Object.freeze({ taskId: card.taskId, action, noteRequired: chosen.noteRequired, note: '' }),
        returnFocus: undefined,
        notice: undefined,
      })
    },
    close() {
      closeSheet(true)
    },
    setNote(text) {
      const sheet = state.sheet
      if (sheet === undefined || sheet.sending === true) return
      publish({ sheet: Object.freeze({ ...sheet, note: text }) })
    },
    confirm() {
      const sheet = state.sheet
      if (sheet === undefined || sheet.sending === true) return
      if (sheet.noteRequired && sheet.note.trim() === '') return
      const snapshot = snapshotNow()
      const card = cardOf(snapshot, sheet.taskId)
      const capability = capabilityOf(card)
      const chosen = capability?.actions.find(entry => entry.action === sheet.action)
      // The board moved under the sheet (another command resolved the card): the
      // sheet's action is no longer published, so it is not sent.
      if (snapshot === undefined || snapshot.workspaceId === undefined || card === undefined || capability === undefined || chosen === undefined) {
        publish({ sheet: undefined, returnFocus: Object.freeze({ taskId: sheet.taskId, control: 'toggle' as const }) })
        return
      }
      const command: ResolveAttentionRequest = {
        taskId: card.taskId,
        workspaceId: snapshot.workspaceId,
        expectedRevision: capability.expectedRevision,
        controllerEpoch: capability.controllerEpoch,
        action: sheet.action,
        // Present exactly when the server published one: an unrecorded card's
        // request may not name a trigger.
        ...(capability.reason === undefined ? {} : { reason: capability.reason }),
        ...(sheet.note.trim() === '' ? {} : { note: sheet.note.trim() }),
      }
      const target = chosen.target
      let folded: FoldedAnswer | undefined
      let landed: ResolveAttentionResult | undefined
      publish({
        pending: Object.freeze([...state.pending, sheet.taskId]),
        sheet: Object.freeze({ ...sheet, sending: true }),
      })
      void (async () => {
        try {
          const answer = await env.post(ATTENTION_RESOLVE_URL, { operationId: env.operationId(), command })
          const value = valueOf(answer.status, answer.body)
          if (value === undefined) folded = foldAnswer(answer.status, answer.body)
          else landed = value as ResolveAttentionResult
        } catch {
          folded = { kind: 'unknown', code: 'offline' }
        }
        // Resolved or refused, the board the person sees must be the server's now.
        try {
          await feed.refresh()
        } catch {
          // The feed reports its own failure; the answer below still stands.
        }
        const current = feed.getState().snapshot
        // An unknown outcome (no answer, a timeout) is settled by the board
        // itself when it can be: a card that now shows the state it was asked
        // for was resolved.
        if (folded?.kind === 'unknown' && cardOf(current, sheet.taskId)?.exactState === target) {
          folded = undefined
          landed = undefined
        }
        const vanished = current !== undefined && cardOf(current, sheet.taskId) === undefined
        const keepSheet = folded?.kind === 'refused' && NOTE_REFUSALS.has(folded.code)
          && state.sheet?.taskId === sheet.taskId && !vanished
        publish({
          pending: Object.freeze(state.pending.filter(id => id !== sheet.taskId)),
          ...(state.sheet?.taskId === sheet.taskId
            ? { sheet: keepSheet && folded !== undefined ? Object.freeze({ ...sheet, sending: false, error: folded.code }) : undefined }
            : {}),
          ...(keepSheet ? {} : { returnFocus: Object.freeze({ taskId: sheet.taskId, control: 'toggle' as const }) }),
        })
        if (keepSheet) return
        if (folded === undefined) {
          notify(Object.freeze({
            kind: 'resolved',
            taskId: sheet.taskId,
            action: sheet.action,
            code: landed?.toState ?? target,
            toState: (landed?.toState ?? target) as ResolveAttentionResult['toState'],
            at: env.now(),
          }))
          return
        }
        notify(Object.freeze({
          kind: folded.kind,
          taskId: sheet.taskId,
          action: sheet.action,
          code: folded.code,
          at: env.now(),
        }))
      })()
    },
    loadInbox(card, workspaceId, options) {
      if (card.exactState !== 'needs-attention') return
      load(card.taskId, workspaceId, options?.force === true)
    },
    chooseAnswer(decision, choice) {
      if (!decision.choices.includes(choice)) return
      if (!decision.reasonRequired.includes(choice)) {
        void sendAnswer(decision, choice, '')
        return
      }
      draft(decision.decisionId, { choice, reason: state.inbox?.drafts?.[decision.decisionId]?.reason ?? '' })
    },
    setAnswerReason(decisionId, text) {
      const held = state.inbox?.drafts?.[decisionId]
      if (held === undefined) return
      draft(decisionId, { ...held, reason: text })
    },
    submitAnswer(decisionId) {
      const decision = decisionNow(decisionId)
      const held = state.inbox?.drafts?.[decisionId]
      if (decision === undefined || held?.choice === undefined) return
      void sendAnswer(decision, held.choice, held.reason)
    },
    dismiss() {
      const notice = state.notice
      if (notice !== undefined) publish({ notice: undefined, ...(state.sheet === undefined ? { returnFocus: Object.freeze({ taskId: notice.taskId, control: 'toggle' as const }) } : {}) })
    },
    focusReturned() {
      if (state.returnFocus !== undefined) publish({ returnFocus: undefined })
    },
    stop() {
      if (noticeTimer !== undefined) env.clearTimeout(noticeTimer)
      noticeTimer = undefined
      unwatch()
    },
  }
  return attention
}
