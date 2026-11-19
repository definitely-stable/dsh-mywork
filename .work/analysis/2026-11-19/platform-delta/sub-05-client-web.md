# Срез 05 — клиентский/веб-контракт: дельта между `dsh-v0.2.1-rc.5` и `dsh-v0.2.2-rc.5`

**Дата:** 2026-11-19. **Автор:** research-субагент (read-only).
**Теги/SHA:** база `analysis-dsh-v0.2.1-rc.5` = `b830ec950` (2026-10-29); цель `analysis-dsh-v0.2.2-rc.5` = `9c2670d3` (2026-11-18).
Платформа читалась только из `C:\Reposit\deepseek-harness\deepseek-harness`; staging `dsh-0.2.1-rc.5` и профиль `C:\Users\Dmitry\.dsh` не трогались. Исходники MyWork не изменялись.

**Команды (все — `git -C C:\Reposit\deepseek-harness\deepseek-harness`):**
`diff --name-status <old>..<new> -- docs/upgrade-guide/`, `show <tag>:docs/upgrade-guide/<ver>/<name>/guide.md`,
`ls-tree -d --name-only <tag> -- packages/client/`, `diff --stat <old>..<new> -- packages/client ... apps/web packages/web`,
`diff <old>..<new> -- packages/client/{ui-slots,store,locale,modules,web,ui-layout,ui-sidebar,ui-theme,connection}`,
`diff <old>..<new> -- packages/host/webserver/src/index.ts packages/api/session-controller/src/client`,
`grep -n <pattern> <tag> -- <path>`, `show <tag>:<path>`.

## Уровни достоверности

`[C]` — подтверждено кодом/тегом; `[R]` — риск; `[G]` — пробел; `[P]` — предположение/не проверено; `[H]` — историческое.

## Фактическое потребление клиентских контрактов в MyWork (базис для таблицы)

`packages/web/src/client/index.ts:36` — `inject = ['slots','locale']`; `:45-62` — структурный `ClientContext`
(`slots.inject/register`, `locale.register/bind`, `ctx.get`, `ctx.effect`); `:70-83` — `defineStore({init,persist,actions})`;
`:294-307` — `ctx.slots.inject('sidebar.panellist', … register({name,id,order,label}))` и
`ctx.slots.inject('main', … register({name,key,store,inject}))`; `:129-139` — ожидаемые формы
`sessions.list.getSnapshot()` → `{phase, ids}` и `workspaces.list.getSnapshot()` → `{phase, state, archivedSessionIds}`;
`:154-207` — навигация через `uiWorkspace.openSession(string)`; `:90-105` — локальный фолбэк перевода по `document.documentElement.lang`.
`packages/web/src/client/locales.ts:26,856,879` — `NS='dsh-mywork.web'`, `DICTIONARIES={en,ru,zh}`, `staticTranslate(lang)`.
`packages/web/src/client/feed.ts:30-33` — собственные маршруты `api/mywork/v1/board/snapshot` и `api/mywork/v1/events` (EventSource,
**не** платформенные projection-стримы). `packages/web/package.json:26-33` — `dsh.bundle.patch` + `dsh.client.platform: "web"`;
`:38-44` — `peerDependencies`/`engines` жёстко `0.2.1-rc.5`. `packages/web/cordis.patch.yml` — `insert: [{ id: mywork-web, name: '@dsh-mywork/web' }]`.
`packages/controller/src/web-routes.ts:124-128` — маршруты `{ kind:'exact', path, handler(req,res) }`.

## Таблица изменений

| изменение | источник (tag:path:line) | затронутый код/контракт MyWork | severity |
|---|---|---|---|
| Реестр слотов: добавлен пятый вид `hoc` (`SlotKind`), слои вокруг `children`; API `inject/register` не менялся | `v0.2.2-rc.5:packages/client/ui-slots/src/index.ts:101`, `:1030`, `:1439`; `packages/client/ui-slots/README.md:28` | `packages/web/src/client/index.ts:294-307` — используется только `list`/`keyed`; контракт совместим | NONE `[C]` |
| `SlotLabel = string \| (() => string)` сохранён; `order`/`id`/`priority` для `list` без изменений | `v0.2.2-rc.5:packages/client/ui-slots/src/index.ts:795`, `:802` | `index.ts:294-300` — `label: () => t('entry.label')`, `order: PANEL_ORDER` | NONE `[C]` |
| Места посадки живы: `sidebar.panellist` = `{kind:'list',scope:'root'}`, `main` = `{kind:'keyed',scope:'root'}` | `v0.2.2-rc.5:packages/client/ui-sidebar/src/client/index.ts:91`; `packages/client/ui-layout/src/client/index.ts:75`, `:197` | `index.ts:294`, `:302` | NONE `[C]` |
| `sidebar` owner-props расширены `drawer: boolean`; ниже 768 px сайдбар — модальный drawer, `shell.leading` монтируется и в drawer | `v0.2.2-rc.5:packages/client/ui-layout/src/client/index.ts:131-137`; `packages/client/ui-layout/README.md` (раздел «Use this package») | Косвенно: строка доски `sidebar.panellist` рендерится в drawer; собственных `sidebar`-оверлеев нет | CHANGES-SEMANTICS `[C]` |
| Аудит загрузки Web: старт валит только «обязательный» набор из 7 имён, прочие неактивные строки — одно предупреждение в консоль | `v0.2.2-rc.5:packages/client/web/src/boot-client.ts:25`, `:96`, `:126` | Половина `@dsh-mywork/web` больше не топит GUI при падении, но и не видна как ошибка (только `console.warn`) | CHANGES-SEMANTICS `[C]` |
| Клиентский `require` получает `.asset(reference)`; хост отдаёт `/plugins/<pkg>/assets/<path>` с ETag/304; `dsh.client` парсится тем же набором полей | `v0.2.2-rc.5:packages/client/modules/src/client/manifest.ts:173-193`, `:349`, `:359`; `packages/client/modules/src/index.ts:234`, `:241`, `:705`; `packages/client/modules/src/assets.ts:1-40` | `packages/web/src/client/platform.d.ts:42-61` — собственный `require` не используется; `package.json:26-33` валиден | NONE `[C]` |
| `webServer.register` сохраняет `{kind, path, handler}`; добавлен вариант `{kind, path, resource(request, peer?)}` (GET/HEAD) | `v0.2.2-rc.5:packages/host/webserver/src/index.ts:50-84`, `:505`, `:675` | `packages/controller/src/web-routes.ts:124-128` — `handler` не удалён, SSE-маршрут (`res` держится открытым) законен | NONE `[C]` / OPPORTUNITY |
| `renderIndex(html, peer)` и `collectIndexInjections(peer)`; событие `webserver/index-inject(table, peer)` | `docs/upgrade-guide/v0.2.1-rc.2/webserver-index-peer/guide.md:10-18`; `v0.2.2-rc.5:packages/host/webserver/src/index.ts:34-47` | MyWork не вызывает `renderIndex` (grep по `packages/controller/src/*.ts` пуст) | NONE `[C]` |
| Локали: встроенных стало 8 (`de,en,es,fr,ja,pt,ru,zh`) вместо `zh/en`; `register(ns, dicts)` проверяет только BCP-47 и дубликат локали | `v0.2.2-rc.5:packages/client/locale/src/client/index.ts:403-430`, `:276`; `packages/client/locale/README.md:12`; `v0.2.2-rc.5:packages/client/locale/src/locales/{de,es,fr,ja,pt,ru}.ts` | `locales.ts:856` (`{en,ru,zh}` — регистрируется), `:879` `staticTranslate(lang)` теперь получает `de/fr/ja/es/pt` → отдаёт en-фолбэк; `index.ts:99-104` | CHANGES-SEMANTICS `[C]` + OPPORTUNITY |
| Токены темы: все 33 используемых MyWork `--dsw-*`/`--ds-*` присутствуют на новом теге; палитра расширена, часть alias-значений переопределена, `--dsw-menu-surface-fill` изменён | `v0.2.2-rc.5:packages/client/ui-theme/src/styles/design-platform.css` (диффы `+--dsw-static-*`, `+--dsw-alias-hovercard-*`, `±--dsw-menu-surface-fill`) | `packages/web/src/client/styles.ts` (`--mw-*` = `var(--dsw-…, fallback)`) | NONE `[C]` (значения — визуальная проверка) |
| Контекстные меню: `MenuTarget` → `ContextMenuTarget`, `ctx.menus` → `ctx.contextMenus`, `menuTarget/useMenuTarget` → `contextMenuTarget/useContextMenuTarget`, иконки `{key}` через слот `contextMenu.icon` | `docs/upgrade-guide/v0.2.2-alpha.2/context-menu-target/guide.md:10-14`; `docs/upgrade-guide/v0.2.1-rc.2/context-menu-services/guide.md:10-16` | MyWork не импортирует платформенные меню (только `@dsh-mywork/contracts` и `dsh-client-store`) | NONE `[C]` |
| Меню на CSS-якорях: удалены `useAnchoredPosition`, `AnchoredPositionOptions`; `Menu.getAnchorRect` → `anchorRef`/`anchorPoint` | `docs/upgrade-guide/v0.2.2-alpha.2/css-anchored-menus/guide.md:10-20` | Свой move-sheet рисуется вручную (`view.ts:1554+`, `aria-modal="false"`), платформенных примитивов нет | NONE `[C]` |
| Кадры проекций: `{type:'projection', key, value, seq}` → `{…, seq, changes:[{key,val}]}`; `session.list` больше не несёт `contextBreakdown`/`contextPressure`; `cachedSnapshot` deprecated | `docs/upgrade-guide/v0.2.2-alpha.2/projection-event-frames/guide.md:12-20`; `…/projection-snapshot-scope/guide.md:12-18`; `…/projection-released-checkpoint/guide.md:12` | `feed.ts:30-33` — читает собственный SSE; проекции платформы MyWork не использует (grep `sessionProjections` пуст) | NONE `[C]` (контракт зафиксирован на будущее) |
| `sessionProjections.register()` → thenable-handle, `stateOf(session,key)` deprecated | `docs/upgrade-guide/v0.2.1-rc.2/session-projection-handles/guide.md:12-22` | Не используется ни в хосте, ни в клиенте MyWork | NONE `[C]` |
| `defineStore` / persistence: публичный API и `localStorage`-персист без изменений; сборка по умолчанию production, `set()` замораживает снапшоты только вне production | `v0.2.2-rc.5:packages/client/store/README.md:35`; `packages/client/store/package.json:1-35` (дифф — только README/`files`) | `index.ts:70-83`, `platform.d.ts:42-61` — `{init,persist,actions}` совпадает | NONE `[C]` |
| Cordis Loader/Include: `write()` → `commit(change)`; `applyEntryPatches` всегда клонирует; правки строк, вставленных патчем, пишутся в родительский патч, «самоотключение» bundle-строки не выживает рестарт | `docs/upgrade-guide/v0.2.2-alpha.2/cordis-loader-entry-trees/guide.md:10-16` | `packages/web/cordis.patch.yml` (`insert: [mywork-web]`) — форма жива, но runtime-disable строки теперь оседает в патче | NONE `[C]` / `[R]` на деинсталляцию |
| Drag-регионы окна: автоматический `no-drag` для контролов вне `data-window-drag`/`data-window-drag-controls`; нужен `data-window-drag-exclude` | `docs/upgrade-guide/v0.2.2-rc.1/window-drag-regions/guide.md:10-18`; `v0.2.2-rc.5:packages/client/web/src/window-drag/regions.ts` | Только macOS Desktop; шееты MyWork не порталятся (`aria-modal="false"`, без `position:fixed` в `view.ts`) | NONE `[C]` (macOS — `[P]`) |
| Загрузки файлов: на Web `canSaveAs` всегда false, `save(source,'saveAs')` отклоняется, `saved` возвращает `path` | `docs/upgrade-guide/v0.2.1-rc.3/web-file-downloads/guide.md:10-16` | MyWork файлов не скачивает и `fileActions` не инжектит | NONE `[C]` |
| `fileDrag` стал обязательным членом фабрики `conversation.images.content`/`MarkdownDelegate.fileImages` | `docs/upgrade-guide/v0.2.1-rc.2/file-drag-callbacks/guide.md:10-16` | Не регистрирует эти фабрики | NONE `[C]` |
| Session Header Menu: кастомные Web-композиции обязаны иметь context-menu провайдер; диалоги экспорта — в `shell.overlay` | `docs/upgrade-guide/v0.2.2-alpha.2/session-header-menu/guide.md:10-16` | Кастомной композиции нет: MyWork — строка в дефолтном профиле | NONE `[C]` |
| `ClientTransportHooks.resolveAsset?` (только worker-tunnel), `follow({activate:true})` в transport сессий | `v0.2.2-rc.5:packages/client/connection/src/client/index.ts:99-108`; `packages/api/session-controller/src/client/transport.ts:178-183` | Не используется | NONE `[C]` |
| `peerDependencies`/`engines` MyWork жёстко `0.2.1-rc.5` | `packages/web/package.json:38-44` | Установка на 0.2.2-rc.5 потребует поднять пины (иначе peer-mismatch) | BREAKS установки `[C]` |

## Что придётся проверить на реальном рантайме

1. `[C]` Boot-аудит: намеренно сломать `@dsh-mywork/web` (пустой `lib/client.js`) и убедиться, что GUI грузится, а в консоли появляется `web boot: warning: 1 entry did not activate` (`boot-client.ts:96-136`). Раньше это был фатальный throw — значит текущие e2e, ожидающие падения, надо переписать.
2. `[C]` `sidebar.panellist` внутри drawer: сузить окно < 768 px, открыть доску из drawer — проверить, что строка видна, drawer закрывается при навигации, `BoardGlyph` не получает неожиданных пропсов (`drawer` теперь в `SidebarOwnerProps`, не в пропсах строки).
3. `[C]` Локали: переключить язык на `de/fr/ja/es/pt` и убедиться, что панель не показывает «сырые» ключи (`index.ts:99-104` + `staticTranslate(document.documentElement.lang)`), а `<html lang>` меняется; отдельно — `ru` (свой словарь) и `zh` (в `DICTIONARIES` `zh` = копия `en`, проверить, что это ожидаемо).
4. `[C]` Повторный `locale.register` при HMR: `register` бросает `namespace already has locale` (`locale/src/client/index.ts:421`), а `index.ts:282-291` глотает исключение → после перезагрузки плагина словарь остаётся старым, disposer не снимает. Проверить: правка строки локали + reload плагина.
5. `[C]` Тема: снять скриншоты панели в светлой/тёмной теме нового GUI и сравнить контраст `--mw-*` (палитра alias-токенов переопределена; `--dsw-menu-surface-fill` изменён, панель его не использует).
6. `[C]` Маршруты контроллера: `kind:'exact'` + `handler` держит SSE-соединение (`web-routes.ts:465-467`); на новом теге `handler`-маршруты не ограничены GET/HEAD (`webserver/src/index.ts:538-542`), а `resource` ограничен — проверить, что `POST api/mywork/v1/...` (moves/attention/decisions) по-прежнему доходит, и что компрессия (`compression: 'gzip'`) не буферизует SSE.
7. `[R]` `ws`/upgrade-маршруты: `webServer.registerUpgrade` не задействован MyWork — подтвердить, что реконнект EventSource не попадает под новый Host/Origin-фенсинг при `--trusted-host`.
8. `[P]` macOS Desktop: если панель когда-нибудь получит оверлей над заголовком — проверить drag после `data-window-drag-exclude` (сейчас оверлеев нет).
9. `[C]` Установка/деинсталляция: после поднятия пинов до `0.2.2-rc.5` проверить, что `insert: [mywork-web]` активируется, а runtime-disable строки (если появится) не «залипает» в патче после рестарта (`cordis-loader-entry-trees/guide.md:16`).
10. `[P]` Если в будущем панель начнёт читать платформенные проекции — сразу писать под `changes[]` и не полагаться на `session.list` для `contextPressure` (`projection-event-frames`, `projection-snapshot-scope`).

## Что можно переиспользовать

1. `[C]` **Вид `hoc` в слотах** (`ui-slots/src/index.ts:101`, `:294`, `HocRenderOpts`): обёртки вокруг панели (например, провайдер фильтров/тулбара доски) без правки `view.ts` — регистрируется слоем поверх `main`-компонента.
2. `[C]` **`webServer.register({ resource })`** (`webserver/src/index.ts:65-76`): fetch-подпись, автоматические 405/HEAD/304 и in-process `readResource(request, peer)` — снимает с `web-routes.ts` ручной разбор метода/заголовков для снапшота и тел доказательств (но SSE оставить на `handler`).
3. `[C]` **`require.asset(reference)`** (`modules/src/client/manifest.ts:359`): штатные `./assets/*`-экспорты с контент-ревизией и ETag — вместо ручного `data-plugin-css` / `icon.svg` можно отдавать глифы и картинки доски из пакета.
4. `[C]` **Восемь встроенных локалей** (`locale/src/locales/{de,es,fr,ja,pt,ru}.ts`): `ru` уже покрыт своим словарём; `de/es/fr/ja/pt` можно добавить в `DICTIONARIES` (`locales.ts:856`) без `addLanguage` — тип `Record<'en'|'ru'|'zh', …>` расширяется до `BuiltInLocaleId`.
5. `[C]` **`warning`-канал boot-аудита** (`boot-client.ts:96-135`): штатное место, куда падение клиентской половины теперь попадает вместо фатала — стоит добавить в диагностику плагина явную самопроверку на старте (лог + видимый статус в панели), иначе регрессия останется незамеченной.
6. `[C]` **`ctx.layout.selectPanel(id)` / `usePanelInfo`** (`ui-layout/README.md`, `main` = keyed): MyWork уже занимает `main` по `key`; `selectPanel(MYWORK_PANEL_ID)` даёт поддерживаемую навигацию на доску из attention-чипа вместо только `openSession`.
7. `[P]` **`SidebarOwnerProps.drawer`** (`ui-layout/src/client/index.ts:131-137`): если у доски появится собственная колонка/панель, `drawer` подскажет, когда рисовать компактный режим.

## Вывод (порядок работ)

1. `BREAKS` только один и он вне кода: пины `peerDependencies`/`engines` = `0.2.1-rc.5` (`packages/web/package.json:38-44`) не дадут установить пакет на `0.2.2-rc.5` без поднятия версий. Ни один *исходный* контракт клиентской половины не сломан: `slots.inject/register`, оба места посадки, `defineStore`, `locale.register/bind`, `dsh.client`/`dsh.bundle`, токены темы — совместимы `[C]`.
2. `CHANGES-SEMANTICS` два и оба тихие: (а) клиентская половина больше не валит boot и «исчезает» в `console.warn` (`boot-client.ts:96-136`); (б) при активной локали `de/fr/ja/es/pt` MyWork уходит на en-фолбэк (`locales.ts:879`), а `ru` наконец активируется штатно (`locale/src/locales/ru.ts`).
3. Всё остальное из клиентского периметра — `NONE` с положительными `OPPORTUNITY`: `hoc`-слоты, `resource`-маршруты, `require.asset`, 8 локалей, `selectPanel`.

## Остаточные неопределённости

- `[P]` Не проверялось, как ведёт себя `assertEntriesActive` при неактивной строке, от которой зависит обязательная (каскад) — только по комментарию `boot-client.ts:29-34`.
- `[P]` Визуальный эффект переопределённых `--dsw-alias-*` на конкретные `--mw-*` местами нельзя оценить статически — нужен скриншот-диф.
- `[P]` Влияние `compression`/`serveResource` на долгоживущие соединения проверяемо только запуском.
