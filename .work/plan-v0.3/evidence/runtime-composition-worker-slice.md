# Слайс «Воркер в продакшене» — отчёт исполнения (шаг 6 кампании Runtime Composition)

**Прогон:** 2 за сутки, 5 за этап (`node scripts/run-counter.mjs record step-6-worker`; дневного потолка нет, этап не объявлен).
**База:** `main` `acb9f1d` — checkpoint слайсов шагов 1–5 (89 путей), дерево перед слайсом чистое.
**Роль сессии:** Lead шага (дизайн-проход → FREEZE → Agent Team по слотам → фальсификация → независимое ревью → отчёт владельцу).
**Решения владельца:** 0.1 — фиксация слайсов 1–5 одним коммитом (`acb9f1d`); 0.2 — композиция на фейках, живой `AttemptRunPort` за тумблером, выключенным по умолчанию; 0.3 — `E-52`/`E-24` **не входят**; 0.4 — `R-59` чинится здесь.
**Статус:** `READY_FOR_REVIEW`. Приёмка принадлежит владельцу.

**Артефакты:** дизайн и фальсификация — `evidence/runtime-composition-worker.md`; замороженный контракт — `.tmp/runtime-composition/FREEZE-worker.md` (v2: §7 — дельта после фальсификации и ревью); независимое ревью — `evidence/runtime-composition-worker-review.md` (R1 `FAIL` → R2→R3 `FIXES PARTIALLY VERIFIED` → R3→R4 **`FIXES VERIFIED`**); сверка этапа 4 — `evidence/step4-acceptance.md`.

---

## 1. Что сделано

| Слот | Файлы | Содержание |
|---|---|---|
| W-RUN | `packages/controller/src/attempt-run.ts` (новый), `tests/attempt-run-port.test.mjs` (14 тестов) | `createAttemptRunPort({runtime, clock?})`: `run` → `runtime.start({runId, workspacePath, prompt, scope})` и ожидание конца хода по `status(handle).running === false` либо по сигналу; `resume`/`status`; `runId` не минтится никогда; отказы → `failed`/`cancelled` с причиной |
| W-CTX | `packages/controller/src/attempt-context.ts` (новый), `tests/attempt-context-port.test.mjs` (12 тестов) | `createAttemptContextPort(options)`: снапшот **только** через `materializeContextSnapshot` (закрытая форма из 19 полей), ревизия — `createContextSnapshotRevisionRegistry()`; маршрут называет развёртывание (нет маршрута → типизированный `fail` и ни одного чтения); `task`-ревизия из `meta.expectedRevision`; недостающие семейства перечисляются в `details.missing`, номера не выдумываются |
| W-GATE | `packages/gate-runner/src/artifact-sink.ts` (новый), `packages/gate-runner/src/index.ts`, `tests/gates-worker-composition.test.mjs` (5 тестов) | `createArtifactGateSink` над структурным put-портом (без зависимости от `evidence`); через конвейер воркера доказаны `gate-result` как артефакт, `GATE_UNCONFIGURED`, `GATE_HEAD_MOVED`, и что вердикт о другом head проходом не считается |
| W-E2E | `tests/lib/attempt-fakes.mjs` (новый), `tests/worker-production.test.mjs` (новый, 7 тестов) | приёмочный тест на **настоящем** `createMyWorkApplication`: порядок `claim → prepare → materialize → run → settle`, `runId === attemptRunId(attemptId)`, ровно один `runtime.run` на два `admit`, passive/закрытый гейт → ноль вызовов портов и ноль строк, binding `idle`/`instance-lifecycle`; дельта-F8: падающий прогон, `completed` без сессии, отказ контекст-порта |
| W-DOC | `.work/plan-v0.3/evidence/step4-acceptance.md` (новый) | сверка отчётов этапа 4 на `acb9f1d`: 20 закреплённых хешей (13 совпало, 7 сдвинуто и объяснено), долг D19/R-10/R-12 с владельцами |
| Lead | `attempt-launch.ts` (новый), `app.ts`, `index.ts`, `scheduler-events.ts`, `scripts/smoke.mjs`, `tests/{attempt-launch,start-race}.test.mjs`, пины миграций | проводка «решение → попытка», инвентарь продюсеров, `R-59`, тумблер, баррели |

### 1.1 Проводка (Lead)

- Опции `attemptRun`/`attemptIsolation`/`attemptContext`/`attemptGates`; запуск собирается **только** при трёх обязательных швах (рантайм + изоляция + контекст). Иначе — ровно поведение шага 4 (решение доходит до claim), а `attempts.missing` перечисляет недостающие швы в порядке чтения.
- Тройка изоляции уходит и в `createClaimSaga`: иначе у попытки нет строки `attempt_worktree` с `baseSha`, и `WorkerAdmission.baseSha` нечем заполнить (валидируется как непустая строка).
- Сток `admit`: журнал → **precheck** (решение, которое развёртывание не может исполнить, не клеймится вовсе) → routing (§9-сага) → `launch` как tracked work (тик не ждёт попытку, шатдаун — ждёт).
- Зарегистрирована миграция `attempt-worktree` (без неё `createClaimSaga` с изоляцией отказывает `schema-missing`, и конвейер не поднимается).
- `LAUNCH_EVENT_BY_OUTCOME`, `frozenRevisionsOf`, `buildAttemptInstructions`; поверхность `attempts` (`composed`/`missing`/`entries`/`stats`).

### 1.2 Инвентарь продюсеров

`agent.idle` и `agent.failed` переведены из `PRODUCER-UNREACHABLE` в вердикт `producer` с якорями на реальный код композиции; остальные семь — без изменений (5 `PRODUCER-UNREACHABLE` + 2 `NO-PRODUCER`). **Доставка событий (`kick`) по-прежнему не выполняется**: шаг делает достижимыми *переходы* (сеттлмент попытки и запись binding'а), тики даёт таймер — это сказано в модуле и здесь.

## 2. Критерии приёмки (§2 задания) — по одному

1. **Попытка исполняется в продакшн-композиции на фейках.** `tests/worker-production.test.mjs`: `order=["claim","git.resolveHead","worktrees.prepare","worktrees.prepare","worktrees.resolve","context.materialize","runtime.run","settle"]`; `runId=mywork-attempt-attempt-scheduler-claim:T-1:r1:Neo-1`; `preset=worker-composition-e2e` (пресет блюпринта, не дефолт); второй `admit` того же решения → `reused/ATTEMPT_TERMINAL`, `runtime.run` ровно 1, строки БД не двигаются. `claim` и `settle` измеряются — состояние строки попытки снимается **внутри** вызовов портов (`leased` в обоих `prepare` и в `run`, терминальное `completed` после ответа run).
2. **Только при праве.** `passive`: `ports=0 rows=0 launched=0`. Закрытый гейт (durable ADR020-hold): `routing=deferred/admission-held ports=0 rows=0`. `precheck` при закрытом гейте не читает ничего и возвращает `ok`, деферрал остаётся за маршрутизацией (тест в `tests/attempt-launch.test.mjs`).
3. **Продюсеры достижимы.** См. §1.2; пин `tests/scheduler-events.test.mjs` обновлён осознанно и **усилен**: литерал проверяется по коду (`lineHasLiteralInCode`, комментарии вырезаны), якорь обязан быть вне `tests/`, `produced`/`unproduced` пинятся в обе стороны (2 против 7).
4. **Гейты на точный head.** W-GATE: `gate-result` пишется артефактом (`kind`, `content_type`, `artifact_id = gateLogArtifactId(sha256)`, длина 64), `GATE_UNCONFIGURED` (нет политики для workspace) и `GATE_HEAD_MOVED` (head сдвинулся) наблюдаемы, вердикты о другом head не проходят (`blocks = head-moved`).
5. **Ни одного модельного вызова.** В прогонах только фейки; живой порт строится только при `attemptRuntime: 'live'` (дефолт `'off'`); `DshAgentRuntime.start`/`prompt` в тестах не вызываются. `C:\Users\Dmitry\.dsh` и леджер доски не адресовались.
6. **Гейты шага** — §3.
7. **Контейнмент назван** — §5.
8. **Фальсификация + независимое ревью** — §4.

## 3. Гейты на замороженном срезе (R4)

| Команда | exit | Наблюдение |
|---|---|---|
| `corepack pnpm -r run typecheck` | **0** | все проекты |
| `corepack pnpm -r run build` | **0** | с `NODE_OPTIONS=--max-old-space-size=8192` |
| `node scripts/smoke.mjs` | **0** | «all steps passed», пины миграций `+6` |
| `node --test --test-isolation=none "tests/boundaries.test.mjs"` | **0** | 31/31 |
| точечный набор (worker-flow, admission-*, попытки, гейты, инвентарь, пины миграций) | **0** | **138/138** |
| `node --test --test-isolation=none "tests/**/*.test.mjs"` | **0** | **1322 / 1322, fail 0, skipped 0** (до слайса 1268/1268) |
| `git status --porcelain` до/после гейта | — | **IDENTICAL** (23 пути среза; отпечаток совпал) |

**Первый прогон гейта (R1) дал 2 падения** — `tests/app-store.test.mjs` и `tests/instance-migration.test.mjs`, оба из-за новой миграции `attempt-worktree`. Это осознанные сдвиги пинов: шесть аллоцированных ключей вместо пяти, `slice(-6)`, deployed-набор без двух миграций, схема-версия = последняя миграция `full`, плюс проверка, что `attempt_worktree` создана тем же апгрейдом. Адопция F-63b (журнал не пересобран, ключ читается из журнала, версии — из аллокатора) проверена независимо ревьюером. `scripts/smoke.mjs` сдвинут `+5` → `+6` в том же слайсе.

**Окружающая опасность (названа):** сборка `packages/execution` падает по OOM на дефолтной куче (EXIT=134), а `clean: true` при этом сносит `lib/`; все сборки шага шли с `NODE_OPTIONS=--max-old-space-size=8192` (находка слота W-GATE, подтверждена Lead'ом). Наблюдение окружения: прогон тестов, попавший в момент чужой пересборки, падает на `missing build output` (`tests/lib/fixtures.mjs:35`) — это не дефект слайса, но гейт нельзя запускать параллельно со сборкой.

## 4. Фальсификация дизайна и независимое ревью

**Фальсификация (до исполнения, отдельный исполнитель) — вердикт `ОПРОВЕРГНУТ`, 5 контр-доказательств:** строка попытки не несёт `worktree`/`revisions`; `defineOperationMeta` живёт в `core`; мета без `controllerEpoch` бросает `runAttempt`; пин продюсеров проходил бы на doc-комментарии; отказ запуска оставлял бы попытку до рипера с эскалацией §50 на работу, которая не начиналась. Все пять закрыты дельтой (`FREEZE-worker.md` §7.1) **до** первой строки кода слотов.

**Независимое ревью (отдельный исполнитель, три прохода):**
- R1 → **`FAIL`**: F3 BLOCKER (тумблер объявлен, но не реализован), F1 MAJOR (неатомарный дедуп: две конкурентные `launch` → два `runAttempt`), F2 MAJOR (тест R-59 не краснел на мутантах), F4–F11 MINOR/NIT.
- R2→R3 → **`FIXES PARTIALLY VERIFIED`**: F1/F3/F4/F6/F7/F8/F9/F10 подтверждены, F5 `PARTIAL` (названное решение), новый **F12 MAJOR** — после гонки «успешный `start()` + конкурентный `stop()`» флаг `started` расходился с композицией, и следующий `start()` отвечал успехом, ничего не поднимая.
- R3→R4 → **`FIXES VERIFIED`**: F12/F13/F14 подтверждены независимо (проба ревьюера воспроизвела сценарий заново: R3 `secondStart=resolved state={"store":"closed"}` → R4 `{"store":"open","admitting":true}`), F15 принят, новых дефектов в свежих правках не найдено. Сплошной скан всех 24 прозаических якорей инвентаря — устаревших нет.

**Мутационные проверки (Lead, на живом дереве, все откачены, резидуум проверен):** `prefix-full` (полный откат правки R-59) → `tests/start-race.test.mjs` падает `no store survives the race`; `prefix-stop` (stop без ожидания) → падает `the stop waited for the start, so nothing is composed`; мутация, при которой пин продюсеров удовлетворился бы doc-комментарием, закрыта самим пином (`lineHasLiteralInCode`). Мутант `catch-prefix` зелёный и **ненаблюдаем по построению** (конкурентный `start()` ждёт цепочку) — названо, а не спрятано.

Реестр: **закрыт `R-59`**; записаны **R-68** (гейт-порт не смонтирован в продакшне — нет источника политик), **R-69** (межпроцессный `resume` не обслуживается: `AttemptRunResumeRequest` без worktree), **R-70** (снапшоту нужен `workflow`, источника нет), **R-71** (`running` уровня ростера даёт окно ложного `completed`).

## 5. Что шаг НЕ доказывает (контейнмент)

1. **Живая попытка не запускалась**: только фейки. Живой `AttemptRunPort` собран и включается тумблером `attemptRuntime: 'live'`, но изоляция и контекст — швы развёртывания; тумблер сам по себе проводку не включает (`attempts.missing` называет `['isolation','context']`). Проводка строки целиком с `'live'` не покрыта тестом (закрыт только сам порт).
2. **Гейт-порт не смонтирован в продакшне** — R-68.
3. **События §16.2 не доставляются**: переходы достижимы, `.kick(...)` не вызывается, тики таймерные.
4. **Заморозка ревизий из плана не сделана**: `frozen` собирается на запуске из объявлений роли/блюпринта (это дельта к первому фризу), `workflow`/`config` источника не имеют — R-70.
5. **Межпроцессный `resume`** — R-69; **ложный `completed` по roster-level `running`** — R-71.
6. **Отмена сообщается, но не исполняется**: `runtime.stop` порт не вызывает.
7. Не проверены: живой `DshAgentRuntime`, `mode: 'resident'`, живой `agentLiveness`, перф интервала опроса (1 с), ветка «`completed` + sessionId, но bind не записался» (binding-стор в композиции не подменить фейком), `cancelled`-исход отдельным случаем.
8. **Коммитов и push нет**; живой профиль, леджер доски и группы G–K не трогались; `E-48` не запускался; `packages/contracts/**` не изменён.

## 6. Дрейф, честность и остатки

- Инвентарь продюсеров называет **код** композиции: в развёртывании без смонтированных швов переходов не происходит — сказано в модуле, в реестре и здесь.
- Срез не закоммичен: **23 пути** на момент гейта (9 изменённых, 14 новых), плюс два доковых артефакта, дописанных **после** гейта (этот отчёт и строка в `plan-v0.3/README.md`) — код после гейта не менялся. По решению владельца коммит не делался.
- Отпечаток гейта R4 совпал до/после; прогон R2 показывал drift, объяснённый дописыванием отчёта ревьюера во время прогона (кода не касался).
- Наблюдение окружения: в `%TEMP%` остаются каталоги `dsh-mywork-review-*` — их создают **pre-existing** тесты `tests/review-*.test.mjs` (не этот слайс); уборка за ними не выполнялась, чтобы не трогать чужие временные каталоги.
