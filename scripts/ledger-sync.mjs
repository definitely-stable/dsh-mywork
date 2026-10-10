#!/usr/bin/env node
/**
 * Reconcile the ledgers that describe a card, and enforce acceptance rule D19.
 *
 * Truth rule: the **board** (the Host ledger on disk) is authoritative for
 * *executions*; `.work/tasks/tasks.json` is the planning export; and
 * `.work/tasks/INDEX.md` is a **derived** artifact of that export. A
 * disagreement is a defect to report, never a choice to make — so this script
 * reports and exits 0 unless `--strict` is passed.
 *
 * ## The scope is explicit, and it is printed on the verdict line
 *
 * The board ledger lives in a user profile
 * (`$USERPROFILE/.dsh/task-board/ledger-v2.json`), so a checkout cannot rely on
 * it: on CI the file is simply absent, and a gate that demanded it would exit 2
 * on every machine but the author's (the class of defect R-54 records — a gate
 * whose half can only run where it was written). A gate that silently skipped
 * that half instead would be vacuous (R-58). So the run **names** its coverage,
 * and the name is part of the PASS/FAIL line:
 *
 *   `scope=full` — an authoritative board was read: the three-way
 *     reconciliation (`board ↔ tasks.json ↔ INDEX.md`), the D19 census, and the
 *     repository half below.
 *   `scope=repository-only` — no board was read: the half that *is* reproducible
 *     from the repository runs — `tasks.json ↔ INDEX.md` agreement, the
 *     derivability of `INDEX.md` from `tasks.json`, and the presence of every
 *     planned card in the index. This is the scope `pnpm run check` and CI run.
 *
 * `--scope full|repository-only` pins the coverage. Without the flag the script
 * reads the default board ledger when it exists (`full`) and reports
 * `repository-only` when it does not — and says which one it chose. A board path
 * that was requested explicitly and is missing stays a hard error (exit 2): that
 * is a typo, not a scope.
 *
 * ## What `--strict` fails on, and what it deliberately does not
 *
 * A failure is a disagreement *inside one vocabulary*, or a D19 violation:
 *   1. `tasks.json` and `INDEX.md` disagree about a card's status;
 *   2. `INDEX.md` is not reproducible from `tasks.json` (a row added, dropped or
 *      edited by hand);
 *   3. a `done` card has a `failed` execution with no justification line.
 * A board status that differs from the plan status (the board says `done`, the
 * export says `planned`) is reported as a census and is **not** a failure: the
 * two ledgers speak different vocabularies by construction, and the
 * reclassification that would align them is a separate, owner-visible act
 * (`30-CARD-EDITS.md` §4.1, §4.4). Treating that census as a defect would make
 * every run on a machine with a board red, which is precisely how "the gate is
 * green" stops meaning anything.
 *
 * ## D19
 *
 * Acceptance rule D19: a card may be `done` only when none of its executions
 * failed, *unless* the report carries a justification line for that card. The
 * justifications are not stored in any ledger, so they are an external input:
 * pass `--justifications <path>` and every `MW-0NN` token in that file counts as
 * justified. Without the flag the raw census is reported, which is what the
 * plan's gate asks for. The full-scope run on the owner's machine therefore
 * reads:
 *
 *   node scripts/ledger-sync.mjs --strict \
 *     --justifications .work/plan-v0.3/evidence/foundation-09-done-failed.md
 *
 * Exit codes: 0 — clean (or findings without `--strict`); 1 — findings under
 * `--strict`; 2 — usage or environment error.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildIndex, currentBlock, withoutRevision } from './ledger-index.mjs'

/** Repository root; every path below is addressed from here. */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The derived index. */
export const indexPath = join(repoRoot, '.work', 'tasks', 'INDEX.md')

/** The plan export. */
export const tasksPath = join(repoRoot, '.work', 'tasks', 'tasks.json')

/** The evidence file that carries the D19 justification lines. */
export const defaultJustificationsPath = join(repoRoot, '.work', 'plan-v0.3', 'evidence', 'foundation-09-done-failed.md')

/** Scope: the board was read, so all three ledgers were compared. */
export const SCOPE_FULL = 'full'

/** Scope: no board was read; only what the repository itself carries. */
export const SCOPE_REPOSITORY_ONLY = 'repository-only'

/**
 * The Host board ledger location, when this machine has one.
 * @returns {string | undefined} absolute path, or undefined off a user profile.
 */
export function defaultBoardPath() {
  const home = process.env.USERPROFILE ?? process.env.HOME
  return home === undefined ? undefined : join(home, '.dsh', 'task-board', 'ledger-v2.json')
}

/**
 * Pull the human id out of a board title.
 *
 * The board stores UUIDs in `id`; `MW-0NN` lives only in the title prefix, so
 * the title is the join key across the three ledgers.
 * @param {string} title - board card title.
 * @returns {string | undefined} the `MW-0NN` token, or undefined.
 */
export function humanId(title) {
  return /MW-\d{3}/.exec(title ?? '')?.[0]
}

/**
 * Normalise a status cell: the index writes `superseded → MW-042, MW-047`.
 * @param {string} status - raw status text.
 * @returns {string} the bare status word.
 */
export function bareStatus(status) {
  return (status ?? '').split('→')[0].trim()
}

/**
 * Parse the generated rows of `INDEX.md` into `{ id: status }`.
 * @param {string} text - the index document.
 * @returns {Map<string, string>} status by human id.
 */
export function parseIndex(text) {
  const found = new Map()
  for (const line of text.split('\n')) {
    const match = /^\|\s*\[(MW-\d{3})\]\([^)]*\)\s*\|(.*)\|\s*$/.exec(line)
    if (match === null) continue
    const cells = match[2].split('|').map(cell => cell.trim())
    found.set(match[1], bareStatus(cells[cells.length - 1]))
  }
  return found
}

/**
 * Every `MW-0NN` mentioned in a justification document.
 * @param {string} text - the document.
 * @returns {Set<string>} justified ids.
 */
export function parseJustifications(text) {
  return new Set(text.match(/MW-\d{3}/g) ?? [])
}

/**
 * The generated rows of a block, keyed by card id.
 * @param {string} block - a generated region, markers excluded.
 * @returns {Map<string, string>} the full row line by card id.
 */
function indexRows(block) {
  const rows = new Map()
  for (const line of (block ?? '').split('\n')) {
    const match = /^\|\s*\[(MW-\d{3})\]/.exec(line)
    if (match !== null) rows.set(match[1], line.trim())
  }
  return rows
}

/**
 * Render an id list for a message, keeping the line readable.
 * @param {string[]} ids - card ids.
 * @param {number} [limit] - how many to spell out.
 * @returns {string} the rendered list.
 */
function idList(ids, limit = 5) {
  if (ids.length === 0) return '(none)'
  const shown = ids.slice(0, limit).join(', ')
  return ids.length > limit ? `${shown}, … (${ids.length} total)` : shown
}

/**
 * Check that `INDEX.md` is genuinely derived from `tasks.json`.
 *
 * This is the half of the gate that needs no board ledger: the index is a
 * projection, so the projection must reproduce. The comparison ignores the
 * `lastSyncedRevision` stamp — a revision is metadata, and a checkout without a
 * board stamps a different one without the tables being wrong — and then names
 * which rows are missing, extra or edited, because "the file differs" is not an
 * actionable finding.
 * @param {{ tasks?: Array<{ id: string }>, index?: string }} input - plan cards and the index document.
 * @returns {string[]} one entry per defect; empty when the index reproduces.
 */
export function indexDerivationIssues(input) {
  const text = input.index ?? ''
  const block = currentBlock(text)
  if (block === undefined) {
    return ['INDEX.md carries no generated markers, so it cannot be reproduced from tasks.json']
  }
  const expected = buildIndex(input.tasks ?? [], 'reference').trim()
  if (withoutRevision(block) === withoutRevision(expected)) return []

  const onDisk = indexRows(block)
  const wanted = indexRows(expected)
  const missing = [...wanted.keys()].filter(id => !onDisk.has(id))
  const extra = [...onDisk.keys()].filter(id => !wanted.has(id))
  const edited = [...wanted.keys()].filter(id => onDisk.has(id) && onDisk.get(id) !== wanted.get(id))
  return [
    'the generated tables of INDEX.md differ from tasks.json'
      + ` (${onDisk.size} rows on disk, ${wanted.size} expected; missing: ${idList(missing)};`
      + ` extra: ${idList(extra)}; edited: ${idList(edited)})`,
  ]
}

/**
 * Compare the three ledgers. Pure: it takes parsed documents and returns a
 * report, so a disagreement is data rather than an exception.
 * @param {{ board?: object, tasksJson: object, index: string, justifications?: Set<string> }} input
 *   the parsed sources plus optional justified ids; `board` is omitted in the repository scope.
 * @returns {{ ids: string[], mismatches: Array<{ id: string, board?: string, tasksJson?: string, index?: string }>, planIndexMismatches: Array<{ id: string, board?: string, tasksJson?: string, index?: string }>, boardDivergence: Array<{ id: string, board?: string, tasksJson?: string, index?: string }>, doneViolations: Array<{ id: string, failedExecutions: number, sessionIds: string[] }>, justifiedViolations: string[], executions: { total: number, succeeded: number, failed: number }, failedOnDone: number, failedOutsideDone: number, revision: unknown }}
 *   the reconciliation report. `mismatches` is the whole census across the
 *   sources that were present; `planIndexMismatches` narrows it to the
 *   disagreement the plan vocabulary itself must not have, and
 *   `boardDivergence` to the one that the board's different vocabulary explains.
 */
export function compareLedgers(input) {
  const justifications = input.justifications ?? new Set()
  const boardTasks = input.board?.tasks ?? []
  const planTasks = input.tasksJson?.tasks ?? []
  const indexStatus = parseIndex(input.index ?? '')

  const boardByHumanId = new Map()
  for (const task of boardTasks) {
    const id = humanId(task.title)
    if (id !== undefined) boardByHumanId.set(id, task)
  }
  const planByHumanId = new Map(planTasks.map(task => [task.id, task]))

  const ids = [...new Set([...boardByHumanId.keys(), ...planByHumanId.keys(), ...indexStatus.keys()])].sort()

  const mismatches = []
  for (const id of ids) {
    const board = boardByHumanId.get(id)?.status
    const plan = planByHumanId.get(id)?.status
    const index = indexStatus.get(id)
    const present = [board, plan, index].filter(value => value !== undefined)
    if (present.length > 1 && !present.every(value => value === present[0])) {
      mismatches.push({ id, board, tasksJson: plan, index })
    }
  }
  // The export and the derived index share one vocabulary (`planned`,
  // `superseded`): a difference between them is a defect of the projection. A
  // difference that involves the board is the known vocabulary gap and is
  // reported as a census.
  const planIndexMismatches = mismatches.filter(
    mismatch => mismatch.tasksJson !== undefined && mismatch.index !== undefined && mismatch.tasksJson !== mismatch.index,
  )
  const boardDivergence = mismatches.filter(
    mismatch => mismatch.board !== undefined && (mismatch.board !== mismatch.tasksJson || mismatch.board !== mismatch.index),
  )

  const doneViolations = []
  const justifiedViolations = []
  let failedOnDone = 0
  let failedOutsideDone = 0
  let total = 0
  let succeeded = 0
  let failed = 0
  for (const task of boardTasks) {
    const id = humanId(task.title) ?? task.id
    const executions = task.executions ?? []
    total += executions.length
    succeeded += executions.filter(execution => execution.result === 'succeeded').length
    const failures = executions.filter(execution => execution.result === 'failed')
    failed += failures.length
    if (task.status !== 'done') {
      failedOutsideDone += failures.length
      continue
    }
    failedOnDone += failures.length
    if (failures.length === 0) continue
    const entry = {
      id,
      failedExecutions: failures.length,
      // A launch failure never created a session, so the id is genuinely absent.
      sessionIds: failures.map(failure => failure.sessionId ?? '(no session — failed before launch)'),
    }
    if (justifications.has(id)) justifiedViolations.push(id)
    else doneViolations.push(entry)
  }

  return {
    ids,
    mismatches,
    planIndexMismatches,
    boardDivergence,
    doneViolations,
    justifiedViolations,
    executions: { total, succeeded, failed },
    failedOnDone,
    failedOutsideDone,
    revision: input.board?.revision,
  }
}

/**
 * The findings that `--strict` treats as failures, kept apart from the censuses
 * a reader still needs to see.
 * @param {ReturnType<typeof compareLedgers>} report - the reconciliation report.
 * @param {string[]} [indexIssues] - `INDEX.md` derivability defects.
 * @returns {{ planIndexMismatches: object[], doneViolations: object[], indexIssues: string[], boardDivergence: object[], justifiedViolations: string[] }} the findings.
 */
export function gateFindings(report, indexIssues = []) {
  return {
    planIndexMismatches: report.planIndexMismatches ?? [],
    doneViolations: report.doneViolations ?? [],
    indexIssues,
    boardDivergence: report.boardDivergence ?? [],
    justifiedViolations: report.justifiedViolations ?? [],
  }
}

/**
 * How many findings the gate counts. A board↔plan status difference is not one
 * of them: see the scope note in this file's docblock.
 * @param {ReturnType<typeof gateFindings>} findings - the findings.
 * @returns {number} the number of gate failures.
 */
export function strictFindingCount(findings) {
  return findings.planIndexMismatches.length + findings.doneViolations.length + findings.indexIssues.length
}

/**
 * Read and parse a JSON document.
 * @param {string} path - file path.
 * @returns {object} the parsed document.
 */
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

/**
 * Render the report a human reads.
 * @param {ReturnType<typeof compareLedgers>} report - the reconciliation report.
 * @param {{ scope?: string, boardPath?: string, justified: boolean, indexIssues?: string[] }} meta
 *   which scope ran, where the board came from, and the derivability findings.
 * @returns {string} the printable report.
 */
export function formatReport(report, meta) {
  const full = meta.scope === SCOPE_FULL
  const lines = [
    full
      ? 'ledger-sync: board (authority for executions) vs tasks.json (plan export) vs INDEX.md (derived)'
      : 'ledger-sync: tasks.json (plan export) vs INDEX.md (derived) — no board ledger is read in this scope',
  ]
  if (full) {
    lines.push(
      `  board source: ${meta.boardPath ?? '(unavailable)'}`,
      `  board revision: ${String(report.revision)}`,
      `  executions: ${report.executions.total} total = ${report.executions.succeeded} succeeded + ${report.executions.failed} failed`,
    )
  }
  lines.push(`  cards compared: ${report.ids.length}`, `  status mismatches: ${report.mismatches.length}`)
  // Worth stating plainly: a 55/55 mismatch is not 55 defects. The board is an
  // execution ledger (backlog/done/failed) and tasks.json is a plan export
  // (planned/superseded), so the two status vocabularies can never be equal —
  // the agreement that matters is which cards are closed, which is exactly
  // what doneViolations measures.
  if (full && report.mismatches.length === report.ids.length && report.ids.length > 0) {
    lines.push(
      '    note: every card differs, because the two ledgers speak different vocabularies —',
      '          the board tracks execution (backlog/done/failed) and tasks.json tracks',
      '          planning (planned/superseded). Read doneViolations for closure agreement.',
    )
  }
  for (const mismatch of report.mismatches) {
    lines.push(`    ${mismatch.id}: board=${String(mismatch.board)} tasks.json=${String(mismatch.tasksJson)} index=${String(mismatch.index)}`)
  }
  lines.push(`  plan↔index status mismatches (the projection half): ${(report.planIndexMismatches ?? []).length}`)
  if (meta.indexIssues !== undefined) {
    lines.push(meta.indexIssues.length === 0
      ? '  index derivability: INDEX.md reproduces from tasks.json'
      : '  index derivability: INDEX.md does NOT reproduce from tasks.json')
    for (const issue of meta.indexIssues) lines.push(`    ${issue}`)
  }
  if (full) {
    lines.push(`  doneViolations: ${report.doneViolations.length}`)
    for (const violation of report.doneViolations) {
      lines.push(`    ${violation.id}: ${violation.failedExecutions} failed execution(s) — ${violation.sessionIds.join(', ')}`)
    }
    if (meta.justified) {
      lines.push(`  justified (D19 line present): ${report.justifiedViolations.length} — ${report.justifiedViolations.join(', ') || '(none)'}`)
    }
    lines.push(
      `  failed executions on done cards: ${report.failedOnDone}; outside done cards: ${report.failedOutsideDone}`,
      '  note: FINAL-REPORT §8.2 P9 states "9 failed executions on done cards".',
      `        The board says ${report.failedOnDone}. 9 matches neither that nor the whole-ledger`,
      `        tally of ${report.executions.failed}, so the report's figure is refuted, not differently counted.`,
    )
  }
  return lines.join('\n')
}

/**
 * The one line that says whether the gate passed, in which scope, and on what.
 * @param {{ scope: string, boardPath?: string, revision?: unknown, justified?: boolean, strict: boolean, findings: ReturnType<typeof gateFindings> }} meta
 *   the run's coverage and findings.
 * @returns {string} the verdict line.
 */
export function formatVerdict(meta) {
  const { findings } = meta
  const failed = strictFindingCount(findings)
  const scopeNote = meta.scope === SCOPE_FULL
    ? `board ${String(meta.boardPath)} at revision ${String(meta.revision)}`
    : 'no board ledger read; the repository half is checked: tasks.json ↔ INDEX.md agreement and INDEX derivability'
  const census = meta.scope === SCOPE_FULL
    ? `; board↔plan status differences: ${findings.boardDivergence.length} (reported, not a gate failure — different vocabularies)`
    : ''
  const counts = `${findings.planIndexMismatches.length} plan↔index status mismatch(es),`
    + ` ${findings.doneViolations.length} D19 violation(s), ${findings.indexIssues.length} index derivation issue(s)`
  if (failed === 0) return `ledger-sync: PASS (scope=${meta.scope}; ${scopeNote}${census})`
  const hint = findings.doneViolations.length > 0 && meta.justified !== true
    ? `; a recorded justification is applied only when named: --justifications ${defaultJustificationsPath}`
    : ''
  return meta.strict
    ? `ledger-sync: FAIL (scope=${meta.scope}; ${counts}${census}${hint})`
    : `ledger-sync: findings (scope=${meta.scope}; ${counts}${census}${hint}) — reported, run with --strict to fail`
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const argv = process.argv.slice(2)
  const flag = name => {
    const inline = argv.find(argument => argument.startsWith(`--${name}=`))
    if (inline !== undefined) return inline.slice(name.length + 3)
    const index = argv.indexOf(`--${name}`)
    return index === -1 ? undefined : argv[index + 1]
  }
  const requestedScope = flag('scope')
  if (requestedScope !== undefined && requestedScope !== SCOPE_FULL && requestedScope !== SCOPE_REPOSITORY_ONLY) {
    console.error(`ledger-sync: unknown --scope ${JSON.stringify(requestedScope)} — expected ${SCOPE_FULL} or ${SCOPE_REPOSITORY_ONLY}`)
    process.exit(2)
  }
  const boardArg = flag('board')
  const boardPath = boardArg ?? defaultBoardPath()
  if (boardArg !== undefined && !existsSync(boardArg)) {
    // A requested board that is missing is a typo, and a typo must not turn the
    // board half of the gate green (the same rule `check-plan-citations` applies
    // to an explicit `--plan-dir`).
    console.error(`ledger-sync: board ledger not found: ${boardArg} (requested explicitly, fail-closed)`)
    process.exit(2)
  }
  if (requestedScope === SCOPE_REPOSITORY_ONLY && boardArg !== undefined) {
    console.error('ledger-sync: --board and --scope repository-only contradict each other — the repository scope reads no board')
    process.exit(2)
  }
  const boardAvailable = boardPath !== undefined && existsSync(boardPath)
  if (requestedScope === SCOPE_FULL && !boardAvailable) {
    console.error(`ledger-sync: --scope full needs a board ledger; none at ${String(boardPath)}`)
    process.exit(2)
  }
  const scope = requestedScope ?? (boardAvailable ? SCOPE_FULL : SCOPE_REPOSITORY_ONLY)

  const tasksFile = flag('tasks') ?? tasksPath
  const indexFile = flag('index') ?? indexPath
  for (const [label, path] of [['tasks.json', tasksFile], ['INDEX.md', indexFile]]) {
    if (!existsSync(path)) {
      console.error(`ledger-sync: ${label} not found: ${path} — run this from the repository (fail-closed)`)
      process.exit(2)
    }
  }
  if (scope === SCOPE_REPOSITORY_ONLY && requestedScope === undefined) {
    console.log(`ledger-sync: no board ledger at ${String(boardPath)} — reporting scope=repository-only (pin it with --scope)`)
  }
  const justificationsArg = flag('justifications')
  const justifications = justificationsArg !== undefined && existsSync(justificationsArg)
    ? parseJustifications(readFileSync(justificationsArg, 'utf8'))
    : new Set()
  const tasksJson = readJson(tasksFile)
  const indexText = readFileSync(indexFile, 'utf8')
  const report = compareLedgers({
    board: scope === SCOPE_FULL ? readJson(boardPath) : undefined,
    tasksJson,
    index: indexText,
    justifications,
  })
  const indexIssues = indexDerivationIssues({ tasks: tasksJson.tasks, index: indexText })
  const findings = gateFindings(report, indexIssues)
  const strict = argv.includes('--strict')
  console.log(formatReport(report, {
    scope,
    boardPath: scope === SCOPE_FULL ? boardPath : undefined,
    justified: justifications.size > 0,
    indexIssues,
  }))
  console.log(formatVerdict({
    scope,
    boardPath: scope === SCOPE_FULL ? boardPath : undefined,
    revision: report.revision,
    justified: justifications.size > 0,
    strict,
    findings,
  }))
  if (argv.includes('--json')) console.log(JSON.stringify({ scope, strict, findings, report }, null, 2))
  // A mismatch is a finding; only --strict turns it into a failure, so this can
  // be wired into CI where the repository half is the reproducible one.
  if (strict && strictFindingCount(findings) > 0) process.exit(1)
  process.exit(0)
}
