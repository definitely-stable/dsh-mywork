/**
 * The declaration writer (plan 24 T05-A, R-55): the one way a deployment states
 * its workspaces and its roster.
 *
 * Before this module the tables the scheduler reads (`team_workspace`,
 * `team_agent`) had a reader and no writer: a deployment could fill them only
 * with SQL. A write here is checked in the order a stale or untrusted request is
 * told apart from a good one:
 *
 * 1. the command's shape and the actor the server established (a body never
 *    names its actor);
 * 2. the authority of MyWork DB over the domain (`team.workspace` /
 *    `team.roster`);
 * 3. the declaration's own domain rules (core);
 * 4. replay: the same operation and body answers the revision it produced,
 *    another body under the same operation id is `OPERATION_ID_REUSED`;
 * 5. for an agent, every model route of its policies is resolved through the
 *    live catalog — outside any transaction — and one the catalog does not serve
 *    is refused: a role that names a model nobody can run is not a declaration;
 * 6. in one transaction: the lease epoch, the revision the caller observed, the
 *    row as the scheduler's own reader would read it, then the row, its history
 *    entry, the audit entry and the outbox event.
 *
 * Usage is not configuration: a workspace declaration carries no `ledgers`, and
 * an update keeps the ledgers already stored, so changing a limit never resets
 * what was spent.
 * @module
 */

import { createHash } from 'node:crypto'

import {
  AUDIT_SCHEMA,
  CATALOG_UNKNOWN_MODEL,
  type AgentDeclaration,
  type AgentDeclarationCommand,
  type AuthorityDomain,
  type ClockPort,
  type ControllerEpoch,
  type ModelCatalogPort,
  type OperationMeta,
  type Result,
  type Revision,
  type TeamDeclarationActor,
  type TeamDeclarationKind,
  type TeamDeclarationRecord,
  type WorkspaceDeclaration,
  type WorkspaceDeclarationCommand,
} from '@dsh-mywork/contracts'
import {
  MyWorkError,
  assertControllerEpoch,
  assertWriteAuthority,
  canonicalForm,
  declaredModelRoutes,
  fail,
  ok,
  parseModelRoute,
  validateAgentDeclaration,
  validateDeclarationCommand,
  validateWorkspaceDeclaration,
} from '@dsh-mywork/core'
import { appendAuditEntry, evidenceIdentifier, isAuditableReference } from '@dsh-mywork/evidence'
import type { MyWorkStore, MyWorkTransaction, SqlReader, SqlRow } from '@dsh-mywork/storage'

import { TEAM_DECLARATION_TABLE } from './team-declaration-schema.ts'
import { TEAM_AGENT_TABLE, TEAM_WORKSPACE_TABLE } from './team-state-schema.ts'
import { agentFromRow, workspaceFromRow } from './team-state.ts'

/**
 * The audit scope of roster declarations. An identity belongs to no single
 * workspace — a workspace rosters it — so its audit entries are filed under this
 * scope rather than under a workspace it was not declared for.
 */
export const TEAM_ROSTER_AUDIT_SCOPE = 'mywork.team'

/** What the writer works over. */
export interface TeamDeclarationWriterOptions {
  /** The open controller store. */
  readonly store: MyWorkStore
  /** Clock of the writes. */
  readonly clock: ClockPort
  /** Epoch of the controller that holds the lease now; `undefined` when none does. */
  readonly currentEpoch: () => ControllerEpoch | undefined
  /** The live model catalog, resolved per call; `undefined` when none is mounted. */
  readonly catalog: () => ModelCatalogPort | undefined
}

/** The writer. */
export interface TeamDeclarationWriter {
  /**
   * Declare a workspace at the next revision.
   * @param command - the declaration, the revision observed, the epoch.
   * @param actor - who declared, as the server established it.
   * @param meta - the write's operation identity.
   */
  declareWorkspace(command: WorkspaceDeclarationCommand, actor: TeamDeclarationActor, meta: OperationMeta): Promise<Result<TeamDeclarationRecord>>
  /**
   * Declare an identity with its role and blueprint at the next revision.
   * @param command - the declaration, the revision observed, the epoch.
   * @param actor - who declared, as the server established it.
   * @param meta - the write's operation identity.
   */
  declareAgent(command: AgentDeclarationCommand, actor: TeamDeclarationActor, meta: OperationMeta): Promise<Result<TeamDeclarationRecord>>
  /**
   * The current revision of one subject; `0` when it was never declared here.
   * @param kind - workspace or agent.
   * @param subjectId - the workspace id or the agent id.
   */
  revisionOf(kind: TeamDeclarationKind, subjectId: string): Revision
}

/** The authority domain each kind writes. */
const DOMAIN: Readonly<Record<TeamDeclarationKind, AuthorityDomain>> = Object.freeze({
  workspace: 'team.workspace',
  agent: 'team.roster',
})

/** A refusal with the writer's vocabulary. */
function refusal<T>(code: MyWorkError['code'], message: string, details: Readonly<Record<string, unknown>>, meta: OperationMeta): Result<T> {
  return fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details }), meta)
}

/** The message of a thrown value. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The highest recorded revision of a subject. */
function currentRevision(reader: SqlReader, kind: TeamDeclarationKind, subjectId: string): Revision {
  const row = reader.get(
    `SELECT MAX(revision) AS revision FROM ${TEAM_DECLARATION_TABLE} WHERE kind = ? AND subject_id = ?`,
    kind,
    subjectId,
  )
  return row?.revision === null || row?.revision === undefined ? 0 : Number(row.revision)
}

/** The record a history row holds. */
function recordOf(row: SqlRow): TeamDeclarationRecord {
  return Object.freeze({
    kind: String(row.kind) as TeamDeclarationKind,
    subjectId: String(row.subject_id),
    revision: Number(row.revision),
    operationId: String(row.operation_id),
    declaredBy: Object.freeze({ kind: 'owner', id: String(row.declared_by) }),
    declaredAt: Number(row.declared_at),
  })
}

/**
 * The stored answer to a retried operation, the refusal of a reused id, or
 * `undefined` for a new operation.
 */
function replay(reader: SqlReader, kind: TeamDeclarationKind, digest: string, meta: OperationMeta): Result<TeamDeclarationRecord> | undefined {
  const row = reader.get(`SELECT * FROM ${TEAM_DECLARATION_TABLE} WHERE operation_id = ?`, meta.operationId)
  if (row === undefined) return undefined
  if (row.kind !== kind || row.digest !== digest) {
    return refusal('OPERATION_ID_REUSED', `operation "${meta.operationId}" was already used for another declaration`, {
      operationId: meta.operationId,
      kind: String(row.kind),
      subjectId: String(row.subject_id),
    }, meta)
  }
  return ok(recordOf(row), meta)
}

/** The columns of one `team_workspace` row. */
type WorkspaceRow = {
  readonly workspace_id: string
  readonly enabled: number
  readonly agent_ids: string | null
  readonly root: string
  readonly harness_policy: string
  readonly pools: string
  readonly roles: string
  readonly limits: string | null
  readonly scheduling: string | null
  readonly budget: string
  readonly ledgers: string
}

/** The columns of one `team_agent` row. */
type AgentRow = {
  readonly agent_id: string
  readonly identity: string
  readonly role: string
  readonly blueprint: string
}

/** The stored row of a workspace declaration, keeping the usage already measured. */
function workspaceRow(declaration: WorkspaceDeclaration, ledgers: string): WorkspaceRow {
  const json = (value: unknown): string | null => (value === undefined ? null : JSON.stringify(value))
  return {
    workspace_id: declaration.workspaceId,
    enabled: declaration.enabled ? 1 : 0,
    agent_ids: json(declaration.agentIds),
    root: declaration.root,
    harness_policy: declaration.harnessPolicy,
    pools: JSON.stringify(declaration.pools),
    roles: JSON.stringify(declaration.roles),
    limits: json(declaration.limits),
    scheduling: json(declaration.scheduling),
    budget: JSON.stringify(declaration.budget),
    ledgers,
  }
}

/** The stored row of an agent declaration. */
function agentRow(declaration: AgentDeclaration): AgentRow {
  return {
    agent_id: declaration.identity.id,
    identity: JSON.stringify(declaration.identity),
    role: JSON.stringify(declaration.role),
    blueprint: JSON.stringify(declaration.blueprint),
  }
}

/**
 * Build the declaration writer over one store.
 * @param options - the store, the clock, the lease epoch and the catalog.
 */
export function createTeamDeclarationWriter(options: TeamDeclarationWriterOptions): TeamDeclarationWriter {
  const { store, clock, currentEpoch, catalog } = options

  /** Resolve every model route an agent may run on; a route the catalog does not serve is refused. */
  async function requireCatalogRoutes(declaration: AgentDeclaration, meta: OperationMeta): Promise<Result<undefined>> {
    const port = catalog()
    if (port === undefined) {
      return refusal('ADAPTER_UNAVAILABLE', 'no model catalog is mounted, so the models of a role cannot be checked', {
        reason: 'catalog-unavailable',
      }, meta)
    }
    for (const text of declaredModelRoutes(declaration)) {
      const route = parseModelRoute(text)
      if (route === undefined) {
        return refusal('CONTRACT_MISMATCH', `"${text}" is not a provider/model route`, { route: text, reason: 'invalid-route' }, meta)
      }
      try {
        await port.resolveModelInfo(route.provider, route.model)
      } catch (error) {
        const code = (error as { readonly code?: unknown } | null)?.code
        if (code === CATALOG_UNKNOWN_MODEL) {
          return refusal('CONTRACT_MISMATCH', `the catalog serves no model "${text}": ${describe(error)}`, {
            route: text,
            reason: 'model-not-in-catalog',
          }, meta)
        }
        return refusal('ADAPTER_UNAVAILABLE', `the catalog could not resolve "${text}": ${describe(error)}`, {
          route: text,
          reason: 'catalog-unavailable',
        }, meta)
      }
    }
    return ok(undefined, meta)
  }

  /** The write every kind shares, after its own validation. */
  async function declare(
    kind: TeamDeclarationKind,
    subjectId: string,
    command: WorkspaceDeclarationCommand | AgentDeclarationCommand,
    actor: TeamDeclarationActor,
    meta: OperationMeta,
    write: (tx: MyWorkTransaction) => Result<undefined>,
    precheck?: () => Promise<Result<undefined>>,
  ): Promise<Result<TeamDeclarationRecord>> {
    // The audit records the workspace or the agent by its id, and accepts only an
    // evidence-shaped one: refused here rather than failing inside the transaction.
    if (!isAuditableReference(subjectId)) {
      return refusal('CONTRACT_MISMATCH', `"${subjectId}" is not a ${kind} id the audit can record`, { field: `${kind}Id`, subjectId }, meta)
    }
    // The body is what was declared and by whom. The revision and the epoch are
    // preconditions of the write: a retry after a failover, or one that re-read the
    // revision, is still the same operation and replays what it recorded.
    const digest = createHash('sha256').update(`${kind}\n${canonicalForm({ declaration: command.declaration, actor })}`).digest('hex')
    const replayed = store.read(reader => replay(reader, kind, digest, meta))
    if (replayed !== undefined) return replayed
    if (precheck !== undefined) {
      const checked = await precheck()
      if (!checked.ok) return fail(checked.error, meta)
    }
    const at = clock.now()
    try {
      return store.transaction(tx => {
        const again = replay(tx, kind, digest, meta)
        if (again !== undefined) return again
        const epoch = currentEpoch()
        if (epoch === undefined) {
          return refusal<TeamDeclarationRecord>('LEASE_LOST', 'no controller holds the lease, so no declaration is taken', { kind, subjectId }, meta)
        }
        const leader = assertControllerEpoch(command.controllerEpoch, epoch, meta)
        if (!leader.ok) return fail(leader.error, meta)
        const current = currentRevision(tx, kind, subjectId)
        if (command.expectedRevision !== current) {
          return refusal<TeamDeclarationRecord>('STALE_REVISION', `${kind} "${subjectId}" is at revision ${current}, not ${command.expectedRevision}`, {
            kind,
            subjectId,
            expected: command.expectedRevision,
            actual: current,
          }, meta)
        }
        const written = write(tx)
        if (!written.ok) return fail(written.error, meta)
        const revision = current + 1
        tx.run(
          `INSERT INTO ${TEAM_DECLARATION_TABLE} (kind, subject_id, revision, operation_id, digest, declared_by, declared_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          kind,
          subjectId,
          revision,
          meta.operationId,
          digest,
          actor.id,
          at,
        )
        const workspaceId = kind === 'workspace' ? subjectId : TEAM_ROSTER_AUDIT_SCOPE
        const auditId = evidenceIdentifier(`audit-team-${kind}-${subjectId}-r${revision}`)
        appendAuditEntry(tx, {
          schema: AUDIT_SCHEMA,
          auditId,
          type: 'team.declared',
          workspaceId,
          correlationId: meta.correlationId,
          occurredAt: at,
          ...(kind === 'agent' ? { agentId: subjectId } : {}),
        })
        tx.outbox.append({
          event: { type: 'team.declared', payload: { kind, subjectId, revision, declaredBy: actor.id } },
          workspaceId,
          correlationId: meta.correlationId,
          eventId: auditId,
        })
        return ok(recordOf({
          kind,
          subject_id: subjectId,
          revision,
          operation_id: meta.operationId,
          declared_by: actor.id,
          declared_at: at,
        }), meta)
      })
    } catch (error) {
      if (error instanceof MyWorkError) return fail(error, meta)
      return refusal('ADAPTER_UNAVAILABLE', `the declaration of ${kind} "${subjectId}" could not be written: ${describe(error)}`, {
        kind,
        subjectId,
      }, meta)
    }
  }

  /** The checks every kind runs before its declaration is read. */
  function admitted<T extends { readonly declaration: unknown }>(
    command: T,
    actor: TeamDeclarationActor,
    kind: TeamDeclarationKind,
    meta: OperationMeta,
  ): Result<T> {
    const shaped = validateDeclarationCommand(command, actor, meta)
    if (!shaped.ok) return shaped
    const authority = assertWriteAuthority(DOMAIN[kind], 'mywork-db', meta)
    if (!authority.ok) return fail(authority.error, meta)
    return ok(command, meta)
  }

  return Object.freeze({
    async declareWorkspace(command: WorkspaceDeclarationCommand, actor: TeamDeclarationActor, meta: OperationMeta) {
      const checked = admitted(command, actor, 'workspace', meta)
      if (!checked.ok) return fail(checked.error, meta)
      const valid = validateWorkspaceDeclaration(command.declaration, meta)
      if (!valid.ok) return fail(valid.error, meta)
      const declaration = valid.value
      return declare('workspace', declaration.workspaceId, command, actor, meta, tx => {
        const stored = tx.get(`SELECT ledgers FROM ${TEAM_WORKSPACE_TABLE} WHERE workspace_id = ?`, declaration.workspaceId)
        const row = workspaceRow(declaration, stored === undefined ? '[]' : String(stored.ledgers))
        try {
          workspaceFromRow(row)
        } catch (error) {
          return refusal('CONTRACT_MISMATCH', describe(error).replace(/^dsh-mywork: /, ''), { field: 'declaration' }, meta)
        }
        tx.run(
          `INSERT INTO ${TEAM_WORKSPACE_TABLE}
             (workspace_id, enabled, agent_ids, root, harness_policy, pools, roles, limits, scheduling, budget, ledgers)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (workspace_id) DO UPDATE SET
             enabled = excluded.enabled, agent_ids = excluded.agent_ids, root = excluded.root,
             harness_policy = excluded.harness_policy, pools = excluded.pools, roles = excluded.roles,
             limits = excluded.limits, scheduling = excluded.scheduling, budget = excluded.budget`,
          row.workspace_id,
          row.enabled,
          row.agent_ids,
          row.root,
          row.harness_policy,
          row.pools,
          row.roles,
          row.limits,
          row.scheduling,
          row.budget,
          row.ledgers,
        )
        return ok(undefined, meta)
      })
    },

    async declareAgent(command: AgentDeclarationCommand, actor: TeamDeclarationActor, meta: OperationMeta) {
      const checked = admitted(command, actor, 'agent', meta)
      if (!checked.ok) return fail(checked.error, meta)
      const valid = validateAgentDeclaration(command.declaration, meta)
      if (!valid.ok) return fail(valid.error, meta)
      const declaration = valid.value
      return declare('agent', declaration.identity.id, command, actor, meta, tx => {
        const row = agentRow(declaration)
        try {
          agentFromRow(row)
        } catch (error) {
          return refusal('CONTRACT_MISMATCH', describe(error).replace(/^dsh-mywork: /, ''), { field: 'declaration' }, meta)
        }
        tx.run(
          `INSERT INTO ${TEAM_AGENT_TABLE} (agent_id, identity, role, blueprint) VALUES (?, ?, ?, ?)
           ON CONFLICT (agent_id) DO UPDATE SET identity = excluded.identity, role = excluded.role, blueprint = excluded.blueprint`,
          row.agent_id,
          row.identity,
          row.role,
          row.blueprint,
        )
        return ok(undefined, meta)
      }, () => requireCatalogRoutes(declaration, meta))
    },

    revisionOf(kind: TeamDeclarationKind, subjectId: string): Revision {
      return store.read(reader => currentRevision(reader, kind, subjectId))
    },
  })
}
