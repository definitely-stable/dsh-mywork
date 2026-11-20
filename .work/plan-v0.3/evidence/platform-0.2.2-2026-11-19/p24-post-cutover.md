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
| Listener | **192.168.31.246:3080** (explicit LAN; прежний wildcard-листенер 0.0.0.0:3080 снят), staging-листенер отсутствует (остановлен identity-check до switch; отдельный stop-лог не сохранён — факт подтверждён: PID 11392 отсутствует, LAN-листенер 3080 снят) | PASS |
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

**M3 достигнут и принят по процедуре READY_FOR_REVIEW; P-24 `READY_FOR_REVIEW`** после зелёного P-34 gate (§7)
и независимого ревью (V-M2/M3 + final). Приёмка M3 — за владельцем; publication/release не выполняются (D-08).

## 7. Дополнения после независимых ревью (V-M2/M3 и final)

## 7.1. Delta по находкам V-M2/M3 (F1…F9)

| ID | Severity | Статус | Где закрыто |
|---|---|---|---|
| F1 | MAJOR | **FIXED** | P-34 gate на frozen HEAD `0d2faa8`: `GATE_EXIT=0`, 2746/2746 pass, 0 fail/cancelled/skipped, citation+ledgers PASS (`p34-gate.log`); §3 этого файла заполнен фактическим результатом и объяснением mixed-tree |
| F2 | MAJOR | **FIXED** | frozen-tree процедура: старт `head=0d2faa8`, tracked-изменений 0 на старте; атрибуция ревизии подтверждена независимо (`git diff 0d2faa8..HEAD` вне `.work/` = 0); postcondition-файл `p34-gate-fingerprint.txt` |
| F3 | MINOR | **FIXED** | PRE-CUTOVER §1: staging PID 11392, pnpm-lock 937CEE96…, probe4 (repack3), «16 checks (15 PASS + 1 INFO)» |
| F4 | MINOR | **FIXED** | staging registry `notes`: «FROZEN after M3 … authoritative post-cutover record is cutover-…-035313/migration-registry.json (cutover:true)» |
| F5 | MINOR | **FIXED** | `cutover/SHA256SUMS.txt` перегенерирован после финальных правок; проверка 23/23 |
| F6 | MINOR | **FIXED** | p22/p24/owner-notes пути → реальный ран `cutover-20261120-035313`; `runs\real-20261120` помечен как неудавшаяся pre-freeze попытка |
| F7 | NIT | **FIXED** | REPORT/PRE-CUTOVER: «16 checks (15 PASS + 1 INFO), 0 mandatory failures» вместо «16/16» |
| F8 | NIT | **FIXED** | p24 §1: «stop-лог не сохранён»; факт остановки staging подтверждён (PID нет, LAN-листенер снят) |
| F9 | NIT | **FIXED** | PRE-CUTOVER §3: Verify — target поднялся/checkout в chain/hashes/no-silent-skip/MyWork refusal vs control; полная HTTP-матрица — P-24 probe; уточнено, что verify зафиксировал 401 MyWork-JSON refusal, а 200-envelope доказан P-24 probe |

## 7.2. Delta по находкам final review (M-1…M-5, N-1…N-7)

| ID | Severity | Статус | Где закрыто |
|---|---|---|---|
| M-1 | MINOR | **FIXED** | `SHA256SUMS.txt` перегенерирован последним шагом (23/23, включая PRE-CUTOVER-REPORT.md) |
| M-2 | MINOR | **FIXED** | этот §7 переписан: NUL-байт удалён, `0d2faa8` восстановлен, closure-claim заменён таблицей статусов |
| M-3 | MINOR | **FIXED** | §6: «после зелёного P-34 gate (§7) и независимого ревью» (вместо §3) |
| M-4 | MINOR | **FIXED** | §1: «отдельный stop-лог не сохранён», факт остановки подтверждён |
| M-5 | MINOR | **FIXED** | `p34-gate-fingerprint.txt`: start head/status/счётчики, атрибуция `git diff 0d2faa8..HEAD` вне `.work/` = 0, финальный HEAD |
| N-1 | NIT | **FIXED** | PRE-CUTOVER §1: probe4 и staging PID 11392 |
| N-2 | NIT | **FIXED** | POST-SWITCH-OWNER-NOTES: путь Recover → реальный ран |
| N-3 | NIT | **FIXED** | REPORT:84, REPORT:109, PRE-CUTOVER:170 — формулировка 16 checks/0 mandatory |
| N-4 | NIT | **FIXED** | REPORT §6: 12 runtime = 6 closure (R-72/79/80/81/82/83) + 6 trigger; R-85 — вне этих 12 |
| N-5 | NIT | **FIXED** | OWNER-PACKAGE: «Cutover-ран», «кампанийные», источник токена = cutover-ран `logs/server.out.log`, точная smoke-команда |
| N-6 | NIT | **FIXED** | `.work/plan-v0.3/README.md`: append-only строка отражает финал (P-24/P-32/P-34/M4 завершены, READY_FOR_REVIEW) |
| N-7 | NIT | **FIXED** | PRE-CUTOVER §3: verify зафиксировал 401 MyWork-JSON refusal vs generic; 200-envelope — P-24 probe |

**RAW-документ ревью:** `verification/final-review.md` (полные таблицы и команды); arms-length сохранён — Lead правил
только evidence-документы по находкам, не меняя сами находки. Приёмка — за владельцем; статус `READY_FOR_REVIEW`.