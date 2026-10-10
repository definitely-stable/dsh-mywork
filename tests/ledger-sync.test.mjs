/**
 * `compareLedgers` must report a disagreement instead of throwing, and it must
 * apply acceptance rule D19: a card that is `done` while one of its executions
 * failed is a violation unless a justification names it.
 *
 * The second half of the file covers the *repository* half of the same gate:
 * `INDEX.md` is derived from `tasks.json`, so a hand-edited row or a stale table
 * must be reported — and reported with the scope the run actually had, because a
 * gate that cannot say what it checked cannot be trusted when it is green.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildIndex, resolveRevision } from '../scripts/ledger-index.mjs'
import {
  SCOPE_FULL,
  SCOPE_REPOSITORY_ONLY,
  compareLedgers,
  formatVerdict,
  gateFindings,
  humanId,
  indexDerivationIssues,
  indexPath,
  parseIndex,
  strictFindingCount,
  tasksPath,
} from '../scripts/ledger-sync.mjs'

/** The board is authoritative and stores UUIDs; `MW-0NN` lives in the title. */
const BOARD = {
  revision: 325,
  tasks: [
    {
      id: 'aaaa-1111',
      title: 'MW-001 · Alpha',
      status: 'done',
      executions: [
        { id: 'e1', startedAt: 1, endedAt: 2, result: 'failed', error: 'workspace not found: gone' },
        { id: 'e2', sessionId: 'session-ok', startedAt: 3, endedAt: 4, result: 'succeeded' },
      ],
    },
    {
      id: 'bbbb-2222',
      title: 'MW-002 · Beta',
      status: 'done',
      executions: [{ id: 'e3', sessionId: 'session-ok-2', startedAt: 5, endedAt: 6, result: 'succeeded' }],
    },
    {
      id: 'cccc-3333',
      title: 'MW-003 · Gamma',
      status: 'backlog',
      executions: [],
    },
  ],
}

/** The export disagrees with the board on MW-002 and MW-003. */
const TASKS_JSON = {
  planRevision: 2,
  tasks: [
    { id: 'MW-001', phase: '00-foundation', title: 'Alpha', dependsOn: [], status: 'done' },
    { id: 'MW-002', phase: '00-foundation', title: 'Beta', dependsOn: ['MW-001'], status: 'planned' },
    { id: 'MW-003', phase: '00-foundation', title: 'Gamma', dependsOn: [], status: 'planned' },
  ],
}

const INDEX = [
  '# Задачи',
  '',
  '## 00-foundation',
  '',
  '| ID | Задача | Зависимости | Статус |',
  '|---|---|---|---|',
  '| [MW-001](MW-001.md) | Alpha | — | done |',
  '| [MW-002](MW-002.md) | Beta | MW-001 | done |',
  '| [MW-003](MW-003.md) | Gamma | — | superseded → MW-042 |',
  '',
].join('\n')

/** A generated index document: markers plus the block `buildIndex` produces. */
function generatedIndex(tasks, revision = 2) {
  return `# Задачи\n\n<!-- generated:begin -->\n${buildIndex(tasks, revision)}\n<!-- generated:end -->\n`
}

test('compareLedgers returns mismatches instead of throwing', () => {
  const report = compareLedgers({ board: BOARD, tasksJson: TASKS_JSON, index: INDEX })
  assert.ok(Array.isArray(report.mismatches), 'mismatches is a list, not an exception')
  const ids = report.mismatches.map(mismatch => mismatch.id)
  assert.deepEqual(ids, ['MW-002', 'MW-003'], 'MW-001 agrees across all three sources')
  const two = report.mismatches.find(mismatch => mismatch.id === 'MW-002')
  assert.equal(two.board, 'done')
  assert.equal(two.tasksJson, 'planned', 'the export still calls a finished card planned')
  assert.equal(two.index, 'done')
  const three = report.mismatches.find(mismatch => mismatch.id === 'MW-003')
  assert.equal(three.board, 'backlog')
  assert.equal(three.index, 'superseded', 'the index arrow is stripped to the bare status')
  assert.equal(humanId('MW-044 · Реализовать workflow engine'), 'MW-044')
  assert.equal(parseIndex(INDEX).get('MW-003'), 'superseded')
})

test('the vocabulary gap with the board is a census, the projection gap is a finding', () => {
  const report = compareLedgers({ board: BOARD, tasksJson: TASKS_JSON, index: INDEX })
  // MW-002 and MW-003 disagree inside the plan vocabulary (the export says
  // `planned`, the derived index says `done` / `superseded`): that is a defect
  // of the projection. Both also differ from the board, which is the known
  // execution-vs-planning vocabulary gap and must not fail the gate.
  assert.deepEqual(report.planIndexMismatches.map(mismatch => mismatch.id), ['MW-002', 'MW-003'])
  assert.deepEqual(report.boardDivergence.map(mismatch => mismatch.id), ['MW-002', 'MW-003'])
  assert.equal(
    strictFindingCount(gateFindings(report)),
    3,
    'two projection defects plus the one D19 violation (MW-001 is done with a failed execution) are three findings',
  )

  const consistent = compareLedgers({
    board: BOARD,
    tasksJson: TASKS_JSON,
    index: generatedIndex(TASKS_JSON.tasks),
  })
  assert.deepEqual(consistent.planIndexMismatches, [], 'a faithful projection has no projection defect')
  const consistentFindings = gateFindings(consistent, indexDerivationIssues({ tasks: TASKS_JSON.tasks, index: generatedIndex(TASKS_JSON.tasks) }))
  assert.deepEqual(consistentFindings.indexIssues, [], 'and the index reproduces from the export')
  assert.deepEqual(consistentFindings.boardDivergence.map(mismatch => mismatch.id), ['MW-002', 'MW-003'])
  assert.equal(
    strictFindingCount(consistentFindings),
    consistent.doneViolations.length,
    'only rule D19 can fail this run: the board↔plan vocabulary gap is a census, not a finding',
  )
})

test('a done card with a failed execution is a doneViolation unless justified', () => {
  const report = compareLedgers({ board: BOARD, tasksJson: TASKS_JSON, index: INDEX })
  assert.equal(report.doneViolations.length, 1, 'MW-001 has a failed execution while done')
  assert.equal(report.doneViolations[0].id, 'MW-001')
  assert.equal(report.doneViolations[0].failedExecutions, 1)
  assert.deepEqual(
    report.doneViolations[0].sessionIds,
    ['(no session — failed before launch)'],
    'a launch failure genuinely has no session id, and that is reported, not hidden',
  )
  assert.equal(report.failedOnDone, 1)
  assert.equal(report.failedOutsideDone, 0)
  assert.deepEqual(report.executions, { total: 3, succeeded: 2, failed: 1 })

  const justified = compareLedgers({
    board: BOARD,
    tasksJson: TASKS_JSON,
    index: INDEX,
    justifications: new Set(['MW-001']),
  })
  assert.equal(justified.doneViolations.length, 0, 'a D19 justification clears the violation')
  assert.deepEqual(justified.justifiedViolations, ['MW-001'])
})

test('indexDerivationIssues accepts a faithful projection and names every kind of drift', () => {
  const tasks = TASKS_JSON.tasks
  const faithful = generatedIndex(tasks)
  assert.deepEqual(indexDerivationIssues({ tasks, index: faithful }), [])

  // A hand-edited status inside the generated region.
  const edited = faithful.replace('| [MW-002](MW-002.md) | Beta | MW-001 | planned |', '| [MW-002](MW-002.md) | Beta | MW-001 | done |')
  const editedIssues = indexDerivationIssues({ tasks, index: edited })
  assert.equal(editedIssues.length, 1)
  assert.match(editedIssues[0], /differ from tasks\.json/)
  assert.match(editedIssues[0], /edited: MW-002/)

  // A row the plan does not carry, and a row that was dropped.
  const extra = faithful.replace('<!-- generated:end -->', '| [MW-099](MW-099.md) | Ghost | — | planned |\n<!-- generated:end -->')
  assert.match(indexDerivationIssues({ tasks, index: extra })[0], /extra: MW-099/)
  const dropped = faithful.replace('| [MW-003](MW-003.md) | Gamma | — | planned |\n', '')
  assert.match(indexDerivationIssues({ tasks, index: dropped })[0], /missing: MW-003/)

  // A rewrite that lost the markers cannot be reproduced at all.
  assert.match(indexDerivationIssues({ tasks, index: INDEX })[0], /no generated markers/)
})

test('the repository ledger pair is consistent, and an artificial divergence fails the gate', () => {
  const tasksJson = JSON.parse(readFileSync(tasksPath, 'utf8'))
  const indexText = readFileSync(indexPath, 'utf8')

  // 1. The state in the repository: the index reproduces from the export.
  assert.deepEqual(indexDerivationIssues({ tasks: tasksJson.tasks, index: indexText }), [])
  const clean = compareLedgers({ tasksJson, index: indexText })
  assert.deepEqual(clean.mismatches, [], 'no status disagreement inside the plan vocabulary')
  assert.equal(strictFindingCount(gateFindings(clean, [])), 0)
  assert.match(formatVerdict({ scope: SCOPE_REPOSITORY_ONLY, strict: true, findings: gateFindings(clean, []) }),
    /^ledger-sync: PASS \(scope=repository-only;/)

  // 2. Positive control: one status flipped in the exported card list. The
  //    rendered row no longer matches, and the projection defect is a finding.
  const corruptedTasksJson = structuredClone(tasksJson)
  const target = corruptedTasksJson.tasks[0]
  target.status = target.status === 'planned' ? 'done' : 'planned'
  const drift = indexDerivationIssues({ tasks: corruptedTasksJson.tasks, index: indexText })
  assert.equal(drift.length, 1, 'the tables no longer reproduce from the export')
  // Two findings, and both are real: the card's status now disagrees with the
  // committed index row, and the committed tables no longer follow from it.
  assert.equal(strictFindingCount(gateFindings(compareLedgers({ tasksJson: corruptedTasksJson, index: indexText }), drift)), 2)
  assert.match(
    formatVerdict({ scope: SCOPE_REPOSITORY_ONLY, strict: true, findings: gateFindings(compareLedgers({ tasksJson: corruptedTasksJson, index: indexText }), drift) }),
    /^ledger-sync: FAIL \(scope=repository-only;/,
  )

  // 3. Positive control: one status flipped in the index text instead. The rows
  //    still parse, so this is caught as a disagreement and as non-derivability.
  const firstRow = /^\| \[MW-\d{3}\][^\n]*$/m.exec(indexText)[0]
  const flippedRow = firstRow.replace(/\| (planned|done|superseded)[^|]*\|$/, '| done |')
  assert.notEqual(flippedRow, firstRow, 'the fixture row ends in a status cell')
  const corruptedIndex = indexText.replace(firstRow, flippedRow)
  const indexDrift = indexDerivationIssues({ tasks: tasksJson.tasks, index: corruptedIndex })
  const corruptedReport = compareLedgers({ tasksJson, index: corruptedIndex })
  assert.equal(corruptedReport.planIndexMismatches.length, 1, 'one card now disagrees with the export')
  assert.equal(strictFindingCount(gateFindings(corruptedReport, indexDrift)), 2)
})

test('the verdict line always names the scope it ran in', () => {
  const empty = gateFindings({ planIndexMismatches: [], doneViolations: [], boardDivergence: [], justifiedViolations: [] }, [])
  const repositoryPass = formatVerdict({ scope: SCOPE_REPOSITORY_ONLY, strict: true, findings: empty })
  assert.match(repositoryPass, /^ledger-sync: PASS \(scope=repository-only;/)
  assert.match(repositoryPass, /no board ledger read/)

  const fullPass = formatVerdict({ scope: SCOPE_FULL, boardPath: 'ledger-v2.json', revision: 341, strict: true, findings: empty })
  assert.match(fullPass, /^ledger-sync: PASS \(scope=full;/)
  assert.match(fullPass, /ledger-v2\.json at revision 341/)

  const failing = formatVerdict({
    scope: SCOPE_REPOSITORY_ONLY,
    strict: true,
    findings: { ...empty, indexIssues: ['the generated tables of INDEX.md differ from tasks.json'] },
  })
  assert.match(failing, /^ledger-sync: FAIL \(scope=repository-only;/)
  assert.match(failing, /1 index derivation issue\(s\)/)

  const reported = formatVerdict({ scope: SCOPE_REPOSITORY_ONLY, strict: false, findings: { ...empty, indexIssues: ['x'] } })
  assert.match(reported, /^ledger-sync: findings \(scope=repository-only;/, 'without --strict a finding is reported, not fatal')
})

test('the index stamp follows the plan revision, not a machine-local board counter', () => {
  // `30-CARD-EDITS.md` §4.2(2): the stamp comes from `tasks.json.planRevision`.
  // Reading the board first made the tracked file depend on a counter that moves
  // without these tables changing (325 -> 341 with the same 55 rows).
  assert.equal(resolveRevision({ planRevision: 7, boardPath: undefined }), 7)
  assert.equal(resolveRevision({ planRevision: 7, revision: 'explicit' }), 'explicit', '--revision still wins')
  assert.equal(resolveRevision({ planRevision: 7 }), 7, 'an explicit board path is only a last resort')
  // The precedence this defect was about, observed rather than declared: a plan
  // revision **and** a real ledger both present must still stamp the plan, or a
  // regression that reads the board first would pass unnoticed (F3 of the step's
  // review).
  const probeDir = mkdtempSync(join(tmpdir(), 'ledger-sync-stamp-'))
  const probe = join(probeDir, 'board-with-revision.json')
  writeFileSync(probe, JSON.stringify({ revision: 341 }), 'utf8')
  try {
    assert.equal(resolveRevision({ planRevision: 7, boardPath: probe }), 7, 'the plan wins over a readable board')
    assert.equal(resolveRevision({ boardPath: probe }), 341, 'and the board is still the last resort alone')
  } finally {
    rmSync(probeDir, { recursive: true, force: true })
  }
  assert.equal(resolveRevision({}), 'unknown')
})
