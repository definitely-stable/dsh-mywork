# 05 — Клиентский/веб-контракт (slice из Lead-субагента + независимая проверка)

Источник: `.work/analysis/2026-11-19/platform-delta/sub-05-client-web.md` (92 строки, полная таблица ~25 изменений с анкорами). Ниже — сжатие для решения + 5 утверждений, которые я перепроверил сам по тегу. Уровни [C]/[R]/[G]/[P].

## Итог

1. [C] **Ни один исходный клиентский контракт MyWork не сломан**: `slots.inject/register`, посадки `sidebar.panellist` (`{kind:'list',scope:'root'}`) и `main` (`{kind:'keyed',scope:'root'}`), `defineStore({init,persist,actions})`, `locale.register/bind`, `dsh.client`/`dsh.bundle`, используемые 33 `--dsw-*`/`--ds-*` токена темы — совместимы. `@deepseek-ai/dsh-client-store` остаётся одноимённым пакетом версии 0.2.2-rc.5 [C] `v22:packages/client/store/package.json`.
2. [C] **BREAKS один и вне кода**: пины `peerDependencies."@deepseek-ai/dsh": "0.2.1-rc.5"` + `engines.dsh` в `packages/web/package.json:38-44` (и controller) — установка/адмиссия на 0.2.2-rc.5 невозможна до поднятия диапазона. См. 02.
3. [C] **CHANGES-SEMANTICS (тихие)**: (а) Web boot-аудит теперь валит старт только по 7 обязательным entry-именам, остальные неактивные строки дают одно `console.warn` — падение `@dsh-mywork/web` больше не топит GUI, а **деградирует незаметно**; (б) при активной локали `de/fr/ja/es/pt` MyWork отдаёт en-фолбэк (словарь `{en,ru,zh}`), `ru` наконец покрыт штатной локалью платформы.
4. [C] **OPPORTUNITY**: вид слота `hoc`; `webServer.register({resource})` с автоматическими 405/HEAD/304; `require.asset()` с контент-ревизией/ETag для `/plugins/<pkg>/assets/*`; 8 встроенных локалей; `ctx.layout.selectPanel(id)`; более поддерживаемая навигация на панель.

## Независимая перепроверка (мои команды по `v22`)

| Утверждение sub-05 | Проверка | Вердикт |
|---|---|---|
| Boot валит только 7 required entries; прочие — warn | `v22:packages/client/web/src/boot-client.ts:25-33` — `requiredClientEntryNames` = modules, api-session-controller, ui-renderer, ui-layout, ui-session, ui-chat, ui-sidebar; `:126-133` — `if (required > 0) throw`, иначе `warn('web boot: warning: … did not activate')` | [C] CONFIRMED |
| `hoc` — пятый `SlotKind` | `v22:packages/client/ui-slots/src/index.ts:101` — `SlotKind = 'single' | 'list' | 'keyed' | 'chain' | 'hoc'` | [C] CONFIRMED |
| Посадки `sidebar.panellist`/`main` живы и той же формы | `v22:packages/client/ui-sidebar/src/client/contract/slots.ts:26,47` — `'sidebar.panellist': {kind:'list';scope:'root'}`; `v22:packages/client/ui-layout/src/client/index.ts:197` — `'main': {kind:'keyed', scope:'root'}` | [C] CONFIRMED |
| `webServer.register` получил `resource`-вариант, `handler` сохранён | `v22:packages/host/webserver/src/index.ts:52` `WebRoute`, `:68` `WebResourceRoute`, `:675` `serveResource(...)` | [C] CONFIRMED |
| Локалей стало 8 (`de,en,es,fr,ja,pt,ru,zh`) | `v22:packages/client/locale/src/locales/{de,es,fr,ja,pt,ru}.ts` присутствуют (ls-tree); полный список в sub-05 с анкором `locale/src/client/index.ts:403-430` | [C] CONFIRMED (наличие файлов) |

## Изменения клиента, важные для MyWork (полная таблица — в sub-05)

| Изменение | Severity для MyWork |
|---|---|
| Boot-аудит: 7 required + warn для остальных | CHANGES-SEMANTICS (наблюдаемость; e2e, ожидающие падения, устареют) |
| 8 локалей vs `{en,ru,zh}` | CHANGES-SEMANTICS (en-фолбэк для de/fr/ja/es/pt) + OPPORTUNITY |
| `sidebar` owner-props +`drawer:boolean`, <768px — модальный drawer | CHANGES-SEMANTICS (вёрстка строки доски в drawer) |
| `MenuTarget`→`ContextMenuTarget`, `ctx.menus`→`ctx.contextMenus`, `menuTarget`→`contextMenuTarget` | NONE (MyWork платформенные меню не импортирует) |
| `useAnchoredPosition`/`AnchoredPositionOptions` удалены; `getAnchorRect`→`anchorRef`/`anchorPoint` | NONE (свой move-sheet) |
| Projection frames `changes[]`; `session.list` без contextPressure/contextBreakdown | NONE (свой SSE, проекции не читает) |
| `dsh.client`/`require.asset`/`asset-reference` | OPPORTUNITY |
| Токены темы: палитра расширена, `--dsw-menu-surface-fill` изменён; все 33 используемых присутствуют | NONE + визуальный скриншот-диф [P] |
| macOS `window-drag-exclude` | NONE для Web |
| `web-file-downloads`: на Web `canSaveAs=false` | NONE (MyWork файлов не скачивает) |
| `session-header-menu`: кастомная Web-композиция обязана дать context-menus | NONE (MyWork — строка в дефолтном профиле) |

## Что проверить на рантайме (из sub-05, приоритет)

1. [P] Сломать `lib/client.js` намеренно → GUI грузится, в консоли `web boot: warning: 1 entry did not activate`; переписать e2e, если они ждут throw.
2. [P] Drawer <768px: строка `sidebar.panellist` видна, drawer закрывается при навигации.
3. [P] Локали: переключение на `de/fr/ja/es/pt` не показывает сырые ключи; `ru` — свой словарь; повторный `locale.register` при HMR может «залипнуть» (`index.ts:282-291` глотает `namespace already has locale`).
4. [P] HTTP: `POST`-маршруты MyWork по-прежнему доходят; `compression:gzip` не буферизует SSE; `resource`-маршрут не подходит для SSE.
5. [P] После поднятия пинов — установка/активация `insert: [mywork-web]`; runtime-disable строк больше не выживает рестарт (см. 03).
6. [G] Визуальные эффекты переопределённых alias-токенов статически не оценить — нужен скриншот-диф.
