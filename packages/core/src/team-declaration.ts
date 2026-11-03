/**
 * Validation of team declarations (plan 24 T05-A, R-55).
 *
 * These are the domain rules a declaration must satisfy before the writer
 * records it: a closed shape, an owner-established actor, an absolute workspace
 * root, a known harness policy, and an identity that agrees with the role and
 * the blueprint it resolved. The nested limit and budget documents are checked by
 * the storage owner's own reader, which the writer runs over the row it is about
 * to store, so a declaration can never be written that the scheduler would then
 * refuse to read.
 * @module
 */

import {
  AGENT_DECLARATION_FIELDS,
  HARNESS_POLICIES,
  TEAM_DECLARATION_ACTOR_KINDS,
  TEAM_DECLARATION_COMMAND_FIELDS,
  WORKSPACE_DECLARATION_FIELDS,
  type AgentDeclaration,
  type ModelPolicy,
  type OperationMeta,
  type Result,
  type TeamDeclarationActor,
  type WorkspaceDeclaration,
} from '@dsh-mywork/contracts'

import { MyWorkError, fail, ok } from './errors.ts'
import { isCounter } from './guards.ts'
import { assertBlueprintWithinRoleContract, assertDurableIdentity } from './team.ts'

/** A refusal with the declaration vocabulary. */
function refuse<T>(code: MyWorkError['code'], message: string, details: Readonly<Record<string, unknown>>, meta: OperationMeta): Result<T> {
  return fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details }), meta)
}

/** A plain object, or `undefined`. */
function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/** A non-empty identifier without surrounding whitespace. */
function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value
}

/** Whether a path is absolute on POSIX or Windows (drive or UNC), without touching a file system. */
function absolutePath(value: unknown): value is string {
  return typeof value === 'string' && (/^\//.test(value) || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value))
}

/** The first field of `record` its shape does not list. */
function extraField(record: Record<string, unknown>, fields: readonly string[]): string | undefined {
  return Object.keys(record).find(key => !fields.includes(key))
}

/**
 * Check a declaration command and its actor before its declaration is read.
 * @param command - the command as received.
 * @param actor - who declared, as the server established it.
 * @param meta - operation identity.
 * @returns the command, or `CONTRACT_MISMATCH` for its shape and `SECURITY_DENIED` for its actor.
 */
export function validateDeclarationCommand<T extends { readonly declaration: unknown }>(
  command: T,
  actor: TeamDeclarationActor,
  meta: OperationMeta,
): Result<T> {
  const record = objectOf(command)
  if (record === undefined) return refuse('CONTRACT_MISMATCH', 'a declaration command is an object', { field: 'command' }, meta)
  const extra = extraField(record, TEAM_DECLARATION_COMMAND_FIELDS)
  if (extra !== undefined) {
    return refuse('CONTRACT_MISMATCH', `a declaration command carries "${extra}"; the actor is the server's`, { field: extra }, meta)
  }
  for (const field of ['expectedRevision', 'controllerEpoch']) {
    if (!isCounter(record[field])) return refuse('CONTRACT_MISMATCH', `a declaration command needs its ${field}`, { field }, meta)
  }
  const who = objectOf(actor)
  if (who === undefined || !TEAM_DECLARATION_ACTOR_KINDS.includes(who.kind as TeamDeclarationActor['kind']) || !identifier(who.id)) {
    return refuse('SECURITY_DENIED', 'a declaration needs the owner the server established', { reason: 'actor-unknown' }, meta)
  }
  return ok(command, meta)
}

/**
 * Validate a workspace declaration's own rules.
 * @param declaration - the declaration as received.
 * @param meta - operation identity.
 * @returns the declaration, or `CONTRACT_MISMATCH` naming the field that does not fit.
 */
export function validateWorkspaceDeclaration(declaration: WorkspaceDeclaration, meta: OperationMeta): Result<WorkspaceDeclaration> {
  const record = objectOf(declaration)
  if (record === undefined) return refuse('CONTRACT_MISMATCH', 'a workspace declaration is an object', { field: 'declaration' }, meta)
  const extra = extraField(record, WORKSPACE_DECLARATION_FIELDS)
  if (extra !== undefined) {
    // `ledgers` is usage, written by whoever measures it; a declaration never carries it.
    return refuse('CONTRACT_MISMATCH', `a workspace declaration carries "${extra}", which it does not declare`, { field: extra }, meta)
  }
  if (!identifier(record.workspaceId)) return refuse('CONTRACT_MISMATCH', 'a workspace declaration needs its workspaceId', { field: 'workspaceId' }, meta)
  if (typeof record.enabled !== 'boolean') return refuse('CONTRACT_MISMATCH', 'enabled must be a boolean', { field: 'enabled' }, meta)
  if (!absolutePath(record.root)) {
    return refuse('CONTRACT_MISMATCH', `the root of workspace "${record.workspaceId}" must be an absolute path`, { field: 'root' }, meta)
  }
  if (!HARNESS_POLICIES.includes(record.harnessPolicy as WorkspaceDeclaration['harnessPolicy'])) {
    return refuse('CONTRACT_MISMATCH', `"${String(record.harnessPolicy)}" is not a harness policy`, { field: 'harnessPolicy' }, meta)
  }
  if (record.agentIds !== undefined) {
    if (!Array.isArray(record.agentIds) || !record.agentIds.every(identifier) || new Set(record.agentIds).size !== record.agentIds.length) {
      return refuse('CONTRACT_MISMATCH', 'agentIds must be distinct identifiers', { field: 'agentIds' }, meta)
    }
  }
  for (const field of ['pools', 'roles', 'budget']) {
    if (objectOf(record[field]) === undefined) return refuse('CONTRACT_MISMATCH', `${field} must be an object`, { field }, meta)
  }
  return ok(declaration, meta)
}

/**
 * Validate an agent declaration: the identity is durable, the blueprint fits the
 * role's contract, and the identity names exactly that role and blueprint
 * revision.
 * @param declaration - the declaration as received.
 * @param meta - operation identity.
 * @returns the declaration, or the refusal of the rule it breaks.
 */
export function validateAgentDeclaration(declaration: AgentDeclaration, meta: OperationMeta): Result<AgentDeclaration> {
  const record = objectOf(declaration)
  if (record === undefined) return refuse('CONTRACT_MISMATCH', 'an agent declaration is an object', { field: 'declaration' }, meta)
  const extra = extraField(record, AGENT_DECLARATION_FIELDS)
  if (extra !== undefined) {
    return refuse('CONTRACT_MISMATCH', `an agent declaration carries "${extra}", which it does not declare`, { field: extra }, meta)
  }
  const { identity, role, blueprint } = declaration
  try {
    const durable = assertDurableIdentity(identity, meta)
    if (!durable.ok) return fail(durable.error, meta)
    const fits = assertBlueprintWithinRoleContract(role, blueprint, meta)
    if (!fits.ok) return fail(fits.error, meta)
  } catch (error) {
    // The core readers throw on a malformed shape; a declaration is input, so it is a refusal.
    return refuse('CONTRACT_MISMATCH', error instanceof Error ? error.message.replace(/^dsh-mywork: /, '') : String(error), {
      field: 'declaration',
    }, meta)
  }
  for (const [field, expected, actual] of [
    ['identity.roleId', role.id, identity.roleId],
    ['identity.blueprintId', blueprint.id, identity.blueprintId],
    ['identity.blueprintRevision', blueprint.revision, identity.blueprintRevision],
  ] as const) {
    if (expected !== actual) {
      return refuse('CONTRACT_MISMATCH', `${field} is "${String(actual)}", and the declaration resolved "${String(expected)}"`, {
        field,
        expected,
        actual,
      }, meta)
    }
  }
  return ok(declaration, meta)
}

/**
 * Every model route an agent declaration may run on, in policy order and
 * without repeats: the role strategy's policy first, then the blueprint's.
 * @param declaration - a validated agent declaration.
 */
export function declaredModelRoutes(declaration: AgentDeclaration): readonly string[] {
  const routes = (policy: ModelPolicy): readonly string[] => [policy.preferred, ...policy.fallback, ...policy.escalation]
  return Object.freeze([...new Set([...routes(declaration.role.strategy.modelPolicy), ...routes(declaration.blueprint.modelPolicy)])])
}
