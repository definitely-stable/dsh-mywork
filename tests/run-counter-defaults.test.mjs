/**
 * The campaign budget defaults to **no daily ceiling** (owner directive
 * 2026-10-03; option A of the design decision in
 * `.work/plan-v0.3/evidence/runtime-composition-admission.md` §9).
 *
 * What is pinned here, driven in-process against a temporary ledger with a pinned
 * clock — never the live `.analysis/loop/run-ledger.json`:
 *
 * - **Twelve runs in one day are recorded without `--force` and without a
 *   refusal.** Twelve is deliberately past the daily number this campaign once
 *   carried, so a ceiling quietly restored would fail here instead of hiding
 *   behind the boundary it used to have.
 * - **The carrier line carries no denominator**: exactly
 *   `прогон N за сутки, M за этап`, and the status report shows no daily
 *   remainder.
 * - **A declared stage ceiling still refuses**, and `--force --reason` overrides
 *   it with the reason stored beside the run — the positive control that removing
 *   the daily ceiling did not remove ceilings.
 * - **`dayExhausted` is always `false`**, however many runs a day holds, and
 *   stop condition 4 is a human check with no daily number behind it.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** The module under test is a script, not a build artifact: import the source itself. */
const counter = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'run-counter.mjs')).href)

/** The campaign day every case is pinned to — 15:00 in `Asia/Yekaterinburg`. */
const DAY = new Date('2026-10-03T10:00:00.000Z')

/** The campaign day after {@link DAY}. */
const NEXT_DAY = new Date('2026-10-04T10:00:00.000Z')

/** Directories this suite created, removed at the end. */
const scratchDirs = []

/** A ledger path of this suite's own, outside the repository and outside `.analysis/`. */
function scratchLedger() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-run-counter-defaults-'))
  scratchDirs.push(dir)
  return join(dir, 'run-ledger.json')
}

after(() => {
  const scratchRoot = resolve(tmpdir())
  for (const dir of scratchDirs) {
    if (resolve(dir).startsWith(scratchRoot)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
})

test('двенадцать прогонов за одни сутки записываются без --force и без отказа', () => {
  const path = scratchLedger()
  for (let index = 1; index <= 12; index += 1) {
    const result = counter.recordRun({ cardId: `MW-${String(index).padStart(3, '0')}`, now: DAY, path })
    assert.equal(result.run.forced, false, 'бесфорсированный прогон не должен быть форсирован')
    assert.equal(result.run.reason, null, 'бесфорсированный прогон не несёт причины')
    assert.equal(result.overridden.length, 0, `прогон ${String(index)} не должен перекрывать стоп-условие`)
    assert.equal(result.run.dayIndex, index, 'нумерация внутри суток идёт подряд')
  }
  const ledger = counter.readLedger(path)
  assert.equal(ledger.runs.length, 12, 'в счётчике должно быть двенадцать записей')
  assert.ok(ledger.runs.every(run => run.forced === false), 'ни один прогон не должен быть форсирован')
  const view = counter.ledgerView(ledger, DAY)
  assert.equal(view.day, '2026-10-03', 'сутки считаются в Asia/Yekaterinburg')
  assert.equal(view.runsToday, 12, 'сутки должны показать двенадцать прогонов')
  assert.equal(view.runsInStage, 12, 'этап не объявлен, поэтому его счётчик равен общему')
  assert.equal(view.dayExhausted, false, 'дневного исчерпания не существует')
})

test('строка-носитель — «прогон N за сутки, M за этап», без знаменателя', () => {
  const path = scratchLedger()
  assert.equal(
    counter.formatCarrier(counter.ledgerView(counter.readLedger(path), DAY)),
    'прогон 0 за сутки, 0 за этап',
    'пустой счётчик должен читаться как 0',
  )
  for (let index = 1; index <= 12; index += 1) {
    counter.recordRun({ cardId: `MW-${String(index)}`, now: DAY, path })
  }
  const ledger = counter.readLedger(path)
  const view = counter.ledgerView(ledger, DAY)
  assert.equal(counter.formatCarrier(view), 'прогон 12 за сутки, 12 за этап')
  assert.ok(!counter.formatCarrier(view).includes('/'), 'в строке-носителе не должно быть знаменателя')
  assert.equal(counter.DAILY_RUN_CEILING, undefined, 'дневной константы в модуле быть не должно')
  const status = counter.renderStatus(ledger, view, path)
  assert.ok(status.includes('прогон 12 за сутки, 12 за этап'), 'status должен печатать ту же строку-носитель')
  assert.ok(status.includes('дневной потолок не задан'), 'status должен печатать, что дневного потолка нет')
  assert.ok(!status.includes('остаток'), 'дневного остатка в отчёте быть не должно')
  assert.ok(!status.includes('12/'), 'дневного счётчика со знаменателем в отчёте быть не должно')
})

test('потолок этапа отказывает, а --force --reason перекрывает его и оставляет причину', () => {
  const path = scratchLedger()
  const declared = counter.declareStage({ name: 'этап-2', ceiling: 2, now: DAY, path })
  assert.equal(declared.view.stageCeiling, 2, 'потолок этапа должен быть объявлен')
  assert.equal(declared.view.runsInStage, 0, 'новый этап должен считать с нуля')
  counter.recordRun({ cardId: 'MW-201', now: DAY, path })
  counter.recordRun({ cardId: 'MW-202', now: DAY, path })
  const recorded = counter.readLedger(path).runs.length
  assert.throws(
    () => counter.recordRun({ cardId: 'MW-203', now: DAY, path }),
    error => error instanceof counter.StopConditionRefusal
      && error.fired.length === 1
      && error.fired[0].id === 5,
    'третий прогон этапа должен упираться в потолок этапа — условие 5, и только оно',
  )
  assert.equal(counter.readLedger(path).runs.length, recorded, 'отказ не должен оставлять записи')
  assert.throws(
    () => counter.recordRun({ cardId: 'MW-203', force: true, now: DAY, path }),
    error => error instanceof counter.UsageError,
    'молчаливый --force должен быть ошибкой вызова',
  )
  const forced = counter.recordRun({ cardId: 'MW-203', force: true, reason: 'решение владельца: добрать этап', now: DAY, path })
  assert.equal(forced.run.forced, true, 'форсированный прогон должен быть помечен')
  assert.equal(forced.run.reason, 'решение владельца: добрать этап', 'причина должна вернуться вместе с записью')
  assert.deepEqual(forced.overridden.map(condition => condition.id), [5], 'перекрыт должен быть только потолок этапа')
  const stored = counter.readLedger(path).runs.at(-1)
  assert.equal(stored.forced, true, 'признак форсирования должен попасть в файл счётчика')
  assert.equal(stored.reason, 'решение владельца: добрать этап', 'причина должна попасть в файл счётчика')
  assert.throws(
    () => counter.recordRun({ cardId: 'MW-204', now: DAY, path }),
    error => error instanceof counter.StopConditionRefusal,
    'форсирование не поднимает потолок: следующий прогон снова отказывает',
  )
})

test('dayExhausted всегда false, дневного остатка нет, условие 4 — за человеком', () => {
  const path = scratchLedger()
  const views = []
  for (let index = 1; index <= 12; index += 1) {
    views.push(counter.recordRun({ cardId: `MW-${String(index)}`, now: DAY, path }).view)
  }
  views.push(counter.recordRun({ cardId: 'MW-113', now: DAY, path }).view)
  views.push(counter.recordRun({ cardId: 'MW-114', now: DAY, path }).view)
  views.push(counter.recordRun({ cardId: 'MW-115', now: NEXT_DAY, path }).view)
  for (const view of views) {
    assert.equal(view.dayExhausted, false, 'дневного исчерпания не существует ни при каком числе прогонов')
    assert.equal('remainingToday' in view, false, 'дневного остатка больше нет')
  }
  assert.equal(views.at(-1).runsToday, 1, 'новые сутки считаются заново')
  assert.equal(counter.formatCarrier(views.at(-1)), 'прогон 1 за сутки, 15 за этап')
  const states = counter.stopConditionStates(views.at(-1))
  assert.equal(states.length, 5, 'в чек-листе остаются ровно пять условий §17')
  const fourth = states.find(state => state.id === 4)
  assert.equal(fourth.kind, 'manual', 'условие 4 проверяет человек: дневного потолка нет')
  assert.equal(fourth.fired, null, 'наблюдаемого срабатывания у условия 4 быть не может')
  assert.equal(fourth.detail, 'дневной потолок не задан — проверяет человек')
  assert.ok(states.every(state => state.fired !== true), 'ни одно условие не должно срабатывать без объявленного потолка')
  assert.ok(!counter.renderStopConditions(views.at(-1)).includes('10 прогонов'), 'чек-лист не должен повторять снятый потолок')
})

test('коды выхода приколоты литералами: 0, 1, 2, 3 и никак иначе', () => {
  // The literals are deliberate (R-58): comparing against the exported constants
  // would let a constant move while every check stayed green, and the promised
  // vocabulary — `.work/README.md` and the module's own docblock — would be a lie.
  assert.equal(counter.EXIT_OK, 0, 'успех — литерал 0')
  assert.equal(counter.EXIT_SELF_CHECK_FAILED, 1, 'провал --self-check — литерал 1')
  assert.equal(counter.EXIT_USAGE, 2, 'ошибка вызова или счётчика — литерал 2')
  assert.equal(counter.EXIT_STOP_CONDITION, 3, 'отказ стоп-условия — литерал 3')
  const refusal = new counter.StopConditionRefusal('прогон не записан', Object.freeze([Object.freeze({ id: 5, detail: '2/2' })]))
  assert.equal(counter.exitCodeFor(refusal), 3, 'отказ даёт код 3')
  assert.equal(counter.exitCodeFor(new counter.UsageError('вызов')), 2, 'ошибка вызова даёт код 2')
  assert.equal(counter.exitCodeFor(new counter.LedgerError('счётчик')), 2, 'ошибка счётчика даёт код 2')
  assert.equal(counter.exitCodeFor(new TypeError('баг')), null, 'незнакомая ошибка перебрасывается, а не превращается в код')
})
