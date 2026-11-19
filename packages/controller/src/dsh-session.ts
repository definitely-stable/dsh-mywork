/**
 * DSH session and agent-runtime binding (architecture §21, §22, §29, §31, §36,
 * §39, §62 items 7 and 22).
 *
 * Three live DSH Cordis services are the whole platform surface this module
 * touches, and each is described structurally rather than imported — the
 * published bundle keeps DSH out of its build graph, exactly as the model
 * catalog binding does:
 *
 * - `sessionController` owns sessions: `create` (fresh), `inspect` and
 *   `resolveAgent` (exact adoption), `list` (the roster, with `running`), `selectModel`
 *   (which returns the route the deployment *resolved*, not the one we asked
 *   for), `prompt`, `cancel`, and the `follow` stream that opens a session log.
 * - `agents` resolves a session id to the live agent a command needs.
 * - `commands` executes one slash-command line without sending it to a model.
 *
 * Scoping a run is a platform decision with one honest answer: an agent preset
 * owns the system prompt, the dynamic context, and the tool surface of every
 * session composed under it (§21; the MW-001 capability check found no
 * per-session tool allow-list to set instead), so the preset travels as
 * `agentPreset` on session creation. The route is pinned with `selectModel` and
 * the permission policy with the `/permission` command — the same sequence the
 * production task board uses on this machine.
 *
 * Stop means stop the work (§51, MW-001 §6.8): the active turn is cancelled and
 * the session is left in place as durable evidence. Nothing here disposes a
 * session.
 *
 * How a prompt is delivered is decided here, not guessed (§36, MW-015 P21):
 * whether it opens a queued turn or steers the turn that is already open is read
 * from the live agent's own status, because the roster's single `running`
 * boolean cannot tell "no turn is open" from "no agent serves this session", and
 * a `steer` aimed at an idle driver *opens* a turn instead of joining one. A
 * turn state the binding cannot observe is refused before anything is delivered.
 *
 * A refusal says why it refused. Both ports answer with the adapter's transport
 * codes — unchanged, because callers already branch on them — and every refusal
 * that is about a session additionally names one of the four
 * `SessionRefusalReason` causes of the contract (§22, §36, §42). That is what
 * keeps "this session is gone", "this session is not live", "this scope
 * contradicts the record", and "this deployment cannot serve the call" from
 * being four spellings of the same word (MW-015 P21).
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  AdapterError,
  portContractVersion,
  type AdapterErrorCode,
  type MyWorkAdapters,
} from '@dsh-mywork/adapter-sdk'
import {
  AGENT_TURN_END_DETAIL_MAX_LENGTH,
  SESSION_REFUSAL_CODES,
  isAgentTurnEndKind,
  type AgentCallOptions,
  type AgentStartOptions,
  type AgentDeliveryAck,
  type AgentDeliverOptions,
  type AgentDeliveryObservation,
  type AgentEventOptions,
  type AgentModelSelection,
  type AgentObserveOptions,
  type AgentResumeRequest,
  type AgentRunScope,
  type AgentRuntimeHandle,
  type AgentRuntimePort,
  type AgentRuntimeStatus,
  type AgentStartRequest,
  type AgentTurnEnd,
  type HarnessPolicy,
  type MyWorkErrorCode,
  type SessionCreateRequest,
  type SessionDescription,
  type SessionEvent,
  type SessionEventPage,
  type SessionId,
  type SessionPort,
  type SessionRefusalReason,
} from '@dsh-mywork/contracts'

import { createAgentLivenessPort, type AgentLivenessPort } from './agent-liveness.ts'

/** Cordis service name of the DSH session controller. */
export const DSH_SESSION_SERVICE = 'sessionController'

/** Cordis service name of the DSH agent registry. */
export const DSH_AGENTS_SERVICE = 'agents'

/** Cordis service name of the DSH command runtime. */
export const DSH_COMMANDS_SERVICE = 'commands'

/**
 * Cordis service name of the DSH session-query reader.
 *
 * 0.2.2 removed `sessionController.inspect` (target commit `0c23ad233d`); the
 * non-activating read that proves an adopted identity and its event prefix moved
 * to `sessionQuery.observeSession`. A 0.2.2 profile mounts it alongside the
 * session controller; an older profile has the controller's `inspect` instead.
 */
export const DSH_SESSION_QUERY_SERVICE = 'sessionQuery'

/** Adapter id the session binding registers in `myworkAdapters`. */
export const DSH_SESSION_ADAPTER_ID = 'dsh-session'

/** Adapter id the agent-runtime binding registers in `myworkAdapters`. */
export const DSH_AGENT_RUNTIME_ADAPTER_ID = 'dsh-agent-runtime'

/** Port family of the session binding. */
export const DSH_SESSION_KIND = 'session'

/** Port family of the agent-runtime binding. */
export const DSH_AGENT_RUNTIME_KIND = 'agent-runtime'

/**
 * Capabilities the agent-runtime binding declares (§37).
 *
 * Every flag is a platform fact, not an aspiration: sessions are created and
 * adopted by identity, their roster reports `running`, their log is read by
 * cursor, an active turn is cancelled without disposing the record, and a run is
 * scoped by preset, model route, and permission policy.
 */
export const DSH_AGENT_RUNTIME_CAPABILITIES: Readonly<Record<string, boolean>> = Object.freeze({
  create: true,
  resume: true,
  stop: true,
  status: true,
  events: true,
  modelSelection: true,
  scopedPrompt: true,
  scopedTools: true,
  scopedPermission: true,
  processRestart: true,
})

/**
 * Capabilities the session binding declares (§37).
 *
 * Deliberately narrower than the runtime's: `SessionPort` is the record surface
 * (create or adopt, read the log, stop the work) and offers no run control, no
 * scope, and no model selection. A caller that requires one of those of the
 * `session` port must be refused rather than answered by an adapter that
 * happens to serve both families.
 */
export const DSH_SESSION_CAPABILITIES: Readonly<Record<string, boolean>> = Object.freeze({
  create: true,
  events: true,
  cancel: true,
  processRestart: true,
})

/** One session roster row, as the DSH session controller reports it. */
export interface DshSessionSummary {
  readonly sessionId: string
  readonly running: boolean
}

/** One exact route as DSH resolved it (§29). */
export interface DshModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** Durable address of one session log. */
export interface DshSessionAddress {
  readonly kind: 'session'
  readonly sessionId: string
}

/** One durable session event, without its payload. */
export interface DshWireEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
}

/** One logical session header carried by a `follow` opening frame. */
export interface DshWireHeader {
  readonly id: string
  readonly agentPreset?: string
}

/** Opening frame of a `follow` stream: the visible window of the session log. */
export interface DshFollowSnapshot {
  readonly type: 'snapshot'
  readonly header: DshWireHeader
  /** Last committed position of the log, which is the cursor the snapshot is complete up to. */
  readonly cursor: number
  readonly records: readonly { readonly event: DshWireEvent }[]
  readonly hasMore: boolean
}

/** Any other frame the stream may carry; this binding closes after the opening one. */
export interface DshFollowOtherFrame {
  readonly type: 'event' | 'assistant-stream'
}

/** One frame of the `follow` stream. */
export type DshFollowFrame = DshFollowSnapshot | DshFollowOtherFrame

/** One event of a session log as the reader returns it, payload included. */
export interface DshInspectedEvent {
  readonly type: string
  /**
   * Durable position of the event in the session log. The platform reports it
   * on every event; declared optional because a reader that only folds types
   * does not need it (the delivery observer does).
   */
  readonly seq?: number
  /**
   * Event time as the platform reports it. Both readers return it
   * (`SessionEvent.time`), so the 0.2.2 `observeSession` materialization keeps it
   * rather than silently dropping a field the inspect form carried (V-M1 NIT 3.7).
   * Optional for the same reason `seq` is: structural readers may omit it.
   */
  readonly time?: number
  readonly data?: Readonly<Record<string, unknown>>
}

/** One non-activating session read: immutable identity metadata plus its event prefix. */
export interface DshSessionInspection {
  readonly meta: { readonly id: string; readonly cwd?: string; readonly agentPreset?: string }
  readonly events: readonly DshInspectedEvent[]
}

/**
 * One caller-owned observation lease from the 0.2.2 session-query reader.
 *
 * Structural mirror of the platform's `SessionObservation`
 * (`session-query/src/observation.ts:17-41` in the target checkout): the
 * header, the inherited prefix length, and the contiguous events at the cut.
 * The lease is disposed by {@link readDshSession} once the caller's copy exists.
 */
export interface DshSessionObservation {
  readonly header: { readonly id: string; readonly cwd?: string; readonly agentPreset?: string }
  readonly inheritedEventCount?: number
  readonly events: readonly DshInspectedEvent[]
  [Symbol.dispose]?(): void
}

/**
 * The read-only session-query surface MyWork uses.
 *
 * 0.2.2's `sessionQuery` service is the target's own non-activating reader
 * (`observeSession`) plus its read-only corpus listing (`listSessions(signal?)`,
 * target `session-query/src/index.ts:186`). Both are read-only by contract;
 * MyWork calls no writer through this seam.
 */
export interface DshSessionQuery {
  observeSession(
    sessionId: string,
    options?: { readonly signal?: AbortSignal; readonly projectionMode?: 'all' | 'none' },
  ): Promise<DshSessionObservation>
  /**
   * Complete logical corpus, newest-first; read-only. Optional because a host may
   * expose the observation reader without the listing.
   */
  listSessions?(signal?: AbortSignal): Promise<readonly unknown[]>
}

/** Stable class codes of the read-only `sessionQuery` diagnostic (P-27, Tier2). */
export const SESSION_QUERY_DIAGNOSTICS_CODES = Object.freeze({
  disabled: 'SESSION_QUERY_DIAGNOSTICS_DISABLED',
  ok: 'SESSION_QUERY_READ_OK',
  listingUnavailable: 'SESSION_QUERY_LISTING_UNAVAILABLE',
  unavailable: 'SESSION_QUERY_UNAVAILABLE',
  readFailed: 'SESSION_QUERY_READ_FAILED',
} as const)

/** One stable code of the {@link SessionQueryDiagnosticsReport}. */
export type SessionQueryDiagnosticsCode =
  (typeof SESSION_QUERY_DIAGNOSTICS_CODES)[keyof typeof SESSION_QUERY_DIAGNOSTICS_CODES]

/** Which read-only capabilities the mounted `sessionQuery` service answers. */
export interface SessionQueryDiagnosticsCapabilities {
  readonly listSessions: boolean
  readonly observeSession: boolean
}

/**
 * One read-only `sessionQuery` diagnostic for the doctor/CLI (P-27, Tier2).
 *
 * `readOnly` is the literal `true`: the probe never mutates the session corpus,
 * and the report states that as data so an operator does not have to trust prose.
 * `enabled:false` (with the dedicated code) is how an unconfigured deployment
 * reports itself — the doctor sees "not enabled", never a silent omission.
 */
export interface SessionQueryDiagnosticsReport {
  readonly readOnly: true
  readonly enabled: boolean
  readonly status: 'disabled' | 'ok' | 'refused'
  readonly code: SessionQueryDiagnosticsCode
  readonly reason?: string
  readonly capabilities: SessionQueryDiagnosticsCapabilities
  readonly sessions?: { readonly count: number }
  readonly checkedAt: number
}

/**
 * The report of a deployment that did not opt into the read-only probe.
 * @param checkedAt - probe timestamp; injectable for tests.
 * @returns a frozen `disabled` report without touching any context service.
 */
export function sessionQueryDiagnosticsDisabled (checkedAt: number = Date.now()): SessionQueryDiagnosticsReport {
  return Object.freeze({
    readOnly: true as const,
    enabled: false,
    status: 'disabled' as const,
    code: SESSION_QUERY_DIAGNOSTICS_CODES.disabled,
    capabilities: Object.freeze({ listSessions: false, observeSession: false }),
    checkedAt,
  })
}

/**
 * Probe the mounted `sessionQuery` service read-only (P-27, Tier2).
 *
 * Only `listSessions(signal)` is called: it is a read-only corpus listing on the
 * 0.2.2 service (`session-query/src/index.ts:186`), and this probe has no path to
 * a writer. An absent service or capability becomes a typed refusal with a stable
 * code instead of an invented result. The probe is opt-in
 * (`Config.sessionQueryDiagnostics`), so an unconfigured deployment performs no
 * service lookup at all and reports itself `disabled`.
 * @param ctx - the host context that may provide `sessionQuery`.
 * @param enabled - the deployment opt-in; `false` performs no service lookup.
 * @param options - optional cancellation and probe deadline.
 * @returns the typed read-only diagnostic report.
 */
export async function collectSessionQueryDiagnostics (
  ctx: Context,
  enabled: boolean,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
): Promise<SessionQueryDiagnosticsReport> {
  const checkedAt = Date.now()
  if (!enabled) return sessionQueryDiagnosticsDisabled(checkedAt)
  const service: unknown = ctx.get(DSH_SESSION_QUERY_SERVICE)
  if (service === null || typeof service !== 'object') {
    return Object.freeze({
      readOnly: true as const,
      enabled: true,
      status: 'refused' as const,
      code: SESSION_QUERY_DIAGNOSTICS_CODES.unavailable,
      reason: `the host does not mount the "${DSH_SESSION_QUERY_SERVICE}" service`,
      capabilities: Object.freeze({ listSessions: false, observeSession: false }),
      checkedAt,
    })
  }
  const query = service as DshSessionQuery
  const listSessions = query.listSessions
  const observeSession = query.observeSession
  const capabilities = Object.freeze({
    listSessions: typeof listSessions === 'function',
    observeSession: typeof observeSession === 'function',
  })
  if (typeof listSessions !== 'function') {
    return Object.freeze({
      readOnly: true as const,
      enabled: true,
      status: capabilities.observeSession ? 'ok' as const : 'refused' as const,
      code: capabilities.observeSession
        ? SESSION_QUERY_DIAGNOSTICS_CODES.listingUnavailable
        : SESSION_QUERY_DIAGNOSTICS_CODES.unavailable,
      reason: capabilities.observeSession
        ? 'the host answers observeSession but exposes no read-only session listing'
        : 'the host answers neither a read-only session listing nor observeSession',
      capabilities,
      checkedAt,
    })
  }
  const signal = options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 5_000)
  try {
    const records = await listSessions.call(query, signal)
    const count = Array.isArray(records) ? records.length : 0
    return Object.freeze({
      readOnly: true as const,
      enabled: true,
      status: 'ok' as const,
      code: SESSION_QUERY_DIAGNOSTICS_CODES.ok,
      capabilities,
      sessions: Object.freeze({ count }),
      checkedAt,
    })
  } catch (error) {
    return Object.freeze({
      readOnly: true as const,
      enabled: true,
      status: 'refused' as const,
      code: SESSION_QUERY_DIAGNOSTICS_CODES.readFailed,
      reason: (error instanceof Error ? error.message : String(error)).slice(0, 300),
      capabilities,
      checkedAt,
    })
  }
}

/**
 * The part of the DSH session controller this binding uses.
 *
 * Names and shapes are the controller's own — `create`, `list`, `selectModel`,
 * `prompt`, `cancel`, `follow` and their request fields
 * (`packages/api/session-controller/src/index.ts`) — so the wrapper is a rename
 * rather than a translation, and a platform change surfaces here as a type error
 * or as a loud refusal rather than as a silent no-op.
 */
export interface DshSessionController {
  /**
   * Read an existing session without creating or activating it.
   *
   * Optional because 0.2.2 removed this method (commit `0c23ad233d`); the
   * 0.2.2 reader is {@link DshSessionQuery.observeSession} and
   * {@link readDshSession} is the one place that prefers whichever the mounted
   * host answers.
   */
  inspect?(sessionId: string, signal?: AbortSignal): Promise<DshSessionInspection>
  /** Activate the exact existing identity; never mint a replacement. */
  resolveAgent(sessionId: string): Promise<{ readonly agent: DshAgent } | { readonly error: unknown }>
  /** Create a conversation; DSH may replace a nonblank requested identity. */
  create(request: {
    readonly cwd?: string
    readonly sessionId?: string
    readonly agentPreset?: string
  }): Promise<{ readonly sessionId: string; readonly agentPreset?: string }>
  /**
   * Read every visible session, including the ones no live agent serves.
   *
   * The signal is not decoration: the controller's own `list` and `prompt`
   * dereference it, so an in-process caller that omits it gets a `TypeError`
   * instead of a session. Both are therefore always passed one.
   */
  list(
    request: { readonly cursor?: string },
    signal: AbortSignal,
  ): Promise<{ readonly items: readonly DshSessionSummary[] }>
  /** Resolve and install one session-local route. */
  selectModel(request: {
    readonly sessionId: string
    readonly provider?: string
    readonly model: string
    readonly reasoningEffort?: string
  }): Promise<{ readonly selected: DshModelSelection }>
  /** Admit one prompt into the session's agent. */
  prompt(
    request: {
      readonly requestId: string
      readonly sessionId: string
      readonly mode: 'queue' | 'steer'
      readonly content: readonly { readonly type: 'text'; readonly text: string }[]
    },
    signal: AbortSignal,
  ): Promise<{ readonly accepted: true }>
  /**
   * Cancel the session's active turn, keeping its pending inbox. The controller
   * answers synchronously; the union keeps the structural description honest
   * about that while every caller here awaits the result either way.
   */
  cancel(request: { readonly sessionId: string }): { readonly accepted: true } | Promise<{ readonly accepted: true }>
  /** Open the session log: a complete opening snapshot, then live frames. */
  follow(
    request: { readonly address: DshSessionAddress; readonly maxMessages?: number },
    signal: AbortSignal,
  ): AsyncIterable<DshFollowFrame>
}

/** One live agent, as far as a command needs to address it. */
export interface DshAgent {
  readonly session: { readonly id: string }
  /**
   * The agent's observed turn lifecycle (DSH `core/agent/src/runtime-types.ts:109`).
   *
   * `idle` means no driver is active; `running` means a turn is open. The field
   * is optional because the registry is described structurally: an agent that
   * does not declare it leaves the turn state unobservable, and a delivery that
   * cannot read it refuses instead of choosing a mode by guess (§36).
   */
  readonly status?: 'idle' | 'running'
  /** Pending input; maintenance may leave the public status idle while this is non-empty. */
  readonly inbox?: { readonly hasPending: boolean }
}

/**
 * One live agent as the platform's *public* face reports it.
 *
 * The runtime face this binding drives (`{@link DshAgent}`) augments the same
 * live object with `session` and `status`; the public half carries the id and
 * nothing else. A liveness question is answered by the public half, so that is
 * the half this module declares.
 */
export interface DshLiveAgent {
  /** Session-backed agent identity (the platform's public `Agent.id`). */
  readonly id: string
}

/** The part of the DSH agent registry this binding uses. */
export interface DshAgentRegistry {
  /** The live agent serving one session, or undefined when no agent is attached. */
  get(sessionId: string): DshAgent | undefined
  /**
   * Every live agent, when this registry can enumerate them.
   *
   * Optional on purpose: a registry that cannot list must be able to say so,
   * and a caller that asks it to reconcile against a roster gets `undefined`
   * (unknown) instead of `[]` (nothing is live) — the difference between the
   * two is the difference between leaving live work alone and closing it.
   */
  list?(): readonly DshLiveAgent[]
}

/** One settled command, as the DSH command runtime reports it. */
export interface DshCommandExecution {
  readonly result: { readonly kind: string; readonly text?: string }
}

/** The part of the DSH command runtime this binding uses. */
export interface DshCommandRuntime {
  /** Parse and execute one slash-command line without sending it to a model. */
  execute(
    agent: DshAgent,
    line: string,
    attachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<DshCommandExecution | undefined>
}

/** The live DSH services one binding drives. */
export interface DshSessionApi {
  /** The session controller. */
  readonly controller: DshSessionController
  /** The 0.2.2 non-activating session reader; absent on older hosts (which answer `inspect`). */
  readonly sessionQuery?: DshSessionQuery
  /** The agent registry; absent when the profile mounts none. */
  readonly agents?: DshAgentRegistry
  /** The command runtime; absent when the profile mounts none. */
  readonly commands?: DshCommandRuntime
  /**
   * Overrides the identity DSH stores on the accepted prompt message.
   *
   * Absent by default: the binding derives the identity from the run it is
   * delivering, so a repeated delivery reaches the platform under the identity it
   * already admitted (see {@link DshAgentRuntime}). A caller that needs
   * identities of its own supplies this factory instead.
   */
  readonly mintRequestId?: () => string
}

/**
 * Read one existing session without creating or activating it.
 *
 * 0.2.2 moved this capability: `sessionController.inspect` is gone (target
 * commit `0c23ad233d`, "remove unused inspection facade") and
 * `sessionQuery.observeSession(sessionId, { projectionMode: 'none' })` is the
 * target's own replacement reader (it is what the target migrated its internal
 * callers to). The platform's contract makes observations caller-owned leases,
 * so the lease is disposed here after the caller's copy is materialized; the
 * event objects are copied field by field because the lease's array is not
 * guaranteed to outlive it.
 * @param api - the live DSH services this binding drives.
 * @param sessionId - Session identity to read.
 * @param signal - caller cancellation for persistence reads.
 * @returns the identity metadata and event prefix, in the shape the call sites used before 0.2.2.
 * @throws {DshSessionRefusal} `runtime-unavailable` when the host answers neither reader.
 */
export async function readDshSession(
  api: DshSessionApi,
  sessionId: string,
  signal?: AbortSignal,
): Promise<DshSessionInspection> {
  const inspect = api.controller.inspect
  if (typeof inspect === 'function') {
    return inspect.call(api.controller, sessionId, signal)
  }
  const observeSession = api.sessionQuery?.observeSession
  if (typeof observeSession !== 'function') {
    throw new DshSessionRefusal(
      'runtime-unavailable',
      'dsh-mywork: this host answers neither sessionController.inspect nor sessionQuery.observeSession, so an existing session cannot be read',
      { details: { sessionId, required: 'sessionQuery.observeSession' } },
    )
  }
  const observation = await observeSession.call(api.sessionQuery, sessionId, {
    projectionMode: 'none',
    ...(signal === undefined ? {} : { signal }),
  })
  try {
    const events = [...observation.events].map(event => ({
      type: event.type,
      ...(typeof event.seq === 'number' ? { seq: event.seq } : {}),
      ...(typeof event.time === 'number' ? { time: event.time } : {}),
      ...(event.data === undefined ? {} : { data: event.data }),
    }))
    return {
      meta: {
        id: String(observation.header.id),
        ...(observation.header.cwd === undefined ? {} : { cwd: observation.header.cwd }),
        ...(observation.header.agentPreset === undefined ? {} : { agentPreset: observation.header.agentPreset }),
      },
      events,
    }
  } finally {
    const dispose = observation[Symbol.dispose]
    if (typeof dispose === 'function') dispose.call(observation)
  }
}

/**
 * The signal passed to a platform call the caller did not want to cancel.
 *
 * It is shared and never aborted on purpose: the controller's `list` and
 * `prompt` dereference the signal they are given, so "no caller cancellation"
 * has to be expressed as a real signal rather than as an absent argument.
 */
const NEVER_ABORTED = new AbortController().signal

/** One event of a session log, payload included. */
type InspectedEvent = DshInspectedEvent

/** The turn number an owner event carries, when it carries a usable one. */
function turnOf(event: InspectedEvent): number | undefined {
  const turn = event.data?.['turn']
  return typeof turn === 'number' && Number.isSafeInteger(turn) && turn >= 0 ? turn : undefined
}

/**
 * The highest turn number a session log records, opened or ended; 0 for a log
 * with no turn.
 *
 * An opened turn counts as well as an ended one: a turn still open when a run
 * admits its prompt belongs to whoever opened it, so its later end must not be
 * read as this run's.
 * @param events - the session log, as `inspect` returned it.
 */
export function sessionTurnFloor(events: readonly InspectedEvent[]): number {
  let floor = 0
  for (const event of events) {
    if (event.type !== 'turn/start' && event.type !== 'turn/end') continue
    const turn = turnOf(event)
    if (turn !== undefined && turn > floor) floor = turn
  }
  return floor
}

/** A short code from an owner value: the characters of an identifier, bounded; nothing else travels. */
function shortCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const code = value.replace(/[^A-Za-z0-9._:/-]/g, '').slice(0, AGENT_TURN_END_DETAIL_MAX_LENGTH)
  return code === '' ? undefined : code
}

/**
 * The last turn end a session log records, in MyWork's closed vocabulary.
 *
 * DSH records `turn/end { turn, reason }` with an extensible reason set, so a
 * reason this module does not name becomes `unknown` with the owner's name as
 * its detail — never `completed`. Only codes leave the owner: the failure code
 * of an `error`, the cause of an `aborted`, never a message.
 * @param events - the session log, as `inspect` returned it.
 */
export function lastTurnEndOf(events: readonly InspectedEvent[]): AgentTurnEnd | undefined {
  let last: { readonly turn: number; readonly event: InspectedEvent } | undefined
  for (const event of events) {
    if (event.type !== 'turn/end') continue
    const turn = turnOf(event)
    if (turn !== undefined && (last === undefined || turn >= last.turn)) last = { turn, event }
  }
  return last === undefined ? undefined : turnEndOf(last.turn, last.event)
}

/** What a session log says about the turn a run opened above its floor. */
export interface RunTurnEnd {
  /** The first turn that ended above the floor, in MyWork's vocabulary. */
  readonly end?: AgentTurnEnd
  /** More than one turn was opened above the floor, so the end may not be the run's. */
  readonly ambiguous: boolean
}

/**
 * The end of the first turn above a run's floor, and whether any other turn
 * was opened above that floor.
 *
 * The run's prompt opens (or steers into) exactly one turn above the floor. A
 * second turn there is a prompt from another surface: whether it ran before or
 * after the run's own cannot be told from turn numbers, so the answer is
 * ambiguous rather than "the latest".
 * @param events - the session log, as `inspect` returned it.
 * @param floor - the run's turn floor.
 */
export function runTurnEndOf(events: readonly InspectedEvent[], floor: number): RunTurnEnd {
  const opened = new Set<number>()
  let first: { readonly turn: number; readonly event: InspectedEvent } | undefined
  for (const event of events) {
    if (event.type !== 'turn/start' && event.type !== 'turn/end') continue
    const turn = turnOf(event)
    if (turn === undefined || turn <= floor) continue
    opened.add(turn)
    if (event.type === 'turn/end' && (first === undefined || turn < first.turn)) first = { turn, event }
  }
  return Object.freeze({
    ...(first === undefined ? {} : { end: turnEndOf(first.turn, first.event) }),
    ambiguous: opened.size > 1,
  })
}

/** One `turn/end` event in MyWork's closed vocabulary. */
function turnEndOf(turn: number, event: InspectedEvent): AgentTurnEnd {
  const reason = event.data?.['reason'] as Readonly<Record<string, unknown>> | undefined
  const raw = reason !== null && typeof reason === 'object' ? reason['kind'] : undefined
  if (!isAgentTurnEndKind(raw) || raw === 'unknown') {
    const detail = shortCode(raw) ?? 'missing-reason'
    return Object.freeze({ turn: turn, kind: 'unknown', detail })
  }
  let detail: string | undefined
  if (raw === 'error') {
    const failure = reason?.['error'] as Readonly<Record<string, unknown>> | undefined
    detail = shortCode(failure !== null && typeof failure === 'object' ? failure['code'] : undefined)
  } else if (raw === 'aborted') {
    const cause = reason?.['reason'] as Readonly<Record<string, unknown>> | undefined
    detail = shortCode(cause !== null && typeof cause === 'object' ? cause['kind'] : undefined)
  }
  return Object.freeze({ turn: turn, kind: raw, ...(detail === undefined ? {} : { detail }) })
}

/** Prefix every prompt identity this binding derives or mints carries. */
export const DSH_REQUEST_ID_PREFIX = 'dsh-mywork-'

/**
 * The cause a refused delivery names when it could not establish the turn state.
 *
 * Deliberately **not** a §42 `MyWorkErrorCode` and not a
 * {@link SessionRefusalReason}: the session vocabulary is closed at four causes
 * (`contracts/src/session.ts:978-1003`) and the canonical code set is closed
 * with it, so a fifth entry is not this binding's to allocate. The refusal is the
 * existing `runtime-unavailable` — `ADAPTER_UNAVAILABLE` — and this value travels
 * in its `details.reason`, which is where the boundary is named rather than
 * hidden.
 */
export const DSH_TURN_STATE_UNKNOWN = 'TURN_STATE_UNKNOWN'

/**
 * The adapter code each refusal keeps.
 *
 * An {@link AdapterErrorCode} describes *how* a call failed — unreachable,
 * unknown reference, conflicting state — which is a transport fact and not a
 * cause. Four different session causes share `unavailable`, so the cause
 * travels beside the code instead of replacing it, and every code below is the
 * one this binding raised before the reasons existed: a caller that already
 * branched on the transport code keeps branching the same way.
 */
const ADAPTER_CODE_OF_REFUSAL: Readonly<Record<SessionRefusalReason, AdapterErrorCode>> = Object.freeze({
  'session-missing': 'invalid-ref',
  'session-not-live': 'unavailable',
  'session-scope-mismatch': 'conflict',
  'runtime-unavailable': 'unavailable',
})

/**
 * A refusal of the DSH binding that names *why* it refused (§36, §39, §42).
 *
 * The transport code answers "how did the call fail" and cannot answer "what is
 * wrong": a caller that has to decide between retrying, resuming, and reporting
 * an outage must not read "this session is gone" and "this deployment is down"
 * as the same answer. The reason travels as data beside the code, together with
 * the canonical §42 code it maps to, so nothing is inferred from the message.
 *
 * The subclass deliberately keeps the base class's name: the SDK recognises an
 * adapter error across a bundle boundary by name plus code
 * (`AdapterError[Symbol.hasInstance]`), and a class that renamed itself would
 * stop being recognised by a caller holding another copy of the SDK.
 */
export class DshSessionRefusal extends AdapterError {
  /** Why the binding refused, from the closed vocabulary of the contract. */
  readonly reason: SessionRefusalReason

  /** Canonical §42 code the reason maps to; see `SESSION_REFUSAL_CODES`. */
  readonly refusalCode: MyWorkErrorCode

  /**
   * Structured context carried beside the code and the reason.
   *
   * A refusal that names its cause in a sentence is still a sentence: a caller
   * that has to branch — most of all on the turn state a delivery could not
   * establish — reads the machine-readable cause here instead of parsing the
   * message. Nothing but plain data may travel in it.
   */
  readonly details: Readonly<Record<string, unknown>>

  /**
   * @param reason - the cause, as the contract names it.
   * @param message - human-readable detail; never parsed by callers.
   * @param options - optional structured details and underlying platform failure.
   */
  constructor(
    reason: SessionRefusalReason,
    message: string,
    options: { cause?: unknown; details?: Readonly<Record<string, unknown>> } = {},
  ) {
    super(ADAPTER_CODE_OF_REFUSAL[reason], message, options)
    this.reason = reason
    this.refusalCode = SESSION_REFUSAL_CODES[reason]
    this.details = Object.freeze({ ...options.details })
  }
}

/**
 * Choose how one prompt reaches a session, from the observed turn state.
 *
 * The source is the live agent's own status and never the session roster: the
 * roster reports one `running` boolean whose `false` means either "no turn is
 * open" or "no live agent serves the session" (DSH
 * `api/session-controller/src/list.ts:114`, `:146-153`), and a mode chosen from
 * an answer that cannot tell those two apart is not a decision.
 *
 * `running` is steered into the open turn. `idle` is queued, because the
 * platform's `followup` adds a turn without interrupting one (DSH
 * `api/session-controller/src/commands.ts:364-365`). A session with **no live
 * agent** is queued as well: no driver means no open turn, and the queued
 * delivery is what admits the first one. That last choice is conservative and
 * it is named here rather than hidden.
 *
 * A turn state this binding cannot read — the field absent, or a value outside
 * the union — is refused before anything is delivered, because the platform
 * does not check `steer` against the turn state on the prompt path
 * (`commands.ts:364`) and a `steer` aimed at an idle driver *opens* a turn
 * (DSH `core/agent-loop/src/agent.ts:167-169`): guessing would silently turn a
 * queued message into a wake-up.
 * @param agent - the live agent serving the session, or `undefined` when none does.
 * @throws {DshSessionRefusal} `runtime-unavailable` with
 *   `details.reason === 'TURN_STATE_UNKNOWN'` when the turn state is not
 *   observable, and never after a delivery.
 */
function deliveryModeOf(agent: DshAgent | undefined): 'queue' | 'steer' {
  if (agent === undefined) return 'queue'
  const status: unknown = agent.status
  if (status === 'running') return 'steer'
  if (status === 'idle') return 'queue'
  throw new DshSessionRefusal(
    'runtime-unavailable',
    `dsh-mywork: the turn state of session "${agent.session.id}" is not observable `
    + `(the live agent's status ${status === undefined ? 'is absent' : `is "${String(status)}"`}), `
    + 'so a prompt cannot be delivered without guessing between steering an open turn and queuing a closed one',
    { details: { reason: DSH_TURN_STATE_UNKNOWN, stage: 'before-delivery', sessionId: agent.session.id } },
  )
}

/**
 * What one session log says about delivery identity `requestId`.
 *
 * The platform records the identity on the admitted `user/message` event as
 * `data.source.rpcId` (DSH `api/session-controller/src/commands.ts:330-335`,
 * `:602-613`), which is the durable echo the reconcile step reads. A log that
 * holds no `user/message` event exposing an identity cannot answer "no": absence
 * of the field is "cannot tell", never a proof the message was never admitted.
 * @param events - the log, as `inspect` returned it.
 * @param requestId - the identity to look for.
 * @returns `true` when seen, `false` when the readable log proves it absent, and
 *   `undefined` when the log does not expose identities.
 */
function requestSeenOf(
  events: readonly { readonly type: string; readonly data?: Readonly<Record<string, unknown>> }[],
  requestId: string,
): boolean | undefined {
  let exposesIdentity = false
  for (const event of events) {
    if (event.type !== 'user/message') continue
    const source = event.data?.['source']
    if (source === null || typeof source !== 'object') continue
    const rpcId = (source as Readonly<Record<string, unknown>>)['rpcId']
    if (typeof rpcId !== 'string') continue
    exposesIdentity = true
    if (rpcId === requestId) return true
  }
  return exposesIdentity ? false : undefined
}

/**
 * The highest durable position one readable session log reports.
 *
 * Positions are what the completion probe reads against, so the observation
 * reports the platform's own `seq` and never a count: a count would be right only
 * while the log is a gap-free prefix.
 * @param events - the log, as `inspect` returned it.
 * @returns the highest position, or `undefined` when no event carries one.
 */
function lastEventSeqOf(
  events: readonly { readonly seq?: number }[],
): number | undefined {
  let last: number | undefined
  for (const event of events) {
    if (typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq) || event.seq < 0) continue
    if (last === undefined || event.seq > last) last = event.seq
  }
  return last
}

/**
 * The DSH session adapter: the record surface of §36 over the live controller.
 */
export class DshSessionAdapter implements SessionPort {
  readonly #api: DshSessionApi

  /**
   * @param api - the live DSH services to drive.
   */
  constructor(api: DshSessionApi) {
    this.#api = api
  }

  /**
   * Create a session, or adopt the durable one an explicit identity names.
   * @param request - workspace, optional preset, optional explicit identity.
   * @param options - caller-owned cancellation.
   * @throws {AdapterError} `cancelled` for an aborted call, `conflict` for a
   *   workspace or preset contradiction, `unavailable` when the controller refuses.
   */
  async create(request: SessionCreateRequest, options: AgentCallOptions = {}): Promise<SessionDescription> {
    refuseIfAborted(options.signal, 'creating a session')
    return await this.#create(request, options.signal)
  }

  /**
   * Read the session log after a cursor.
   *
   * The log is opened through `follow`, whose first frame is the complete
   * visible window; the stream is closed immediately after it, so a read costs
   * one frame and never subscribes the caller to live traffic.
   * @param sessionId - real session identity.
   * @param cursor - last position the caller has seen; absent reads from the beginning.
   * @param options - caller-owned cancellation and the page bound.
   * @throws {AdapterError} `cancelled` for an aborted call, `invalid-ref` when the
   *   session does not exist, `unavailable` when the platform cannot serve the read.
   */
  async events(
    sessionId: SessionId,
    cursor = 0,
    options: AgentEventOptions = {},
  ): Promise<SessionEventPage> {
    refuseIfAborted(options.signal, `reading the log of session "${sessionId}"`)
    return await this.#events(sessionId, cursor, options)
  }

  /**
   * Cancel the session's active turn. The session is never disposed: it stays
   * durable evidence (§51, MW-001 §6.8).
   * @param sessionId - real session identity.
   * @param options - caller-owned cancellation.
   * @throws {AdapterError} `cancelled` for an aborted call, `invalid-ref` when the
   *   session does not exist, `unavailable` when the platform refuses.
   */
  async cancel(sessionId: SessionId, options: AgentCallOptions = {}): Promise<void> {
    refuseIfAborted(options.signal, `cancelling session "${sessionId}"`)
    const exists = await this.#sessionExists(sessionId, options.signal)
    if (!exists) {
      throw new DshSessionRefusal('session-missing', `dsh-mywork: session "${sessionId}" does not exist`)
    }
    try {
      await this.#api.controller.cancel({ sessionId })
    } catch (error) {
      // The roster just proved the session is durable, so `session/not-found`
      // here means the controller serves no live agent for it: a session whose
      // process went away has no running work, and stop is idempotent for
      // exactly that state (§39 "process restart"). Nothing was disposed.
      if (dshErrorCode(error) === 'session/not-found') return
      throw mapDshFailure(error, `cancelling session "${sessionId}"`)
    }
  }

  /** Create or adopt one session through the controller. */
  async #create(
    request: SessionCreateRequest,
    signal: AbortSignal | undefined,
  ): Promise<SessionDescription> {
    try {
      if (request.sessionId !== undefined) {
        const checkScope = (inspected: DshSessionInspection): string | undefined => {
          let preset: unknown = inspected.meta.agentPreset
          let cwd: unknown = inspected.meta.cwd
          for (const event of inspected.events) {
            if (event.type === 'agent-preset/selected') preset = event.data?.['agentPreset']
            if (event.type === 'working-directory/change') cwd = event.data?.['cwd']
          }
          if (
            inspected.meta.id !== request.sessionId
            || inspected.meta.cwd !== request.workspacePath
            || cwd !== request.workspacePath
            || (request.agentPreset !== undefined && preset !== request.agentPreset)
          ) {
            throw new DshSessionRefusal('session-scope-mismatch', 'dsh-mywork: the saved session does not match the requested worktree or preset')
          }
          return typeof preset === 'string' ? preset : undefined
        }
        checkScope(await readDshSession(this.#api, request.sessionId, signal))
        refuseIfAborted(signal, 'adopting a session')
        const resolved = await this.#api.controller.resolveAgent(request.sessionId)
        refuseIfAborted(signal, 'adopting a session')
        if ('error' in resolved) throw resolved.error
        if (resolved.agent.session.id !== request.sessionId) {
          throw new DshSessionRefusal('session-scope-mismatch', 'dsh-mywork: session adoption returned a different identity')
        }
        const preset = checkScope(await readDshSession(this.#api, request.sessionId, signal))
        refuseIfAborted(signal, 'adopting a session')
        return { sessionId: request.sessionId, ...(preset === undefined ? {} : { agentPreset: preset }) }
      }
      const created = await this.#api.controller.create({
        cwd: request.workspacePath,
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
      })
      return {
        sessionId: created.sessionId,
        ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }),
      }
    } catch (error) {
      if (signal?.aborted === true) throw cancelled(`creating a session in "${request.workspacePath}"`)
      if (error instanceof AdapterError) throw error
      throw mapDshFailure(error, `creating a session in "${request.workspacePath}"`)
    }
  }

  /** Read one opening snapshot of the session log and normalise it. */
  async #events(
    sessionId: SessionId,
    cursor: number,
    options: AgentEventOptions,
  ): Promise<SessionEventPage> {
    const controller = new AbortController()
    const signal = options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, options.signal])
    let iterator: AsyncIterator<DshFollowFrame> | undefined
    let opening: DshFollowFrame
    try {
      // The call itself stays inside the guard: an implementation that validates
      // eagerly throws here, and a raw platform error must not reach the caller.
      iterator = this.#api.controller.follow(
        {
          address: { kind: 'session', sessionId },
          ...(options.maxEvents === undefined ? {} : { maxMessages: options.maxEvents }),
        },
        signal,
      )[Symbol.asyncIterator]()
      const first = await iterator.next()
      if (first.done === true) {
        throw new DshSessionRefusal(
          'runtime-unavailable',
          `dsh-mywork: the session log of "${sessionId}" opened with no frame`,
        )
      }
      opening = first.value
    } catch (error) {
      if (options.signal?.aborted === true) throw cancelled(`reading the log of session "${sessionId}"`)
      if (error instanceof AdapterError) throw error
      throw mapDshFailure(error, `reading the log of session "${sessionId}"`)
    } finally {
      // The opening frame is the whole read: release the stream either way.
      controller.abort()
      await iterator?.return?.(undefined)
    }
    if (opening.type !== 'snapshot') {
      throw new DshSessionRefusal(
        'runtime-unavailable',
        `dsh-mywork: the session log of "${sessionId}" opened with a "${opening.type}" frame instead of a snapshot`,
      )
    }
    return pageOf(opening, cursor)
  }

  /** Whether the roster knows one session, which is what makes it durable. */
  async #sessionExists(sessionId: SessionId, signal: AbortSignal | undefined): Promise<boolean> {
    try {
      const roster = await this.#api.controller.list({}, signal ?? NEVER_ABORTED)
      return roster.items.some(item => item.sessionId === sessionId)
    } catch (error) {
      if (signal?.aborted === true) throw cancelled(`reading the session roster for "${sessionId}"`)
      throw mapDshFailure(error, `reading the session roster for "${sessionId}"`)
    }
  }
}

/**
 * The DSH agent-runtime adapter: one attempt's run over a scoped session.
 */
export class DshAgentRuntime implements AgentRuntimePort {
  readonly #sessions: DshSessionAdapter
  readonly #api: DshSessionApi

  /**
   * @param api - the live DSH services to drive.
   */
  constructor(api: DshSessionApi) {
    this.#api = api
    this.#sessions = new DshSessionAdapter(api)
  }

  /** The session record surface this runtime drives. */
  get sessions(): SessionPort {
    return this.#sessions
  }

  /**
   * Create the session, apply the scope, and admit the prompt.
   * @param request - run identity, workspace, prompt, and scope.
   * @param options - caller-owned cancellation.
   * @throws {AdapterError} `cancelled` for an aborted call, `conflict` for a
   *   duplicate session, `unavailable` when a scope cannot be applied at all.
   */
  async start(request: AgentStartRequest, options: AgentStartOptions = {}): Promise<AgentRuntimeHandle> {
    refuseIfAborted(options.signal, `starting run "${request.runId}"`)
    const session = await this.#sessions.create(
      {
        workspacePath: request.workspacePath,
        ...(request.scope === undefined ? {} : { agentPreset: request.scope.agentPreset }),
      },
      options,
    )
    // The floor is read before anything of this run can open a turn — applying
    // the scope may already open the turn the prompt then steers into — so the
    // run's turn is the one above it.
    let turnFloor: number
    try {
      turnFloor = sessionTurnFloor((await readDshSession(this.#api, session.sessionId, options.signal)).events)
    } catch (error) {
      if (options.signal?.aborted === true) throw cancelled(`starting run "${request.runId}"`)
      if (error instanceof AdapterError) throw error
      throw mapDshFailure(error, `reading the turn floor of run "${request.runId}"`)
    }
    // The caller binds the session before the first model request can exist,
    // which may come from a turn the scope opens.
    await options.beforePrompt?.({ sessionId: session.sessionId, turnFloor })
    const route = await this.#assertScope(session.sessionId, request.scope, options.signal)
    refuseIfAborted(options.signal, `starting run "${request.runId}"`)
    await this.#prompt(session.sessionId, request.runId, request.prompt, options.signal)
    return {
      runId: request.runId,
      sessionId: session.sessionId,
      ...(route === undefined ? {} : { route }),
      turnFloor,
    }
  }

  /**
   * Adopt the session a previous run used and re-assert its scope.
   * @param request - run identity, real session identity, workspace, and scope.
   * @param options - caller-owned cancellation.
   * @throws {AdapterError} `cancelled` for an aborted call, `invalid-ref` for an
   *   unknown session, `conflict` when the workspace contradicts the record.
   */
  async resume(request: AgentResumeRequest, options: AgentCallOptions = {}): Promise<AgentRuntimeHandle> {
    refuseIfAborted(options.signal, `resuming run "${request.runId}"`)
    const session = await this.#sessions.create(
      {
        workspacePath: request.workspacePath,
        sessionId: request.sessionId,
        ...(request.scope === undefined ? {} : { agentPreset: request.scope.agentPreset }),
      },
      options,
    )
    const route = await this.#assertScope(session.sessionId, request.scope, options.signal)
    return {
      runId: request.runId,
      sessionId: session.sessionId,
      ...(route === undefined ? {} : { route }),
    }
  }

  /**
   * Read the run's state from the session roster and the live agent's pending input.
   * @param handle - handle returned by {@link start} or {@link resume}.
   * @param options - caller-owned cancellation.
   * @throws {AdapterError} `cancelled` for an aborted call, `invalid-ref` when the
   *   session does not exist, `unavailable` when the roster cannot be read.
   */
  async status(handle: AgentRuntimeHandle, options: AgentCallOptions = {}): Promise<AgentRuntimeStatus> {
    refuseIfAborted(options.signal, `reading run "${handle.runId}"`)
    try {
      const roster = await this.#api.controller.list({}, options.signal ?? NEVER_ABORTED)
      const found = roster.items.find(item => item.sessionId === handle.sessionId)
      if (found === undefined) {
        throw new DshSessionRefusal(
          'session-missing',
          `dsh-mywork: session "${handle.sessionId}" of run "${handle.runId}" does not exist`,
        )
      }
      const agent = this.#api.agents?.get(handle.sessionId)
      const pending = agent?.inbox?.hasPending
      if (!found.running && typeof pending !== 'boolean') {
        throw new DshSessionRefusal(
          'runtime-unavailable',
          `dsh-mywork: session "${handle.sessionId}" is not running, but its pending input cannot be observed; completion is unknown`,
        )
      }
      // Read status after the inbox: consuming queued input may have started the driver since the roster read.
      const running = found.running || pending === true || agent?.status === 'running'
      let lastTurnEnd: AgentTurnEnd | undefined
      let ambiguous = false
      if (!running) {
        // How the turn ended is read from the log; a log that cannot be read
        // leaves it unobserved, and the caller must not read that as completed.
        try {
          const events = (await readDshSession(this.#api, handle.sessionId, options.signal)).events
          const floor = handle.turnFloor
          if (typeof floor === 'number' && Number.isSafeInteger(floor) && floor >= 0) {
            const reading = runTurnEndOf(events, floor)
            lastTurnEnd = reading.end
            ambiguous = reading.ambiguous
          } else {
            lastTurnEnd = lastTurnEndOf(events)
          }
        } catch {
          if (options.signal?.aborted === true) throw cancelled(`reading run "${handle.runId}"`)
          lastTurnEnd = undefined
          ambiguous = false
        }
      }
      return {
        runId: handle.runId,
        sessionId: found.sessionId,
        running,
        ...(lastTurnEnd === undefined ? {} : { lastTurnEnd }),
        ...(ambiguous ? { turnEndAmbiguous: true as const } : {}),
      }
    } catch (error) {
      if (options.signal?.aborted === true) throw cancelled(`reading run "${handle.runId}"`)
      if (error instanceof AdapterError) throw error
      throw mapDshFailure(error, `reading run "${handle.runId}"`)
    }
  }

  /**
   * Stop the run's work; idempotent, and never destructive.
   * @param handle - handle returned by {@link start} or {@link resume}.
   * @param options - caller-owned cancellation.
   * @throws {AdapterError} `cancelled` for an aborted call, `invalid-ref` when the
   *   session does not exist.
   */
  async stop(handle: AgentRuntimeHandle, options: AgentCallOptions = {}): Promise<void> {
    refuseIfAborted(options.signal, `stopping run "${handle.runId}"`)
    await this.#sessions.cancel(handle.sessionId, options)
  }

  /**
   * Read the run's durable events after a cursor.
   * @param handle - handle returned by {@link start} or {@link resume}.
   * @param cursor - last position the caller has seen; absent reads from the beginning.
   * @param options - caller-owned cancellation and the page bound.
   */
  async events(
    handle: AgentRuntimeHandle,
    cursor = 0,
    options: AgentEventOptions = {},
  ): Promise<SessionEventPage> {
    refuseIfAborted(options.signal, `reading events of run "${handle.runId}"`)
    return await this.#sessions.events(handle.sessionId, cursor, options)
  }

  /**
   * Admit one continuation into the run's session.
   *
   * The mode is decided by the observed turn state ({@link deliveryModeOf}), never
   * guessed, and the identity is the caller's: a repeat of the same `requestId`
   * on the same live agent is answered `{accepted:true}` without a second delivery
   * (DSH `api/session-controller/src/commands.ts:330`, `:602-612`), so the caller
   * can retry safely exactly while it keeps the identity. An accepted admission
   * says nothing about the turn: completion is observed through {@link observe}
   * and {@link events}.
   * @param handle - handle from {@link start} or {@link resume}; never a new session.
   * @param text - the continuation, already rendered and bounded by the caller.
   * @param options - the Host identity this admission is made under.
   * @throws {AdapterError} `cancelled` for an aborted call, `invalid-ref` for an
   *   absent identity, and the typed turn-state refusal before anything is
   *   delivered when the mode cannot be observed.
   */
  async deliver(handle: AgentRuntimeHandle, text: string, options: AgentDeliverOptions): Promise<AgentDeliveryAck> {
    refuseIfAborted(options?.signal, `delivering a continuation to session "${handle.sessionId}"`)
    if (typeof options?.requestId !== 'string' || options.requestId.trim() === '') {
      throw new AdapterError(
        'invalid-ref',
        'dsh-mywork: a continuation needs the Host identity it is admitted under; an empty requestId cannot be retried safely',
      )
    }
    const mode = this.#deliveryMode(handle.sessionId)
    try {
      await this.#api.controller.prompt(
        {
          requestId: options.requestId,
          sessionId: handle.sessionId,
          mode,
          content: [{ type: 'text', text }],
        },
        options.signal ?? NEVER_ABORTED,
      )
    } catch (error) {
      if (options.signal?.aborted === true) throw cancelled(`delivering a continuation to session "${handle.sessionId}"`)
      throw mapDshDeliveryFailure(error, handle.sessionId, mode)
    }
    return Object.freeze({ mode, accepted: true as const })
  }

  /**
   * Read the session log for one delivery identity and its committed end.
   *
   * The read is `inspect`, which is documented to return the attached state or
   * the persisted header and event prefix **without activating the Agent** (DSH
   * `api/session-controller/src/index.ts:223-243`), so a reconcile can never wake
   * the session as a side effect. A log that cannot be read at all answers
   * `readable: false` instead of throwing: "cannot tell" is the observation the
   * caller's lost-acknowledgement branch is built on, and an outage is not a
   * proof of absence.
   * @param handle - handle of the session the delivery was made into.
   * @param options - identity to look for.
   * @throws {AdapterError} `cancelled` only for a caller-aborted call.
   */
  async observe(handle: AgentRuntimeHandle, options: AgentObserveOptions = {}): Promise<AgentDeliveryObservation> {
    refuseIfAborted(options.signal, `observing the log of session "${handle.sessionId}"`)
    let events: readonly { readonly type: string; readonly seq?: number; readonly data?: Readonly<Record<string, unknown>> }[]
    try {
      events = (await readDshSession(this.#api, handle.sessionId, options.signal ?? NEVER_ABORTED)).events
    } catch {
      if (options.signal?.aborted === true) throw cancelled(`reading the log of session "${handle.sessionId}"`)
      return Object.freeze({ readable: false })
    }
    const lastSeq = lastEventSeqOf(events)
    const requestSeen = options.requestId === undefined ? undefined : requestSeenOf(events, options.requestId)
    return Object.freeze({
      readable: true,
      ...(requestSeen === undefined ? {} : { requestSeen }),
      ...(lastSeq === undefined ? {} : { lastSeq }),
    })
  }

  /**
   * Apply the scope to a session: preset (already carried by creation), the model
   * route, and the permission policy. Nothing is assumed: a scope the deployment
   * cannot apply fails the call instead of starting an unscoped run.
   * @param sessionId - session to scope.
   * @param scope - scope the caller stated, when it stated one.
   * @param signal - caller-owned cancellation.
   * @returns the route the deployment resolved, when one was pinned.
   */
  async #assertScope(
    sessionId: SessionId,
    scope: AgentRunScope | undefined,
    signal: AbortSignal | undefined,
  ): Promise<AgentModelSelection | undefined> {
    if (scope === undefined) return undefined
    let route: AgentModelSelection | undefined
    if (scope.model !== undefined) {
      try {
        const selected = await this.#api.controller.selectModel({
          sessionId,
          ...(scope.model.reasoningEffort === undefined ? {} : { reasoningEffort: scope.model.reasoningEffort }),
          provider: scope.model.provider,
          model: scope.model.model,
        })
        route = selected.selected
      } catch (error) {
        if (signal?.aborted === true) throw cancelled(`pinning the route of session "${sessionId}"`)
        throw mapDshFailure(error, `pinning the route of session "${sessionId}"`)
      }
    }
    if (scope.permission !== undefined) {
      await this.#pinPermission(sessionId, scope.permission, signal)
    }
    return route
  }

  /**
   * Pin the runtime-enforced permission policy of §31 with the platform's own
   * `/permission` command.
   * @param sessionId - session to pin.
   * @param permission - policy to install.
   * @param signal - caller-owned cancellation.
   * @throws {AdapterError} `cancelled` for an aborted call; otherwise a
   *   {@link DshSessionRefusal} naming `session-not-live` when this profile
   *   serves no live agent for the session, and `runtime-unavailable` when it
   *   serves no agent registry, no command runtime, no `/permission` command, or
   *   a command that refuses the policy.
   */
  async #pinPermission(
    sessionId: SessionId,
    permission: HarnessPolicy,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const agents = this.#api.agents
    const commands = this.#api.commands
    if (agents === undefined || commands === undefined) {
      throw new DshSessionRefusal(
        'runtime-unavailable',
        `dsh-mywork: session "${sessionId}" cannot be pinned to ${permission}: this profile serves no agent registry or command runtime`,
      )
    }
    const agent = agents.get(sessionId)
    if (agent === undefined) {
      throw new DshSessionRefusal(
        'session-not-live',
        `dsh-mywork: session "${sessionId}" has no live agent, so its permission policy cannot be pinned`,
      )
    }
    let execution: DshCommandExecution | undefined
    try {
      execution = await commands.execute(agent, `/permission ${permission}`, [], signal ?? NEVER_ABORTED)
    } catch (error) {
      if (signal?.aborted === true) throw cancelled(`pinning the permission policy of session "${sessionId}"`)
      throw mapDshFailure(error, `pinning the permission policy of session "${sessionId}"`)
    }
    if (execution === undefined) {
      throw new DshSessionRefusal(
        'runtime-unavailable',
        `dsh-mywork: this deployment has no /permission command, so session "${sessionId}" was not pinned to ${permission}`,
      )
    }
    if (execution.result.kind !== 'success') {
      throw new DshSessionRefusal(
        'runtime-unavailable',
        `dsh-mywork: session "${sessionId}" was not pinned to ${permission}: ${execution.result.text ?? 'the command refused'}`,
      )
    }
  }

  /**
   * The observed delivery mode of one session; see {@link deliveryModeOf}.
   * @param sessionId - session the prompt is addressed to.
   */
  #deliveryMode(sessionId: SessionId): 'queue' | 'steer' {
    return deliveryModeOf(this.#api.agents?.get(sessionId))
  }

  /**
   * Admit one prompt, choosing the mode from the observed turn state.
   *
   * The identity is derived from the run rather than minted per call, because the
   * platform's own idempotency is the whole retry safety there is: a repeated
   * `requestId` on the same live agent is answered `{accepted:true}` without a
   * second delivery (`commands.ts:330`, `:602-612`), so a retry is safe exactly
   * while the identity is the one the platform already admitted.
   * @param sessionId - session the prompt is addressed to.
   * @param runId - run this delivery belongs to; the delivery identity comes from it.
   * @param prompt - the text to admit.
   * @param signal - caller-owned cancellation of the admission round-trip.
   */
  async #prompt(
    sessionId: SessionId,
    runId: string,
    prompt: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const mode = this.#deliveryMode(sessionId)
    const requestId = this.#api.mintRequestId?.() ?? deliveryRequestId(runId)
    try {
      await this.#api.controller.prompt(
        {
          requestId,
          sessionId,
          mode,
          content: [{ type: 'text', text: prompt }],
        },
        signal ?? NEVER_ABORTED,
      )
    } catch (error) {
      if (signal?.aborted === true) throw cancelled(`prompting session "${sessionId}"`)
      throw mapDshDeliveryFailure(error, sessionId, mode)
    }
  }
}

/** Why the session/agent-runtime adapters could not be registered, in machine-readable form. */
export type DshRuntimeRefusalCode =
  | 'session-service-missing'
  | 'session-controller-incompatible'
  | 'session-reader-missing'

/** A typed refusal from {@link mountDshRuntime}; nothing is registered when it is returned. */
export interface DshRuntimeRefusal {
  readonly code: DshRuntimeRefusalCode
  /** Human-readable cause; callers branch on `code`, never on this sentence. */
  readonly reason: string
  /** Whether the cause is the 0.2.2 `inspect` removal rather than an absent service. */
  readonly contractChange: boolean
}

/** The outcome of one mount attempt: registered, or a typed refusal. */
export type DshRuntimeMount =
  | { readonly registered: true }
  | { readonly registered: false; readonly refusal: DshRuntimeRefusal }

/**
 * Mount the DSH session and agent-runtime adapters in `myworkAdapters`.
 *
 * Both registrations belong to the calling plugin's fiber, so unloading the
 * controller removes them with it (§44). A profile that mounts no session
 * controller is reported as a typed refusal instead of a silent skip: an
 * operator (and the E-03 preflight) reads `code` rather than a sentence.
 *
 * The reader capability is resolved in one place ({@link readDshSession}): the
 * 0.2.1/0.2.0 `sessionController.inspect`, or the 0.2.2
 * `sessionQuery.observeSession` replacement. A controller with neither reader is
 * refused with `session-reader-missing` — that is the loud form of the platform
 * change (target commit `0c23ad233d`) that would otherwise leave adoption
 * silently unavailable.
 * @param ctx - the controller's plugin context.
 * @param adapters - the registry the controller published.
 * @returns `{ registered: true }`, or the typed refusal that explains what is missing.
 */
export function mountDshRuntime(ctx: Context, adapters: MyWorkAdapters<undefined>): DshRuntimeMount {
  const controller: unknown = ctx.get(DSH_SESSION_SERVICE)
  if (controller === undefined) {
    return {
      registered: false,
      refusal: {
        code: 'session-service-missing',
        reason: `the DSH service "${DSH_SESSION_SERVICE}" is not mounted, so no session or agent-runtime adapter was registered`,
        contractChange: false,
      },
    }
  }
  if (!isSessionController(controller)) {
    return {
      registered: false,
      refusal: {
        code: 'session-controller-incompatible',
        reason: `the DSH service "${DSH_SESSION_SERVICE}" does not answer resolveAgent/create/list/selectModel/prompt/cancel/follow, so no session or agent-runtime adapter was registered`,
        contractChange: false,
      },
    }
  }
  const sessionQuery = asSessionQuery(ctx.get(DSH_SESSION_QUERY_SERVICE))
  const hasReader = typeof controller.inspect === 'function' || sessionQuery !== undefined
  if (!hasReader) {
    return {
      registered: false,
      refusal: {
        code: 'session-reader-missing',
        reason: 'this host answers neither sessionController.inspect (removed in DSH 0.2.2, commit 0c23ad233d) nor the replacement sessionQuery.observeSession, so an adopted session could never be read; no session or agent-runtime adapter was registered',
        contractChange: true,
      },
    }
  }
  const agents: unknown = ctx.get(DSH_AGENTS_SERVICE)
  const commands: unknown = ctx.get(DSH_COMMANDS_SERVICE)
  const api: DshSessionApi = {
    controller,
    ...(sessionQuery === undefined ? {} : { sessionQuery }),
    ...(isAgentRegistry(agents) ? { agents } : {}),
    ...(isCommandRuntime(commands) ? { commands } : {}),
  }
  const session = new DshSessionAdapter(api)
  const runtime = new DshAgentRuntime(api)
  const handles = [
    adapters.register<SessionPort>({
      kind: DSH_SESSION_KIND,
      id: DSH_SESSION_ADAPTER_ID,
      contractVersion: portContractVersion(DSH_SESSION_KIND),
      capabilities: DSH_SESSION_CAPABILITIES,
      create: () => session,
    }),
    adapters.register<AgentRuntimePort>({
      kind: DSH_AGENT_RUNTIME_KIND,
      id: DSH_AGENT_RUNTIME_ADAPTER_ID,
      contractVersion: portContractVersion(DSH_AGENT_RUNTIME_KIND),
      capabilities: DSH_AGENT_RUNTIME_CAPABILITIES,
      create: () => runtime,
    }),
  ]
  ctx.effect(() => () => {
    for (const handle of handles) handle.unregister()
  })
  return { registered: true }
}

/** Whether a value carries the session-controller methods this binding calls (the reader is separate). */
function isSessionController(value: unknown): value is DshSessionController {
  if (value === null || typeof value !== 'object') return false
  const candidate = value as Partial<Record<keyof DshSessionController, unknown>>
  return typeof candidate.create === 'function'
    && typeof candidate.resolveAgent === 'function'
    && typeof candidate.list === 'function'
    && typeof candidate.selectModel === 'function'
    && typeof candidate.prompt === 'function'
    && typeof candidate.cancel === 'function'
    && typeof candidate.follow === 'function'
}

/** The 0.2.2 session reader, when the mounted service answers the read form this binding calls. */
function asSessionQuery(value: unknown): DshSessionQuery | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as DshSessionQuery
  return typeof candidate.observeSession === 'function' ? candidate : undefined
}

/**
 * Whether a value carries the agent-registry methods this binding calls.
 *
 * `get` is the half every caller needs, so it is required; `list` is the
 * enumeration only a reconcile pass needs, so it is accepted when present and
 * never invented when absent (an absent enumeration is "unknown", not "none").
 */
function isAgentRegistry(value: unknown): value is DshAgentRegistry {
  if (value === null || typeof value !== 'object') return false
  const candidate = value as DshAgentRegistry
  if (typeof candidate.get !== 'function') return false
  return candidate.list === undefined || typeof candidate.list === 'function'
}

/**
 * Build the liveness port over the profile's agent registry.
 *
 * A profile that mounts no agent registry gets `undefined` rather than a port
 * that answers "nothing is live": the second answer would make the `instances`
 * source observe zero instances while the work is running, which is the
 * false-zero this slice exists to remove. `undefined` makes the source refuse
 * instead, and a refusal is visible.
 * @param ctx - the controller's plugin context.
 * @returns the port, or `undefined` when this profile mounts no usable registry.
 */
export function resolveDshAgentLiveness(ctx: Context): AgentLivenessPort | undefined {
  const agents: unknown = ctx.get(DSH_AGENTS_SERVICE)
  return isAgentRegistry(agents) ? createAgentLivenessPort(agents) : undefined
}

/** Whether a value carries the command-runtime method this binding calls. */
function isCommandRuntime(value: unknown): value is DshCommandRuntime {
  return value !== null && typeof value === 'object' && typeof (value as DshCommandRuntime).execute === 'function'
}

/** Refuse a call whose caller already cancelled it, before any side effect. */
function refuseIfAborted(signal: AbortSignal | undefined, what: string): void {
  if (signal?.aborted === true) throw cancelled(what)
}

/**
 * Turn one opening snapshot into the page the port promises.
 *
 * The platform's window is not a page: it may repeat a position, deliver one
 * after a later position, and it serves the most recent `maxMessages` entries
 * rather than every position after the cursor. All three are the caller's
 * problem only if the adapter passes them through, so they stop here: positions
 * at or below the cursor are withheld, each position is reported once, and the
 * result is ascending. The platform's own `hasMore` is passed on unchanged — it
 * means "records were cut", which is the bound the caller has to know about, and
 * over-reporting a bound is the harmless direction while dropping it is not.
 *
 * Two frame fields are deliberately not read: `header` (the session's own
 * identity and preset, which this port never reports) and `cursor` (the log's
 * committed end, which is *not* the page's cursor — reporting it would claim a
 * completeness the window may not have given).
 * @param opening - the snapshot the platform opened with.
 * @param cursor - last position the caller has seen.
 */
function pageOf(opening: DshFollowSnapshot, cursor: number): SessionEventPage {
  const seen = new Set<number>()
  const events: SessionEvent[] = []
  for (const record of opening.records) {
    const event = record.event
    if (event.seq <= cursor || seen.has(event.seq)) continue
    seen.add(event.seq)
    events.push({ seq: event.seq, type: event.type, time: event.time })
  }
  events.sort((left, right) => left.seq - right.seq)
  const end = events.at(-1)?.seq
  return {
    events,
    // The cursor is the last delivered position, or the caller's own: it never
    // moves backwards and never past a position the page did not deliver.
    cursor: end ?? cursor,
    hasMore: opening.hasMore,
  }
}

/** The adapter error a cancelled call reports. */
function cancelled(what: string): AdapterError {
  return new AdapterError('cancelled', `dsh-mywork: ${what} aborted before it was admitted`)
}

/**
 * The delivery identity of one run.
 *
 * Stable on purpose. A platform that stores the identity on the admitted message
 * and answers a repeat of it with `{accepted:true}` and no second delivery
 * (`commands.ts:330`, `:602-612`) is idempotent about *that identity*; a fresh
 * one per call would make every retry a new delivery, which is exactly the
 * property MyWork must not have. A run identity is already unique per attempt
 * (`execution/src/service.ts:513`), so the run is the right source.
 * @param runId - the run whose prompt is being delivered.
 */
function deliveryRequestId(runId: string): string {
  return `${DSH_REQUEST_ID_PREFIX}${runId}`
}

/**
 * Translate one refused delivery, naming the race a `steer` can lose.
 *
 * The platform does not check the turn state on the prompt path
 * (`commands.ts:364`): a driver that went idle between the observation and the
 * call answers `session/steer-unavailable` (`:477-478`). MyWork never replays
 * that as `queue` — the state it acted on is disproven, and a silent queue would
 * deliver as a queued message something the caller asked to steer into an open
 * turn. The refusal is the typed one for an unestablished turn state, with the
 * platform's own code named beside it and the stage it was discovered at.
 * @param error - whatever the platform threw.
 * @param sessionId - session the refused delivery was addressed to.
 * @param mode - the mode the delivery was made in.
 */
function mapDshDeliveryFailure(error: unknown, sessionId: SessionId, mode: 'queue' | 'steer'): AdapterError {
  const code = dshErrorCode(error)
  const what = `delivering a "${mode}" prompt to session "${sessionId}"`
  if (code === 'session/steer-unavailable') {
    return new DshSessionRefusal(
      'runtime-unavailable',
      `dsh-mywork: ${what}: the turn closed before the steer was admitted (session/steer-unavailable)`,
      {
        cause: error,
        details: { reason: DSH_TURN_STATE_UNKNOWN, stage: 'at-delivery', sessionId, dshCode: code },
      },
    )
  }
  return mapDshFailure(error, what)
}

/**
 * Translate one DSH failure into the port's own error vocabulary.
 *
 * The platform's codes are its own (`session/not-found`, `session/conflict`,
 * `agent-preset/conflict`, `gateway/cancelled`); MyWork's callers only ever see
 * the §42 adapter codes. The translation is also where the *cause* is named: an
 * unknown reference the platform reports is `session-missing`, a refusal of the
 * composition the caller asked for is `session-scope-mismatch`, and an
 * unrecognised failure is `runtime-unavailable` and keeps its cause — a platform
 * that answers something this binding cannot read is an outage, not a caller
 * mistake.
 * @param error - whatever the platform threw.
 * @param what - the operation, for the message.
 */
function mapDshFailure(error: unknown, what: string): AdapterError {
  const code = dshErrorCode(error)
  const detail = error instanceof Error ? error.message : String(error)
  if (code === 'session/not-found') {
    return new DshSessionRefusal('session-missing', `dsh-mywork: ${what}: ${detail}`, { cause: error })
  }
  if (code === 'session/conflict' || code === 'agent-preset/conflict' || code === 'session/invalid-time-zone') {
    return new DshSessionRefusal('session-scope-mismatch', `dsh-mywork: ${what}: ${detail}`, { cause: error })
  }
  if (code === 'gateway/cancelled') {
    // Cancellation is not one of the four session causes: it says nothing about
    // the session, only that the turn the caller asked for was stopped.
    return new AdapterError('cancelled', `dsh-mywork: ${what}: ${detail}`, { cause: error })
  }
  return new DshSessionRefusal(
    'runtime-unavailable',
    `dsh-mywork: ${what} failed${code === undefined ? '' : ` (${code})`}: ${detail}`,
    { cause: error },
  )
}

/** The platform's own failure code, when the failure carries one. */
function dshErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}
