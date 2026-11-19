# P-19 — staging acceptance matrix (DSH 0.2.2-rc.5, isolated staging home)

- **Срез:** E2/M2, plan task P-19; board `task-28`. **Исполнитель:** Lead (harness prep — m0-target/task-41).
- **Стенд:** staging `DSH_HOME=C:\DSH-Backups\migration-20261119-rc5\home`, профиль `web`, target checkout
  `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` @ `9c2670d3…`, launcher-форма source CLI под pinned Node 24.22.1.
  Server: `http://192.168.31.246:3080` (explicit LAN bind; evidence — listener 192.168.31.246:3080 PID из `p19-boot.pid`).
  Live GUI (`0.0.0.0:3080`, PID 6796) не останавливался и не изменялся.
- **Дата:** 2026-11-20 ~02:27–02:40 +05. **Статус:** `READY_FOR_REVIEW` (не PASS; приёмка — owner).
- **Секреты:** launch token читался из staging boot-лога, использовался только в памяти/env, в отчётах/логах
  `<redacted>`; скан доказательств — 0 token-паттернов.

## 1. Матрица (наблюдения — реальные HTTP-ответы стенда)

| # | Проверка | Команда/запрос | Наблюдение | Вердикт |
|---|---|---|---|---|
| C0 | Дискриминатор control | `GET /api/nonexistent` (с cookie) | **404 text/plain `not found`** | PASS |
| C1 | Board snapshot (exact route) | `GET /api/mywork/v1/board/snapshot` | **200 `application/json`**, MyWork envelope `{"ok":true,"value":{viewId,boardRevision:1,cursor,panelState:"unavailable",zones:[],generatedAt}}` | PASS |
| C2 | Snapshot HEAD | `HEAD /api/mywork/v1/board/snapshot` | **200**, `content-type: application/json` (тело пусто по HEAD-семантике) | PASS |
| C3 | Evidence route (exact) | `GET .../board/evidence?workspaceId=probe-workspace&taskId=probe-task&artifactId=probe-artifact` | **404 MyWork JSON** `{"ok":false,"error":{"code":"not-found","message":"no such evidence"}}` (маршрут смонтирован, честный отказ) | PASS |
| C4 | Moves method guard | `GET /api/mywork/v1/board/moves` → 405 JSON `allow: POST`; `HEAD` → 405 JSON allow POST | **405 MyWork JSON** `method-not-allowed` (+ `allow: POST`) | PASS |
| C5 | Body limit | `POST .../board/moves` с телом 200 000 B | **413 MyWork JSON** `payload-too-large` (до чтения тела) | PASS |
| C6 | Board SSE | `GET /api/mywork/v1/events` (accept: text/event-stream) | **200 `text/event-stream`**, немедленно `retry: 5000`, `id: <revision>`, `data: {"boardRevision":1,"cursor":…,"panelState":"unavailable"}`; стрим держится | PASS |
| C7 | Missing auth | `GET .../board/snapshot` без cookie | **401 MyWork JSON** `unauthorized` (не generic text/plain) | PASS |
| C8 | Foreign Host | snapshot + `Host: evil.example` | **403 MyWork JSON** `forbidden` (trust fence) | PASS |
| C9 | Foreign Origin | snapshot + `Origin: https://evil.example` | **403 MyWork JSON** `forbidden` | PASS |
| C10 | LAN bind | `Get-NetTCPConnection -LocalPort 3080` | **192.168.31.246:3080** (explicit address; wildcard-листенер принадлежит старому live PID 6796 и не является staging) | PASS |
| C11 | Optional routes | `GET decisions/pending?workspaceId=…`; `GET decisions/delivery?...`; `GET attention/resolve` | **200 MyWork JSON** `{"ok":true,"value":{"decisions":[],"controllerEpoch":4}}`; **200** `{"ok":true,"value":null}`; **405 JSON** `method-not-allowed` (+allow POST) — все три **смонтированы** | PASS |
| C12 | GUI page | `GET /` (cookie) | **200 `text/html`**, `<html lang="en">`, boot-скрипт/`__DSH_BOOT__`-механика присутствует; SPA-ассеты отдаются платформой | PASS (HTTP-level) |
| C13 | Token redaction | скан probe/manual логов | токен не встречается в evidence-файлах | PASS |
| C14 | No skipped bundles / active rows / final preflight | `p17-boot2-report.json` | both MyWork rows `state=2,disabled=false`; `runtime.registered=true`; `hostPreflight.refused=false`; `versionClass=tested`; `sessionReader=observeSession`; no `skipping profile bundle`; dump-config stderr 0 B | PASS |

**Канонический harness-прогон:** `.tmp/p19-probe/probe.mjs` (auth 302/303 + HEAD-семантика + SSE-resolve patched);
**итог: PASS, exit 0, 0 mandatory failures, 0 SKIPPED, 0 token-leaks**. `probe3.json` / `probe3.log` (redacted).
16 проверок: snapshot GET `mywork-envelope` 200; snapshot HEAD `head-200` (`application/json`); evidence sentinel →
`mywork-refusal` **404** (route mounted, артефакта нет — корректный MyWork JSON-отказ); moves HEAD `head-405`
(allow POST); control `/api/nonexistent` → **404 generic-not-found** ≠ MyWork envelope; foreign-host **403** MyWork
JSON; foreign-origin **403**; missing-auth **401 MyWork JSON**; moves GET **405 + allow: POST**; body-limit **413
`payload-too-large`** (единственный POST — oversized невалидный JSON, отклонён по размеру до чтения, мутаций нет);
SSE `text/event-stream` + `retry` + `data` (первый data-фрейм сразу); LAN bind `explicit-bind` 192.168.31.246;
`GET /` → HTML 200 `text/html; charset=utf-8`, 43 054 bytes; optional decisions/pending **200 mounted**,
decisions/delivery **200 mounted**, attention/resolve HEAD **405 mounted**.
Heartbeat SSE по умолчанию не ожидался (PASS по retry/data); при необходимости — `--sse-wait-ms 16000`.
Два ранних harness-прогона (`probe-run.log`, `probe-run2.log`) зафиксировали только баги harness (302-vs-303,
HEAD-тело, SSE resolve-on-end) и не являются дефектами продукта — оставлены как итерации.

## 2. Что доказывает и что НЕ доказывает

**Доказано (runtime, exact staging):** оба MyWork-бандла смонтированы и активны; exact-маршруты отвечают именно
MyWork JSON-конвертом, а не generic-ответом платформы; control-путь отличим; SSE живой; auth/fence/limit-классы
MyWork отвечают собственным JSON; LAN-bind явный; optional-маршруты смонтированы; snapshot отдаёт
`panelState: "unavailable"` — ожидаемо, т.к. в staging нет taskgraph-адаптера (это честная деградация, не пустая
панель; fail-state-рендер клиента — task-36 + P-20/P-24).

**НЕ доказано (границы):** браузерный/визуальный GUI (слоты, локаль, рендер, DnD, focus) — headless-среда не
даёт браузерной сессии; проверены HTML-загрузка и HTTP/comp; ru/en-локаль — статически/юнит-уровнем P-14,
рантайм-переключение — owner-visible после cutover (P-24); lease-инварианты — доменные (HTTP lease-маршрута нет);
taskgraph-адаптер в staging не сконфигурирован (P-20 fake-model закрывает worker-путь отдельно).

## 3. Owner-visible замечания для M3

1. **URL после cutover изменится:** staged/cutover профиль биндит **192.168.31.246:3080** (explicit LAN, без
   wildcard) вместо текущего live `0.0.0.0:3080`. С той же машины GUI будет доступен по
   `http://192.168.31.246:3080/?token=…`; `127.0.0.1:3080` перестанет отвечать. Причина: security posture из
   плана P-19 («concrete LAN address, not wildcard») и удалённый duplicate-remote-путь (ланмод/remote-ui не
   включены). Owner может вернуть `0.0.0.0` отдельным решением после cutover.
2. Optional-маршруты decisions/attention смонтированы и отвечают JSON; 401/403 — MyWork-конверт, не generic.
3. `panelState: unavailable` в staging — нет taskgraph-адаптера; после подключения реального графа/после P-20 это
   ожидаемо изменится; пустой панели без причины нет (fail-state контракт + рендер task-36/4f7fd0f — в
   cutover-тарболлах, т.к. repack от HEAD 93b972e включает `4f7fd0f`).

## 4. Evidence

- `p19-staging/CHECKLIST.md` (harness prep), `manual-diag.log` (реальная матрица ответов), `probe-run.log` /
  `probe-run2.log` (harness-итерации; зафиксированы bugs 302-vs-303 и HEAD/SSE — исправление в probe3),
  `probe3.json`/`probe3.log` (канонический прогон), staging logs: `p19-boot.out.log` (redacted в repo),
  `p17-boot2-report.json` (mount/runtime/preflight), `p17-dumpcfg*.log` (0 stderr), registry (12 bundles, cutover:false).
- Server PID/порт: `p19-boot.pid` (staging, 192.168.31.246:3080); live PID 6796 не тронут.

**Статус: `READY_FOR_REVIEW`.** Дальше: P-20 bounded fake-model rehearsal, P-21 rollback drill, P-22 freeze.
Приёмка — owner; M3 switch — только после P-21 PASS и full REPORT на диске (L-04).

## 5. Re-acceptance после F-20-1 (repack3) — обязательна для cutover

P-20 rehearsal нашёл реальный дефект F-20-1 (`ctx.sessions` без inject ломает любой model request на Cordis 4.1.0).
После fix `6147585` и **repack3** (tarballs HEAD `6147585`) staging переустановлен и перезапущен
(PID 11392, `192.168.31.246:3080`, dump-config stderr 0 B, runtime.registered=true, no-skip).
**P-19 re-probe на repack3: PASS, exit 0, 0 mandatory failures** — `probe4.json` / `probe4.log`.
Артефакты, admissible для cutover: controller `2C5E7A1155D6FE1A0D6A4043D228C7F58BE3AC9EBC77ED6EBA200CA0CE59535F`
(576 532 B), web `9E3729C1048D223A6B9FF3DC9AA5B622CE74641D0DC4F8A48F11EDBE5AB7BB61` (63 687 B; web не менялся между
repack2/repack3). Старый controller SHA `A5FD903A…` — **superseded**, не использовать.
Доказательства: `p20-canary.md` (P-20: completed, 2 requests/6, 28 tokens, metered estimate 11 874, tool executed,
sentinel created; proved orchestration/sizing/tool/budget/charge; NOT provider/checkpoint/usefulness),
`p18-repack.md` §5 (repack3), `p17-execution.md` §6 (reinstall/reboot), `p13-preflight.md` §9 (F-20-1).
Staging оставлен запущенным для финального маркера P-21 (repack3 SHA) до P-22 freeze.
