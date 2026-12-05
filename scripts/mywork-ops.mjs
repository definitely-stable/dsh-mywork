#!/usr/bin/env node
/**
 * T17 local operator CLI.
 *
 * Read commands operate on a coherent snapshot of both state databases; write
 * commands require `--commit`, destructive writes also require a non-empty
 * backup directory, and no write runs while an unexpired controller lease is
 * held. `import` writes derived copies only: original artifact ids and the
 * bundle audit are never restored (D-31-1); authoritative recovery is `backup`.
 */

import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const controller = await import(pathToFileURL(resolve(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)
const evidence = await import(pathToFileURL(resolve(repoRoot, 'packages', 'evidence', 'lib', 'index.js')).href)

const USAGE = `mywork-ops <command> [options]

Commands:
  export --out <dir> [--home <DSH_HOME>]
  verify-export --bundle <dir>
  import --bundle <dir> [--home <DSH_HOME>] [--allow-redacted] [--commit --backup <dir>]
  backup --out <dir> [--home <DSH_HOME>]
  repair [--home <DSH_HOME>] [--board-older-than 30d] [--commit --backup <dir>]
  retention [--home <DSH_HOME>] [--board-older-than 30d] [--outbox-older-than 30d]
            [--inbox-older-than 30d] [--delete-artifacts] [--delete-audit]
            [--artifact-older-than 90d] [--audit-older-than 180d]
            [--commit --backup <dir>]
  legal-hold [--home <DSH_HOME>] [--list]
             [--add artifact:<id>|audit:<id>|task:<id>|attempt:<id>|workspace:<id> --reason <text>]
             [--release <holdId>] [--commit]

Write commands default to a dry run. Destructive \`--commit\` requires \`--backup <dir>\`.
Import writes derived copies only: it never restores original artifact ids and
never imports the bundle's audit log. Authoritative recovery is \`backup\`.
Artifacts and audit are deleted only with the explicit \`--delete-*\` flags and
only where the legal-hold predicate clears them.`

class UsageError extends Error {}

function out(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function note(message) {
  process.stderr.write(`${message}\n`)
}

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function parse(argv) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      home: { type: 'string' },
      out: { type: 'string' },
      bundle: { type: 'string' },
      backup: { type: 'string' },
      commit: { type: 'boolean' },
      'allow-redacted': { type: 'boolean' },
      'delete-artifacts': { type: 'boolean' },
      'delete-audit': { type: 'boolean' },
      'artifact-older-than': { type: 'string' },
      'audit-older-than': { type: 'string' },
      list: { type: 'boolean' },
      all: { type: 'boolean' },
      add: { type: 'string', multiple: true },
      release: { type: 'string' },
      reason: { type: 'string' },
      'board-older-than': { type: 'string' },
      'outbox-older-than': { type: 'string' },
      'inbox-older-than': { type: 'string' },
    },
  })
}

function absolutePath(value, label) {
  if (typeof value !== 'string' || value.trim() === '') throw new UsageError(`${label} is required`)
  if (!isAbsolute(value)) throw new UsageError(`${label} must be an absolute path`)
  return resolve(value)
}

function duration(value, fallback) {
  if (value === undefined) return fallback
  const match = /^(\d+)(d|h|m|s)$/.exec(value)
  if (match === null) throw new UsageError('durations use <n>d, <n>h, <n>m or <n>s')
  const amount = Number(match[1])
  const unit = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 }[match[2]]
  const ms = amount * unit
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new UsageError('duration is out of range')
  return ms
}

function prepareEmptyDirectory(value, label) {
  const path = absolutePath(value, label)
  try {
    if (existsSync(path)) {
      const entries = readdirSync(path)
      if (entries.length > 0) throw fail('directory-not-empty', `${label} must be empty`)
    } else {
      mkdirSync(path, { recursive: true })
    }
    return path
  } catch (error) {
    if (error?.code === 'directory-not-empty') throw error
    throw fail('directory-unavailable', `${label} could not be prepared`)
  }
}

function leaseGuard(home) {
  let lease
  try {
    lease = controller.readLiveLease(home)
  } catch {
    throw fail('lease-unreadable', 'the controller lease could not be read; refusing to write')
  }
  if (lease !== undefined && lease.leaseUntil > Date.now()) {
    throw fail('live-controller', 'a live controller holds the lease; stop it before a write command')
  }
}

async function readStores(home) {
  return controller.openOperatorStores({ dshHome: home, mode: 'snapshot' })
}

async function writeStores(home) {
  return controller.openOperatorStores({ dshHome: home, mode: 'live' })
}

async function commandExport(values) {
  const outDir = prepareEmptyDirectory(values.out, '--out')
  const stores = await readStores(values.home)
  try {
    let summary
    try {
      summary = evidence.exportEvidenceBundle(stores.store, outDir, { now: () => Date.now() })
    } catch {
      throw fail('export-failed', 'the evidence bundle could not be written')
    }
    out({
      ok: true,
      command: 'export',
      outDir,
      artifactCount: summary.artifactCount,
      redactedCount: summary.redactedCount,
      auditCount: summary.auditCount,
      coherent: summary.coherent,
      unscannedBinary: summary.unscannedBinary,
    })
    note(`exported ${summary.artifactCount} artifacts from a ${summary.coherent ? 'snapshot' : 'non-snapshot'} read`)
  } finally {
    stores.close()
  }
}

async function commandVerifyExport(values) {
  const bundle = absolutePath(values.bundle, '--bundle')
  let verified
  try {
    verified = evidence.verifyEvidenceExport(bundle)
  } catch {
    throw fail('verify-failed', 'the evidence bundle could not be verified')
  }
  out({ ok: true, command: 'verify-export', ...verified })
  note(`verified ${verified.artifactCount} artifacts and ${verified.auditCount} audit entries`)
}

/**
 * Import a verified bundle as derived copies. The plan command is read-only;
 * a commit requires an empty backup directory and no live controller.
 * @param values - parsed CLI options.
 */
async function commandImport(values) {
  const bundle = absolutePath(values.bundle, '--bundle')
  const allowRedacted = values['allow-redacted'] === true
  if (values.commit !== true) {
    const stores = await readStores(values.home)
    try {
      let plan
      try {
        plan = evidence.planEvidenceImport({ bundleDir: bundle, store: stores.store, allowRedacted })
      } catch {
        throw fail('import-failed', 'the evidence bundle could not be planned for import')
      }
      out({ ok: true, command: 'import', dryRun: true, ...plan })
      note('dry run only; pass --commit --backup <dir> to import derived copies')
    } finally {
      stores.close()
    }
    return
  }
  const backupDir = prepareEmptyDirectory(values.backup, '--backup')
  leaseGuard(values.home)
  const backup = await controller.backupOperatorState({ dshHome: values.home, backupDir })
  const stores = await writeStores(values.home)
  try {
    let result
    try {
      result = evidence.importEvidenceBundle({
        bundleDir: bundle,
        store: stores.store,
        allowRedacted,
        dryRun: false,
        clock: { now: () => Date.now() },
      })
    } catch (error) {
      const details = error !== null && typeof error === 'object' && 'details' in error && error.details !== null && typeof error.details === 'object'
        ? error.details
        : {}
      const reason = typeof details.reason === 'string' ? details.reason : 'import-failed'
      const conflicts = Array.isArray(details.conflicts) ? details.conflicts.filter(value => typeof value === 'string').slice(0, 20) : undefined
      const refusal = fail(reason, 'the evidence bundle was not imported; the backup is complete')
      refusal.details = conflicts === undefined ? undefined : { conflicts }
      throw refusal
    }
    out({ ok: true, command: 'import', dryRun: false, backup: backup.manifestSha256, ...result })
    note(`imported ${result.imported} derived artifacts; the bundle audit was not imported`)
  } finally {
    stores.close()
  }
}

async function commandBackup(values) {
  const backupDir = absolutePath(values.out, '--out')
  const backup = await controller.backupOperatorState({ dshHome: values.home, backupDir })
  out({ ok: true, command: 'backup', backupDir: backup.directory, manifestSha256: backup.manifestSha256 })
  note('backed up registry.sqlite and controller.sqlite with a manifest')
}

async function commandRepair(values) {
  const boardOlderThan = duration(values['board-older-than'], controller.DEFAULT_RETENTION_WINDOWS.boardOperationsOlderThanMs)
  const now = Date.now()
  const beforeTimestamp = Math.max(0, now - boardOlderThan)
  if (values.commit !== true) {
    const stores = await readStores(values.home)
    try {
      const result = controller.repairDerivedProjections({
        store: stores.store,
        registry: stores.registry,
        beforeTimestamp,
        dryRun: true,
      })
      if (!result.ok) throw fail(result.error.code, result.error.message)
      out({ ok: true, command: 'repair', dryRun: true, ...result.value })
      note('dry run only; pass --commit --backup <dir> to apply')
    } finally {
      stores.close()
    }
    return
  }
  const backupDir = prepareEmptyDirectory(values.backup, '--backup')
  leaseGuard(values.home)
  const backup = await controller.backupOperatorState({ dshHome: values.home, backupDir })
  const stores = await writeStores(values.home)
  try {
    const result = controller.repairDerivedProjections({
      store: stores.store,
      registry: stores.registry,
      beforeTimestamp,
      dryRun: false,
    })
    if (!result.ok) throw fail(result.error.code, result.error.message)
    out({ ok: true, command: 'repair', dryRun: false, backup: backup.manifestSha256, ...result.value })
    note('repair committed after a coherent backup')
  } finally {
    stores.close()
  }
}

async function commandRetention(values) {
  const windows = {
    boardOperationsOlderThanMs: duration(values['board-older-than'], controller.DEFAULT_RETENTION_WINDOWS.boardOperationsOlderThanMs),
    outboxOlderThanMs: duration(values['outbox-older-than'], controller.DEFAULT_RETENTION_WINDOWS.outboxOlderThanMs),
    inboxOlderThanMs: duration(values['inbox-older-than'], controller.DEFAULT_RETENTION_WINDOWS.inboxOlderThanMs),
  }
  const destructiveRequested = values['delete-artifacts'] === true || values['delete-audit'] === true
  const destructive = destructiveRequested
    ? {
        artifacts: values['delete-artifacts'] === true,
        audit: values['delete-audit'] === true,
        artifactOlderThanMs: duration(values['artifact-older-than'], controller.DEFAULT_ARTIFACT_RETENTION_MS),
        auditOlderThanMs: duration(values['audit-older-than'], controller.DEFAULT_AUDIT_RETENTION_MS),
      }
    : undefined
  if (values.commit !== true) {
    const stores = await readStores(values.home)
    try {
      const result = controller.planRetention({ store: stores.store, windows, now: Date.now(), ...(destructive === undefined ? {} : { destructive }) })
      if (!result.ok) throw fail(result.error.code, result.error.message)
      out({ ok: true, command: 'retention', dryRun: true, ...result.value })
      note(destructiveRequested
        ? 'dry run only; pass --commit --backup <dir> to apply the legal-hold-filtered destructive families'
        : 'dry run only; artifacts and audit are held unless --delete-artifacts/--delete-audit is given')
    } finally {
      stores.close()
    }
    return
  }
  const backupDir = prepareEmptyDirectory(values.backup, '--backup')
  leaseGuard(values.home)
  const backup = await controller.backupOperatorState({ dshHome: values.home, backupDir })
  const stores = await writeStores(values.home)
  try {
    // `applyRetention` always writes its own coherent controller backup; keep it
    // in a child directory so it never overwrites the operator's two-DB backup.
    const applyBackupDir = join(backupDir, 'apply')
    mkdirSync(applyBackupDir, { recursive: true })
    const result = await controller.applyRetention({
      store: stores.store,
      windows,
      now: Date.now(),
      dryRun: false,
      backupDir: applyBackupDir,
      ...(destructive === undefined ? {} : { destructive }),
    })
    if (!result.ok) throw fail(result.error.code, result.error.message)
    out({ ok: true, command: 'retention', dryRun: false, backup: backup.manifestSha256, ...result.value })
    note(destructiveRequested
      ? 'retention committed after a coherent backup; legal-held artifacts and audit were preserved'
      : 'retention committed after a coherent backup; artifacts and audit were held')
  } finally {
    stores.close()
  }
}

function parseHoldTarget(value) {
  const match = /^(artifact|audit|task|attempt|workspace):(.+)$/.exec(value ?? '')
  if (match === null) throw new UsageError('--add uses <kind>:<id> with kind artifact|audit|task|attempt|workspace')
  return { targetKind: match[1], targetId: match[2] }
}

async function commandLegalHold(values) {
  if (values.list === true || (values.add === undefined && values.release === undefined)) {
    const stores = await readStores(values.home)
    try {
      const holds = controller.listLegalHolds(stores.store, { includeReleased: values.all === true })
      out({ ok: true, command: 'legal-hold', dryRun: true, holds })
      note('read-only hold listing; pass --commit with --add/--release to write')
    } finally {
      stores.close()
    }
    return
  }
  if (values.commit !== true) {
    throw new UsageError('legal-hold --add/--release requires --commit')
  }
  if (values.add !== undefined && values.reason === undefined) {
    throw new UsageError('--add requires --reason <text>')
  }
  leaseGuard(values.home)
  const stores = await writeStores(values.home)
  try {
    const added = []
    for (const value of values.add ?? []) {
      const target = parseHoldTarget(value)
      added.push(controller.addLegalHold(stores.store, {
        ...target,
        reason: values.reason,
        now: Date.now(),
      }))
    }
    let released = false
    if (values.release !== undefined) {
      released = controller.releaseLegalHold(stores.store, values.release, Date.now())
    }
    out({ ok: true, command: 'legal-hold', dryRun: false, added, released })
    note('legal hold updated')
  } finally {
    stores.close()
  }
}

async function main(argv) {
  let parsed
  try {
    parsed = parse(argv)
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : 'the arguments are malformed')
  }
  const [command, ...rest] = parsed.positionals
  if (command === undefined || rest.length > 0) throw new UsageError('exactly one command is required')
  if (parsed.values.home !== undefined && !isAbsolute(parsed.values.home)) {
    throw new UsageError('--home must be an absolute path')
  }
  switch (command) {
    case 'export': return commandExport(parsed.values)
    case 'verify-export': return commandVerifyExport(parsed.values)
    case 'import': return commandImport(parsed.values)
    case 'backup': return commandBackup(parsed.values)
    case 'repair': return commandRepair(parsed.values)
    case 'retention': return commandRetention(parsed.values)
    case 'legal-hold': return commandLegalHold(parsed.values)
    default:
      throw new UsageError(`unknown command "${command}"`)
  }
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  if (error instanceof UsageError) {
    note(USAGE)
    out({ ok: false, error: { code: 'usage', message: error.message } })
    process.exitCode = 2
  } else {
    const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'internal'
    const safe = error instanceof UsageError
      || error?.name === 'OperatorStoreError'
      || ['import-conflict', 'redacted-copy-requires-explicit-flag', 'import-failed'].includes(code)
    const details = error !== null && typeof error === 'object' && 'details' in error && error.details !== null && typeof error.details === 'object'
      ? error.details
      : undefined
    out({
      ok: false,
      error: {
        code,
        message: safe && error instanceof Error ? error.message : 'the command failed',
        ...(details === undefined ? {} : { details }),
      },
    })
    process.exitCode = 1
  }
}

