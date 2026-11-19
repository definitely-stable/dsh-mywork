# sub-04 · Клиентский UI: паттерны доски (сравнение MyWork ↔ linxin task-board 0.4.4)

**Дата:** 2026-11-19 · **Автор:** research subagent (UI/board patterns slice)

**Версии, которые реально лежат на диске**
- `@dsh-mywork/web` **0.1.0**, `H:\Repo\DSH-MyWork\packages\web` (`package.json`, `cordis.patch.yml`, `src/client/**` — 16 файлов, 316 KB).
- `@linxin666/dsh-client-ui-task-board` **0.4.4** — в живом профиле есть **полный `src/`**, не только `lib/` (читать можно).
- `@linxin666/dsh-web-all` **0.4.4** (агрегат), `@linxin666/dsh-remote-web-ui` **0.4.4**, `@nonamelego/dsh-catppuccin` **0.5.9**, `dsh-locale-ru` 0.1.1 / `dsh-locale-ru-plugins` 0.1.0, `dsh-opencode-session` 0.1.1.
- Целевой **0.4.12** артефакта на диске НЕТ: `grep 0.4.12 H:\Repo\DSH-MyWork` → 0 совпадений; единственное упоминание — таблица `.work/reports/dsh-migration-2026-10-31.md:42` («installed 0.4.12»), живой профиль отдаёт 0.4.4 → дрейф версий [C].

**Сокращения путей** (далее — только суффиксы):
`TB/` = `C:\Users\Dmitry\.dsh\profiles\web\node_modules\@linxin666\dsh-client-ui-task-board\`
`MW/` = `H:\Repo\DSH-MyWork\packages\web\src\client\`
`RW/` = `...\@linxin666\dsh-remote-web-ui\`

**Метод.** Читались манифесты (`package.json`, `cordis.patch.yml`), README (только разделы security/pairing/posture), исходники `src/client/**` и `src/core/{tasks,controller,store}.ts`; в CSS — целевой grep по токенам/медиазапросам/`@container`, без чтения целиком; большие `lib/*.js` не открывались.

**Уровни:** [C] подтверждено кодом/манифестом · [R] README/доки · [G] вывод-обобщение · [P] гипотеза, не проверено · [H] из брифа.

---

## 1. Сводная таблица по восьми осям

| Ось | linxin task-board 0.4.4 | MyWork web 0.1.0 | Итог |
|---|---|---|---|
| Колоночная/статусная модель | 5 статусов, закрытый union `backlog\|todo\|running\|done\|failed` (`TB/src/core/tasks.ts:11`), `COLUMNS` с **захардкоженными zh-подписями** (`:404-410`), рендер идёт через `STATUS_KEY` (`TB/src/client/board/status-key.ts:5-10`) — две таблицы статус→слово | **9 зон контракта → 6 полос**, отображение **16 состояний** тотально (`MW/board/lanes.ts:38-55`), тона — семантические имена (`:88-96`), поток vs выходы (`:101-105`) | MyWork богаче; TB-модель брать нельзя |
| Раскладка доски | CSS-grid, `grid-auto-flow:column`, `minmax(220px,1fr)`, `overflow-x:auto` (`TB/src/client/board.module.css:86-99`); container queries только 768/720/600 (`:844,904,912`) | три раскладки `columns/strip/list` по **ширине панели**, пороги в коде (`MW/board/layout.ts:23-29`) → `@container mw-board` (`MW/styles.ts:624,678,681-691`), место под 360-px инспектор | оставить своё |
| Слоты/seat-контракт | `sidebar.panellist` (id/order/label) + `main` (key/inject), оба через `slots.inject` (`TB/src/client/native-panel.tsx:106-119`), `SlotMap`-merge (`TB/src/client/index.ts:90-98`), `PANEL_ORDER=20` | **те же имена и та же форма** (`MW/index.ts:294-307`), `PANEL_ORDER=30`, плюс опция `store: viewStore` (`:303`) | контракт совпадает — уже совместимы; `store` — единственное неподтверждённое расширение [P] |
| Манифест клиента | `dsh.client.inject` = **8 платформенных пакетов** + `platform:web` (`TB/package.json:33-44`), `dsh.engines.dsh >=0.2.0-rc.1` (`:27`) | `dsh.client` = только `platform:web`, **без `inject`** (`packages/web/package.json:26-33`); дерево импортов = `react` + `@deepseek-ai/dsh-client-store` (`MW/index.ts:1-17`, `MW/face.d.ts:1-10`) | MyWork консервативнее; агрегат `dsh-web-all` тоже объявляет `inject: []` (`dsh-web-all/package.json:43-46`) |
| Состояние/данные/live | `BoardController` (subscribe/getSnapshot, `TB/src/core/controller.ts`), `LocalStorageTaskStore` как зеркало, `HttpTaskBoardHostTransport` → `/api/dsh-task-board/{state,action,parse,events}`, SSE через `EventSource` с проверкой `revision` (`TB/src/client/host-api.ts:226-320`), React: `useState` + `subscribe` на весь борд (`TB/src/client/board/TaskBoard.tsx:75-79`) | `feed.ts`: EventSource + snapshot-fetch, конечный автомат `live/connecting/reconnecting/offline` (`MW/feed.ts:54-71,184-239`), дедуп по курсору (`:13`), внешние сторы + `useSyncExternalStore` (`MW/view.ts:308-313`), persisted-view через `defineStore(...persist)` (`MW/index.ts:70-83`) | MyWork: база лучше; у TB есть что взять по диагностике Host |
| Инспектор/фокус/deep-link | `<div role="dialog">` **внутри** доски (`TB/src/client/board/TaskDetail.tsx:457`), без Escape, без focus-trap и без возврата фокуса | нативный `<dialog>` + `showModal()` на узкой панели (`MW/view.ts:961-999,1108-1109`), `@starting-style` и close-переход (`MW/styles.ts:660-677`), фокус-возврат в лист перемещений (`MW/view.ts:1363-1365`); переход в сессию — только `uiWorkspace.openSession` с доказательством членства (`MW/index.ts:141-207`) | MyWork эталон; у TB взять «назад в чат» |
| DnD / a11y / motion | HTML5 DnD принимают **две колонки** (`backlog`,`todo`) (`TB/src/client/board/TaskBoard.tsx:339-358`), `canMoveManually` на drop (`TB/src/core/tasks.ts:429-431`), без индикатора, без клавиатуры, без `aria-live`; есть `:focus-visible` (`board.module.css:1039-1050`) и `prefers-reduced-motion` (`:1116`) | draggable-карточки + drop-вердикты `data-mw-drop=home\|legal\|refused` (`MW/view.ts:511-545,691-769`), линия вставки (`:719,732`), автоскролл `createDragScroll` (`MW/board/drag-scroll.ts`), FLIP только для подтверждённого pointer-жеста и глушится при reduced-motion (`MW/board/motion.ts:63-90`), клавиатура `M`/`Alt+↑↓` + `aria-keyshortcuts` + `aria-describedby` (`MW/view.ts:387,904-920`), polite-announcer (`:406-408,1337-1339`), `prefers-contrast`/`forced-colors`/coarse-pointer (`MW/styles.ts:693-719`) | разрыв огромный; TB здесь — антипример |
| Auth/remote/Host-Origin | своей auth нет; локализованные классы отказов 401/403/lock/timeout (`TB/src/client/locales.ts:32-40`) + retry-ссылка (`TaskBoard.tsx:300-307`); `api/dsh-web-all/degraded` для «не смонтировано» (`host-api.ts:72,105`). RW: pairing-токены/device-cookie, шлюз `/remote`, **posture-проба с подделкой Host** (`RW/src/posture.ts:91-113`), LAN-бинд пишется в профильный `cordis.patch.yml` (`RW/README.md:15`) | маршруты в контроллере применяют Connection Host/Origin + browser-token через `requestRejection` (`packages/controller/src/web-routes.ts:9,109-118`), всё `cache-control: no-store` (`:14,229`), SSE `/api/mywork/v1/events` (`:25,68,481-482`) с `after`-курсором (`:355`) | MyWork опирается на платформенный fence — правильно; LAN-бинд и запись в профиль не копировать |
| i18n/темы | zh-первый словарь + en, **модульный мутабельный `t`** через `setRuntimeTranslate(ctx.locale.bind(NS))` (`TB/src/client/index.ts:33,208`, `locales.ts:3-6`), типизация ключей через `LocaleNamespaceMap` (`index.ts:84-88`); цвета — только `--dsw-*` (`board.module.css:3,168-172`), кроме двух `--dsh-task-tag-*` (`:1156-1193`) | закрытый `Dictionary`-интерфейс (компилятор ловит пропуск ключа), `en/ru` + `zh→en` fallback (`MW/locales.ts:26-29,856`), `translateFor` с per-call `locale.bind` и откатом на ключ (`MW/index.ts:90-105`); токены с фолбэками `var(--dsw-*, fallback)` (`MW/styles.ts:37-66`) | MyWork сильнее; из темы взять матрицу совместимости (см. §2.6) |
| Меню действий/подтверждения | один `ConfirmDialog` на `<div role="alertdialog">`, отмена по backdrop-mousedown (`TB/src/client/board/ConfirmDialog.tsx:21-22`), без Escape/фокуса | лист перемещений `role=dialog aria-modal=false` + Escape + возврат фокуса (`MW/view.ts:1650-1654`), двухшаговое подтверждение с `Ctrl+Enter` для attention (`:1397-1462`), «вспышка» подтверждения (`:821-894`, `MW/styles.ts:676`) | MyWork эталон; TB — антипример |

---

## 2. COPY — что стоит заимствовать (с якорем и размером)

1. **Guard от двойного применения бандла.** `claimTaskboardApply()`/`releaseTaskboardApply` в `ctx.effect`, ~30 строк: повторная инъекция клиента (пересборка/двойной factory в одной странице) не должна давать вторую строку в сайдбаре и вторую доску (`TB/src/client/apply-guard.ts:1-50`, вызов `TB/src/client/index.ts:189-194`). У MyWork защищён только `<style>` (счётчик владельцев, `MW/index.ts:218-238`), а `apply()` — нет. **S**
2. **Семантические атрибуты для скинов.** `data-dsh-panel-entry={panelId}` на глифе строки сайдбара (единственный DOM, которым плагин владеет внутри чужой строки) и `data-dsh-plugin`/`data-dsh-taskboard-view` на корне страницы (`TB/src/client/native-panel.tsx:46-64,77`; комментарий про L2-контракт `contracts/semantic-attrs-v1.md`). MyWork ставит `data-mw-panel`, но якоря `data-dsh-panel-entry` у него нет → skin-center/catppuccin не смогут адресно покрасить строку. **S**
3. **Карта «класс отказа Host → человеческий текст + retry».** `board.hostError.notMounted/ledgerLocked/degraded/unauthorized/forbidden/locked/timeout/unreachable/unexpected` (`TB/src/client/locales.ts:32-40`) и inline-строка с кнопкой повтора (`TB/src/client/board/TaskBoard.tsx:300-307`), плюс отдельный `degraded`-маршрут семейства (`host-api.ts:72,105`). У MyWork есть коды отказа домена (`drop.*`, `refusal.*`), но нет отображения HTTP-классов (401/403/lock/timeout) в конкретную инструкцию — а именно это спасает пользователя при «плагин не смонтировался». **S**
4. **Возврат в разговор через layout, а не через DOM.** `controller.closeBoard()` → `layout.selectPanel(null)` + кнопка с общим хуком `data-dsh-center-view-back` (`TB/src/client/index.ts:250-255`, `TaskBoard.tsx:155-164`; комментарий: dsh-web-all выравнивает по этому хуку отступы на мобильном). У MyWork страница живёт в `main`, но явного «вернуться в чат» и хука нет [P]. **S**
5. **Архив как переключаемое представление в шапке.** Кнопка с счётчиком и одна колонка `data-status="archived"` вместо шести (`TB/TaskBoard.tsx:220-228,310-335`). MyWork держит `closed` вне доски (`MW/board/lanes.ts:24`) — истории в UI нет; тот же приём даёт её без седьмой колонки. **M**
6. **Матрица совместимости в манифесте.** `dsh.compatibility` у catppuccin: `dsh: >=0.1.5-rc.1`, `dshReleases{версия: "compatible"}`, `dshOperations{install/start/uninstall/rollback}`, `profiles` (`...\@nonamelego\dsh-catppuccin\package.json`, блок `dsh.compatibility`). Для перехода на 0.2.2 это дешевле, чем точный пин. **S**
7. **E2E-якоря `data-dsh-part="..."`** на каждом интерактивном узле (`project-filter`, `tag-chip`, `subtask-filter`, …) — параллельно с MyWork-овскими `data-mw-*`. Дёшево, повышает тестируемость без DOM-магии. **S** [G]

## 3. AVOID — что не копировать

1. **Жёсткий `dsh.client.inject` из 8 пакетов + жёсткий `inject` из 10 сервисов** (`TB/package.json:33-44`; `TB/src/client/index.ts:127`, включая `layout`, `configForms`, `remote.session`, `uiWorkspace`). Любое переименование в минорке = строка «висит» (fiber inject wait) → доска молча исчезает. MyWork уже правильно: `inject=['slots','locale']` + опциональный `ctx.get` (`MW/index.ts:36,154-207`). **L**
2. **Модульный мутабельный переводчик** `setRuntimeTranslate` + модульный `t` (`TB/src/client/index.ts:208`, `locales.ts:3-6`): глобальное состояние на уровне модуля переживает teardown фибры, а пересборка строки остаётся с «сырыми» ключами (это признано в комментарии `TB/src/client/index.ts:416-421`). MyWork передаёт `t` через `inject` (`MW/index.ts:292-307`). **S**
3. **LocalStorage как второй источник истины** (`LocalStorageTaskStore`, `TB/src/client/index.ts:240`): локальное зеркало задач конкурирует с Host-ревзией. MyWork хранит только view-состояние (фокус/раскрытая карточка) — границу не размывать. **M**
4. **DnD, принимающий только две колонки, без клавиатуры и без индикатора** (`TB/TaskBoard.tsx:339-358`). Это ровно тот разрыв, который MyWork закрывает листом перемещений и `aria-keyshortcuts`. **M**
5. **`role="dialog"/"alertdialog"` на `<div>` без Escape, focus-trap и восстановления фокуса** (`TB/TaskDetail.tsx:457`; `TB/ConfirmDialog.tsx:22`). **S**
6. **Дублирующая таблица статус→подпись** (zh-литералы в `COLUMNS`, `tasks.ts:404-410` рядом с `STATUS_KEY`) — гарантированный дрейф. **S**
7. **Каскад «поверхности монтируются только после того, как Settings-форма успокоилась»** (`TB/src/client/index.ts:229-426`): доска зависит от `configForms`/`webUiSettings` ради флага `enabled`. Для MyWork без карточки настроек это лишняя точка отказа. **M**
8. **Запись в профильный `cordis.patch.yml` и правил файрвола из плагина** (`RW/src/index.ts`, README:15,173): мощно, но это мутация пользовательской конфигурации — MyWork такого делать не должен. **L**

## 4. KEEP-OWN — не трогать, это преимущество

1. Шесть полос / 16 состояний / тона-имена (`MW/board/lanes.ts`). **L** — не сводить к пяти статусам TB.
2. Три раскладки по container query + отдельное место 360 px под инспектор (`MW/board/layout.ts`, `MW/styles.ts:624-691`). **L**
3. Слой данных: внешние сторы + `useSyncExternalStore` + автомат link-состояния + курсор ревизии (`MW/feed.ts`, `MW/view.ts:308-313`). **L**
4. Клавиатурный путь перемещения целиком: `M` → лист целей/порядка → подтверждение, с announcer и кодами отказа (`MW/view.ts:1550-1660`, `:1337-1339`). **L**
5. FLIP-анимация, привязанная к квитанции подтверждённого жеста и отключаемая reduced-motion (`MW/board/motion.ts:63-90`). **M**
6. Guarded session navigation: членство и архивность доказывает Host, URL не строится (`MW/index.ts:141-207`). **M**
7. Медиа-блоки `prefers-reduced-motion` / `prefers-contrast` / `forced-colors` / coarse-pointer (`MW/styles.ts:693-719`). **S**

---

## 5. Совместимость с DSH 0.2.2 и дрейф 0.4.4 → 0.4.12

1. **Пины TB 0.4.4 — широкие:** `dsh.engines.dsh: ">=0.2.0-rc.1"`, peer `@deepseek-ai/dsh: ">=0.2.0-rc.1"`, devDeps `^0.2.0-rc.1` (`TB/package.json:27,46-49,55-76`) → формально 0.2.2 попадает в диапазон. Реальный барьер — не версия, а **список из 8 `dsh.client.inject` и 10 сервисов** (см. §3.1): если 0.2.2 переименует/уронит `@deepseek-ai/dsh-api-remotes`, `...-client-ui-workspace` или сервис `layout`, TB-строка перестанет монтироваться (тихо), а не сломает boot. [C]
2. **MyWork пины — точные:** `engines.dsh: "0.2.1-rc.5"` и peer `@deepseek-ai/dsh: "0.2.1-rc.5"` (`packages/web/package.json:38-45`); отчёт миграции фиксирует это как требование (`.work/reports/dsh-migration-2026-10-31.md:13`). Переход на 0.2.2 = правка **двух** полей + CI-матрицы; альтернатива — заменить точный пин на `dsh.compatibility`-блок (§2.6) и оставить точный пин только в CI. [C]/[G]
3. **`store` в регистрации `main` — единственная точка, не подтверждённая аналогом:** MyWork передаёт `store: viewStore` (`MW/index.ts:303-305`), TB 0.4.4 — нет (`TB/src/client/native-panel.tsx:115-119`). Если 0.2.2 меняет семантику `key`/`store` в `main`-seat, ломается ровно persisted-view (фокус и раскрытая карточка), а не доска. Проверить на слотах 0.2.2 до релиза. [P]
4. **Дрейф версий:** живой профиль = 0.4.4, а `.work/reports/...:42` объявляет установленными 0.4.12 для web-all/task-board/remote-web-ui. Артефакта 0.4.12 на диске нет, в `H:\Repo\DSH-MyWork` строка «0.4.12» не встречается → считать 0.4.12 **неподтверждённой целью**: перед любым выводом про seat/API нужно перечитать `package.json` (`dsh.client.inject`, `dsh.engines.dsh`) и `src/client/index.ts` (`inject`, `apply`) именно 0.4.12. [C]/[P]
5. **Риск частичного апгрейда агрегата:** `dsh-web-all` 0.4.4 пиньёт зависимости **точно** (`"@linxin666/dsh-client-ui-task-board": "0.4.4"` и т.д., `dsh-web-all/package.json:84-101`). Апгрейд одного `task-board` до 0.4.12 рядом с агрегатом даст **второй экземпляр** пакета и, при совпадении `id` строки, конфликт регистрации — обновлять семейство целиком. [G]
6. **Пространства имён локали не конфликтуют:** `dsh-mywork.web` (`MW/locales.ts:26`) vs `task-board` (`TB/src/client/index.ts:40`); коллизии `LocaleNamespaceMap` нет. [C]
7. **SSE через paired-канал:** если пользователь подключил телефон через `remote-web-ui`, `EventSource` видит только факт обрыва, а не 403 `unpaired` (`RW/README.md:162`) → MyWork должен показывать `reconnecting`, а не «ошибка/офлайн», иначе парный телефон получит ложную тревогу. [G]

## 6. Неопределённости

- [P] Существует ли 0.4.12 и что в её манифесте — не проверено (артефакта нет).
- [P] Поддержка опции `store` в `main`-seat на 0.2.1-rc.5/0.2.2 — по коду MyWork, в TB не встречается.
- [P] Есть ли у MyWork аффорданс «вернуться в чат» и хук `data-dsh-center-view-back` — в `view.ts` не найден, но точный разбор шапки не делался.
- [P] Поведение `remote-web-ui` 0.4.4 при SSE-стриме через `/remote` (пере-выдача `/api` inner-credential) — по README, не по коду.
- [H] Оценки S/M/L — по объёму правки, не по часам.
