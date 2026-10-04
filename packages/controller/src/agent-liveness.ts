/**
 * Liveness of the platform's live agents, as the instances projection reads it.
 *
 * The `instances` slice has to tell two different facts apart: "this session is
 * not running right now" and "this deployment cannot say which sessions are
 * running". The platform registry answers the first one with a lookup; only the
 * second one depends on an enumeration, and a registry that cannot enumerate
 * returns `undefined` rather than an empty list. Reporting `[]` for a registry
 * that cannot list would let a reconcile pass close the bindings of every live
 * instance — exactly the false-zero state the projection removed elsewhere.
 *
 * The port reads the smallest face of the registry it can: one id lookup, whose
 * answer it only compares with `undefined`, plus the enumeration when the
 * registry offers one. It never reads a role, a pool, or a resource state from
 * the platform: those belong to MyWork's durable state.
 * @module
 */

import type { SessionId } from '@dsh-mywork/contracts'

/** Public face of one live platform agent: the id, and nothing else. */
export interface LiveAgentRef {
  /** Identifier the platform knows the live agent by. */
  readonly id: string
}

/**
 * Narrow registry face this port reads.
 *
 * `DshAgentRegistry` satisfies it as declared: the port never reads the value
 * the lookup returns, it only compares that value with `undefined`, so a
 * platform whose agent shape is `{ session: { id } }` fits without a cast.
 * Enumeration is the one place a shape is needed, and `list` entries are
 * therefore validated at runtime rather than promised by the type.
 */
export interface AgentLivenessSource {
  /**
   * The live agent the id names, or `undefined` when the platform has none.
   * The port never reads this value.
   */
  get(id: string): unknown
  /** Every live agent, when this registry can enumerate them. Entries are validated at runtime. */
  list?(): readonly unknown[]
}

/** Read-only view of the platform's live agents. */
export interface AgentLivenessPort {
  /** Whether the session is live right now. */
  isLive(sessionId: SessionId): boolean
  /** All live sessions, or `undefined` when the registry cannot enumerate (unknown is not zero). */
  liveSessions(): readonly SessionId[] | undefined
}

/**
 * Build the liveness port over a platform registry.
 *
 * @param source - registry face to read; `list` may be absent.
 * @returns the port, frozen.
 * @throws {TypeError} when the source cannot look a live agent up by id, or
 *   declares a `list` that is not a function.
 */
export function createAgentLivenessPort(source: AgentLivenessSource): AgentLivenessPort {
  if (source === null || typeof source !== 'object' || typeof source.get !== 'function') {
    throw new TypeError('dsh-mywork: agent liveness port needs a registry with get(id)')
  }
  const list = source.list
  if (list !== undefined && typeof list !== 'function') {
    throw new TypeError('dsh-mywork: agent liveness port needs list() to be a function when a registry declares one')
  }

  /**
   * Read the enumeration, or `undefined` when the registry cannot give one.
   *
   * A malformed answer is a programmer error, not an empty roster: silently
   * dropping an entry would undercount live sessions, and the caller would
   * reconcile against a roster that is missing a live instance.
   */
  function liveEntries(): readonly unknown[] | undefined {
    if (list === undefined) return undefined
    // `call` keeps the registry as the receiver of its own method.
    const entries: unknown = list.call(source)
    if (!Array.isArray(entries)) {
      throw new TypeError('dsh-mywork: agent liveness port needs the registry to list its agents as an array')
    }
    return entries as readonly unknown[]
  }

  return Object.freeze({
    isLive(sessionId: SessionId): boolean {
      // A blank or non-string id cannot name a live session. This is an answer,
      // not an error: the projection asks about ids it read from durable rows.
      if (typeof sessionId !== 'string' || sessionId === '') return false
      return source.get(sessionId) !== undefined
    },

    liveSessions(): readonly SessionId[] | undefined {
      const entries = liveEntries()
      if (entries === undefined) return undefined

      const sessions: SessionId[] = []
      for (const entry of entries) {
        const id = (entry as LiveAgentRef | null | undefined)?.id
        if (typeof id !== 'string' || id === '') {
          throw new TypeError(
            'dsh-mywork: agent liveness port cannot enumerate live agents: an entry has no non-empty string id',
          )
        }
        sessions.push(id)
      }
      return Object.freeze(sessions)
    },
  })
}
