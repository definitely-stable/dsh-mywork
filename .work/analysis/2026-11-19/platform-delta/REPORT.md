# W1 — DSH platform delta 0.2.1-rc.5 → 0.2.2-rc.5, релевантная MyWork

**Отчёт для плана коррекции MyWork.** Дата: 2026-11-19 (Asia/Yekaterinburg). Автор: teammate `platform-delta`.

- База MyWork: `dsh-v0.2.1-rc.5` = `b830ec950faba0a46dda564be3e2d854afed94f1` (2026-10-29), тег `analysis-dsh-v0.2.1-rc.5`.
- Цель: `dsh-v0.2.2-rc.5` = `9c2670d3bce5275e0d1610272958121af87787bb` (2026-11-18; npm dist-tags `next`). `latest` = 0.2.2-rc.1 — **не цель** (устарел на 4 rc-волны).
- Метод: read-only git по checkout `C:\Reposit\deepseek-harness\deepseek-harness`; команды `git show/diff/grep/ls-tree <tag> -- <paths>`; гайды `docs/upgrade-guide` — канонический список breaking changes; `docs/persistence-changes` — канонические декларации персистентности. Никаких сборок/тестов/правок.
- Диф диапазона огромен (~10 400 файлов), поэтому фильтровался до `packages/*/src`, `apps/cli/src`, `packages/{bundle,boot,preset}`, `docs/upgrade-guide`, `docs/persistence-changes`; snapshots/website/tests fixtures не первичны. `packages/experimental` (~168k строк) в основном CUA/forge/liveshare — для MyWork не относится.
- Уровни: [C] подтверждено кодом/доком тега, [R] риск/вывод, [G] пробел, [P] предложение, [H] историческое. Анкоры: `<tag>:path:line` (сокращения: `v21:` = `analysis-dsh-v0.2.1-rc.5:`, `v22:` = `analysis-dsh-v0.2.2-rc.5:`).
- Срезы: `01-upgrade-guides.md`, `02-compat-admission.md`, `03-plugin-boot-cordis.md`, `04-host-services.md`, `05-client-web.md` (из Lead-субагента + независимая проверка), `06-persistence-session.md`, `07-capabilities-new.md` (из Lead-субагента + проверка). Карта — `INDEX.md`.

## 0. Главный вывод

1. [C] **Цель 0.2.1-rc.5 несовместима с 0.2.2-rc.5 по коду самой платформы**: оба MyWork-bundle (controller, web) пиннят exact `engines.dsh: "0.2.1-rc.5"`; admission 0.2.2 (тот же код, что и 0.2.1 — побайтно) на рантайме 0.2.2-rc.5 вернёт `requirements {"engines.dsh":"0.2.1-rc.5"}`, и bundle будут **пропущены** (`skippedBundles`) — MyWork не смонтируется вообще.
2. [C] **BREAKS в коде MyWork один** — версии в манифестах (`packages/controller/package.json:29-34`, `packages/web/package.json:38-44`) плюс собственный гейт `scripts/verify-dsh-compatibility.mjs:14-23`, зашитый на точный SHA/пин. Остальные различия — семантические, тихие или возможности.
3. [C] Admission-механизм и его семантика **не менялись** (файлы `plugin-compatibility.ts` / `compatibility-preflight.ts` / `profile-compatibility.ts` идентичны); изменилась только версия, которую отдаёт `getDshRuntimeVersion()` (из `app-boot/package.json` = 0.2.2-rc.5).
4. [C] Формат сессий **не мигрирует** (все persistence-change — `same-version`); 0.2.2 читает 0.2.1-rc.5-логи. Но обратное направление (rollback) ограничено: `subagent/catalog` v3 и Team `ownerName`/`team/mode` старые релизы отвергают.
5. [C] Node-floor DSH поднят: `^22.19.0 || >=24.0.0` (tag1) → `>=24.9.0` (0.2.2-rc.1+). Для MyWork не ломает (его собственный `engines.node: ^24.22.1`), но цель 0.2.2 собирать только на Node ≥24.9.
6. [C] Cordis/Loader/Include обновлены (4.0.5→4.1.0; loader 1.0.6→1.1.0; include 1.0.10→1.1.0) с семантическими изменениями в entry-tree/journal; для MyWork-кода NONE, для профильных патчей/операторских процедур — CHANGES-SEMANTICS.
7. [C] Клиентский контракт MyWork не сломан: слоты/посадки/`defineStore`/`dsh.client`/тема/i18n совместимы; тихие семантические сдвиги — boot-аудит (warn вместо fatal) и 8 встроенных локалей (en-фолбэк для de/fr/…). OPPORTUNITY: `hoc`-слоты, `webServer.register({resource})`, `require.asset`.
8. [P] **Рекомендация по политике**: цель — 0.2.2-rc.5; `engines.dsh: "^0.2.2-rc.5"` (top-level) + тот же диапазон в peer `@deepseek-ai/dsh`; без version-exemptions; переписать `verify-dsh-compatibility.mjs` под диапазон/реальный рантайм.

## 1. Сводная таблица изменений

| Изменение 0.2.1-rc.5 → 0.2.2-rc.5 | Что это значит для MyWork | Подсистема/файл MyWork | Severity |
|---|---|---|---|
| Новая версия рантайма при неизменном admission-коде | exact-пин 0.2.1-rc.5 ⇒ bundle skipped, плагин отсутствует | `packages/{controller,web}/package.json`; `scripts/verify-dsh-compatibility.mjs` | **BREAKS** |
| Node floor DSH → `>=24.9.0` (docs кладут гайд в v0.2.1-rc.2, но манифест tag1 ещё разрешает 22) | сборка/запуск таргета только на Node ≥24.9; CI-матрица приёмки DSH 0.2.2 | `.github/workflows/ci.yml`; `scripts/check-runtime.mjs` | CHANGES-SEMANTICS (низкий) |
| Cordis 4.0.5→4.1.0; Loader 1.0.6→1.1.0; Include 1.0.10→1.1.0; `EntryTree.write()`→`commit(change)`; `applyEntryPatches` клонирует; Include journal/flush; self-disposal bundle-row не выживает рестарт | код MyWork не затронут; операторские процедуры/патчи — затронуты | профильные `cordis.patch.yml`; cutover-процедуры | CHANGES-SEMANTICS |
| app-boot: bundle-каталоги вывезены в новый `@deepseek-ai/dsh-official-bundles`; +`requiredStartupEntryIds` (`tool-executor-native/ptc`); новый `StartupError.composition` | не импортируем app-boot [C]; composition-диагностика — OPPORTUNITY | — | NONE / OPPORTUNITY |
| `dsh.bundle.platforms` (platform admission) | не используем; опция для windows-only поведения | bundle manifests | NONE |
| plugin-manager: `BundleInfo.update` вместо `updatable`; `ManagementError`+`unexpected-package` | не потребляем; влияет на `dsh plugin` UX | — | NONE |
| sessionController: +6124/−2334 (88 файлов); новые state/history/web-controller | методы MyWork живы, но формы ответов не сверены построчно ⇒ обязателен typecheck+smoke | `dsh-session.ts:695-1128` | CHANGES-SEMANTICS (проверить) |
| `Session.append` array-overload; projection frames `changes[]`; `session.list` без contextPressure/breakdown; `cachedSnapshot` deprecated | MyWork не подменяет `append`, не читает проекции, из list берёт только `sessionId` | — | NONE |
| `tokenMeter`: `src/types.ts` не менялся | структурное зеркало `measure()` стабильно | `budget-meter.ts` | NONE |
| `llm`: +504/−90; LlmError builtin codes, purposes, image count | используем только catalog-методы; проверить typecheck | `model-catalog.ts:132-150` | NONE [R] |
| webServer: `{kind,path,handler}` сохранён; новый `{kind,path,resource}`; `connection.requestRejection` сигнатура та же | маршруты/SSE/фенс MyWork работают; `resource` — OPPORTUNITY | `web-routes.ts:118,124-128`; `index.ts:1567` | NONE / OPPORTUNITY |
| schedule: service/tools переписаны (Host-wide, `schedule_create/list/view/edit`, RRULE, subagent-refusal) | MyWork свой планировщик; [R] только промпты/пресеты со старыми тулами | `packages/scheduler` | NONE (проверить пресеты) |
| subagent: +6046/−3486; имена вместо id (`send_message({agent})`), `list_agents {name,status,description}`, `interrupt:false` в shipped presets, `reasoning_effort` требует provider+model | MyWork не дергает платформенные тулы [C]; но модель в сессиях MyWork — да; mixed-version catalogs v3 несовместимы назад | промпты/пресеты; rollback | CHANGES-SEMANTICS [R] |
| agent-team: **новый пакет** (`ctx.agentTeams`, `team_task_*`, `blockedBy`, `writeScopes`, CAS) | MyWork Team-состояние своё; BORROW словарь/семантику | `team-declarations.ts`, `team-state.ts` | OPPORTUNITY |
| goal/plan/todo/workflow: небольшие аддитивные изменения | не потребляем; adopt/cut — см. 07 | — | NONE/OPPORTUNITY |
| deliverables/session-query/storage/typert/extensions: крупные диффы | потенциальные adopt-кандидаты; построчно не разобраны [G] | — | OPPORTUNITY/[G] |
| Client: boot-аудит валит только 7 обязательных entry, прочие — `console.warn`; 8 локалей; drawer<768; `hoc`-слот; `require.asset`; theme alias переопределены | падение клиентской половины станет «тихим»; en-фолбэк для de/fr/ja/es/pt; новые возможности | `packages/web/src/client/*` | CHANGES-SEMANTICS / OPPORTUNITY |
| Client context-menu/CSS-anchor/menu API renamed/removed | MyWork платформенные меню не использует | — | NONE (client) |
| Persistence: 8 новых same-version деклараций; catalog v3; team ownerName/team-mode; runtime-context reminder-обёртки | прямых миграций нет; rollback ограничен; [G] проверить литеральные парсеры `inspect().events` | `dsh-session.ts`, `memory-native` | NONE/[R] |
| skills creator-mode: 4 skill'а → `dsh-doc`/`dsh-doc-writing` | MyWork на старые имена не ссылается [C] | — | NONE/OPPORTUNITY |
| fs-observation-policy по умолчанию off; `apply_patch` в базе/standard preset | поведение агентов в сессиях MyWork меняется (write/edit без prior read) | пресеты воркеров | CHANGES-SEMANTICS |
| web-search: DeepSeek Search API default, billing, Exa/Perplexity удалены | NONE | — | NONE |

## 2. Plugin compatibility & admission в 0.2.2 (ответ на вопрос плана)

**Что делает `evaluatePluginCompatibility` сейчас** [C] (`v22:packages/boot/app-boot/src/plugin-compatibility.ts:87-108`):
- Читает манифест плагина и `runtimeVersion` (по умолчанию — version из `app-boot/package.json`, т.е. 0.2.2-rc.5).
- Если есть **top-level `engines.dsh`** — он решает один, `peerDependencies` игнорируются; иначе проверяются все peer `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*`.
- Допускается **любой semver-диапазон**, включая точную версию; prerelease участвуют (`includePrerelease: true`); `workspace:` в `engines.dsh` невалиден; malformed манифест ⇒ отказ, не admission.
- Результат: `{name, version, runtimeVersion, requirements, exempted}`; `exempted` — только точная пара `name@version` → точная версия runtime (CLI `dsh plugin allow-version` / plugin manager).
- **Failure mode = deny, не warning**: ordinary row становится `disabled: true` в копии композиции launcher-а; native Include, достигающий denied-плагина, пропускается целиком; **bundle проверяется отдельно** в `loadProfileDirectory` (`profile.ts:699`) и несовместимый bundle **пропускается** (`skippedBundles`), не давая ни одной row (`README.md:56`).
- Host сообщает версию **0.2.2-rc.5** (app-boot package.json), не версию npm-тега. Exemptions хранятся в profile-compatibility файле; «no version exemptions» — правило MyWork-миграции.

**Вердикт для MyWork** [C]: текущий exact-пин `0.2.1-rc.5` даёт `requirements {"engines.dsh":"0.2.1-rc.5"}` на runtime 0.2.2-rc.5 ⇒ оба bundle skipped. Это подтверждает и собственный гейт MyWork (`scripts/verify-dsh-compatibility.mjs:17-21` ждёт отказ для `0.2.2-alpha.2`).
**Исправление** [P]: `engines.dsh: "^0.2.2-rc.5"` + peer `@deepseek-ai/dsh: "^0.2.2-rc.5"` в обоих манифестах (диапазон включает 0.2.2 final и 0.2.x; exact-пин не покрывает даже 0.2.2 final). `engines.dsh` — только top-level, nested `dsh.engines` больше не читается (backfill-guide `v0.2.1-alpha.3/plugin-engines-dsh`). Exact-пин — только как временный шаг, с правкой на каждом бампе.

## 3. Что НЕ изменилось (проверено)

- [C] Admission-код: `plugin-compatibility.ts`, `compatibility-preflight.ts`, `profile-compatibility.ts` — идентичны tag1↔tag2 (шесть файлов/размеры совпадают, diff пуст).
- [C] `tokenMeter` `src/types.ts` — diff пуст; форма `measure()` стабильна.
- [C] `connection.requestRejection(request): 401|403|undefined` — сигнатура одинакова (`packages/client/connection/src/rpc.ts:233` в обоих тегах); пакет connection изменён на 9 файлов/+54/−6 (аддитивно).
- [C] `webServer` route-контракт `{kind,path,handler}` сохранён; добавлен только `resource`-вариант.
- [C] `@deepseek-ai/dsh-client-store` — тот же пакет и контракт (`defineStore`), версия 0.2.2-rc.5.
- [C] Слоты/посадки, которые занимает MyWork (`sidebar.panellist`, `main`), сохранили kind/scope/форму; `slots.inject/register` не менялся; `dsh.client` (`platform: "web"`) и `dsh.bundle.patch` — та же схема.
- [C] Формат сессий: SESSION_FORMAT_VERSION не менялся; все 8 новых persistence-change — same-version.
- [C] `llm` catalog-методы (`listProviders/listModels/resolveModelInfo`), `agents.get`, `commands.execute` — имена сохранены (структурный доступ MyWork); детальные сигнатуры — [G] проверка typecheck.
- [C] Официальные bundle-манифесты в tag2 не объявляют `engines.dsh`/peer (lockstep с платформой) — это не шаблон для стороннего bundle MyWork; стороннему нужен явный диапазон.

## 4. Persistence и сессии (кратко; детали — 06)

- [C] Новые записи `docs/persistence-changes/`: liveshare-principal, session-team-mode, action-card-status, skill-catalog-incomplete, retry-control-input, subagent-settlement-attribution, **subagent-catalog-names (payload v3)**, **team-task-owner-names** — все `same-version`; схема-json массово регенерирована.
- [R] Направление «назад» ломается: старые релизы отвергают catalog v3 / `ownerName` / `team/mode` — rollback после появления таких сессий невозможен; cutover однонаправленный.
- [R] `runtime-context`-записи обёрнуты в `<system-reminder>`; `archive-worktrees` может удалять чистые checkout'ы при архивации сессии — проверить `worktree-adapter` MyWork (W2).

## 5. Следствия для решения «целевая версия / политика совместимости»

| Вариант | Плюсы | Минусы/риски |
|---|---|---|
| **0.2.2-rc.5 + диапазон `^0.2.2-rc.5`** (рекомендуется [P]) | текущий release (2026-11-18); все свежие фиксы schedule/subagent/projection; диапазон переживает 0.2.2 final и последующие 0.2.x; admission проходит без exemptions | нужно переписать compat-гейт MyWork; сохраняется риск «следующий 0.3 сломает» — диапазон это и ограничивает `<0.3.0` |
| 0.2.2-rc.5 + exact `0.2.2-rc.5` | максимально предсказуемо, совпадает с текущей политикой одного пина | ручная правка манифеста на каждый бамп; 0.2.2 final формально несовместим (exact) |
| 0.2.2-rc.1 (npm latest) | «latest» формально | отстаёт на 4 rc-волны; нет фиксов schedule/subagent/projection, на которые опираются гайды; для MyWork — худший выбор |
| остаться на 0.2.1-rc.5 | ничего не делать | противоречит цели миграции; живёт только на устаревшем рантайме |
| version-exemption (`dsh plugin allow-version`) | быстрый локальный костыль | запрещено правилами миграции; маскирует несовместимость, риски crash/data loss |

## 6. Риски, пробелы, открытые вопросы

1. [G] Полные построчные диффы `sessionController`/`agents`/`commands`/`llm` не сверены — **обязателен** typecheck+build MyWork против 0.2.2-rc.5 и smoke-сценарий (inspect/resolveAgent/list/follow/prompt/cancel/selectModel/measure).
2. [G] `deliverables/session-query/storage/typert/extensions` (крупные диффы) не разобраны — влияет на adopt-решения 07.
3. [G] `packages/preset/*` diff разобран только частично (skills-часть); если план меняет пресеты — отдельная задача.
4. [R] Тихая деградация клиентской половины (boot-аудит warning) — e2e/диагностика MyWork должны это ловить явно.
5. [R] Node-floor-нестыковка: backfill-гайд `v0.2.1-rc.2/node-24` говорит «DSH требует Node 24.9 с 0.2.1», но shipped `0.2.1-rc.5` манифест разрешает Node 22; фактическое ужесточение — в 0.2.2-rc.1 (commit `cfb65d3bb2`). Доверять манифесту тега, не папке гайда.
6. [G] Tool-имена платформы в промптах MyWork: проверить, не инструктируют ли его тексты модель использовать `schedule_update/delete`, `send_message({agent_id})`, `list_agents` старого формата.
7. [G] Mixed-version окружение при cutover: subagent catalog v3/Team ownerName ⇒ все процессы на 0.2.2 (stop writers, coherent snapshot).
8. [P] Открытые owner-решения: (а) диапазон vs exact; (б) включать ли `dsh.bundle.platforms`; (в) принимать ли `StartupError.composition`/`webServer.resource` как OPPORTUNITY в v0.4.

## 7. Навигация

`INDEX.md` — карта файлов + 15 главных находок с анкорами. Детали: `01` гайды, `02` compat/admission, `03` Cordis/boot/preset, `04` host-сервисы, `05` клиент, `06` persistence, `07` новые возможности. Сырые материалы Lead-субагентов: `sub-05-client-web.md`, `sub-07-new-capabilities.md` (в этой же папке; проверены и процитированы).
