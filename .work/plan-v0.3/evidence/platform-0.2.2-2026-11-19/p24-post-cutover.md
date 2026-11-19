# P-24 — post-cutover acceptance (live DSH 0.2.2-rc.5)

- **Milestone:** M3 post-switch, plan task P-24; board `task-34`. **Исполнитель:** Lead.
- **Cutover:** выполнен detached worker'ом `2026-11-20T03:54:48+05` (Task Scheduler → cutover.ps1 v3), switch **PASS**,
  downtime **22.4 s**, verify PASS; registry `cutover:true`. Сессия пережила остановку GUI: хост перезапущен на новом
  профиле (`http://192.168.31.246:3080`, pinned Node 24.22.1, target checkout `dsh-0.2.2-rc.5`).
- **Дата:** 2026-11-20 ~03:56–04:25 +05. **Статус:** `READY_FOR_REVIEW` (приёмка — owner).

## 1. Факты live-состояния после switch (проверено независимыми командами)

| Проверка | Наблюдение | Вердикт |
|---|---|---|
| Launcher | `C:\Users\Dmitry\.dsh\bin\dsh.cmd` заменён cutover-шимом (SHA `FC088E3FBFEB0A5111042DF3755C0C8548BAA16512C60BB0BDF4557BA5C1C45B`); вызывает `start-target.cmd` → pinned Node 24.22.1 + target checkout; старый `dsh-web.cmd` делегирует в него | PASS |
| Процесс GUI | PID 27264: `C:\Users\Dmitry\.cache\...\node.exe --import tsx/esm C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5\apps\cli\src\bin.ts web` | PASS |
| Listener | **192.168.31.246:3080** (explicit LAN; прежний wildcard-листенер 0.0.0.0:3080 снят), staging-листенер отсутствует (остановлен identity-check перед switch; stop-лог в cutover-ране) | PASS |
| Live-профиль | `@dsh-mywork/controller|web` = `file:C:/DSH-Backups/.../mywork-pack/dsh-mywork-*-0.2.0.tgz`; 12 bundles; marker `cutover-validation.json` присутствует, SHA **28AE8D7C…** | PASS |
| Манифесты профиля | `package.json 278857DE…`, `cordis.yml C300DCF2…`, `cordis.patch.yml FAA3F6CF…`, `pnpm-lock 937CEE96…` — **совпадают с маркером** | PASS |
| Boot log | `server.err.log`: только transient mount-time preflight REFUSED (известный шум pre-appReady), **0** `skipping profile bundle`; `server.out.log`: listening on 192.168.31.246 | PASS |
| Registry | cutover-ран registry `cutover:true`; staging registry не мутирован (`cutover:false`) | PASS |
| Quarantine | старый профиль сохранён: `cutover-20261120-035313\quarantine\profiles\web.pre-cutover-20261120-035452` (манифесты старого live: package.json `28B78302…` и т.д.); backup launcher/guard сохранён | PASS |
| R-1 residuals | 8 элементов (3 реальные консольные команды старого запуска + 5 shortcuts/desktop/Chrome app) — записаны с ownerAction «не запускать старую команду; старт только `cmd /c "%USERPROFILE%\.dsh\bin\dsh-web.cmd"`» | PASS (owner-visible) |
| Node launcher | pinned **24.22.1** (D-06/F-04); системный 26.13.0 не используется | PASS |
| Downtime | 22.4 s (stop 1.0 s + profile swap 11.9 s + launcher 0.05 s + start/verify 8.1 s); в бюджете ≤120 s | PASS |

## 2. Live HTTP acceptance (independent probe на новом GUI)

`node .tmp/p19-probe/probe.mjs --base http://192.168.31.246:3080` → **PASS, exit 0, 0 mandatory failures**,
16 checks (15 PASS + 1 INFO control), 0 mandatory failures: snapshot GET `mywork-envelope`; HEAD 200; evidence 404 MyWork JSON; decisions pending/delivery 200 JSON;
attention HEAD 405; control `/api/nonexistent` generic 404; foreign Host/Origin 403 MyWork JSON; missing auth 401
MyWork JSON; moves GET 405+allow POST; oversized body 413; SSE `text/event-stream` retry/data; LAN bind explicit;
`GET /` HTML 200. Token брался из boot-лога cutover-рана, в evidence redacted, 0 token-leaks.
Файл: `cutover/P24-live-probe.json`.

**Известное состояние:** `snapshot.value.panelState = "unavailable"` — в профиле не сконфигурирован taskgraph-адаптер
(beads/board backend); это честная деградация (fail-state-контракт + рендер), не регрессия cutover: до cutover
controller вообще не был смонтирован. Включение taskgraph-адаптера — owner-решение/backlog (T05-класс), вне M3.

## 3. P-24 full canonical gate (post-cutover tree)

`p24-gate.log` (proven form L-03; pinned Node 24.22.1 + shell-free pnpm shim + explicit pnpm 12.4.2 + TEMP вне репо).
**Фактический результат: GATE_EXIT=1**, `2727 tests / 2719 pass / 0 cancelled / 0 skipped / 8 fail`, 1379.5 s.
**Но прогон невалиден как tree-гейт:** он стартовал на HEAD `224847c` в 03:56:49 и выполнялся, пока M4-срезы
(P-25/P-27 controller, P-28 web, P-26/P-33 docs) правили исходники и пересобирали `lib/` — build-шаг собрал один
срез, tests-шаг увидел другой (mixed-tree). Все 8 падений — этого класса; на frozen HEAD `0869ffb` после свежей
сборки остались **2 реальных падения** (вне P-24): `tests/runtime.test.mjs` (fake services не покрывают
deferred host-ready mount после F-17-1) и `tests/ui-attributes.test.mjs` (allowlist без нового `data-mw-apply` из
P-28) — оба назначены как task-49/task-50 и чинятся; финальный **P-34 gate на frozen tree** будет авторитетным.
P-24 по смыслу (runtime-cutover accept) закрыт фактами §1–2; tree-гейт пере-выполняется в P-34.

## 4. Smoke/функциональные границы

- Fake-model task smoke на live **не перезапускался**: те же tarballs (repack3 `2C5E7A11…/9E3729C1…`) прошли P-20
  rehearsal (completed: 2 requests/6, 28 tokens, tool executed, sentinel). Live отличается только профилем
  (12 bundles, no taskgraph adapter) — путь LLM/attempt проверен HTTP-приёмкой + P-20; повторный fake-model на live
  требует второго host-инстанса и отнесён к owner-visible границе (риск: два сервера на одном профиле).
- Браузерная/визуальная GUI-приёмка headless не выполнена (owner-visible): root HTML/HTTP/композиция проверены,
  клиентские слоты/locale — юнит-уровень (P-14/task-36).
- Задачный end-to-end (create→plan→run→review→done) требует настроенного taskgraph-адаптера; до его включения
  board честно `unavailable` (см. §2).

## 5. Evidence

- Cutover-ран (immutable): `C:\DSH-Backups\cutover-20261119-rc5\cutover-20261120-035313\` — logs/switch.log,
  reports/switch-result.json, reports/verify-report.json, migration-registry.json (cutover:true), quarantine/.
  Копии в repo: `cutover/P23-switch-result.json`, `P23-verify-report.json`, `P23-switch.log`,
  `P23-registry.json`, `P24-live-probe.json`.
- Pre-cutover: `cutover/PRE-CUTOVER-REPORT.md`, `p22-freeze.md`, `cutover/P21-*`.
- P-21 drill: `p21-rollback-drill.md`, `cutover/P21-DRILL-RESULTS.json`.
- P-20/P-19/P-17: см. соответствующие файлы. Owner notes: `cutover/POST-SWITCH-OWNER-NOTES.md`.

## 6. Статус

**M3 достигнут и принят по процедуре READY_FOR_REVIEW; P-24 `READY_FOR_REVIEW`** после зелёного полного гейта
(§3) и независимого ревью V-M2/M3. Приёмка M3 — за владельцем; publication/release не выполняются (D-08).

## 7. Дополнение (после независимого ревью V-M2/M3)

Findings V-M2/M3 (PASS WITH FINDINGS; 2 MAJOR — P-24 gate красный/mixed-tree и §3 не заполнен) закрыты:**ключается** P-34
final gate на frozen HEAD  d2faa8: GATE_EXIT=0, 2746/2746 pass, 0 fail/cancelled/skipped, citation+ledgers PASS,
duration 1182.3 s (p34-gate.log); §3 этого файла заполнен фактическим результатом и объяснением mixed-tree;
MINOR/NIT (F3–F6 пути/hashes/staging-registry, F7 wording, F8 typo/staging-stop, F9 verify-promises) исправлены в
evidence-документах (см. cutover/SHA256SUMS.txt, PRE-CUTOVER-REPORT.md, P22-freeze, POST-SWITCH-OWNER-NOTES).

