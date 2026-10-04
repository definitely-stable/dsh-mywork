#!/usr/bin/env node
/**
 * The campaign run counter: the executable half of the §17 budget rule.
 *
 * §17 of the master plan states the campaign budget as the carrier line every
 * run report header repeats — `прогон N за сутки, M за этап` — and states the
 * five stop conditions that guard it. **There is no daily ceiling**: the owner
 * withdrew the daily number on 2026-10-03, and the only ceiling this campaign
 * declares is the **stage** ceiling a human states with
 * `stage --name "…" --ceiling N` (option A of the design decision recorded in
 * `.work/plan-v0.3/evidence/runtime-composition-admission.md` §9). A rule that
 * lives only in a document is a promise; this script is the mechanism. It
 * records one card run into `.analysis/loop/run-ledger.json`, counts the
 * campaign day in the zone the decision names (`Asia/Yekaterinburg`), prints the
 * carrier line, and **refuses** a run only when the declared stage ceiling is
 * exhausted — unless a human states a reason with `--force --reason`.
 *
 * Two properties are deliberate:
 *
 * - **The counter is not silently bypassable.** There is no flag that points the
 *   script at another ledger, a malformed ledger is refused instead of reset
 *   (resetting would erase the count and therefore the ceiling the stage
 *   declared), and an unknown flag is an error rather than an ignored argument —
 *   so a typo in `--reason` cannot turn a forced run into a quiet one. A forced
 *   run is written to the ledger with its reason, and every later `status` shows
 *   it.
 * - **The ledger is a scratch file of the loop.** It owns exactly one path and
 *   never reads or writes `state.json`, `windowsMeasured`, or `metrics.json`;
 *   the self-check asserts that with decoy files beside it.
 *
 * Commands:
 * ```
 * node scripts/run-counter.mjs record <card-id> [--note "…"] [--force --reason "…"]
 * node scripts/run-counter.mjs status
 * node scripts/run-counter.mjs stage --name "…" [--ceiling N]
 * node scripts/run-counter.mjs --self-check
 * ```
 *
 * Exit codes: `0` success; `1` `--self-check` failed; `2` usage error or a
 * malformed ledger; `3` a stop condition refused the run.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runCaptured } from './lib/process.mjs'

/** Repository root; the ledger is addressed from here, never from the caller's cwd. */
export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The one ledger this campaign has. It is gitignored with the rest of `.analysis/`. */
export const ledgerPath = join(repoRoot, '.analysis', 'loop', 'run-ledger.json')

/*
 * There is no daily ceiling: a day is unlimited.
 *
 * The daily number this campaign once carried was withdrawn by the owner
 * (2026-10-03), and nothing here may reintroduce it — the design decision is
 * option A of `.work/plan-v0.3/evidence/runtime-composition-admission.md` §9.
 * The only ceiling the campaign declares is the **stage** ceiling a human states
 * with `stage --name "…" --ceiling N`. A number a script can raise is not a
 * ceiling, and a number a script can invent is worse.
 */

/** The zone the campaign day is counted in (§17, owner decision). */
export const DAY_TIME_ZONE = 'Asia/Yekaterinburg'

/** Ledger revision this build reads and writes. */
export const LEDGER_SCHEMA_VERSION = 1

/** Exit code of a successful command. */
export const EXIT_OK = 0
/** Exit code of a failed `--self-check`. */
export const EXIT_SELF_CHECK_FAILED = 1
/** Exit code of a usage error or an unreadable ledger. */
export const EXIT_USAGE = 2
/** Exit code of a run a stop condition refused. */
export const EXIT_STOP_CONDITION = 3

/** What the script accepts, printed on every usage error. */
export const USAGE = [
  'использование:',
  '  node scripts/run-counter.mjs record <ID-карточки> [--note "…"] [--force --reason "…"]',
  '  node scripts/run-counter.mjs status',
  '  node scripts/run-counter.mjs stage --name "…" [--ceiling N]',
  '  node scripts/run-counter.mjs --self-check',
].join('\n')

/**
 * The five stop conditions of §17, in the plan's order.
 *
 * `kind` says who can decide: `manual` ones the script cannot see at all (they
 * happen outside the ledger — in MyWork, in CI, in a run report), and `stage` is
 * counted here. The distinction is printed, not implied: a checklist that
 * silently marks an unobservable condition as "ok" would be worse than no
 * checklist. Condition 4 is manual because no daily ceiling is declared — there
 * is no daily number left for a script to exhaust, and the condition stays as the
 * plan states it, checked by a human. `detail` is what a manual condition prints
 * in place of a count.
 */
export const STOP_CONDITIONS = Object.freeze([
  Object.freeze({ id: 1, kind: 'manual', text: 'два подряд инфраструктурных отказа на одном шаге — стоп кампании', detail: 'проверяет человек' }),
  Object.freeze({ id: 2, kind: 'manual', text: 'любой `budget-exhausted` из MyWork — стоп и эскалация', detail: 'проверяет человек' }),
  Object.freeze({ id: 3, kind: 'manual', text: 'красный гейт на `main` — заморозка новых прогонов до зелёного', detail: 'проверяет человек' }),
  Object.freeze({ id: 4, kind: 'manual', text: 'дневное число исчерпано — перенос на завтра, без «догона»', detail: 'дневной потолок не задан — проверяет человек' }),
  Object.freeze({ id: 5, kind: 'stage', text: 'потолок этапа исчерпан — стоп и решение владельца' }),
])

/** A command line the script refuses to interpret. */
export class UsageError extends Error {
  /** @param message - what is wrong with the invocation. */
  constructor(message) {
    super(message)
    this.name = 'UsageError'
  }
}

/**
 * A ledger this build will not read.
 *
 * A malformed or foreign ledger is refused rather than repaired: the runs it
 * holds are the only record of the budget already spent against the declared
 * stage ceiling, and starting from an empty replacement would hand back a stage
 * ceiling that was already consumed.
 */
export class LedgerError extends Error {
  /** @param message - what is unreadable. */
  constructor(message) {
    super(message)
    this.name = 'LedgerError'
  }
}

/** A run the stop conditions refused, naming the conditions that fired. */
export class StopConditionRefusal extends Error {
  /**
   * @param message - the refusal, naming the condition.
   * @param fired - the conditions that fired, in plan order.
   */
  constructor(message, fired) {
    super(message)
    this.name = 'StopConditionRefusal'
    this.fired = fired
  }
}

/**
 * The exit code a CLI failure ends with.
 *
 * Pure, and exported for that reason: the CLI's exit codes are proved
 * end-to-end by the self-check spawning this file, but a confined shell can make
 * that spawn impossible. The *policy* that turns an error into a code is still
 * checkable in-process, so such a sandbox leaves only Node's plumbing unproven,
 * never the rule.
 * @param error - the error a command threw.
 * @returns {@link EXIT_STOP_CONDITION} for a refused run, {@link EXIT_USAGE} for a
 *   usage or ledger error, and `null` for an error this CLI does not know — the
 *   caller rethrows that one rather than disguising a bug as a usage error.
 */
export function exitCodeFor(error) {
  if (error instanceof StopConditionRefusal) return EXIT_STOP_CONDITION
  if (error instanceof UsageError || error instanceof LedgerError) return EXIT_USAGE
  return null
}

/**
 * The campaign day of one instant, in the zone the owner decision names.
 * @param instant - the moment to place in a day.
 * @param timeZone - IANA zone; defaults to {@link DAY_TIME_ZONE}.
 * @returns the local calendar day as `YYYY-MM-DD`.
 * @throws {TypeError} when the instant is not a valid Date.
 */
export function localDay(instant, timeZone = DAY_TIME_ZONE) {
  if (!(instant instanceof Date) || Number.isNaN(instant.getTime())) {
    throw new TypeError('run-counter: a campaign day needs a valid Date')
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant)
  const part = type => parts.find(entry => entry.type === type)?.value
  return `${String(part('year'))}-${String(part('month'))}-${String(part('day'))}`
}

/**
 * The ledger of a campaign that has recorded nothing yet.
 * @returns a fresh, unfrozen ledger value.
 */
export function emptyLedger() {
  return {
    schemaVersion: LEDGER_SCHEMA_VERSION,
    timeZone: DAY_TIME_ZONE,
    stage: { name: null, ceiling: null, declaredAt: null },
    runs: [],
  }
}

/**
 * Read the ledger, or the empty one when no run was ever recorded.
 *
 * A missing file is "nothing spent yet" and a present file must be readable:
 * those are different facts, and only the first one may be answered with zeroes.
 * @param path - ledger path; defaults to {@link ledgerPath}.
 * @returns the parsed ledger.
 * @throws {LedgerError} when the file exists and this build cannot read it.
 */
export function readLedger(path = ledgerPath) {
  if (!existsSync(path)) return emptyLedger()
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new LedgerError(`run-counter: не читается счётчик ${path}: ${error.message}`)
  }
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new LedgerError(
      `run-counter: счётчик ${path} не разбирается как JSON (${error.message}); `
      + 'счётчик не сбрасывается сам — восстановите файл или удалите его осознанно',
    )
  }
  return validateLedger(value, path)
}

/**
 * Refuse a ledger this build cannot trust.
 *
 * The zone is part of the check on purpose: a ledger counted under another zone
 * would answer "what is today?" differently from the owner decision, and the
 * carrier line is only as real as the day it is counted in.
 * @param value - the parsed ledger.
 * @param path - ledger path, for the message.
 * @returns the same value, narrowed.
 * @throws {LedgerError} when a field is missing, foreign, or malformed.
 */
function validateLedger(value, path) {
  const refuse = detail => {
    throw new LedgerError(`run-counter: счётчик ${path} не принимается: ${detail}`)
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) refuse('это не объект')
  if (value.schemaVersion !== LEDGER_SCHEMA_VERSION) {
    refuse(`schemaVersion ${String(value.schemaVersion)}, ожидается ${String(LEDGER_SCHEMA_VERSION)}`)
  }
  if (value.timeZone !== DAY_TIME_ZONE) {
    refuse(`timeZone ${JSON.stringify(value.timeZone)}, ожидается "${DAY_TIME_ZONE}"; сутки считаются только в зоне решения владельца`)
  }
  const stage = value.stage
  if (stage === null || typeof stage !== 'object' || Array.isArray(stage)) refuse('нет блока stage')
  if (stage.name !== null && (typeof stage.name !== 'string' || stage.name.trim() === '')) refuse('stage.name не строка и не null')
  if (stage.ceiling !== null && (!Number.isSafeInteger(stage.ceiling) || stage.ceiling < 1)) {
    refuse('stage.ceiling не положительное целое и не null')
  }
  if (!Array.isArray(value.runs)) refuse('runs не массив')
  for (const [index, run] of value.runs.entries()) {
    if (run === null || typeof run !== 'object' || Array.isArray(run)) refuse(`runs[${String(index)}] не объект`)
    if (typeof run.at !== 'string' || Number.isNaN(Date.parse(run.at))) refuse(`runs[${String(index)}].at не дата`)
    if (typeof run.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(run.day)) refuse(`runs[${String(index)}].day не YYYY-MM-DD`)
    if (typeof run.cardId !== 'string' || run.cardId.trim() === '') refuse(`runs[${String(index)}].cardId пуст`)
    if (run.note !== null && typeof run.note !== 'string') refuse(`runs[${String(index)}].note не строка и не null`)
    if (typeof run.forced !== 'boolean') refuse(`runs[${String(index)}].forced не boolean`)
    if (run.reason !== null && (typeof run.reason !== 'string' || run.reason.trim() === '')) {
      refuse(`runs[${String(index)}].reason не строка и не null`)
    }
    if (run.forced && run.reason === null) refuse(`runs[${String(index)}] форсирован без причины`)
    if (run.stage !== null && typeof run.stage !== 'string') refuse(`runs[${String(index)}].stage не строка и не null`)
    if (!Number.isSafeInteger(run.dayIndex) || run.dayIndex < 1) refuse(`runs[${String(index)}].dayIndex не положительное целое`)
  }
  return value
}

/**
 * Write the ledger atomically.
 *
 * A reader (or an interrupted writer) must never see half a ledger: the file is
 * written beside the target and renamed over it.
 * @param path - ledger path.
 * @param ledger - the ledger to persist.
 */
export function saveLedger(path, ledger) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.tmp`
  writeFileSync(temporary, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  renameSync(temporary, path)
}

/**
 * Everything the two counters say about one instant.
 * @param ledger - the ledger to read.
 * @param instant - the moment the question is asked about.
 * @returns the day, both counts, and the derived stop-condition facts. No daily
 *   ceiling is declared, so `dayExhausted` is always `false`; a day carries no
 *   remainder and none is reported.
 */
export function ledgerView(ledger, instant = new Date()) {
  const day = localDay(instant)
  const runsToday = ledger.runs.filter(run => run.day === day)
  const stageName = ledger.stage.name
  const stageCeiling = ledger.stage.ceiling
  const runsInStage = ledger.runs.filter(run => run.stage === stageName).length
  return Object.freeze({
    day,
    runsToday: runsToday.length,
    runsInStage,
    stageName,
    stageCeiling,
    dayExhausted: false,
    stageExhausted: stageCeiling !== null && runsInStage >= stageCeiling,
    forcedToday: Object.freeze(runsToday.filter(run => run.forced)),
  })
}

/**
 * The carrier line every run report header repeats (§17).
 * @param view - a {@link ledgerView}.
 * @returns `прогон N за сутки, M за этап`.
 */
export function formatCarrier(view) {
  return `прогон ${String(view.runsToday)} за сутки, ${String(view.runsInStage)} за этап`
}

/**
 * The five stop conditions with what this build can and cannot see.
 * @param view - a {@link ledgerView}.
 * @returns one state per condition; `fired` is `null` when a human decides.
 */
export function stopConditionStates(view) {
  return Object.freeze(STOP_CONDITIONS.map(condition => {
    if (condition.kind === 'stage') {
      if (view.stageCeiling === null) {
        const why = view.stageName === null ? 'этап не объявлен' : 'потолок этапа не объявлен'
        return Object.freeze({ ...condition, fired: null, detail: `${why} — проверяет человек` })
      }
      return Object.freeze({
        ...condition,
        fired: view.stageExhausted,
        detail: `${String(view.runsInStage)}/${String(view.stageCeiling)} за «${String(view.stageName)}»`,
      })
    }
    return Object.freeze({ ...condition, fired: null, detail: condition.detail })
  }))
}

/**
 * Render the checklist §17 asks for.
 * @param view - a {@link ledgerView}.
 * @returns the checklist as printable lines.
 */
export function renderStopConditions(view) {
  const lines = ['стоп-условия §17 (дневной потолок не задан — решение владельца):']
  for (const state of stopConditionStates(view)) {
    const mark = state.fired === true ? 'x' : ' '
    lines.push(`  [${mark}] ${String(state.id)}) ${state.text} — ${state.detail}`)
  }
  return lines.join('\n')
}

/**
 * The Russian plural form of one count.
 * @param count - the number.
 * @param one - form for 1, 21, 31 …
 * @param few - form for 2–4, 22–24 …
 * @param many - form for 0, 5–20, 11–14 …
 * @returns the form that agrees with the count.
 */
function plural(count, one, few, many) {
  const mod100 = count % 100
  const mod10 = count % 10
  if (mod100 >= 11 && mod100 <= 14) return many
  if (mod10 === 1) return one
  if (mod10 >= 2 && mod10 <= 4) return few
  return many
}

/**
 * Render the counters without writing anything.
 * @param ledger - the ledger to read.
 * @param view - its view at the current instant.
 * @param path - ledger path, for the header.
 * @returns the status report as printable lines.
 */
export function renderStatus(ledger, view, path) {
  const stage = view.stageName === null
    ? 'не объявлен'
    : `«${view.stageName}»${view.stageCeiling === null ? ', потолок не объявлен' : `, потолок ${String(view.stageCeiling)}`}`
  const lines = [
    formatCarrier(view),
    `счётчик  ${path}`,
    `сутки    ${view.day} (${DAY_TIME_ZONE}): ${String(view.runsToday)} ${plural(view.runsToday, 'прогон', 'прогона', 'прогонов')}, дневной потолок не задан`,
    `этап     ${stage}: ${String(view.runsInStage)} ${plural(view.runsInStage, 'прогон', 'прогона', 'прогонов')}`,
    `всего    ${String(ledger.runs.length)} ${plural(ledger.runs.length, 'запись', 'записи', 'записей')}`,
  ]
  if (view.forcedToday.length > 0) {
    lines.push(`форсировано сегодня: ${String(view.forcedToday.length)} ${plural(view.forcedToday.length, 'прогон', 'прогона', 'прогонов')}`)
    for (const run of view.forcedToday) {
      lines.push(`  - прогон ${String(run.dayIndex)}: ${run.cardId} — причина: «${String(run.reason)}»`)
    }
  }
  const today = ledger.runs.filter(run => run.day === view.day)
  for (const run of today) {
    lines.push(`  ${String(run.dayIndex)}. ${run.cardId}${run.note === null ? '' : ` — ${run.note}`}`)
  }
  lines.push(renderStopConditions(view))
  return lines.join('\n')
}

/**
 * Record one card run, or refuse it.
 *
 * The refusal is the rule where a ceiling exists: a run past the declared stage
 * ceiling does not happen unless a human names a reason, and that reason is
 * written beside the run. A day never refuses a run — no daily ceiling is
 * declared. The ceiling is checked here, before anything is written, so a
 * refused run leaves the ledger exactly as it was.
 * @param options - the run and the clock/path seams.
 * @returns the written run, its ledger, and the conditions it overrode.
 * @throws {UsageError} when the run is malformed or `--force` carries no reason.
 * @throws {StopConditionRefusal} when a stop condition fired and no reason was stated.
 */
export function recordRun(options) {
  const {
    cardId,
    note = null,
    force = false,
    reason = null,
    now = new Date(),
    path = ledgerPath,
  } = options

  const cleanCard = typeof cardId === 'string' ? cardId.trim() : ''
  if (cleanCard === '' || !/^[\w.-]+$/u.test(cleanCard) || cleanCard.length > 64) {
    throw new UsageError('run-counter: нужен идентификатор карточки вида MW-058 (латиница, цифры, точка, дефис, подчёркивание)')
  }
  const cleanNote = normalizeText(note, '--note')
  const cleanReason = normalizeText(reason, '--reason')
  if (force && cleanReason === null) {
    throw new UsageError('run-counter: --force требует --reason "<причина>" — молчаливого форсирования нет')
  }
  if (!force && cleanReason !== null) {
    throw new UsageError('run-counter: --reason имеет смысл только вместе с --force')
  }

  const ledger = readLedger(path)
  const instant = now instanceof Date ? now : new Date(now)
  const view = ledgerView(ledger, instant)

  const fired = []
  if (view.stageExhausted) {
    fired.push(Object.freeze({ id: 5, detail: `${String(view.runsInStage)}/${String(view.stageCeiling)} за «${String(view.stageName)}»` }))
  }
  if (fired.length > 0 && !force) {
    const named = fired.map(condition => {
      const known = STOP_CONDITIONS.find(entry => entry.id === condition.id)
      return `(${String(condition.id)}) ${String(known?.text)} — ${condition.detail}`
    })
    throw new StopConditionRefusal(
      `run-counter: прогон не записан — сработало стоп-условие §17:\n  ${named.join('\n  ')}\n`
      + '  осознанное исключение: добавьте --force --reason "<причина>" (причина попадёт в счётчик)',
      Object.freeze(fired),
    )
  }

  const run = Object.freeze({
    at: instant.toISOString(),
    day: view.day,
    cardId: cleanCard,
    note: cleanNote,
    forced: force,
    reason: force ? cleanReason : null,
    stage: ledger.stage.name,
    dayIndex: view.runsToday + 1,
  })
  const next = { ...ledger, runs: [...ledger.runs, run] }
  saveLedger(path, next)
  return Object.freeze({
    run,
    ledger: next,
    view: ledgerView(next, instant),
    overridden: Object.freeze(fired),
  })
}

/**
 * Declare the stage the campaign is in, and its ceiling once calibration said so.
 *
 * §17 declares the stage ceiling *after* calibration measured what a run costs;
 * until then the ledger holds `ceiling: null` and stop condition 5 is printed as
 * manual. Runs recorded before the declaration keep their own (empty) stage
 * name, so a new stage starts counting from zero without erasing the history.
 * @param options - the declaration and the clock/path seams.
 * @returns the ledger and its view after the declaration.
 * @throws {UsageError} when the name or the ceiling is malformed.
 */
export function declareStage(options) {
  const { name, ceiling = null, now = new Date(), path = ledgerPath } = options
  const cleanName = typeof name === 'string' ? name.trim() : ''
  if (cleanName === '') throw new UsageError('run-counter: stage требует --name "<название этапа>"')
  if (ceiling !== null && (!Number.isSafeInteger(ceiling) || ceiling < 1)) {
    throw new UsageError('run-counter: --ceiling принимает положительное целое число')
  }
  const ledger = readLedger(path)
  const instant = now instanceof Date ? now : new Date(now)
  const next = {
    ...ledger,
    stage: { name: cleanName, ceiling, declaredAt: instant.toISOString() },
  }
  saveLedger(path, next)
  return Object.freeze({ ledger: next, view: ledgerView(next, instant) })
}

/**
 * Trim one optional free-text value, or refuse a malformed one.
 * @param value - the raw option value.
 * @param flag - the flag name, for the message.
 * @returns the trimmed single-line text, or `null` when absent.
 * @throws {UsageError} when the value is not text.
 */
function normalizeText(value, flag) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw new UsageError(`run-counter: ${flag} принимает текст`)
  const text = value.replace(/\s+/gu, ' ').trim()
  return text === '' ? null : text
}

/**
 * Parse the arguments of one command, refusing anything this build does not know.
 *
 * Unknown flags are errors on purpose: `--force --reasn "…"` must not read as a
 * forced run, and it must not read as an unforced one either.
 * @param argv - the command's arguments.
 * @param spec - which flags take a value and which are boolean.
 * @returns the values, the booleans, and the positionals.
 * @throws {UsageError} on an unknown flag or a missing value.
 */
function parseFlags(argv, spec) {
  const values = {}
  const booleans = new Set()
  const positionals = []
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (!argument.startsWith('--')) {
      positionals.push(argument)
      continue
    }
    const equals = argument.indexOf('=')
    const name = equals === -1 ? argument.slice(2) : argument.slice(2, equals)
    const inline = equals === -1 ? undefined : argument.slice(equals + 1)
    if (spec.value.includes(name)) {
      const value = inline ?? argv[index + 1]
      if (inline === undefined) index += 1
      if (value === undefined || value === '') throw new UsageError(`run-counter: --${name} требует значение`)
      // A flag must not swallow the next flag: `--note --force` is a mistake the
      // caller has to see, not a run recorded without the flag it asked for.
      if (inline === undefined && value.startsWith('--')) {
        throw new UsageError(`run-counter: --${name} требует значение, а получил флаг "${value}"`)
      }
      values[name] = value
      continue
    }
    if (spec.boolean.includes(name)) {
      if (inline !== undefined) throw new UsageError(`run-counter: --${name} не принимает значение`)
      booleans.add(name)
      continue
    }
    throw new UsageError(`run-counter: неизвестный флаг "--${name}"\n${USAGE}`)
  }
  return { values, booleans, positionals }
}

/** `record <card-id> [--note …] [--force --reason …]`. */
function commandRecord(argv) {
  const parsed = parseFlags(argv, { value: ['note', 'reason'], boolean: ['force'] })
  if (parsed.positionals.length !== 1) {
    throw new UsageError(`run-counter: record принимает ровно один идентификатор карточки\n${USAGE}`)
  }
  const result = recordRun({
    cardId: parsed.positionals[0],
    note: parsed.values.note ?? null,
    force: parsed.booleans.has('force'),
    reason: parsed.values.reason ?? null,
  })
  const run = result.run
  const context = [
    `карточка ${run.cardId}`,
    `${run.day} (${DAY_TIME_ZONE})`,
    run.stage === null ? 'этап не объявлен' : `этап «${run.stage}»`,
    `записано в ${ledgerPath}`,
  ]
  console.log(formatCarrier(result.view))
  console.log(context.join(' · '))
  if (run.forced) {
    const over = result.overridden.length === 0
      ? 'стоп-условия не срабатывали, исключение записано заранее'
      : `поверх стоп-условия ${result.overridden.map(condition => `(${String(condition.id)})`).join(', ')}`
    console.log(`ФОРСИРОВАНО: ${over} — причина: «${String(run.reason)}»`)
  }
  console.log(renderStopConditions(result.view))
  return EXIT_OK
}

/** `status`. */
function commandStatus(argv) {
  const parsed = parseFlags(argv, { value: [], boolean: [] })
  if (parsed.positionals.length !== 0) throw new UsageError(`run-counter: status не принимает аргументов\n${USAGE}`)
  const ledger = readLedger()
  console.log(renderStatus(ledger, ledgerView(ledger), ledgerPath))
  return EXIT_OK
}

/** `stage --name … [--ceiling N]`. */
function commandStage(argv) {
  const parsed = parseFlags(argv, { value: ['name', 'ceiling'], boolean: [] })
  if (parsed.positionals.length !== 0) throw new UsageError(`run-counter: stage не принимает позиционных аргументов\n${USAGE}`)
  const ceiling = parsed.values.ceiling === undefined ? null : Number(parsed.values.ceiling)
  const result = declareStage({ name: parsed.values.name ?? '', ceiling })
  console.log(`этап объявлен: «${String(result.ledger.stage.name)}»${ceiling === null ? ' (потолок не объявлен)' : `, потолок ${String(ceiling)}`}`)
  console.log(formatCarrier(result.view))
  console.log(renderStopConditions(result.view))
  return EXIT_OK
}

/**
 * Check the rule on a temporary directory: no test framework, no real ledger.
 *
 * Two halves. The counting rule (days, the stage ceiling, force, the atomic
 * write, untouched neighbours, the error-to-exit-code policy) runs in-process
 * with a pinned clock, because a week of campaign days cannot be waited for —
 * and because twelve runs in one day have to be recorded on the spot to prove
 * that no daily ceiling came back. The **exit codes** — the part a caller
 * scripts against — are proved by running this file, copied into the temporary
 * tree together with `lib/process.mjs`, as a real child process: a refusal has
 * to end that process non-zero on its own.
 *
 * A child this environment refuses to start is a **skip**, printed with its
 * reason and counted in the summary — never a green check, because the exit code
 * would then be unproven. The policy that turns an error into a code is checked
 * in-process either way ({@link exitCodeFor}), so a skipping sandbox leaves only
 * Node's plumbing unproven, never the rule.
 * @returns {@link EXIT_OK} when every check passed, {@link EXIT_SELF_CHECK_FAILED} otherwise.
 */
export function selfCheck() {
  const passed = []
  const failed = []
  const skipped = []
  /** A check this environment cannot run; reported as a skip, never as a pass. */
  class SkippedCheck extends Error {
    /** @param reason - the one-line reason shown in the summary. @param detail - the full sentence. */
    constructor(reason, detail) {
      super(detail)
      this.reason = reason
    }
  }
  const skip = (reason, detail = reason) => {
    throw new SkippedCheck(reason, detail)
  }
  const check = (label, body) => {
    try {
      body()
      passed.push(label)
      console.log(`ok   ${label}`)
    } catch (error) {
      if (error instanceof SkippedCheck) {
        skipped.push({ label, reason: error.reason })
        console.log(`SKIP ${label}`)
        console.log(`     ${error.message}`)
        return
      }
      failed.push(label)
      console.log(`FAIL ${label}`)
      console.log(`     ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const assert = (condition, message) => {
    if (!condition) throw new Error(message)
  }
  const assertThrows = (body, matches, message) => {
    try {
      body()
    } catch (error) {
      assert(matches(error), `${message}: получено ${error?.constructor?.name ?? typeof error} — ${error?.message ?? ''}`)
      return error
    }
    throw new Error(`${message}: отказа не было`)
  }
  /**
   * Run one copy of this script and capture both streams in files.
   *
   * File-backed stdio, not pipes: this file's own `lib/process.mjs` documents
   * that a confined DSH shell refuses a child that opens a pipe (`spawn EPERM`),
   * so a pipe here would make the exit codes unprovable exactly where they
   * matter most.
   * @param workdir - the child's working directory.
   * @param script - the script to run.
   * @param args - its arguments.
   * @param name - log base name.
   * @returns the captured result; the caller must not read `status` after a skip.
   */
  const runCli = (workdir, script, args, name) => {
    const result = runCaptured(process.execPath, [script, ...args], {
      cwd: workdir,
      env: process.env,
      logDir: join(root, 'cli-logs'),
      logName: name,
    })
    if (result.error !== undefined) {
      skip(
        `spawn ${result.error.code ?? 'без кода'}: коды выхода НЕ доказаны`,
        `${name}: дочерний процесс не запустился — ${result.error.code ?? 'без кода'}: ${result.error.message}`
        + '; коды выхода CLI в этой песочнице НЕ доказаны (остальная часть проверки пройдена)',
      )
    }
    return result
  }

  const root = mkdtempSync(join(tmpdir(), 'dsh-mywork-run-counter-'))
  try {
    const loopDir = join(root, '.analysis', 'loop')
    const path = join(loopDir, 'run-ledger.json')
    const decoyState = join(loopDir, 'state.json')
    const decoyMetrics = join(loopDir, 'metrics.json')
    mkdirSync(loopDir, { recursive: true })
    writeFileSync(decoyState, '{"schemaVersion":1,"windowsMeasured":[1]}\n', 'utf8')
    writeFileSync(decoyMetrics, '{"sessions":323}\n', 'utf8')

    const day = new Date('2026-10-03T10:00:00.000Z')
    const nextDay = new Date('2026-10-04T10:00:00.000Z')
    /**
     * Runs recorded in one campaign day here. Twelve is deliberately far past any
     * daily number this campaign ever carried, so a re-introduced ceiling would
     * fail loudly instead of hiding behind the boundary it used to have.
     */
    const proofRuns = 12

    check('сутки считаются в Asia/Yekaterinburg, а не в UTC', () => {
      assert(localDay(new Date('2026-10-03T18:59:59.999Z')) === '2026-10-03', '23:59 по местному должно быть 2026-10-03')
      assert(localDay(new Date('2026-10-03T19:00:00.000Z')) === '2026-10-04', '00:00 по местному должно быть уже 2026-10-04')
      assert(localDay(new Date('2026-10-03T04:00:00.000Z')) === '2026-10-03', '09:00 по местному должно быть 2026-10-03')
    })

    check('status на пустом счётчике читает 0, не создаёт файл и не знает дневного потолка', () => {
      const view = ledgerView(readLedger(path), day)
      assert(view.runsToday === 0 && view.runsInStage === 0, 'пустой счётчик должен читаться как 0')
      assert(!existsSync(path), 'чтение не должно создавать счётчик')
      assert(formatCarrier(view) === 'прогон 0 за сутки, 0 за этап', `строка-носитель: ${formatCarrier(view)}`)
      assert(view.dayExhausted === false, 'сутки не могут быть исчерпаны — потолка нет')
      assert(!('remainingToday' in view), 'дневного остатка больше нет')
    })

    check('двенадцать прогонов за сутки записываются без --force и без отказа', () => {
      for (let index = 1; index <= proofRuns; index += 1) {
        const result = recordRun({ cardId: `C-${String(index)}`, now: day, path })
        assert(result.overridden.length === 0, `прогон ${String(index)} не должен перекрывать ни одного стоп-условия`)
        assert(result.run.forced === false && result.run.reason === null, 'бесфорсированный прогон не несёт причины')
        assert(result.run.dayIndex === index, `нумерация суток: ${String(result.run.dayIndex)} вместо ${String(index)}`)
      }
      const ledger = readLedger(path)
      assert(ledger.runs.length === proofRuns, `в счётчике ${String(ledger.runs.length)} записей вместо ${String(proofRuns)}`)
      assert(ledger.runs.every(run => run.forced === false), 'ни один из двенадцати прогонов не должен быть форсирован')
      const view = ledgerView(ledger, day)
      assert(view.runsToday === proofRuns && view.runsInStage === proofRuns, 'оба счётчика должны показать 12')
      assert(view.dayExhausted === false, 'дневной потолок не задан — исчерпания суток быть не может')
      assert(formatCarrier(view) === 'прогон 12 за сутки, 12 за этап', `строка-носитель: ${formatCarrier(view)}`)
      assert(!formatCarrier(view).includes('/'), 'в строке-носителе не должно остаться знаменателя')
    })

    check('молчаливый --force отказывает, --reason без --force тоже', () => {
      assertThrows(
        () => recordRun({ cardId: 'C-13', force: true, now: day, path }),
        error => error instanceof UsageError && error.message.includes('--reason'),
        '--force без причины должен быть ошибкой вызова',
      )
      assertThrows(
        () => recordRun({ cardId: 'C-13', reason: 'просто так', now: day, path }),
        error => error instanceof UsageError,
        '--reason без --force должен быть ошибкой вызова',
      )
      assert(readLedger(path).runs.length === proofRuns, 'ошибки вызова не должны писать в счётчик')
      assert(ledgerView(readLedger(path), day).dayExhausted === false, 'сутки не могут быть исчерпаны')
    })

    check('новые сутки начинают счёт заново, а этап не сбрасывают', () => {
      const result = recordRun({ cardId: 'C-13', now: nextDay, path })
      assert(result.view.runsToday === 1, `в новых сутках ${String(result.view.runsToday)} прогонов вместо 1`)
      assert(result.view.runsInStage === proofRuns + 1, `за этап ${String(result.view.runsInStage)} прогонов вместо ${String(proofRuns + 1)}`)
      assert(result.view.dayExhausted === false, 'сутки не могут быть исчерпаны')
      assert(result.run.dayIndex === 1, 'нумерация внутри суток начинается заново')
      assert(formatCarrier(result.view) === 'прогон 1 за сутки, 13 за этап', `строка-носитель: ${formatCarrier(result.view)}`)
    })

    check('форсирование без сработавшего потолка записывается с причиной и без перекрытий', () => {
      const result = recordRun({ cardId: 'C-15', force: true, reason: 'решение владельца: исключение впрок', now: nextDay, path })
      assert(result.overridden.length === 0, 'перекрывать было нечего — ни один потолок не сработал')
      assert(result.run.forced === true && result.run.reason === 'решение владельца: исключение впрок', 'причина должна попасть в запись')
      assert(result.view.dayExhausted === false, 'сутки остаются без потолка и после форсирования')
      assert(result.view.forcedToday.length === 1, 'форсированный прогон сегодня должен быть один')
    })

    check('потолок этапа отказывает, --force --reason его перекрывает и не поднимает', () => {
      const declared = declareStage({ name: 'этап-2', ceiling: 2, now: nextDay, path })
      assert(declared.view.runsInStage === 0, 'новый этап должен считать с нуля')
      assert(declared.view.stageCeiling === 2, 'потолок этапа должен быть объявлен')
      assert(declared.view.dayExhausted === false, 'объявление этапа не исчерпывает сутки')
      const states = stopConditionStates(declared.view)
      assert(states.every(state => state.fired !== true), 'пока потолок не исчерпан, ни одно условие не сработало')
      assert(states.find(state => state.id === 5).fired === false, 'наблюдаемое условие 5 сообщает false, а не «проверяет человек»')
      const fourth = states.find(state => state.id === 4)
      assert(fourth.kind === 'manual' && fourth.fired === null, 'условие 4 — ручное: дневного потолка нет')
      assert(fourth.detail === 'дневной потолок не задан — проверяет человек', `условие 4: ${fourth.detail}`)
      recordRun({ cardId: 'C-16', now: nextDay, path })
      recordRun({ cardId: 'C-17', now: nextDay, path })
      const refusal = assertThrows(
        () => recordRun({ cardId: 'C-18', now: nextDay, path }),
        error => error instanceof StopConditionRefusal && error.fired.some(condition => condition.id === 5),
        'третий прогон этапа должен упираться в потолок этапа',
      )
      assert(refusal.fired.length === 1 && refusal.fired[0].id === 5, 'должен сработать ровно один потолок — этапа')
      assert(readLedger(path).runs.length === proofRuns + 4, 'отказ не должен оставлять записи')
      const forced = recordRun({ cardId: 'C-18', force: true, reason: 'решение владельца', now: nextDay, path })
      assert(forced.overridden.length === 1 && forced.overridden[0].id === 5, 'форсирование должно назвать потолок этапа, и только его')
      assert(forced.run.forced === true && forced.run.reason === 'решение владельца', 'причина должна попасть в запись')
      assert(readLedger(path).runs.at(-1)?.reason === 'решение владельца', 'причина должна попасть в файл счётчика')
      const after = ledgerView(readLedger(path), nextDay)
      assert(after.runsInStage === 3 && after.stageExhausted === true, 'форсированный прогон не поднимает потолок этапа')
      assert(after.dayExhausted === false, 'и после форсирования сутки остаются без потолка')
      assert(after.forcedToday.length === 2, 'форсированных прогонов сегодня должно быть два')
      assert(!('remainingToday' in after), 'дневного остатка больше нет')
      const afterStates = stopConditionStates(after)
      assert(afterStates.find(state => state.id === 5).fired === true, 'исчерпанный потолок этапа должен быть отмечен')
      assert(afterStates.find(state => state.id === 4).fired === null, 'условие 4 остаётся за человеком и после форсирования')
    })

    check('соседние файлы цикла не тронуты', () => {
      assert(readFileSync(decoyState, 'utf8') === '{"schemaVersion":1,"windowsMeasured":[1]}\n', 'state.json изменён')
      assert(readFileSync(decoyMetrics, 'utf8') === '{"sessions":323}\n', 'metrics.json изменён')
      assert(existsSync(`${path}.tmp`) === false, 'временный файл записи остался на диске')
    })

    check('чужой счётчик не читается и не сбрасывается', () => {
      const foreign = join(loopDir, 'foreign.json')
      writeFileSync(foreign, '{"schemaVersion":1,"timeZone":"UTC","stage":{"name":null,"ceiling":null,"declaredAt":null},"runs":[]}\n', 'utf8')
      assertThrows(
        () => readLedger(foreign),
        error => error instanceof LedgerError && error.message.includes('Asia/Yekaterinburg'),
        'счётчик в чужой зоне должен быть отказом',
      )
      writeFileSync(foreign, '{ это не JSON\n', 'utf8')
      assertThrows(() => readLedger(foreign), error => error instanceof LedgerError, 'битый счётчик должен быть отказом')
    })

    check('коды выхода приколоты литералами: 3 у отказа, 2 у ошибок вызова и счётчика', () => {
      // The literals are the point (the R-58 class of vacuity): a check that
      // compares against the very constant it is meant to pin stays green while
      // the constant moves under it, and `.work/README.md` would keep promising
      // «код 3» to a caller that now gets something else.
      assert(EXIT_OK === 0, `EXIT_OK должен быть литералом 0, а он ${String(EXIT_OK)}`)
      assert(EXIT_SELF_CHECK_FAILED === 1, `EXIT_SELF_CHECK_FAILED должен быть литералом 1, а он ${String(EXIT_SELF_CHECK_FAILED)}`)
      assert(EXIT_USAGE === 2, `EXIT_USAGE должен быть литералом 2, а он ${String(EXIT_USAGE)}`)
      assert(EXIT_STOP_CONDITION === 3, `EXIT_STOP_CONDITION должен быть литералом 3, а он ${String(EXIT_STOP_CONDITION)}`)
      const refusal = new StopConditionRefusal('прогон не записан', Object.freeze([{ id: 5, detail: '2/2' }]))
      assert(exitCodeFor(refusal) === 3, `отказ должен давать литерал 3, а дал ${String(exitCodeFor(refusal))}`)
      assert(exitCodeFor(new UsageError('вызов')) === 2, `ошибка вызова должна давать литерал 2, а дала ${String(exitCodeFor(new UsageError('вызов')))}`)
      assert(exitCodeFor(new LedgerError('счётчик')) === 2, `ошибка счётчика должна давать литерал 2, а дала ${String(exitCodeFor(new LedgerError('счётчик')))}`)
      assert(exitCodeFor(new TypeError('баг')) === null, 'незнакомая ошибка не маскируется под ошибку вызова — её перебрасывают')
      assert(exitCodeFor(undefined) === null, 'не-ошибка тоже перебрасывается, а не превращается в код')
    })

    check('CLI: потолок этапа, молчаливый --force и форсирование дают exit 3 / 2 / 0', () => {
      // The copy carries its own `lib/process.mjs`, because the module imports it;
      // it therefore computes its own repository root and its own ledger, so the
      // real `.analysis/loop/run-ledger.json` is never touched by this check.
      const cliRoot = join(root, 'cli-root')
      mkdirSync(join(cliRoot, 'scripts', 'lib'), { recursive: true })
      const copy = join(cliRoot, 'scripts', 'run-counter.mjs')
      writeFileSync(copy, readFileSync(fileURLToPath(import.meta.url), 'utf8'), 'utf8')
      writeFileSync(
        join(cliRoot, 'scripts', 'lib', 'process.mjs'),
        readFileSync(join(repoRoot, 'scripts', 'lib', 'process.mjs'), 'utf8'),
        'utf8',
      )
      const copyPath = join(cliRoot, '.analysis', 'loop', 'run-ledger.json')
      const today = new Date()
      declareStage({ name: 'cli-этап', ceiling: 2, now: today, path: copyPath })
      recordRun({ cardId: 'CLI-1', now: today, path: copyPath })
      recordRun({ cardId: 'CLI-2', now: today, path: copyPath })

      const refused = runCli(cliRoot, copy, ['record', 'CLI-3'], 'refused')
      assert(refused.status === 3, `отказ должен давать exit 3 (литерал, не константа), получено ${String(refused.status)}`)
      assert(`${refused.stdout}${refused.stderr}`.includes('5)'), 'отказ должен называть сработавшее стоп-условие (5) — потолок этапа')

      const silent = runCli(cliRoot, copy, ['record', 'CLI-3', '--force'], 'silent-force')
      assert(silent.status === 2, `молчаливый --force должен давать exit 2 (литерал), получено ${String(silent.status)}`)

      const typo = runCli(cliRoot, copy, ['record', 'CLI-3', '--force', '--reasn', 'опечатка'], 'typo')
      assert(typo.status === 2, `опечатка во флаге должна давать exit 2 (литерал), получено ${String(typo.status)}`)

      const forced = runCli(cliRoot, copy, ['record', 'CLI-3', '--force', '--reason', 'решение владельца'], 'forced')
      assert(forced.status === 0, `форсированный прогон должен давать exit 0 (литерал), получено ${String(forced.status)}`)
      assert(forced.stdout.includes('прогон 3 за сутки, 3 за этап'), `строка-носитель: ${forced.stdout.split('\n')[0]}`)
      assert(readLedger(copyPath).runs.at(-1)?.reason === 'решение владельца', 'причина должна попасть в счётчик CLI-прогона')

      const status = runCli(cliRoot, copy, ['status'], 'status')
      assert(status.status === 0, `status должен давать exit 0 (литерал), получено ${String(status.status)}`)
      assert(status.stdout.includes('прогон 3 за сутки'), 'status должен печатать ту же строку-носитель')
      assert(status.stdout.includes('дневной потолок не задан'), 'status должен печатать, что дневного потолка нет')
      assert(status.stdout.includes('форсировано сегодня: 1'), 'status должен показывать форсированные прогоны')
    })

    check('CLI: --self-check не принимает других аргументов', () => {
      const result = runCli(repoRoot, fileURLToPath(import.meta.url), ['--self-check', 'status'], 'self-check-extra')
      assert(result.status === 2, `лишний аргумент должен давать exit 2 (литерал), получено ${String(result.status)}`)
      assert(result.stderr.includes('лишние'), 'сообщение должно называть лишний аргумент')
    })
  } finally {
    const scratchRoot = resolve(tmpdir())
    if (resolve(root).startsWith(scratchRoot)) {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }

  const total = passed.length + failed.length + skipped.length
  const skipReasons = [...new Set(skipped.map(entry => entry.reason))]
  if (failed.length > 0) {
    console.error(`run-counter --self-check: провалено ${String(failed.length)} из ${String(total)}: ${failed.join('; ')}`)
    if (skipped.length > 0) {
      console.error(`run-counter --self-check: пропущено ${String(skipped.length)}: ${skipReasons.join('; ')}`)
    }
    return EXIT_SELF_CHECK_FAILED
  }
  const note = skipped.length === 0
    ? '0 пропусков'
    : `${String(skipped.length)} ${plural(skipped.length, 'пропуск', 'пропуска', 'пропусков')} (${skipReasons.join('; ')})`
  console.log(`run-counter --self-check: ${String(total)} проверок, 0 провалов, ${note}`)
  return EXIT_OK
}

/** Run one command line and return its exit code. */
function main(argv) {
  if (argv.includes('--self-check') || argv[0] === 'self-check') {
    const extra = argv.filter(argument => argument !== '--self-check' && argument !== 'self-check')
    if (extra.length > 0) {
      throw new UsageError(`run-counter: --self-check не принимает других аргументов (лишние: ${extra.join(' ')})\n${USAGE}`)
    }
    return selfCheck()
  }
  const [command = '', ...rest] = argv
  if (command === 'record') return commandRecord(rest)
  if (command === 'status') return commandStatus(rest)
  if (command === 'stage') return commandStage(rest)
  if (command === '') throw new UsageError(`run-counter: нужна подкоманда\n${USAGE}`)
  throw new UsageError(`run-counter: неизвестная подкоманда "${command}"\n${USAGE}`)
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    const code = exitCodeFor(error)
    if (code === null) throw error
    console.error(error.message)
    process.exitCode = code
  }
}
