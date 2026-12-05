import type { MyWorkAdapters } from '@dsh-mywork/adapter-sdk'
import type { DiagnosticReport } from '@dsh-mywork/contracts'
import { readSqliteRuntime, type MyWorkStore } from '@dsh-mywork/storage'

import type { MyWorkApplication } from './app.ts'
import type { BoardUnresolvedOperation } from './board-store.ts'
import { HUMAN_DECISION_TABLE } from './human-decision-schema.ts'
import type { ProfileFingerprintDrift } from './profile-fingerprint.ts'
import { inspectSchema } from './schema-witness.ts'

type Finding = Pick<DiagnosticReport, 'severity' | 'detail'>

/** Read each section independently so a closed or damaged store cannot hide other checks. */
function inspect(check: string, read: () => Finding): DiagnosticReport {
  try {
    return Object.freeze({ check, ...read() })
  } catch {
    return Object.freeze({ check, severity: 'error', detail: 'the diagnostic could not be read' })
  }
}

/** Optional diagnostic readers supplied by the controller wiring. */
export interface OperationalDiagnosticOptions {
  /** Unresolved board move records retained past the cleanup window (T02/T17). */
  readonly unresolvedBoardOps?: () => readonly BoardUnresolvedOperation[]
  /** Effective T09 verification mode: true only when the composition enabled it. */
  readonly verificationEnforced?: boolean
  /**
   * Read-only profile drift (D-31-3): the composition captures a baseline at
   * mount and this reader compares the current bytes with it. It never writes.
   */
  readonly profileFingerprint?: () => ProfileFingerprintDrift
}

function durabilityLabel(mode: string | undefined): string {
  if (mode === 'FULL' || mode === 'EXTRA') return 'power-loss'
  if (mode === 'NORMAL') return 'crash-only'
  return 'none'
}

function storeFinding(store: MyWorkStore | undefined): Finding {
  if (store === undefined) return { severity: 'warning', detail: 'the store is not open in this controller' }
  const schema = store.schemaVersion
  const migrations = store.migrations.length
  return store.read(reader => {
    const journal = reader.get('PRAGMA journal_mode')?.journal_mode
    const synchronous = reader.get('PRAGMA synchronous')?.synchronous
    const checkpoint = reader.get('PRAGMA wal_autocheckpoint')?.wal_autocheckpoint
    const mode = typeof synchronous === 'number' ? ['OFF', 'NORMAL', 'FULL', 'EXTRA'][synchronous] : undefined
    return {
      severity: journal === 'wal' && (mode === 'NORMAL' || mode === 'FULL' || mode === 'EXTRA')
        && typeof checkpoint === 'number' ? 'ok' : 'warning',
      detail: `schema=${schema}; migrations=${migrations}; journal=${String(journal ?? 'unknown')}; synchronous=${mode ?? 'unknown'}; walAutocheckpoint=${String(checkpoint ?? 'unknown')}; durability=${durabilityLabel(mode)}`,
    }
  })
}

function tableExists(store: MyWorkStore, name: string): boolean {
  return store.read(reader => reader.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name) !== undefined)
}

function schemaFinding(app: Pick<MyWorkApplication, 'store' | 'registry'>): Finding {
  if (app.store === undefined) return { severity: 'warning', detail: 'unknown: the controller store is not open' }
  const witness = inspectSchema(app.store, app.registry)
  const allocationUnknown = app.registry === undefined
  const problems = witness.unknown.length + witness.missing.length + witness.allocationMismatch.length
  return {
    severity: !witness.known || problems > 0 || allocationUnknown ? 'warning' : 'ok',
    detail: `schema=${witness.version}; applied=${witness.applied}; allocations=${allocationUnknown ? 'unknown' : witness.allocations}`
      + `; unknown=${witness.unknown.length}; missing=${witness.missing.length}; mismatch=${witness.allocationMismatch.length}`,
  }
}

function seamFinding(
  check: string,
  surface: { readonly composed: boolean; readonly missing: readonly string[] } | undefined,
  label: string,
): DiagnosticReport {
  if (surface === undefined) return Object.freeze({ check, severity: 'warning', detail: `${label} is not composed` })
  return Object.freeze({
    check,
    severity: surface.composed ? 'ok' : 'warning',
    detail: surface.composed ? `${label} is composed` : `${label} is missing: ${surface.missing.join(', ')}`,
  })
}

/**
 * Only inspect open connections and existing observations.
 *
 * Doctor is a read path: no init, repair, checkpoint or schema mutation belongs
 * here. A source that cannot be observed is reported as `unknown`/warning, never
 * promoted to `ok`.
 */
export function operationalDiagnostics(
  app: Pick<MyWorkApplication, 'store' | 'registry' | 'lease' | 'catalog' | 'attempts' | 'reviewPath' | 'integration' | 'evidence'>,
  adapters: MyWorkAdapters,
  options: OperationalDiagnosticOptions = {},
): readonly DiagnosticReport[] {
  const nodeMajor = Number(process.versions.node.split('.')[0])
  return [
    Object.freeze({
      check: 'runtime.node',
      severity: nodeMajor === 24 ? 'ok' : 'warning',
      detail: `${process.versions.node} (pinned line 24.22.1)`,
    }),
    inspect('runtime.sqlite', () => {
      const runtime = readSqliteRuntime()
      return { severity: runtime.walReset.safe ? 'ok' : 'error', detail: runtime.walReset.reason }
    }),
    inspect('storage.controller', () => storeFinding(app.store)),
    inspect('storage.registry', () => storeFinding(app.registry)),
    inspect('storage.schema', () => schemaFinding(app)),
    inspect('controller.lease', () => {
      const lease = app.lease
      if (lease === undefined) return { severity: 'warning', detail: 'the lease lifecycle has not started' }
      const { phase, epoch, admitting } = lease.info()
      const holdsLease = lease.holdsLease()
      return {
        severity: holdsLease ? 'ok' : 'warning',
        detail: `phase=${phase}; epoch=${epoch ?? 'none'}; holdsLease=${holdsLease}; admitting=${admitting && holdsLease}`,
      }
    }),
    seamFinding('execution.attempts', app.attempts, 'the attempt launch path'),
    seamFinding('execution.review-path', app.reviewPath, 'the review path'),
    seamFinding('execution.integration', app.integration, 'the integration path'),
    Object.freeze({
      check: 'execution.integration-approval',
      severity: app.integration.approval.composed ? 'ok' : 'warning',
      detail: app.integration.approval.composed
        ? 'the durable integration approval gate is composed'
        : 'the integration approval gate is not composed',
    }),
    Object.freeze({
      check: 'execution.evidence',
      severity: app.evidence === undefined ? 'warning' : 'ok',
      detail: app.evidence === undefined ? 'the artifact store is not open' : 'the artifact and audit stores are open',
    }),
    Object.freeze({
      check: 'execution.verification',
      severity: 'ok',
      detail: options.verificationEnforced === true ? 'on (all work types)' : 'off',
    }),
    inspect('taskgraph.adapter', () => {
      const graph = adapters.resolve('taskgraph')
      return graph.ok
        ? { severity: 'ok', detail: `${graph.manifest.adapterId} (${graph.manifest.contractVersion}) is registered` }
        : { severity: 'warning', detail: `no compatible taskgraph adapter (${graph.refusal.code})` }
    }),
    inspect('model.catalog', () => {
      if (!app.catalog.ready) return { severity: 'warning', detail: 'the model catalog has not been observed' }
      const { providers, models, outages } = app.catalog.read()
      return {
        severity: models.length > 0 && outages.length === 0 ? 'ok' : 'warning',
        detail: `last observation: providers=${providers.length}; models=${models.length}; outages=${outages.length}`,
      }
    }),
    inspect('board.pending-ops', () => {
      if (app.store === undefined) return { severity: 'warning', detail: 'unknown: the controller store is not open' }
      if (!tableExists(app.store, 'board_operation')) {
        return { severity: 'warning', detail: 'unknown: the board operation table is absent' }
      }
      if (options.unresolvedBoardOps === undefined) {
        return { severity: 'warning', detail: 'unknown: no unresolved-operation reader is composed' }
      }
      const ops = options.unresolvedBoardOps()
      const unreadable = ops.filter(op => op.status === 'unreadable').length
      const count = ops.length > 100 ? '>100' : String(ops.length)
      return {
        severity: ops.length > 0 ? 'warning' : 'ok',
        detail: `unresolved=${count}; unreadable=${unreadable}`,
      }
    }),
    inspect('decisions.pending', () => {
      if (app.store === undefined) return { severity: 'warning', detail: 'unknown: the controller store is not open' }
      if (!tableExists(app.store, HUMAN_DECISION_TABLE)) {
        return { severity: 'warning', detail: 'unknown: the human decision table is absent' }
      }
      const row = app.store.read(reader => reader.get(`SELECT COUNT(*) AS count FROM ${HUMAN_DECISION_TABLE} WHERE state = 'pending'`))
      return { severity: 'ok', detail: `pending=${Number(row?.count ?? 0)}` }
    }),
    inspect('profile.fingerprint', () => {
      if (options.profileFingerprint === undefined) {
        return { severity: 'warning', detail: 'unknown: no read-only profile fingerprint source is composed' }
      }
      const drift = options.profileFingerprint()
      if (drift.state === 'unknown') {
        return { severity: 'warning', detail: `unknown: ${drift.reason ?? 'the profile fingerprint could not be compared'}` }
      }
      const fingerprint = (drift.currentFingerprint ?? drift.baselineFingerprint ?? '').slice(0, 12)
      if (drift.state === 'same') return { severity: 'ok', detail: `fingerprint=${fingerprint}; drift=none` }
      const changed = drift.changedFiles.length === 0 ? 'unknown files' : drift.changedFiles.slice(0, 5).join(', ')
      return { severity: 'warning', detail: `fingerprint=${fingerprint}; drift=changed ${changed}` }
    }),
  ]
}
