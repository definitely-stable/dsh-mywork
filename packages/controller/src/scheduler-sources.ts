/**
 * Scheduler projection sources over the durable team state.
 *
 * The controller owns the composition of one scheduler observation; the durable
 * workspaces and identities it may schedule are owned by the team-state store.
 * This module maps that store into the projection seam, and it maps nothing
 * else: it never resolves a workspace root, a role, a pool cap, or a blueprint
 * from configuration, and it never re-derives an identity from a live session.
 *
 * The store does not exist until the leader opens `controller.sqlite`, so both
 * factories take a lazy resolver. A store that is not composed yet is *not* an
 * empty team: "nobody is declared" (the tables are empty) and "the source is not
 * composed" are different facts, and returning [] for the second one would let
 * an incomplete controller look like a healthy idle deployment — exactly the
 * false-zero state the scheduler projection removed. The first fact is `[]`, the
 * second fails closed with a typed `state-unavailable`.
 *
 * The instances source below follows the same rule over two more sources: the
 * durable binding rows and the platform's agent registry. An instance *is* the
 * binding MyWork wrote down, so a live session without a binding row is not an
 * instance the scheduler may observe, and a binding whose session is gone is
 * stale rather than absent. A row that names an identity or a workspace the
 * durable team never declared cannot become an observation at all: it fails
 * closed with `instance-unbound` instead of a guessed pool, role, or workspace.
 * @module
 */

import type {
  AgentId,
  SchedulerAgent,
  SchedulerInstanceObservation,
  SchedulerWorkspaceState,
  SessionId,
  WorkspaceId,
} from '@dsh-mywork/contracts'

import type { AgentLivenessPort } from './agent-liveness.ts'
import { ControllerRuntimeError } from './errors.ts'
import type { InstanceBindingStore } from './instance-binding.ts'
import type { SchedulerProjectionSource } from './scheduler-state.ts'
import type { TeamStateStore } from './team-state.ts'

/**
 * Build a lazy workspaces source over the composition root's team-state store.
 *
 * `read()` takes a fresh snapshot per call rather than caching one: a workspace
 * disabled, enabled, or reconfigured after the last tick must reach the next
 * tick, and the store is the only layer allowed to decide what a workspace is.
 * @param resolveStore - returns the store once the controller database is open,
 *   or `undefined` while this deployment is not the leader (yet).
 * @throws {TypeError} when the resolver is not a function.
 */
export function createWorkspaceSchedulerSource(
  resolveStore: () => TeamStateStore | undefined,
): SchedulerProjectionSource<SchedulerWorkspaceState> {
  if (typeof resolveStore !== 'function') {
    throw new TypeError('dsh-mywork: workspace scheduler source needs a team-state store resolver')
  }

  return Object.freeze({
    read(): readonly SchedulerWorkspaceState[] {
      const store = resolveStore()
      if (store === undefined) {
        throw new ControllerRuntimeError(
          'state-unavailable',
          'dsh-mywork: workspace scheduler source is not composed',
          { details: { source: 'workspaces' } },
        )
      }

      // The array identity belongs to this source, so it is copied before it is
      // frozen; the values are the store's own fresh snapshot (its contract), and
      // the projection deep-clones them before any policy can read them. An empty
      // table therefore arrives here as a genuine [] — not as a missing store.
      return Object.freeze([...store.workspaces()])
    },
  })
}

/**
 * Build a lazy agent source over the composition root's team-state store.
 *
 * Identity, role, and blueprint revision all come from the store; a scheduler
 * that has to guess any of the three is a scheduler that would admit work for an
 * identity nobody declared.
 * @param resolveStore - returns the store once the controller database is open,
 *   or `undefined` while this deployment is not the leader (yet).
 * @throws {TypeError} when the resolver is not a function.
 */
export function createAgentSchedulerSource(
  resolveStore: () => TeamStateStore | undefined,
): SchedulerProjectionSource<SchedulerAgent> {
  if (typeof resolveStore !== 'function') {
    throw new TypeError('dsh-mywork: agent scheduler source needs a team-state store resolver')
  }

  return Object.freeze({
    read(): readonly SchedulerAgent[] {
      const store = resolveStore()
      if (store === undefined) {
        throw new ControllerRuntimeError(
          'state-unavailable',
          'dsh-mywork: agent scheduler source is not composed',
          { details: { source: 'agents' } },
        )
      }

      // Same ownership rule as the workspace source above: this source owns the
      // array it hands to the projection, the store owns the snapshot it reads.
      return Object.freeze([...store.agents()])
    },
  })
}

/** Why one reading of the instances source cannot be taken at all. */
type InstanceSourceUnavailableReason =
  | 'binding-store-not-composed'
  | 'team-state-not-composed'
  | 'liveness-not-composed'

/** Why one durable binding row cannot be resolved into an observation. */
type InstanceUnboundReason = 'agent-not-declared' | 'workspace-not-declared'

/** What the instances source can say about the instances it did *not* observe. */
export interface InstanceSourceDiagnostics {
  /** Open bindings whose session is live. */
  readonly live: number
  /** Open bindings whose session the platform does not see: the reconcile pass closes these. */
  readonly stale: readonly SessionId[]
  /** Live sessions MyWork never launched. `undefined` — the platform cannot enumerate. */
  readonly unboundLiveSessions: number | undefined
}

/** Read-only scheduler source of the agent instances that exist right now. */
export interface InstanceSchedulerSource extends SchedulerProjectionSource<SchedulerInstanceObservation> {
  /** One authoritative snapshot; refuses rather than returning a partial one. */
  read(): readonly SchedulerInstanceObservation[]
  /**
   * Counts over one *separate* reading, refusing for the same reasons `read()` does.
   *
   * It is deliberately not memoised: a count that lagged the observation would
   * report an instance as unbound after it had already been observed, and the
   * price of a second read is a few lock-free statements — the open binding rows,
   * the declared team, and one enumeration of the platform's live sessions, all
   * of which `read()` issues as well. A caller that needs the counts and the
   * observation to describe the same instant reads `diagnostics()` around the
   * `read()` it is explaining, not the other way round.
   */
  diagnostics(): InstanceSourceDiagnostics
}

/** Lazy resolvers of the three sources one instance reading is assembled from. */
export interface InstanceSourceDeps {
  /** Durable bindings; `undefined` until the leader opens `controller.sqlite`. */
  readonly bindings: () => InstanceBindingStore | undefined
  /** Declared identities and workspaces; `undefined` until the leader opens `controller.sqlite`. */
  readonly team: () => TeamStateStore | undefined
  /** Platform agent registry; `undefined` when this profile mounts none. */
  readonly liveness: () => AgentLivenessPort | undefined
}

/** One resolved reading; the session set is a cursor for `diagnostics`, not an answer. */
interface InstanceReading {
  readonly observations: readonly SchedulerInstanceObservation[]
  readonly stale: readonly SessionId[]
  readonly boundSessions: ReadonlySet<SessionId>
  readonly liveness: AgentLivenessPort
}

/**
 * Build the lazy instances source over the composition root's durable state.
 *
 * An instance is a durable fact MyWork wrote down (`runtime_binding`) about a
 * session the platform is running now, so one observation is assembled from the
 * binding row and the declared team, and from nothing else. In particular the
 * blueprint's preset is never read: a preset names a harness composition, not a
 * role, and no `preset -> RoleId` mapping exists — inventing one would let a
 * tick admit work against an identity nobody declared.
 *
 * The source refuses in three situations instead of answering:
 * - a resolver is not composed (`state-unavailable`) — `[]` would be a false zero;
 * - a live binding names an identity or workspace the team never declared
 *   (`instance-unbound`) — substituting a pool, a role, or a workspace would
 *   fabricate the missing half of the observation;
 * - the liveness port cannot enumerate — its diagnostics then say "unknown",
 *   never `0`.
 *
 * `read()` never writes: it reports stale rows and leaves them alone. Closing
 * them is an explicit `InstanceBindingStore.reconcile()`.
 *
 * @param deps - lazy resolvers of the binding store, the team state, and liveness.
 * @throws {TypeError} when `deps` is not a resolvers object.
 */
export function createInstanceSchedulerSource(deps: InstanceSourceDeps): InstanceSchedulerSource {
  if (deps === null || typeof deps !== 'object') {
    throw new TypeError(
      'dsh-mywork: instance scheduler source needs resolvers for bindings, team state, and liveness',
    )
  }

  return Object.freeze({
    read(): readonly SchedulerInstanceObservation[] {
      return readInstances(deps).observations
    },

    diagnostics(): InstanceSourceDiagnostics {
      const reading = readInstances(deps)
      const liveSessions = reading.liveness.liveSessions()

      let unboundLiveSessions: number | undefined
      if (liveSessions !== undefined) {
        // A set difference, not a filtered length: the contract counts sessions,
        // so a registry that repeats an id must not inflate the answer.
        const unbound = new Set<SessionId>()
        for (const sessionId of liveSessions) {
          if (!reading.boundSessions.has(sessionId)) unbound.add(sessionId)
        }
        unboundLiveSessions = unbound.size
      }

      return Object.freeze({
        live: reading.observations.length,
        stale: reading.stale,
        unboundLiveSessions,
      })
    },
  })
}

/**
 * Take one reading of the durable bindings, the declared team, and the platform.
 *
 * The walk is ordered. A binding whose session the platform does not run is
 * stale and never reaches the declaration checks: a dead session's row may name
 * anything at all, and reconciling it is the reconcile pass's job, not this
 * source's. Every remaining row is resolved against the declared team, and the
 * first contradiction refuses the whole reading — a partial observation would
 * be a snapshot no tick could trust.
 */
function readInstances(deps: InstanceSourceDeps): InstanceReading {
  const bindings = resolveInstanceSource(deps.bindings, 'binding-store-not-composed', 'binding store')
  const team = resolveInstanceSource(deps.team, 'team-state-not-composed', 'team-state store')
  const liveness = resolveInstanceSource(deps.liveness, 'liveness-not-composed', 'agent liveness port')

  const agents = new Map<AgentId, SchedulerAgent>()
  for (const agent of team.agents()) agents.set(agent.identity.id, agent)
  const workspaces = new Set<WorkspaceId>()
  for (const workspace of team.workspaces()) workspaces.add(workspace.workspaceId)

  const observations: SchedulerInstanceObservation[] = []
  const stale: SessionId[] = []
  const boundSessions = new Set<SessionId>()

  for (const row of bindings.openBindings()) {
    boundSessions.add(row.sessionId)

    if (!liveness.isLive(row.sessionId)) {
      stale.push(row.sessionId)
      continue
    }

    const agent = agents.get(row.agentId)
    if (agent === undefined) {
      refuseInstance(
        'agent-not-declared',
        `dsh-mywork: instance ${row.instanceId} is bound to agent ${row.agentId}, which no declared identity declares`,
        { sessionId: row.sessionId, instanceId: row.instanceId, agentId: row.agentId },
      )
    }

    if (!workspaces.has(row.workspaceId)) {
      refuseInstance(
        'workspace-not-declared',
        `dsh-mywork: instance ${row.instanceId} is bound to workspace ${row.workspaceId}, which no declared workspace declares`,
        { sessionId: row.sessionId, instanceId: row.instanceId, workspaceId: row.workspaceId },
      )
    }

    observations.push(Object.freeze({
      instanceId: row.instanceId,
      agentId: row.agentId,
      // Pool and role come from the declared team, never from the binding row
      // and never from the platform. `blueprint.preset` is not read: it names a
      // harness composition, so a `preset -> RoleId` mapping would be a guess.
      pool: agent.blueprint.pool,
      roleId: agent.identity.roleId,
      // The workspace is the one the binding names, not the one the platform
      // session happens to run in: the durable row is what admission charged.
      workspaceId: row.workspaceId,
      resource: row.resource,
    }))
  }

  return {
    observations: Object.freeze(observations),
    stale: Object.freeze(stale),
    boundSessions,
    liveness,
  }
}

/**
 * Read one resolver's answer, or refuse because that source is not composed.
 *
 * A resolver that is absent is not composed either: the contract's three
 * reasons are about composition, and answering `[]` or "nothing is live" for a
 * controller whose database is not open is the false-zero state this module
 * refuses everywhere else.
 */
function resolveInstanceSource<T>(
  resolve: (() => T | undefined) | undefined,
  reason: InstanceSourceUnavailableReason,
  label: string,
): T {
  const source = typeof resolve === 'function' ? resolve() : undefined
  if (source === undefined) {
    throw new ControllerRuntimeError(
      'state-unavailable',
      `dsh-mywork: instance scheduler source is not composed: no ${label}`,
      { details: { source: 'instances', reason } },
    )
  }
  return source
}

/**
 * Refuse one binding row the durable team state cannot resolve.
 *
 * The reason vocabulary is closed here so a caller — or a doctor — can tell a
 * deployment whose declarations drifted from one whose database is unreadable.
 */
function refuseInstance(
  reason: InstanceUnboundReason,
  message: string,
  details: Readonly<Record<string, unknown>>,
): never {
  throw new ControllerRuntimeError('instance-unbound', message, {
    details: { source: 'instances', reason, ...details },
  })
}
