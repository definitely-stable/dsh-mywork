# Этап 5 · Срез 1 «Живая доска только для чтения» — отчёт исполнения

- **Дата:** 2026-10-16–17. **Ветка:** `stage5/board-surface` от `main` `6ae2e50`. Push и PR — по команде владельца.
- **Решения владельца (один батч-вопрос):** срез — «живая доска read-only» (вертикаль контракт → проекция → HTTP/SSE → UI, без DnD, команд и миграции легаси); дизайн — выразительный, но на токенах хоста DSH; фиксация — ветка и коммиты.
- **Исполнение:** Lead (контракт, UI-пакет, дизайн, сводка) + субагенты: 4 read-only разведчика (шаги плана, транспорт, клиент/тема, композиция контроллера), 1 исполнитель бэкенда, 1 независимый ревьюер.
- **Статус:** `READY_FOR_REVIEW`. Приёмка — за владельцем. Живой GUI DSH срезом не проверялся (см. §6).

## 1. Что сделано, по шагам `22-STEPS-surface.md`

| Шаг | Что сделано | Где |
|---|---|---|
| B-02 | Layout-константы (`BOARD_ZONE_ROWS`, `BOARD_ZONE_ICONS`, `BOARD_VIEW_MODES`, `BOARD_STRIP_MAX_WIDTH_PX`) убраны из контракта; `BoardView.mode` — строка; порог 1100 px и раскладки живут в UI | `contracts/src/board.ts`, `web/src/client/board/layout.ts` |
| B-03 | `BoardPlacement.subState` заменён носителем `attention?: BoardAttention { reason, originState?, decisionId? }` | `contracts/src/board.ts` |
| B-04/B-05 | 7 полос: `queue, ready, active, review, error, done, closed`; `needs-attention` → `error`, `blocked` → `queue` (ADR-030 §3); единственная расщепляемая зона — `blocked`; полосы покрывают ровно 9 зон минус `ideas` | `web/src/client/board/lanes.ts`, `tests/web-board.test.mjs` |
| B-10 | `panelStateFor` — чистая функция: нет адаптера → `unavailable`, сбой/частичное чтение → `degraded` (никогда `empty`) | `core/src/board.ts`, `tests/board-panel-states.test.mjs` |
| B-11 | `BoardSnapshot`, `BoardSnapshotZone`, `BoardCard`, `BoardEventFrame` (без карточек); ревизия доски и зон двигается только при изменении содержимого; курсор `epoch.revision` | `contracts/src/board.ts`, `core/src/board.ts` (`projectBoardSnapshot`) |
| B-13 | `BoardReadService`: чтение графа целиком через новый необязательный `TaskGraphPort.list()`, порядок внутри зоны — приоритет (выше первым), затем `taskId` | `controller/src/board-read.ts`, `contracts/src/taskgraph.ts` |
| B-15 | SSE: `retry`, `id: <cursor>` + `data: <frame>`, `: ping` каждые 15 с; `?after=` / `Last-Event-ID` подавляют повтор; поток закрывается при выгрузке | `controller/src/web-routes.ts` |
| B-16 | Деградация: сбой чтения → последние хорошие карточки + `snapshotAt`; без `list()` → `partial-read`; дубликат id → `reconciliation-pending`; стабильный `snapshotAt` не крутит ревизию | `controller/src/board-read.ts` |
| B-20 | `GET /api/mywork/v1/board/snapshot` и `GET /api/mywork/v1/events` через `ctx.webServer.register`; забор — платформенный `connection.requestRejection` до любого обращения к доске; без `connection` — `503` (fail closed); лимит 32 потока | `controller/src/web-routes.ts`, `controller/src/index.ts` |
| B-24/B-25 | Клиентский бандл собирается из TS в конверт `window.__ModuleLoader__.load` (как платформенный пресет); `require` только из `PLATFORM_MODULES`; межплагинные импорты отвергаются при сборке | `web/scripts/build-client.mjs` |
| B-26 | `sidebar.panellist` + `main`, `id === key === 'mywork'`, `label` — функция; стили, словари, поток и регистрации снимаются с плагином | `web/src/client/index.ts` |
| B-27 | Только `data-mw-*`; набор якорей закреплён тестом | `tests/ui-attributes.test.mjs` |
| B-28 | View-состояние (`focusLane`, `expandedCardId`) — в слот-store с `persist`; данные — во внешнем store потока, без `useState` | `web/src/client/index.ts`, `feed.ts` |
| B-29 | Мост `--mw-*` над `--dsw-*` на корне панели (алиасы хоста живут на `body`), запасные — системные/именованные цвета; ноль hex/`rgb()`/`hsl()` в бандле; `prefers-reduced-motion`, `prefers-contrast`, `forced-colors`; словари ru/en через сервис локали | `web/src/client/styles.ts`, `locales.ts` |
| B-30 | Колонки ≥ 1100 px, полоса прокрутки < 1100 px, список < 640 px — по ширине панели (container queries) | `styles.ts`, `board/layout.ts` |
| B-31 | Карточка: точное состояние (машинное слово), приоритет (4 полосы), роль, попытки, зависимости, время завершения, триггер внимания; анимация только у работы в движении | `web/src/client/view.ts` |
| B-33 | Баннеры degraded/partial/reconciliation/recovery/paused; состояния `unavailable` / `offline` / `empty` / `loading` различимы | `view.ts`, `tests/web-board.test.mjs` |
| Beads | `list()` = `bd list --json --all -n 0`: голый `bd list` скрывает закрытые и `frozen`-статусы и режет до 50 строк (замер на `bd` 1.3.1); `tombstone` пропускается | `beads-adapter/src/adapter.ts`, `tests/beads-adapter.test.mjs` |

## 2. Дизайн

Субъект — пульт оператора автономной работы агентов; главный вопрос — «где застряло и что движется». Единственный «громкий» элемент — **рельс потока** в шапке: каждая полоса — сегмент шириной по числу задач, поток (`queue → ready → active → review → done`) одним треком, выходы (`error`, `closed`) отдельно; сегмент — кнопка фокуса на полосу; анимированная штриховка — только если в полосе идёт живая работа. Всё остальное тихое: полосы с цветной «крышкой» тона, карточки на слое `layer-1` с тонким бордером, чип точного состояния, приоритет четырьмя столбиками. Тона — семантические токены хоста (`state-idle/business/warn/error/success`, `ready` — `color-mix` success и business), поэтому светлая и тёмная темы работают без единого правила.

Визуальная проверка — стенд `.tmp/board-preview/` (не в git): настоящий `lib/client.js`, настоящие CSS платформы `ui-theme` (`base.css`, `design-platform.css`, `gradient-shadow-text.css`, `focus.css`), React 18.3.1 из чек-аута платформы, данные — реальные карточки MW. Просмотрено: светлая/тёмная тема; 1440 / 1099 / 420 px; ready, degraded, partial, empty, unavailable, offline, loading. Найдено и исправлено на стенде: сжатие строк в режиме списка (`grid-auto-rows: max-content`), обрезка подписей выходов рельса, подписи сегментов в полосном режиме (container query на сегменте), шумная подсказка под шапкой полосы (оставлена только метка «По снимку» для устаревших зон).

## 3. Отклонения от шагов (осознанные)

1. **B-12 не исполнялся** (таблицы `board_*` нет): порядок и ревизии — в памяти проекции. После рестарта контроллера `epoch` новый, клиент один раз перечитывает снимок. Сценарии B-13 (b), (c), (e) и B-14 недостижимы без таблицы — следующий срез.
2. Имя зоны снимка — `BoardSnapshotZone { zone, columnRevision, cards }`, а не перенос `ProjectedZone` из `core`.
3. `includeClosed` (B-10) не вводился: закрытые карточки показываются полосой `closed`.
4. Отдельные `board-events.ts` / `board-degraded.test.mjs` не создавались: поток и деградация покрыты `board-read`, `board-events`, `web-routes`.
5. Забор B-20 — платформенный `connection.requestRejection` (cookie `dsh-auth-*` с HMAC, Host/Origin), а не собственная копия loopback-логики; inject `connection` — расширение списка B-18.
6. `attemptCount` и `attention` в проде не заполняются: `attemptsOf` — точка расширения, дешёвого API счётчика попыток нет; причина `needs-attention` не хранится в графе. UI их рисует (покрыто тестами) — оживут, когда появится носитель.
7. `dependencies()` в Beads по-прежнему читает голый `bd list --json` (скрывает закрытые и режет до 50) — дефект до этого среза, не исправлялся.

## 4. Независимое ревью

Отдельный агент, только чтение, `git diff 6ae2e50`: **`PASS WITH FINDINGS`** — 0 BLOCKER / 2 MAJOR / 7 MINOR / 6 NIT. Забор, утечки, ревизии/курсоры, правила `degraded/unavailable`, API платформы подтверждены. Исправлено:

| ID | Находка | Исправление | Регрессия |
|---|---|---|---|
| M1 | SSE-потоки переживали выгрузку маршрутов/плагина и пинговали в никуда | `createBoardRouteSet().closeAll()` в диспоузере маршрутов; `board.stop()` вызывает `onEnd` подписчиков; лимит 32 потока (`503 busy` после забора) | `web-routes.test.mjs` (3), `board-read.test.mjs` (1) |
| M2 | Клиент не восстанавливался после окончательно закрытого `EventSource` и после неудачного первого чтения | `readyState`; переоткрытие с бэкоффом 2 → 30 с и перечтение; `onopen` без снимка — читает; повтор неудачного чтения | `web-board.test.mjs` (2) |
| m1 | Одна неизвестная строка роняла весь `list()` | `tombstone` пропускается; прочие неизвестные статусы по-прежнему отказ (это расхождение, которое доска должна показать) | — (частично; см. §3.7) |
| m4 | Каждый GET снимка запускал `bd` | окно свежести 1 с (`freshMs`, в проде `BOARD_FRESH_MS`) | `board-read.test.mjs` |
| m5 | Баннер «карточки на {t}» при нуле прочитанного | отдельный текст «ещё ничего не прочитано» | `web-board.test.mjs` |
| m6 | offline показывался как «Подключение» и как `unavailable` | `status.offline` и значение якоря `offline` | `web-board.test.mjs` |
| m7 | «В эфире» после чтения без открытого потока | «live» — только по `open`/сообщению потока | `web-board.test.mjs` |
| NIT | двойное форматирование, `aria-live` на тикающем времени, неизвестный `focusLane`, гонка удаления стиля при перезагрузке плагина, пробел в тесте | исправлено | `web-board.test.mjs` |
| m2, m3 | `dependencies()` и незаполненные факты | записано как отклонения §3.6–3.7 | — |

Найдено Lead'ом сверх ревью: семантика приоритета (`Task.priority` — выше первым, Beads `P0` → `4`) — UI и комментарий контракта приведены к ней; `board` объявлялся после эффекта, который его останавливает.

## 5. Гейты

- База (`main` `6ae2e50`, до среза): `corepack pnpm run check` → exit 0, **1531/1531**, цитаты `PASS`, леджеры `PASS`.
- Срез до правок ревью: `corepack pnpm run check` → exit 0, **1629/1629**, `skipped 0`, цитаты `PASS (scope=full)`, леджеры `PASS`.
- Финальная ревизия: см. §5.1.

### 5.1. Финальная ревизия

- `corepack pnpm run check` → **exit 0**: typecheck и сборка всех пакетов, smoke, **1638/1638**, `skipped 0` (включая реальные `bd`-тесты), `check-plan-citations: PASS (scope=full)`, `ledger-sync: PASS`.
- `node scripts/check-plan-citations.mjs` после правки документов → `PASS (scope=full)`, exit 0.
- `node scripts/verify-profile.mjs` → **`verify:profile: PASS`**: оба тарбола (`controller`, `web`) ставятся `dsh plugin add` в изолированный `DSH_HOME`, все строки активируются, контроллер монтируется и выгружается, пользовательский профиль не изменён (3 отпечатка).
- **Окружение:** под `corepack pnpm run verify:profile` шаг `dsh --profile … --from-default-profile sdk-minimal` падает `ERR_PNPM_BAD_PM_VERSION` (DSH ждёт pnpm 11.7.0, corepack подставляет 12.14.0) — до установки бандлов среза; прямой запуск `node` без переменных corepack проходит. Код среза к шагу создания профиля не причастен.

## 6. Что не проверено

- **Живой GUI DSH.** Маршруты, `connection.requestRejection`, слоты и токены проверены по исходникам платформы и фейками; в запущенном DSH панель не открывалась (живой профиль срезом не трогался). Нужна ручная проверка B-30a/B-39a: установить пакеты в профиль, открыть «Моя работа», убедиться, что снимок приходит, поток держится, чужой `Host` → `403`.
- Node 22 и удалённый CI не запускались.
- B-32 (виртуализация на 1000+ карточек), B-34/B-35 (клавиатура, DnD), B-36/B-37 — следующие срезы.
