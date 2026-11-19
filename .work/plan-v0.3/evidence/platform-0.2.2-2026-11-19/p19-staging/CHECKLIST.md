# P-19 staging acceptance — CHECKLIST (шаблон; результатов здесь нет)

> **Этот файл — матрица и инструкция, не приёмка.** Результаты P-19 записывает Lead после прогона
> (`p19-staging/ACCEPTANCE.md` + raw-логи). Срез: E2-prep, task-41. Harness: `.tmp/p19-probe/probe.mjs`
> (gitignored, не в коммите; prep-инструмент). Сырые результаты — только в `.tmp/p19-probe/` и p19-staging-логах.

## 1. Preconditions (проверить до запуска)

- [ ] P-17 execution закрыт: staging поднят из изолированного `DSH_HOME=C:\DSH-Backups\migration-20261119-rc5\home`,
      MyWork-бандлы (`@dsh-mywork/controller`, `@dsh-mywork/web`) активны, **нет** `skipping profile bundle` / disabled-row.
- [ ] Staging слушает **явный LAN** `192.168.31.246:3080` (не `0.0.0.0`, не loopback).
- [ ] Launch-token staging получен из boot-лога (`?token=…` URL); он живёт **только** в env `P19_TOKEN`,
      в файлы/отчёты не пишется (`probe` печатает лишь `token present (redacted)`).
- [ ] Live-профиль `C:\Users\Dmitry\.dsh` не тронут (read-only; SHA256 сверяются в P-21).
- [ ] Никаких мутирующих запросов: harness делает GET/HEAD; единственный POST — документированный
      rejection-прогон `body-limit` (заведомо невалидный JSON, отклоняется по размеру до чтения тела);
      с `--read-only` он пропускается.

## 2. Энумерация маршрутов (источник: `packages/controller/src/web-routes.ts` + дочерние route-модули)

| # | Метод | Путь | Успешный ответ | Ожидаемые отказы |
|---|---|---|---|---|
| 1 | GET/HEAD | `/api/mywork/v1/board/snapshot` | `200 {ok:true,value:BoardSnapshot}`, `cache-control: no-store` | 401/403 (fence), 405 (другие методы), 503 (нет connection), 500 internal |
| 2 | GET | `/api/mywork/v1/events` | `200 text/event-stream`, `retry: 5000`, `: ping` каждые 15 s, кадры `id:`/`data:` | 401/403, 405, 503 busy (лимит стримов) |
| 3 | POST | `/api/mywork/v1/board/moves` | `200 {ok:true,value:...}` | 405 (allow POST), 415, 413 (`payload-too-large`), 400 (`idempotency-key-required`/`invalid-request`), 409/503; fence 401/403 |
| 4 | GET | `/api/mywork/v1/board/evidence?workspaceId&taskId&artifactId` | `200 {ok:true,value}` | 400 invalid-request, 403 forbidden / evidence-kind-not-allowed, 404 not-found, 413, 415, 503; fence 401/403 |
| 5 | GET | `/api/mywork/v1/decisions/pending?workspaceId[&taskId]` | `200` Result-envelope | 400, 409, 503; fence 401/403; **маршрут может быть не смонтирован** (нет decision-команд) |
| 6 | POST | `/api/mywork/v1/decisions/answer` | `200` Result | 405, 400, 403 (`SECURITY_DENIED`), 409 (`GATE_ALREADY_ANSWERED`); fence 401/403; может быть не смонтирован |
| 7 | POST | `/api/mywork/v1/board/attention/resolve` | `200` Result | 405, 415, 413, 400, 503; fence 401/403; может быть не смонтирован |
| 8 | GET | `/api/mywork/v1/decisions/delivery?workspaceId&decisionId` | `200 {ok:true,value:DecisionDelivery\|null}` | 400, 503; fence 401/403; может быть не смонтирован |
| — | GET | `/api/nonexistent` (контроль) | — | generic refusal платформы (`401/403/404`, **не** MyWork JSON) |

**Lease-маршрута в HTTP-поверхности нет** (`web-routes.ts`/дочерние модули): lease — доменный/runtime-инвариант,
проверяется P-17/P-19 evidence (zero staged ops/open claims/stale leases), не HTTP-пробой.

Отличительный признак «маршрут смонтирован»: ответ — **MyWork JSON envelope** (`content-type: application/json`,
`{ok:true,value}` или `{ok:false,error:{code,message}}`). Ответ платформы «generic» — `text/plain`/пустой
`401 unauthorized`; на старом runtime (0.2.0-rc.2, controller не смонтирован) **все** MyWork-пути неотличимы от
контроля — это и проверяет дискриминатор (см. §4).

## 3. Матрица проверок (check | команда | ожидание | evidence)

| # | check | команда | expected | evidence location |
|---|---|---|---|---|
| C0 | control: unknown path не отвечает MyWork-envelope | `P19_TOKEN=… node .tmp/p19-probe/probe.mjs --base http://192.168.31.246:3080 --json` | classification `generic-*` | `p19-staging/probe.json` |
| C1 | snapshot GET → MyWork JSON `{ok:true,value}` | там же | `mywork-envelope`, 200 | `p19-staging/probe.json` |
| C2 | snapshot HEAD → JSON-headers без тела | там же | 200, `application/json` | `p19-staging/probe.json` |
| C3 | evidence GET (sentinel ids) → MyWork JSON-отказ (маршрут смонтирован) | там же | `mywork-refusal` (400/403/404/413/415/503) | `p19-staging/probe.json` |
| C4 | moves GET/HEAD → 405 JSON + `allow: POST` (без мутации) | там же | 405 `mywork-refusal` | `p19-staging/probe.json` |
| C5 | moves POST oversized invalid body → 413 | там же (без `--read-only`) | 413 `payload-too-large` | `p19-staging/probe.json` |
| C6 | SSE: headers + `retry:` + heartbeat `: ping` | там же (`--sse-wait-ms 16000`) | `event-stream`, retry, heartbeat | `p19-staging/sse.log` |
| C7 | missing auth → 401 | там же | 401 (JSON-отказ MyWork или generic) | `p19-staging/probe.json` |
| C8 | foreign Host → 401/403 | там же | 401/403 | `p19-staging/probe.json` |
| C9 | foreign Origin → 401/403 | там же | 401/403 | `p19-staging/probe.json` |
| C10 | LAN bind explicit (не wildcard) | там же (Windows `Get-NetTCPConnection`) | `192.168.31.246`, не `0.0.0.0`/`::` | `p19-staging/listener.txt` |
| C11 | optional routes (decisions/pending, delivery, attention HEAD) | там же | `mywork-refusal` (или `route-not-mounted` — фиксируется) | `p19-staging/probe.json` |
| C12 | крайние маршруты `?`/двойные параметры не 500 | ручные команды Lead | 400 `invalid-request`, не 500 | `p19-staging/probe.json` |
| C13 | token не утёк в вывод/логи | любой прогон | только `present (redacted)` | review логов |
| C14 | panel без controller: fail-state, не тишина (unit уже P-13; staging — по возможности) | см. P-13 evidence + staging probe | named fail-state | `p25p28-ui.md`, P-13 |

Вердикт P-19: `READY_FOR_REVIEW`/`BLOCKED` (owner acceptance) — записывает Lead; harness возвращает exit 0 только
если **все mandatory** checks PASS.

## 4. Режимы harness и dry-run

- `--base <url>` — обязательный; `--token-from-env P19_TOKEN` (имя env можно переопределить).
- `--read-only` — пропускает единственный POST (body-limit); GET/HEAD только.
- `--discriminator-only` — проверяет **только** дискриминатор: каждый MyWork-путь должен классифицироваться
  ровно как control. Используется для dry-run на старом runtime.
- `--json` — машинный отчёт (для `p19-staging/probe.json`); `--sse-wait-ms` — бюджет ожидания heartbeat.

**Dry-run на старом live 0.2.0-rc.2 (127.0.0.1:3080, controller НЕ смонтирован), read-only:**
команда `node .tmp/p19-probe/probe.mjs --base http://127.0.0.1:3080 --discriminator-only --read-only`;
наблюдение (см. `.tmp/p19-probe/dryrun.txt`, не в коммите): control = `generic-unauthorized` (HTTP 401), и все
8 MyWork-путей классифицированы **идентично** control — дискриминатор подтверждён; старый runtime MyWork-маршрутов
не отвечает. Это **не** результат приёмки.

## 5. Что harness НЕ доказывает

- Не заменяет GUI/браузерную проверку (слоты/локали/SSE-рендер/скриншот) — Lead/ручная часть P-19.
- Не проверяет доменную корректность snapshot/decision содержимого (только транспорт/классификацию).
- Не проверяет lease-инварианты (нет HTTP-маршрута; P-17/P-21 evidence).
- Не доказывает HTTPS/TLS/remote-постуру сверх LAN-bind; pairing/remote — отдельные owner-checks.
- Секреты: token/cookie никогда не печатаются (redaction); в evidence допускается только digest/наличие.

## 6. Остаточные блокеры для P-19 (на момент prep)

1. P-17 execution ещё не закрыт (staging boot/install) — без него C0–C14 не запускаемы; harness готов.
2. Launch-token staging будет в boot-логе после P-17; до этого `P19_TOKEN` недоступен (harness корректно
   классифицирует отсутствие токена и падает по mandatory auth-checks, а не тихо зеленеет).
3. Runtime-checkout чинит F-17-1 (mount ordering) и m0-gates — stale subagent rows; после них список смонтированных
   optional-маршрутов уточнить (C11).
