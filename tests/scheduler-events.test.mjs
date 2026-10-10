/**
 * Gate on the §16.2 event inventory: nine events, nine verdicts, and no producer
 * the inventory does not name (§6, §12 criterion 11).
 *
 * The gate is deliberately two-sided. It proves the inventory is complete and
 * every verdict is anchored, and it re-derives the negative claim itself: a
 * lexical scan of `packages/**` may find no caller that kicks one of the nine
 * events. The scan runs beside a positive control — the same scanner over
 * `tests/scheduler.test.mjs`, which does kick events — so an empty result cannot
 * come from a scanner that matches nothing at all.
 *
 * The scan is lexical, and honest about it: it reads code lines with `//` and
 * `/* … *\/` comments removed, and it cannot see an event name assembled at
 * runtime (`scheduler.kick({ source: 'event', event: someVariable })`). The
 * inventory is the semantic record; this scan is the belt beside it.
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { contracts, repoRoot } from './lib/fixtures.mjs'

const controllerEntry = join(repoRoot, 'packages', 'controller', 'lib', 'index.js')
if (!existsSync(controllerEntry)) {
  throw new Error('scheduler event tests: missing controller build; run "pnpm run build" first')
}
const controller = await import(pathToFileURL(controllerEntry).href)

/** The nine events, from the contract that closes the list. */
const EVENTS = contracts.SCHEDULER_EVENT_TYPES

/** The inventory under test. */
const INVENTORY = controller.SCHEDULER_EVENT_PRODUCERS

/** Extensions the lexical scan reads: source and script text, never maps or assets. */
const SCANNED_EXTENSIONS = ['.ts', '.js', '.mjs', '.cjs']

/** A `file:line` anchor inside a verdict's prose: `packages/…/file.ts:123`. */
const ANCHOR_PATTERN = /packages\/[A-Za-z0-9_\-./]+\.ts:(\d+)/g

/**
 * Collect every scannable file under a directory.
 *
 * `node_modules` is skipped so a linked workspace package is not scanned twice,
 * and `*.map` is skipped because its sources are JSON-escaped: a `//` comment in
 * a source map does not end at a newline, so a line-oriented scan of one would
 * mask real code.
 * @param dir - the directory to walk.
 * @param found - the accumulator.
 */
function collect(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') collect(join(dir, entry.name), found)
    } else if (SCANNED_EXTENSIONS.some(extension => entry.name.endsWith(extension))) {
      found.push(join(dir, entry.name))
    }
  }
  return found
}

/**
 * Drop one line's trailing `//` comment, keeping a `//` that sits inside a quoted
 * string (`https://…` is not a comment).
 * @param line - the line of text.
 */
function stripLineComment(line) {
  const at = line.indexOf('//')
  if (at < 0) return line
  const quotes = (line.slice(0, at).match(/['"]/g) ?? []).length
  return quotes % 2 === 0 ? line.slice(0, at) : line
}

/**
 * The code text of one file: whole-line and block comments blanked, code and
 * string literals kept, newlines preserved, so an offset in the result still maps
 * to the line it came from.
 * @param path - the absolute file path.
 */
function codeTextOf(path) {
  const lines = readFileSync(path, 'utf8').split(/\r?\n/)
  const code = []
  let inBlock = false
  for (const line of lines) {
    const trimmed = line.trim()
    const documentation = inBlock
      || trimmed.startsWith('//')
      || trimmed.startsWith('*')
      || trimmed.startsWith('/*')
    code.push(documentation ? '' : stripLineComment(line))
    if (trimmed.includes('/*')) inBlock = true
    if (trimmed.includes('*/')) inBlock = false
  }
  return code.join('\n')
}

/**
 * Every call that carries `event` as a literal.
 *
 * Two shapes, because this repository writes statements without semicolons: a
 * one-line call, and an object literal handed straight to the call across
 * several lines. Neither can jump to a later statement — the first is line-local,
 * the second forbids a `}` between the call's `(` and the field — and both need
 * the `event:` field itself, so an unrelated literal further down the file is not
 * read as the argument of this call.
 * @param code - the file's code text.
 * @param event - the scheduler event name.
 */
function eventKicks(code, event) {
  const literal = event.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const field = `\\bevent\\s*:\\s*['"]${literal}['"]`
  const offsets = new Set()
  for (const pattern of [
    new RegExp(`\\.kick\\([^\\n]{0,400}?${field}`, 'g'),
    new RegExp(`\\.kick\\(\\s*\\{[^}]{0,400}?${field}`, 'g'),
  ]) {
    for (const match of code.matchAll(pattern)) offsets.add(match.index)
  }
  return [...offsets].map(index => ({ index }))
}

/**
 * The 1-based line an offset falls on.
 * @param code - the file's code text.
 * @param offset - the match offset.
 */
function lineOf(code, offset) {
  return code.slice(0, offset).split('\n').length
}

/**
 * Whether one line of a file contains a literal — the check the inventory's
 * `{ kind: 'producer' }` verdicts must survive.
 * @param path - the absolute file path.
 * @param line - the 1-based line number.
 * @param literal - the text that must be on it.
 */
function lineHasLiteral(path, line, literal) {
  const text = readFileSync(path, 'utf8').split(/\r?\n/)[line - 1]
  return text !== undefined && text.includes(literal)
}

/**
 * Whether one line carries a literal **in code** — comments blanked first.
 *
 * The stronger form, and the one a producer verdict is held to: a documentation
 * line quoting an event name is not a caller of anything, and the first draft of
 * the step-6 change could have satisfied the raw check with a doc comment
 * (`agent.idle` in the module header) while producing no transition at all.
 * @param path - the absolute file path.
 * @param line - the 1-based line number.
 * @param literal - the text that must be on it, outside any comment.
 */
function lineHasLiteralInCode(path, line, literal) {
  const text = codeTextOf(path).split('\n')[line - 1]
  return text !== undefined && text.includes(literal)
}

test('the contract still closes the list at nine events (the reference set is not empty)', () => {
  assert.equal(EVENTS.length, 9)
  assert.equal(new Set(EVENTS).size, 9, 'no event is listed twice')
  assert.ok(EVENTS.every(event => typeof event === 'string' && event.length > 0))
})

test('the controller surface publishes the inventory (§11 wiring)', () => {
  assert.equal(typeof INVENTORY, 'object')
  assert.equal(typeof controller.producedSchedulerEvents, 'function')
  assert.equal(typeof controller.unproducedSchedulerEvents, 'function')
})

test('the inventory covers exactly the nine events the contract lists', () => {
  assert.equal(Object.isFrozen(INVENTORY), true, 'the record is frozen')
  const keys = Object.keys(INVENTORY)
  assert.equal(keys.length, 9)
  assert.deepEqual([...keys].sort(), [...EVENTS].sort(), 'the key set is the event set')

  // Steps 6 and 7 gave five of the nine a producer: the attempt launch settles an
  // attempt, the review path drives a task to `awaiting-review` and rules on the
  // claim it queues, and the integrator's finalization is the transition that
  // closes the blockers waiting on the task. The partition is asserted in both
  // directions, so a verdict cannot move without this test seeing it — and the
  // other four are still `none`.
  const produced = [...controller.producedSchedulerEvents()]
  const unproduced = [...controller.unproducedSchedulerEvents()]
  assert.equal(produced.length + unproduced.length, EVENTS.length)
  assert.deepEqual([...produced, ...unproduced].sort(), [...EVENTS].sort())
  assert.deepEqual(
    produced,
    ['dependency.closed', 'review.requested', 'review.rejected', 'agent.idle', 'agent.failed'],
    'the launch, the review path and the integrator produce these five transitions',
  )
  assert.deepEqual(
    unproduced,
    ['task.created', 'task.ready', 'config.changed', 'workspace.enabled'],
    'the other four events are unproduced, in §16.2 order',
  )
  assert.equal(Object.isFrozen(controller.producedSchedulerEvents()), true)
  assert.equal(Object.isFrozen(controller.unproducedSchedulerEvents()), true)
})

test('every verdict is a complete, frozen record of exactly one kind', () => {
  const whys = []
  for (const event of EVENTS) {
    const producer = INVENTORY[event]
    assert.ok(producer !== undefined, `${event} has a verdict`)
    assert.equal(Object.isFrozen(producer), true, `${event}: the verdict is frozen`)

    if (producer.kind === 'producer') {
      assert.ok(typeof producer.owner === 'string' && producer.owner.length > 0, `${event}: an owner is named`)
      assert.ok(typeof producer.at === 'string' && producer.at.length > 0, `${event}: a location is named`)
      assert.equal('why' in producer, false, `${event}: a producer does not also explain its absence`)
    } else {
      assert.equal(producer.kind, 'none', `${event}: the kind is one of the two the union has`)
      assert.ok(typeof producer.why === 'string' && producer.why.trim().length > 0, `${event}: the reason is written`)
      assert.equal('owner' in producer, false, `${event}: an absent producer names no owner`)
      assert.equal('at' in producer, false, `${event}: an absent producer names no location`)
      whys.push(producer.why)
    }
  }

  const claimed = EVENTS.filter(event => INVENTORY[event].kind === 'producer')
  assert.equal(whys.length, EVENTS.length - claimed.length, 'every event without a producer says why')
  assert.equal(new Set(whys).size, whys.length, 'the reasons are distinct: no boilerplate repeated')
})

test('every verdict is anchored to a file:line that exists and is not blank', () => {
  const failures = []
  let anchored = 0

  for (const event of EVENTS) {
    const producer = INVENTORY[event]
    if (producer.kind !== 'none') continue
    const anchors = [...producer.why.matchAll(ANCHOR_PATTERN)]
    assert.ok(anchors.length > 0, `${event} must name the file:line its reason rests on`)
    anchored += 1

    for (const [anchor, lineNumber] of anchors) {
      const path = join(repoRoot, ...anchor.split(':')[0].split('/'))
      if (!existsSync(path)) {
        failures.push(`${event}: ${anchor} names a file that does not exist`)
        continue
      }
      const line = readFileSync(path, 'utf8').split(/\r?\n/)[Number(lineNumber) - 1]
      if (line === undefined || line.trim() === '') failures.push(`${event}: ${anchor} is blank or past the end`)
    }
  }

  assert.deepEqual(failures, [])
  assert.equal(
    anchored,
    EVENTS.filter(event => INVENTORY[event].kind === 'none').length,
    'every verdict without a producer is anchored, not only the ones that call themselves unreachable',
  )
})

test('the two verdict kinds of §6 are stated as §6 states them', () => {
  // §6 rows 1–3, 5, 8: the path exists, no production caller reaches it. Three of
  // those rows have moved — step 6 reached the settle and the binding
  // (`agent.idle`/`agent.failed`), step 7 reached the review path and the
  // integrator's finalization (`review.requested`, `review.rejected`,
  // `dependency.closed`) — so what is left here is exactly the three whose path
  // still has no production caller.
  //
  // `task.ready` stays in this list with a rewritten reason, and that is deliberate:
  // step 9 (`R-81б`) gave the `ready` *transition* a production writer
  // (`packages/execution/src/review-queue.ts:2367`), but a `producer` verdict here
  // requires an anchor line carrying the event literal in code (`lineHasLiteralInCode`,
  // `:369`), and nothing in `packages/**` names `task.ready` — it is derived by the
  // Beads backend. The old sentence claimed "no caller anywhere targets `ready`", which
  // is now false; the new one states what is actually absent. Filed as a vocabulary
  // limitation in the plan's §16.
  const unreachable = ['task.created', 'task.ready', 'config.changed']
  for (const event of unreachable) {
    assert.equal(INVENTORY[event].kind, 'none', `${event} has no producer`)
    assert.match(INVENTORY[event].why, /PRODUCER-UNREACHABLE/, `${event} is §6 PRODUCER-UNREACHABLE`)
  }
  assert.match(
    INVENTORY['task.ready'].why,
    /review-queue\.ts:2367/,
    'and its reason points at the writer the retry edge now has, instead of denying one exists',
  )

  // The five the two steps made reachable: a producer, and no longer an explanation.
  for (const event of [
    'dependency.closed',
    'review.requested',
    'review.rejected',
    'agent.idle',
    'agent.failed',
  ]) {
    assert.equal(INVENTORY[event].kind, 'producer', `${event}: a production path performs its transition`)
  }

  // §6 row 9: no path performs the transition at all — `workspace.enabled` names
  // the read-only store that has no writer.
  assert.match(INVENTORY['workspace.enabled'].why, /NO-PRODUCER/)
  assert.match(INVENTORY['workspace.enabled'].why, /TeamStateStore/)
  assert.match(INVENTORY['workspace.enabled'].why, /no such path at all/)
  assert.match(INVENTORY['workspace.enabled'].why, /does not compose the writer/)
})

test('no production caller kicks an event: the lexical scan of packages/** finds none', () => {
  const files = collect(join(repoRoot, 'packages')).filter(path => {
    const relativePath = relative(repoRoot, path).split(sep).join('/')
    if (relativePath.startsWith('packages/contracts/')) return false
    return relativePath !== 'packages/controller/src/scheduler-events.ts'
  })
  assert.ok(files.length >= 150, `the scan reads a real tree, found ${files.length} files`)

  const found = []
  for (const file of files) {
    const code = codeTextOf(file)
    for (const event of EVENTS) {
      for (const match of eventKicks(code, event)) {
        found.push(`${relative(repoRoot, file).split(sep).join('/')}:${lineOf(code, match.index)}: ${event}`)
      }
    }
  }

  assert.deepEqual(found, [], 'a production caller of a §16.2 event is exactly what §6 says does not exist')
})

test('the scanner finds real event kicks where they exist, so the empty result is not a dead scanner', () => {
  const control = join(repoRoot, 'tests', 'scheduler.test.mjs')
  assert.ok(existsSync(control), 'the positive control file exists')
  const code = codeTextOf(control)

  const hits = []
  for (const event of EVENTS) {
    for (const match of eventKicks(code, event)) hits.push({ event, line: lineOf(code, match.index) })
  }

  assert.ok(hits.length >= 5, `the scanner finds the real calls, found ${hits.length}`)
  assert.ok(new Set(hits.map(hit => hit.event)).size >= 3, 'and it finds more than one event name')
  assert.ok(hits.every(hit => hit.line > 0))
})

test('the one textual kick in packages/** is documentation, and the scan reads it as such', () => {
  const documented = join(repoRoot, 'packages', 'scheduler', 'src', 'index.ts')
  const raw = readFileSync(documented, 'utf8')
  if (!raw.includes('.kick(')) return

  const code = codeTextOf(documented)
  assert.equal(code.includes('.kick('), false, 'a documented example is not a caller')
  assert.equal(stripLineComment('const a = 1 // .kick({ event: \'task.ready\' })').includes('.kick('), false)
  assert.equal(stripLineComment("const url = 'https://example.test' // keep").includes('https://'), true)
})

test('the producer branch of the check has teeth: it finds a literal that is there and misses one that is not', () => {
  const own = join(repoRoot, 'packages', 'controller', 'src', 'scheduler-events.ts')
  const lines = readFileSync(own, 'utf8').split(/\r?\n/)
  const lineNumber = lines.findIndex(line => line.includes("'task.created'")) + 1

  assert.ok(lineNumber > 0, 'the inventory names task.created on a line of its own')
  assert.equal(lineHasLiteral(own, lineNumber, 'task.created'), true)
  assert.equal(lineHasLiteral(own, lineNumber, 'task.moved'), false)

  // A documentation line is not a producer. The module header quotes `agent.idle`
  // in prose; the code-text check must refuse it, or an anchor could be satisfied
  // by a comment while no transition exists.
  const documented = lines.findIndex(line => line.trim().startsWith('*') && line.includes('agent.idle')) + 1
  assert.ok(documented > 0, 'the header does quote the event, so the control is not vacuous')
  assert.equal(lineHasLiteral(own, documented, 'agent.idle'), true, 'the raw check is satisfied by prose')
  assert.equal(lineHasLiteralInCode(own, documented, 'agent.idle'), false, 'the code check is not')

  // Over the verdicts that do claim a producer: the named file must exist, must be
  // production code, and the named line must carry the event literal in its code.
  const claimed = EVENTS.filter(event => INVENTORY[event].kind === 'producer')
  for (const event of claimed) {
    const [path, line] = INVENTORY[event].at.split(':')
    const absolute = join(repoRoot, ...path.split('/'))
    assert.ok(existsSync(absolute), `${event}: ${path} exists`)
    assert.equal(
      relative(repoRoot, absolute).split(sep).join('/').startsWith('tests/'),
      false,
      `${event}: a producer is production code, not a test`,
    )
    assert.equal(lineHasLiteralInCode(absolute, Number(line), event), true, `${event}: ${INVENTORY[event].at} holds it in code`)
  }
  assert.deepEqual(
    claimed,
    ['dependency.closed', 'review.requested', 'review.rejected', 'agent.idle', 'agent.failed'],
    'the launch, the review path and the integrator are what steps 6 and 7 made reachable',
  )
})
