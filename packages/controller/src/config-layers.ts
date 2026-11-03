/**
 * The configuration layer writer and the resolution it feeds (§6.3; plan 24 T05-A).
 *
 * The resolver (`resolveWorkspaceConfig`) existed and nothing stored a layer, so
 * every deployment resolved no `workflow` layer and the context port refused
 * every attempt with `missing:['workflow']` (R-70). This module is the source:
 *
 * - **the writer** records one revision of a (layer, scope) document, checked in
 *   the order the declaration writer uses — the command's shape and the
 *   server's actor, MyWork DB's authority over `config.layers`, the document's
 *   own rules, replay, then one transaction with the lease epoch, the revision
 *   the caller observed, the row, the audit entry and the outbox event;
 * - **the source** reads the current documents a workspace's chain is made of
 *   and resolves them. The platform defaults, the global layer and the
 *   workspace's own layer always apply; the team layer is the one of the team
 *   those three select, and the workflow layer the one of the workflow the chain
 *   selects with the team layer in it. A team or workflow layer that would
 *   select *another* team or workflow than the one it was chosen for is refused:
 *   a chain that names two answers to one question has none.
 *
 * The `workflow` revision an attempt freezes is the revision of the document
 * applied here, which is durable; the resolution's own `configRevision` comes
 * from a registry in this process and is not.
 * @module
 */

import { createHash } from 'node:crypto'

import {
  AUDIT_SCHEMA,
  UNSCOPED_CONFIG_LAYERS,
  type ClockPort,
  type ConfigLayerDeclarationCommand,
  type ConfigLayerDocument,
  type ConfigLayerRecord,
  type ConfigLayerValues,
  type ControllerEpoch,
  type DeclaredConfigLayer,
  type OperationMeta,
  type ResolvedWorkspaceConfig,
  type Result,
  type Revision,
  type TeamDeclarationActor,
  type WorkspaceId,
} from '@dsh-mywork/contracts'
import {
  MyWorkError,
  assertControllerEpoch,
  assertWriteAuthority,
  canonicalForm,
  createConfigRevisionRegistry,
  fail,
  ok,
  resolveWorkspaceConfig,
  validateConfigLayerDeclaration,
  validateDeclarationCommand,
} from '@dsh-mywork/core'
import { appendAuditEntry, evidenceIdentifier } from '@dsh-mywork/evidence'
import type { MyWorkStore, SqlReader, SqlRow } from '@dsh-mywork/storage'

import { CONFIG_LAYER_TABLE } from './config-layer-schema.ts'

/** The audit scope of a layer that belongs to no single workspace. */
export const CONFIG_LAYER_AUDIT_SCOPE = 'mywork.config'

/** What the writer works over. */
export interface ConfigLayerWriterOptions {
  /** The open controller store. */
  readonly store: MyWorkStore
  /** Clock of the writes. */
  readonly clock: ClockPort
  /** Epoch of the controller that holds the lease now; `undefined` when none does. */
  readonly currentEpoch: () => ControllerEpoch | undefined
}

/** The writer. */
export interface ConfigLayerWriter {
  /**
   * Declare a layer document at the next revision.
   * @param command - the document, the revision observed, the epoch.
   * @param actor - who declared, as the server established it.
   * @param meta - the write's operation identity.
   */
  declareLayer(command: ConfigLayerDeclarationCommand, actor: TeamDeclarationActor, meta: OperationMeta): Promise<Result<ConfigLayerRecord>>
  /**
   * The current revision of one document; `0` when it was never declared.
   * @param layer - the layer.
   * @param scopeId - its scope; absent for an unscoped layer.
   */
  revisionOf(layer: DeclaredConfigLayer, scopeId?: string): Revision
}

/** The resolution of the documents a workspace's chain is made of. */
export interface WorkspaceConfigSource {
  /**
   * Resolve one workspace's configuration from the current documents.
   * @param workspaceId - the workspace.
   * @param meta - operation identity of the read.
   * @returns the resolution, `ADAPTER_UNAVAILABLE` while no store is open, or the
   *   resolver's own refusal.
   */
  resolve(workspaceId: WorkspaceId, meta: OperationMeta): Result<ResolvedWorkspaceConfig>
}

/** A refusal with this module's vocabulary. */
function refusal<T>(code: MyWorkError['code'], message: string, details: Readonly<Record<string, unknown>>, meta: OperationMeta): Result<T> {
  return fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details }), meta)
}

/** The message of a thrown value. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The highest recorded revision of one document. */
function currentRevision(reader: SqlReader, layer: DeclaredConfigLayer, scopeId: string): Revision {
  const row = reader.get(
    `SELECT MAX(revision) AS revision FROM ${CONFIG_LAYER_TABLE} WHERE layer = ? AND scope_id = ?`,
    layer,
    scopeId,
  )
  return row?.revision === null || row?.revision === undefined ? 0 : Number(row.revision)
}

/** The record a row holds. */
function recordOf(row: SqlRow): ConfigLayerRecord {
  return Object.freeze({
    layer: String(row.layer) as DeclaredConfigLayer,
    scopeId: String(row.scope_id),
    revision: Number(row.revision),
    operationId: String(row.operation_id),
    declaredBy: Object.freeze({ kind: 'owner', id: String(row.declared_by) }),
    declaredAt: Number(row.declared_at),
  })
}

/** The current document of one (layer, scope), or `undefined` when none was declared. */
function currentDocument(reader: SqlReader, layer: DeclaredConfigLayer, scopeId: string): ConfigLayerDocument | undefined {
  const row = reader.get(
    `SELECT revision, layer_values FROM ${CONFIG_LAYER_TABLE}
      WHERE layer = ? AND scope_id = ? ORDER BY revision DESC LIMIT 1`,
    layer,
    scopeId,
  )
  if (row === undefined) return undefined
  return Object.freeze({
    layer,
    revision: Number(row.revision),
    values: JSON.parse(String(row.layer_values)) as ConfigLayerValues,
  })
}

/** The effective value of one scalar domain over a chain, the highest layer winning. */
function effective(documents: readonly (ConfigLayerDocument | undefined)[], domain: 'teamId' | 'workflowId'): string | undefined {
  let value: string | undefined
  for (const document of documents) {
    const named = document?.values[domain]
    if (named !== undefined) value = named
  }
  return value
}

/**
 * Build the layer writer over one store.
 * @param options - the store, the clock and the lease epoch.
 */
export function createConfigLayerWriter(options: ConfigLayerWriterOptions): ConfigLayerWriter {
  const { store, clock, currentEpoch } = options

  /** The stored answer to a retried operation, the refusal of a reused id, or `undefined`. */
  function replay(reader: SqlReader, digest: string, meta: OperationMeta): Result<ConfigLayerRecord> | undefined {
    const row = reader.get(`SELECT * FROM ${CONFIG_LAYER_TABLE} WHERE operation_id = ?`, meta.operationId)
    if (row === undefined) return undefined
    if (row.digest !== digest) {
      return refusal('OPERATION_ID_REUSED', `operation "${meta.operationId}" was already used for another layer document`, {
        operationId: meta.operationId,
        layer: String(row.layer),
        scopeId: String(row.scope_id),
      }, meta)
    }
    return ok(recordOf(row), meta)
  }

  return Object.freeze({
    async declareLayer(command: ConfigLayerDeclarationCommand, actor: TeamDeclarationActor, meta: OperationMeta): Promise<Result<ConfigLayerRecord>> {
      const shaped = validateDeclarationCommand(command, actor, meta)
      if (!shaped.ok) return fail(shaped.error, meta)
      const authority = assertWriteAuthority('config.layers', 'mywork-db', meta)
      if (!authority.ok) return fail(authority.error, meta)
      const valid = validateConfigLayerDeclaration(command.declaration, meta)
      if (!valid.ok) return fail(valid.error, meta)
      const { layer, values } = valid.value
      const scopeId = valid.value.scopeId ?? ''
      const digest = createHash('sha256').update(canonicalForm({ command, actor })).digest('hex')
      const at = clock.now()
      try {
        return store.transaction(tx => {
          const replayed = replay(tx, digest, meta)
          if (replayed !== undefined) return replayed
          const epoch = currentEpoch()
          if (epoch === undefined) {
            return refusal<ConfigLayerRecord>('LEASE_LOST', 'no controller holds the lease, so no layer document is taken', { layer, scopeId }, meta)
          }
          const leader = assertControllerEpoch(command.controllerEpoch, epoch, meta)
          if (!leader.ok) return fail(leader.error, meta)
          const current = currentRevision(tx, layer, scopeId)
          if (command.expectedRevision !== current) {
            return refusal<ConfigLayerRecord>(
              'STALE_REVISION',
              `the ${layer} layer${scopeId === '' ? '' : ` of "${scopeId}"`} is at revision ${current}, not ${command.expectedRevision}`,
              { layer, scopeId, expected: command.expectedRevision, actual: current },
              meta,
            )
          }
          const revision = current + 1
          tx.run(
            `INSERT INTO ${CONFIG_LAYER_TABLE}
               (layer, scope_id, revision, layer_values, operation_id, digest, declared_by, declared_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            layer,
            scopeId,
            revision,
            JSON.stringify(values),
            meta.operationId,
            digest,
            actor.id,
            at,
          )
          const workspaceId = layer === 'workspace' ? scopeId : CONFIG_LAYER_AUDIT_SCOPE
          const auditId = evidenceIdentifier(`audit-config-${layer}-${scopeId === '' ? 'all' : scopeId}-r${revision}`)
          appendAuditEntry(tx, {
            schema: AUDIT_SCHEMA,
            auditId,
            type: 'config.declared',
            workspaceId,
            correlationId: meta.correlationId,
            occurredAt: at,
          })
          tx.outbox.append({
            event: { type: 'config.declared', payload: { layer, scopeId, revision, declaredBy: actor.id } },
            workspaceId,
            correlationId: meta.correlationId,
            eventId: auditId,
          })
          return ok(recordOf({
            layer,
            scope_id: scopeId,
            revision,
            operation_id: meta.operationId,
            declared_by: actor.id,
            declared_at: at,
          }), meta)
        })
      } catch (error) {
        if (error instanceof MyWorkError) return fail(error, meta)
        return refusal('ADAPTER_UNAVAILABLE', `the ${layer} layer could not be written: ${describe(error)}`, { layer, scopeId }, meta)
      }
    },

    revisionOf(layer: DeclaredConfigLayer, scopeId?: string): Revision {
      const scope = UNSCOPED_CONFIG_LAYERS.includes(layer) ? '' : scopeId ?? ''
      return store.read(reader => currentRevision(reader, layer, scope))
    },
  })
}

/**
 * Build the source that resolves a workspace's configuration from the stored
 * documents.
 * @param store - the open controller store, resolved per call.
 */
export function createWorkspaceConfigSource(store: () => MyWorkStore | undefined): WorkspaceConfigSource {
  const revisions = createConfigRevisionRegistry()
  return Object.freeze({
    resolve(workspaceId: WorkspaceId, meta: OperationMeta): Result<ResolvedWorkspaceConfig> {
      const handle = store()
      if (handle === undefined) {
        return refusal('ADAPTER_UNAVAILABLE', 'the controller store is not open, so no configuration layer can be read', {
          workspaceId,
          reason: 'store-unavailable',
        }, meta)
      }
      let chain: (ConfigLayerDocument | undefined)[]
      let teamId: string | undefined
      let workflowId: string | undefined
      try {
        ;({ chain, teamId, workflowId } = handle.read(reader => {
          const platform = currentDocument(reader, 'platform-default', '')
          const global = currentDocument(reader, 'global', '')
          const workspace = currentDocument(reader, 'workspace', workspaceId)
          const teamChoice = effective([platform, global, workspace], 'teamId')
          const team = teamChoice === undefined ? undefined : currentDocument(reader, 'team', teamChoice)
          const workflowChoice = effective([platform, global, team, workspace], 'workflowId')
          const workflow = workflowChoice === undefined ? undefined : currentDocument(reader, 'workflow', workflowChoice)
          return { chain: [platform, global, team, workflow, workspace], teamId: teamChoice, workflowId: workflowChoice }
        }))
      } catch (error) {
        return refusal('ADAPTER_UNAVAILABLE', `the configuration layers could not be read: ${describe(error)}`, { workspaceId }, meta)
      }
      const layers = chain.filter((document): document is ConfigLayerDocument => document !== undefined)
      let resolved: Result<ResolvedWorkspaceConfig>
      try {
        resolved = resolveWorkspaceConfig({ workspaceId, layers, revisions }, meta)
      } catch (error) {
        return refusal('CONTRACT_MISMATCH', describe(error).replace(/^dsh-mywork: /, ''), { workspaceId }, meta)
      }
      if (!resolved.ok) return resolved
      // The team and the workflow were chosen before their own layers applied; a
      // layer that then names another one would leave the chain answering two
      // ways, so the resolution is refused rather than silently re-pointed.
      for (const [domain, chosen] of [['teamId', teamId], ['workflowId', workflowId]] as const) {
        if (resolved.value[domain] !== chosen) {
          return refusal('CONTRACT_MISMATCH', `the chain of workspace "${workspaceId}" selected ${domain} "${String(chosen)}", and a later layer names "${String(resolved.value[domain])}"`, {
            workspaceId,
            domain,
            selected: chosen,
            resolved: resolved.value[domain],
          }, meta)
        }
      }
      return resolved
    },
  })
}
