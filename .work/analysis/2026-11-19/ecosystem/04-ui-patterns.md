# 04 — UI/board-паттерны: linxin task-board / remote-web-ui vs MyWork board

**Статус:** провизорная версия W3 **объединена с `sub-04-ui-patterns.md` (Lead-субагент, чтение исходников `src/`)**. `[C]` — проверено W3 лично по файлам/коду; `[P]` — вывод субагента/гипотеза, не перепроверено построчно. Данные на 2026-11-19.
**Ключевая поправка к sub-04:** утверждение «артефакта 0.4.12 на диске нет» **неверно** — staged-версия 0.4.12 существует в `C:\DSH-Backups\migration-20261031-rc5\staging-home\profiles\web\node_modules\@linxin666\dsh-client-ui-task-board\package.json` (version=0.4.12, mtime 2026-10-31), просто вне репозитория/профиля; в live-профиле действительно 0.4.4. [C]

## 1. Источники и версии

| Пакет | Live | Staged | Последняя npm | Доказательство |
|---|---|---|---|---|
| `@linxin666/dsh-client-ui-task-board` | 0.4.4 | **0.4.12 (в staging-home)** | 0.4.19 (2026-11-16) | package.json live/staging; npm [C] |
| `@linxin666/dsh-remote-web-ui` | 0.4.4 | 0.4.12 | 0.4.19 | то же [C] |
| `@linxin666/dsh-web-all` | 0.4.4 | 0.4.12 | 0.4.19 | 18 зависимостей с **точными** пинами (0.4.4) [C] |
| MyWork `@dsh-mywork/web` | 0.1.0 (`packages/web/src/client`, ~16 файлов) | — | — | package.json/src [C] |

**Статус активности (проверено лично):** linxin-семейство **установлено, но не входит в активный стек** live-профиля; runtime-состояние не пишется с 2026-10-17 (`C:\Users\Dmitry\.dsh\task-board\ledger-v2.json`), патч-строки `web-ui-task-board`/`web-ui-remote-web-ui` orphan. То есть конкурирующий борд на live **не смонтирован**; сравнение — про паттерны и будущий риск. [C]

## 2. Сводная таблица по осям (сведено; якоря и детали — в `sub-04-ui-patterns.md`)

| Ось | linxin task-board 0.4.4 | MyWork web 0.1.0 | Итог |
|---|---|---|---|
| Колонки/статусы | 5 статусов, closed union `backlog|todo|running|done|failed`; `COLUMNS` с захардкоженными zh-подписями + отдельная `STATUS_KEY` (двойная таблица) | 9 зон контракта → 6 полос; 16 состояний тотально (`MW/board/lanes.ts`); тона-имена | **KEEP-OWN**; из TB брать только ограничение ручных переходов |
| Раскладка | CSS-grid, container queries только 768/720/600 | 3 раскладки по ширине панели, `@container mw-board`, место 360px под инспектор | KEEP-OWN |
| Slots/seats | `sidebar.panellist`+`main`, `slots.inject`, `PANEL_ORDER=20`; `SlotMap`-merge | **те же** имена и форма, `PANEL_ORDER=30`, `store: viewStore` (`MW/index.ts:294-305`) | Контракт совпадает; `store` — [P]-расширение |
| Манифест клиента | `dsh.client.inject` = **8 платформенных пакетов** (`package.json:33-44`), `engines.dsh >=0.2.0-rc.1` (W3 подтвердил) | `dsh.client` = только `platform:web`, **без inject**; `inject=['slots','locale']` (W3 подтвердил) | MyWork консервативнее — правильнее |
| Состояние/live | `BoardController`+`HttpTaskBoardHostTransport` (`/api/dsh-task-board/{state,action,parse,events}`), SSE+revision; LocalStorage как зеркало задач | `feed.ts`: EventSource+snapshot, автомат `live/connecting/reconnecting/offline`, дедуп по курсору, внешние сторы+`useSyncExternalStore`, persisted-view | MyWork база лучше; у TB взять host-диагностику |
| Inspector/focus | `<div role=dialog>` внутри доски, без Escape/focus-trap/возврата фокуса (`TaskDetail.tsx:457`) | нативный `<dialog>`+`showModal()` (W3 подтвердил `view.ts:997`), `@starting-style`, возврат фокуса; guarded session navigation | MyWork эталон; у TB взять «назад в чат» |
| DnD/a11y | HTML5 DnD принимает 2 колонки, без клавиатуры/индикатора/aria-live | drop-вердикты `data-mw-drop`, линия вставки, автоскролл, FLIP на подтверждённый жест, клавиатура `M`/`Alt+↑↓` + `aria-keyshortcuts` (W3 подтвердил), announcer, reduced-motion/contrast/forced-colors | Разрыв огромный; TB — антипример |
| Auth/remote | своей auth нет; локализованные классы 401/403/lock/timeout + retry; `degraded`-маршрут семейства; remote-web-ui: pairing-токены, `/remote`, posture-проба, LAN-bind в профильный патч | платформенный fence (Connection Host/Origin + browser-token), `no-store`, SSE с `after`-курсором | MyWork правильно опирается на платформу; LAN-bind/запись профиля не копировать |
| i18n/темы | zh-first + мутабельный модульный `t` через `setRuntimeTranslate` (дрейф) | закрытый `Dictionary`-интерфейс, en/ru + fallback, per-call `locale.bind`, tokens с фолбэками | MyWork сильнее |
| Подтверждения | `<div role=alertdialog>` без Escape/focus | `<dialog>`+Escape+возврат фокуса, двухшаговое подтверждение `Ctrl+Enter` | MyWork эталон |

## 3. COPY — заимствовать (обновлено sub-04; размер S/M)

1. **Guard от двойного применения бандла**: `claimTaskboardApply()`/`releaseTaskboardApply` в `ctx.effect` (`TB/src/client/apply-guard.ts:21,33` — W3 подтвердил наличие) — повторная инъекция клиента не должна давать вторую строку/доску. У MyWork защищён только `<style>`-счётчик, `apply()` — нет. **S**
2. **Семантические атрибуты для скинов**: `data-dsh-panel-entry={panelId}` на глифе строки (единственный DOM внутри чужой строки; `TB/src/client/native-panel.tsx:39-49` — W3 подтвердил) + `data-dsh-plugin` на корне страницы; MyWork ставит `data-mw-panel`, но якоря для skin-center/catppuccin нет. **S**
3. **Карта «класс отказа Host → текст+retry»**: `notMounted/ledgerLocked/degraded/unauthorized/forbidden/locked/timeout/unreachable` (`TB/src/client/locales.ts`), inline retry + отдельный `api/dsh-web-all/degraded` (W3 подтвердил `host-api.ts:47-72`). У MyWork есть коды домена (`drop.*`, `refusal.*`), но нет отображения HTTP-классов. **S**
4. **Возврат в разговор через layout, а не DOM**: `controller.closeBoard()` → `layout.selectPanel(null)` + хук `data-dsh-center-view-back` (у MyWork [P]). **S**
5. **Архив как переключаемое представление** в шапке со счётчиком вместо 6/7-й колонки (у MyWork `closed` вне доски). **M**
6. **Матрица совместимости `dsh.compatibility`** (`dsh`, `dshReleases`, `dshOperations`, `profiles`) вместо точного пина — дешевле для 0.2.2; НО гейт рантайма её не читает → точный пин оставить в CI, peer с верхней границей. **S**
7. **E2E-якоря `data-dsh-part="..."`** на интерактивных узлах параллельно с `data-mw-*` — тестируемость без DOM-магии. **S** [G]

## 4. AVOID — не копировать

1. **Жёсткий `dsh.client.inject` (8 пакетов) + жёсткий `inject` (10 сервисов)** — переименование в минорке = молчаливое «повисание» строки; MyWork уже правильнее (`inject=['slots','locale']` + опциональный `ctx.get`). [C]
2. **Модульный мутабельный переводчик** `setRuntimeTranslate` + модульный `t` — состояние переживает teardown фибры, ключи остаются сырыми (признано в коде TB). [C]
3. **LocalStorage как второй источник истины задач** — конкурирует с Host-ревизией; MyWork хранит только view-состояние. [C]
4. **DnD на 2 колонки без клавиатуры/индикатора**. [C]
5. **`role=dialog/alertdialog` на `<div>` без Escape/focus-trap/возврата фокуса**. [C]
6. **Дублирующая таблица статус→подпись** (zh-литералы `COLUMNS` + `STATUS_KEY`). [C]
7. **Каскад «панели монтируются после успокоения Settings-формы»** (зависимость от `configForms`/`webUiSettings`) — лишняя точка отказа. [P]
8. **Запись в профильный `cordis.patch.yml` и правил файрвола из плагина** — мутация пользовательской конфигурации; MyWork так не должен. [C]

## 5. KEEP-OWN — преимущество, не трогать

6 полос/16 состояний/тона-имена; 3 раскладки по container query + 360px инспектор; внешние сторы+`useSyncExternalStore`+автомат link-состояния+курсор ревизии; полный клавиатурный путь перемещения (M → лист → подтверждение, announcer, коды отказа); FLIP на квитанцию подтверждённого жеста + reduced-motion; guarded session navigation (членство/архивность доказывает Host); медиа-блоки reduced-motion/contrast/forced-colors/coarse-pointer. [C]/[P по объёму]

## 6. Совместимость с DSH 0.2.2 и риски

1. **Пины TB широкие**: `dsh.engines.dsh >=0.2.0-rc.1` + peer `@deepseek-ai/dsh >=0.2.0-rc.1` (W3 подтвердил) → 0.2.2 формально проходит. Реальный барьер — **8 `dsh.client.inject` + 10 сервисов**: переименование `api-remotes`/`ui-workspace`/`layout` → строка молча не смонтируется, boot не упадёт. [C]/[G]
2. **MyWork пины точные** (`engines.dsh: 0.2.1-rc.5`, peer `@deepseek-ai/dsh: 0.2.1-rc.5` — W3 подтвердил): переход на 0.2.2 = правка двух полей + CI; альтернатива — `dsh.compatibility` + точный пин только в CI. [C]/[G]
3. **`store: viewStore` в `main`-seat** — единственное неподтверждённое аналогом расширение (`MW/index.ts:305` — W3 подтвердил); если 0.2.2 меняет семантику `key`/`store`, ломается persisted-view, а не доска. [P]
4. **Риск частичного апгрейда агрегата**: `dsh-web-all` 0.4.4 пиньёт зависимости точно → апгрейд одного `task-board` даст второй экземпляр и конфликт rows; обновлять семейство целиком. [G]
5. **SSE через paired-канал remote-web-ui**: `EventSource` видит только обрыв, не 403 `unpaired` → MyWork должен показывать `reconnecting` (у него автомат есть — W3 подтвердил `feed.ts:55`), а не «ошибка/офлайн». [G]
6. **Дрейф версий**: live 0.4.4, staged 0.4.12 (есть), latest npm 0.4.19 — перед выводами про seat/API перечитывать манифест именно целевой версии. [C]

## 7. Сверка с sub-04: что исправлено/принято

- **Исправлено:** «0.4.12 нет на диске» → есть в staging-home (см. шапку). [C]
- **Принято и помечено [C] после проверки:** 8 weekly-injected модулей, `apply-guard`, `data-dsh-panel-entry`, host-error/degraded-маршрут, отсутствие `inject` в MyWork-манифесте, `inject=['slots','locale']`, `PANEL_ORDER`, `store:viewStore`, `showModal`, `aria-keyshortcuts`, state `reconnecting`. [C]
- **Осталось [P]:** глубина a11y-разбора TB; наличие «назад в чат» у MyWork; поведение remote-web-ui SSE по коду (не README).
- **Противоречий с моей прежней версией по существу нет**: 5 колонок/слоты/SSE/более сильная модель MyWork подтверждены; прежний список COPY(1–6) расширен и переранжирован sub-04.
