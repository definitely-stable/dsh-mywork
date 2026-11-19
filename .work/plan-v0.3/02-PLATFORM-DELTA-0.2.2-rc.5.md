# Platform migration target: DSH 0.2.2-rc.5

- **Выбранная цель:** DSH `0.2.2-rc.5`, commit `9c2670d3bce5275e0d1610272958121af87787bb` (2026-11-18),
  tag `dsh-v0.2.2-rc.5`, npm dist-tag `next`. `latest` = `0.2.2-rc.1` — **не цель** (отстаёт на 4 rc-волны).
- **Историческая база (прежняя цель, кампания миграции 2026-10-31):** `0.2.1-rc.5` =
  `b830ec950faba0a46dda564be3e2d854afed94f1` (2026-10-29). Это датированная запись: её дельта-документ
  `02-PLATFORM-DELTA-0.2.1-rc.5.md` и evidence остаются historical и не переписываются (D-10, append-only).
- **Единый источник цели:** `scripts/dsh-target.mjs` (`TARGET_VERSION`, `TARGET_COMMIT`, `SUPPORTED_RANGE`,
  `TESTED_VERSIONS`). Этот документ — positive control гейта `scripts/check-plan-citations.mjs`: он обязан
  называть текущие commit и version, иначе гейт не верит, что цитаты не просто удалены.
- **Политика совместимости бандлов (D-02=A):** top-level `engines.dsh: "^0.2.2-rc.5"` и тот же диапазон в peer
  `@deepseek-ai/dsh`; exact-пин `0.2.2-rc.5` — только CLI-пин CI/staging; nested `dsh.engines` не читается Host'ом.
  Никаких version-exemptions (E-04).
- **Доказательная база:** [W1 REPORT](../../analysis/2026-11-19/platform-delta/REPORT.md) и его срезы
  `01-upgrade-guides`…`07-capabilities-new`; [W1 INDEX](../../analysis/2026-11-19/platform-delta/INDEX.md)
  (15 главных находок с анкорами); deployment truth — W2 `implementation-audit/REPORT.md` §3; решения —
  [DECISIONS](../evidence/platform-0.2.2-2026-11-19/DECISIONS.md) D-01/D-02 и план
  [29 §5](../29-PLATFORM-0.2.2-ALIGNMENT-2026-11-19.md). Анкоры платформы ниже записаны в форме W1:
  `v22:` = `analysis-dsh-v0.2.2-rc.5:` (`9c2670d3`), `v21:` = `analysis-dsh-v0.2.1-rc.5:` (историческая база).

**Граница:** этот документ выбирает цель миграции и фиксирует дельту; он не является production-приёмкой.
Приёмка — evidence-файлы кампании 29 (`p09`…`p11`, `p15`, `p19`) и решение владельца.

## 1. Канонические upgrade-guides

Источник: [W1 01-upgrade-guides.md](../../analysis/2026-11-19/platform-delta/01-upgrade-guides.md) —
48 новых гайдов `v0.2.2-*` и 14 backfill-гайдов `v0.2.1-rc.*`, классифицированных по relevance/severity.
Релевантные MyWork:

| Гайд (как назван в W1) | Что меняет | Для MyWork |
|---|---|---|
| `plugin-engines-dsh` (backfill `v0.2.1-alpha.3`) | явный top-level `engines.dsh`; nested `dsh.engines` больше не читается | **BREAKS-фикс:** ex-pin `0.2.1-rc.5` → диапазон (W1 §2:61) |
| `cordis-loader-entry-trees` (`v0.2.2-alpha.2`) | `EntryTree.write()` → `commit(change)`; `applyEntryPatches` всегда клонирует; Include journal/flush | CHANGES-SEMANTICS: профильные патчи/cutover-процедуры, не код MyWork (W1 INDEX #6) |
| `node-24` (backfill `v0.2.1-rc.2`; фактическое ужесточение в `0.2.2-rc.1`, commit `cfb65d3bb2`) | Node-floor DSH `>=24.9.0` (у исторической базы manifest ещё разрешал 22) | CHANGES-SEMANTICS (низкий): приёмка и сборка цели — на Node ≥24.9, у MyWork свой `^24.22.1` (W1 INDEX #5) |
| `schedule-agent-tools`, `schedule-remote-host-tasks` (`v0.2.2-alpha.2`) | Host-wide `schedule_create/list/view/edit`, RRULE; session-bound update/delete удалены; subagent-refusal | NONE для кода (свой scheduler); [R] — старые тул-имена в промптах/пресетах (W1 INDEX #11) |
| `subagent-names` (`v0.2.2-alpha.3`), `subagent-interrupt-default` | имена вместо id в `send_message`, `list_agents {name,status,description}`, catalog payload **v3**, `interrupt:false` в shipped presets | CHANGES-SEMANTICS [R]; v3-каталог старые релизы не читают — см. §5 (W1 INDEX #12) |
| `runtime-context-reminders`, `archive-worktrees` (`v0.2.2-rc.1`) | `runtime-context`-записи обёрнуты в `<system-reminder>`; `archive-worktrees` может удалять чистые checkout'ы при архивации сессии | NONE/[R]: проверить литеральные парсеры `inspect().events` и `worktree-adapter` (W1 INDEX #15) |

## 2. BREAKS (source-level)

- **Единственный BREAKS в коде MyWork — версии в манифестах** (`packages/controller/package.json`,
  `packages/web/package.json`) плюс собственный гейт `scripts/verify-dsh-compatibility.mjs`, зашитый на
  точный SHA/пин. Exact-пин, действовавший на историческую базу (см. шапку), на runtime `0.2.2-rc.5` даёт
  `requirements {"engines.dsh":"<ex-pin>"}` ⇒ оба bundle уходят в `skippedBundles`, MyWork вообще не
  монтируется (W1 §0 п.1–2, §1:27, §2:52-61; W1 INDEX #1).
- **Admission-механизм не менялся побайтно** (`plugin-compatibility.ts`, `compatibility-preflight.ts`,
  `profile-compatibility.ts` идентичны `v21`↔`v22`); изменилась только версия, которую отдаёт
  `getDshRuntimeVersion()` из `app-boot/package.json` (W1 INDEX #2; `v22:packages/boot/app-boot/src/plugin-compatibility.ts:44-53`).
- **Failure mode — deny, не warning:** несовместимый bundle пропускается целиком (`skippedBundles`,
  `profile.ts:699`), denied plugin-row получает `disabled: true` (W1 INDEX #4;
  `v22:packages/boot/app-boot/src/compatibility-preflight.ts:74-118`). Exemption — только точная пара
  `name@version` и по отдельному разрешению; MyWork exemptions запрещены (E-04).
- **Правило выбора requirement:** при наличии top-level `engines.dsh` решает он один, `peerDependencies`
  игнорируются; иначе проверяются все peers `@deepseek-ai/dsh*`; допускается любой semver-диапазон,
  prerelease участвуют (`includePrerelease: true`) (W1 INDEX #3; `v22:…/plugin-compatibility.ts:55-84`).

## 3. CHANGES-SEMANTICS (тихие изменения — ловить собственным preflight/тестами)

- **Node floor:** `^22.19.0 || >=24.0.0` (`v21`) → `>=24.9.0` (`v22`); backfill-гайд `v0.2.1-rc.2/node-24`
  противоречит манифесту исторической базы — доверять манифесту тега (W1 INDEX #5, W1 §6 п.5).
- **Cordis/Loader/Include:** 4.0.5→4.1.0, loader 1.0.6→1.1.0, include 1.0.10→1.1.0; семантика entry-tree/journal
  (см. §1). Код MyWork не затронут, операторские процедуры и генерация `cordis.yml` — затронуты (W1 INDEX #6).
- **`sessionController` крупно переработан** (88 файлов, +6124/−2334: state/history/web-controller). Методы,
  которые использует MyWork, живы; формы ответов не сверены построчно ⇒ обязательны typecheck+build против
  цели и host-contract smoke (W1 INDEX #8, W1 §6 п.1).
- **Subagent:** +6046/−3486; catalog payload **v3**, имена вместо id. Назад несовместимо: старые релизы
  отвергают v3 — см. §5 (W1 INDEX #12).
- **Клиент:** boot-аудит валит старт только по 7 обязательным entry, остальные — `console.warn` ⇒ тихая
  деградация клиентской половины; 8 встроенных локалей (en-фолбэк для de/fr/…); слоты/`defineStore`/тема
  совместимы; `hoc`-слот и `resource`-маршруты — OPPORTUNITY (W1 INDEX #14;
  `v22:packages/client/web/src/boot-client.ts:25-33,126-133`).
- **fs-observation-policy по умолчанию off**, `apply_patch` в базовом/standard preset: поведение агентов в
  сессиях MyWork меняется (write/edit без prior read) — семантика для пресетов воркеров (W1 §1:47).
- **`webServer`/`connection`:** route `{kind,path,handler}` сохранён, добавлен `{kind,path,resource}`;
  `connection.requestRejection` — та же сигнатура (W1 INDEX #10). Это NONE/OPPORTUNITY, не BREAKS.

## 4. NO-CHANGE (проверено)

Источник: [W1 §3:65-73](../../analysis/2026-11-19/platform-delta/REPORT.md).
- Admission-код идентичен (см. §2).
- `tokenMeter` `src/types.ts` — diff пуст, структурное зеркало `measure()` стабильно (W1 INDEX #9).
- `connection.requestRejection(request): 401|403|undefined` — та же сигнатура (`v22:packages/client/connection/src/rpc.ts:233`).
- `webServer` route-контракт `{kind,path,handler}` сохранён.
- `@deepseek-ai/dsh-client-store` — тот же пакет/контракт (`defineStore`).
- Слоты/посадки MyWork (`sidebar.panellist`, `main`) сохранили kind/scope/форму; `slots.inject/register` не менялся.
- `dsh.client` (`platform: "web"`) и `dsh.bundle.patch` — та же схема.
- `llm` catalog-методы (`listProviders/listModels/resolveModelInfo`), `agents.get`, `commands.execute` — имена
  сохранены (структурный доступ MyWork); детальные сигнатуры — задача typecheck против цели (W1 §6 п.1).
- Официальные bundle-манифесты цели не объявляют `engines.dsh`/peer (lockstep с платформой) — это не шаблон
  для стороннего бандла MyWork; стороннему нужен явный диапазон.

## 5. Persistence и сессии

Источник: [W1 §4:77-79](../../analysis/2026-11-19/platform-delta/REPORT.md), W1 срез `06-persistence-session.md`.
- **Формат сессий не мигрирует:** `SESSION_FORMAT_VERSION` не менялся; восемь новых записей
  `docs/persistence-changes/` — все `same-version` (liveshare-principal, session-team-mode, action-card-status,
  skill-catalog-incomplete, retry-control-input, subagent-settlement-attribution, subagent-catalog-names v3,
  team-task-owner-names). Цель читает логи исторической базы; обратной миграции не требуется.
- **Rollback ограничен:** старые релизы отвергают catalog v3, Team `ownerName`/`team/mode` — cutover
  однонаправленный (W1 §0 п.4; W1 INDEX #15).
- **Риски для проверки:** `runtime-context`-обёртки (литеральные парсеры MyWork) и `archive-worktrees`
  (worktree-adapter может терять чистые checkout'ы) — W1 §4, `06` §3.

## 6. Обязательства кампании 29, следующие из дельты

- **P-02 (сделано):** оба манифеста объявляют `^0.2.2-rc.5` (top-level) и peer; версии бандлов → `0.2.0`
  (D-02=A, D-08=A).
- **P-03/P-04:** compat-гейт обязан импортировать реальный `evaluatePluginCompatibility` из checkout цели и
  доказывать матрицу refused / accepted-tested / accepted-untested; CI держит exact CLI-пин и negative-control
  Node-22 (D-06).
- **P-05:** этот документ — positive control citation-гейта; историческая база (`0.2.1-rc.5`) в активных документах допускается только с пометкой исторического/прежнего базы (см. `scripts/check-plan-citations.mjs`).
- **P-09/P-10/P-11:** отдельный checkout точного commit (`9c2670d3…`), прогон compat-матрицы и host-contract
  smoke на 14 швах — до любых выводов о runtime-совместимости (W1 §6 п.1).
- **P-13 (E-03):** preflight на mount обязан различать «в диапазоне, но вне `TESTED_VERSIONS`» (структурный
  diagnostic) и несовместимую версию (typed fail-closed); web — required-маркер/capability-probe.
- **P-15:** полный канонический гейт на pinned Node 24.22.1; **P-19** — staging-приёмка. Ни один шаг не
  заменяет production-приёмку владельца.
- **Rollback/сессии:** см. §5 — план отката после появления v3-каталога/team-mode ограничен.

## 7. Что эта дельта НЕ доказывает

- Полные построчные диффы `sessionController`/`agents`/`commands`/`llm` не сверены (W1 §6 п.1).
- `deliverables/session-query/storage/typert/extensions` — крупные диффы, для этой кампании не разобраны (W1 §6 п.2).
- Поведение на будущих 0.2.x: диапазон их **допускает**, но evidence относится только к `TESTED_VERSIONS`.
- Производственная полезность, p95 latency и закрытие Stage 5 — вне этой дельты.
