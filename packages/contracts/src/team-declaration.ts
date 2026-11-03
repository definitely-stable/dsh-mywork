/**
 * Team declarations (plan 24 T05-A, R-55): the workspaces and the roster a
 * deployment runs, as one validated writer records them.
 *
 * A declaration is configuration, not usage. A workspace declaration is
 * {@link SchedulerWorkspaceState} without its `ledgers`: measured consumption is
 * written by whoever measures it, never by the person who sets a limit, so
 * changing a limit cannot reset what was spent and spending cannot bump the
 * revision of the policy. An agent declaration is the identity, the role and
 * the blueprint the scheduler reads ({@link SchedulerAgent}).
 *
 * Every write names the revision it expects (`0` for a subject declared for the
 * first time) and the controller epoch it was decided under, and carries an
 * operation identity: a retry replays the recorded revision, another body under
 * the same operation id is `OPERATION_ID_REUSED`.
 * @module
 */

import type { ControllerEpoch, Revision } from './ids.ts'
import type { SchedulerAgent, SchedulerWorkspaceState } from './scheduler.ts'

/** A workspace as a deployment declares it: everything but its measured usage. */
export type WorkspaceDeclaration = Omit<SchedulerWorkspaceState, 'ledgers'>

/** Fields a {@link WorkspaceDeclaration} may carry; anything else is refused. */
export const WORKSPACE_DECLARATION_FIELDS: readonly string[] = Object.freeze([
  'workspaceId',
  'enabled',
  'agentIds',
  'root',
  'harnessPolicy',
  'pools',
  'roles',
  'limits',
  'scheduling',
  'budget',
])

/** An identity with the role and blueprint it resolved, as a deployment declares it. */
export type AgentDeclaration = SchedulerAgent

/** Fields an {@link AgentDeclaration} carries; anything else is refused. */
export const AGENT_DECLARATION_FIELDS: readonly string[] = Object.freeze(['identity', 'role', 'blueprint'])

/** What one declaration is about. */
export type TeamDeclarationKind = 'workspace' | 'agent'

/** Every declaration kind. */
export const TEAM_DECLARATION_KINDS: readonly TeamDeclarationKind[] = Object.freeze(['workspace', 'agent'])

/** Who declared, as the server established it; a request body never names it. */
export interface TeamDeclarationActor {
  /** The only kind this build accepts. */
  readonly kind: 'owner'
  /** Stable identity of the owner, as the server adapter knows it. */
  readonly id: string
}

/** Actor kinds a declaration accepts. */
export const TEAM_DECLARATION_ACTOR_KINDS: readonly TeamDeclarationActor['kind'][] = Object.freeze(['owner'])

/** One write of a workspace declaration. */
export interface WorkspaceDeclarationCommand {
  /** The workspace as it should stand. */
  readonly declaration: WorkspaceDeclaration
  /** Revision the caller observed; `0` declares a workspace for the first time. */
  readonly expectedRevision: Revision
  /** Epoch of the controller the caller believes leads. */
  readonly controllerEpoch: ControllerEpoch
}

/** One write of an agent declaration. */
export interface AgentDeclarationCommand {
  /** The identity, role and blueprint as they should stand. */
  readonly declaration: AgentDeclaration
  /** Revision the caller observed; `0` declares an identity for the first time. */
  readonly expectedRevision: Revision
  /** Epoch of the controller the caller believes leads. */
  readonly controllerEpoch: ControllerEpoch
}

/** Fields a declaration command may carry; anything else, an actor above all, is refused. */
export const TEAM_DECLARATION_COMMAND_FIELDS: readonly string[] = Object.freeze([
  'declaration',
  'expectedRevision',
  'controllerEpoch',
])

/** What a recorded declaration answers: which subject now stands at which revision. */
export interface TeamDeclarationRecord {
  /** What was declared. */
  readonly kind: TeamDeclarationKind
  /** The workspace id or the agent id. */
  readonly subjectId: string
  /** The revision this write produced; the first declaration is revision 1. */
  readonly revision: Revision
  /** Operation that wrote it. */
  readonly operationId: string
  /** Who declared it. */
  readonly declaredBy: TeamDeclarationActor
  /** Clock reading of the write. */
  readonly declaredAt: number
}
