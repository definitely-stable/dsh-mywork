# Stage 5 remainders — T17/T09/T10 safe closure (2026-11-26)

**Кампания:** 31. **План:** [31-STAGE5-REMAINDERS-CLOSURE-2026-11-26.md](../../31-STAGE5-REMAINDERS-CLOSURE-2026-11-26.md).
**База:** ветка `stage5/board-surface`, HEAD `b619b26`; срез продолжает незакоммиченное
дерево, зафиксированное в [pre-baseline.txt](pre-baseline.txt).
**Статус:** implementation slice; приёмка — за владельцем. Stage 5 не закрыт.

## 1. Что сделано

### T17 — операторский и диагностический контур

- **Export coherence:** `MyWorkStore.snapshot()` (`BEGIN DEFERRED`) и опциональный
  `EvidenceStore.snapshot`; `exportEvidenceBundle` читает artifacts и audit одной
  транзакцией, возвращает `coherent` и `unscannedBinary`. Binary-тела не выдаются за
  text-scanned.
- **Strict verifier:** `readEvidenceExportBundle` — единственный parser manifest:
  schema, размеры, идентификаторы, kind, дубликаты, hashes, path containment по всем
  сегментам, redacted invariant, audit shape и secret scan; `bundleDigest` канонический.
- **Repair:** dry-run больше не делает WAL checkpoint; commit — после backup, с
  фактическим `busy`/`complete`.
- **Retention safe subset:** `planRetention`/`applyRetention` — terminal board ops,
  delivered outbox, inbox dedup; unresolved board ops, pending decisions, artifacts и
  audit перечислены в `held` и не удаляются. Commit backup-first; dry-run ничего не
  пишет.
- **CLI:** `scripts/mywork-ops.mjs` — `export`, `verify-export`, `backup`, `repair`,
  `retention`. Read-команды работают со снимком; write-команды требуют `--commit`,
  пустой backup-каталог и отказывают при живом controller lease. Backup содержит оба
  `*.sqlite` и manifest с SHA-256.
- **Doctor:** `storage.schema`, `execution.attempts/review-path/integration/
  integration-approval/evidence/verification`, `runtime.node` warning вне линии 24;
  `profile.fingerprint` — честный `unknown`, не `ok`. Doctor не мутирует store.

### T09 — границы и operator path

- `WorkAcceptancePort.rerequest` проверяет binding просроченного решения на attempt,
  durable `attempt.work_type` и оборачивает expiry sweep в typed refusal.
- `POST /api/mywork/v1/work-acceptance/rerequest` — строгий envelope, fence,
  CAS/replay/status mapping; маршрут монтируется только при наличии handler.
- `Config.enforceVerification` — глобальный opt-in (default off), doctor показывает
  effective mode. Глобальное включение остаётся D-31-5.

### T10 — deep link и published evidence

- Published evidence (`artifact_publish`) уже сливается в `card.evidence`; добавлен
  timestamp `data-mw-evidence-at`.
- Deep link на карточку, которой нет в snapshot, показывает честное notice
  «нет на этом снимке» и не очищает focus lane; persisted focus не перетирает URL.

## 2. Проверки

| Проверка | Результат |
|---|---|
| `tests/evidence-export.test.mjs` | 5/5 PASS (coherence, binary unscanned, strict rejects, colon/PEM/audit edges) |
| `tests/storage/read-snapshot.test.mjs` | 2/2 PASS (snapshot isolation, no nesting/async) |
| `tests/controller-retention.test.mjs` | 5/5 PASS (safe families, backup-first, artifacts/audit held, rollback, live-path) |
| `tests/controller-repair.test.mjs` | 3/3 PASS (dry-run без checkpoint, commit, allocation mismatch) |
| `tests/work-acceptance-routes.test.mjs` | 5/5 PASS (envelope, statuses, sanitized 500) |
| `tests/mywork-ops.test.mjs` | 7/7 PASS (snapshot reads, dry-run, backup, live lease, sanitized errors) |
| `tests/t09-remainders.test.mjs` | 3/3 PASS (non-diff, verification evaluator, expiry hardening) |
| `tests/board-mount.test.mjs` | 9/9 PASS (routes, doctor, verification mode) |
| `tests/web-p28-ui.test.mjs` | 5/5 PASS (deep-link notice, evidence timestamp) |
| `tests/work-finish.test.mjs` + `work-types-e2e` + `worker-flow` | 132/132 PASS в общем focused-прогоне |
| typecheck | все 15 пакетов (`tsc --noEmit`) clean |
| **canonical gate** | `gate-exit=0` на pinned Node `24.22.1`; runtime PASS, typecheck, build, smoke, **tests 2789/2789**, fail/cancelled/skipped 0, plan citations PASS (`scope=full`), ledgers PASS. Log: [gate/check.log](gate/check.log) |
| source fingerprint | 613 source-файлов, aggregate `7bc5719edb4cf33c0d7b86e6e93dd310fba7a06d1cef204eaa4a0d461db201e2`; список — [gate/source-fingerprint-post.txt](gate/source-fingerprint-post.txt) |

Полный canonical gate запускался через `cmd /c` (PowerShell-обёртка ранее возвращала
`1` из-за stderr, хотя шаги и тесты были зелёными); authoritative результат — `0`.
Fingerprint снят после gate; `.work/evidence` и `.claude/` в него не входят. Изменений
кода после gate не было — только этот REPORT и артефакты gate.

### 2.1. Независимое ревью и delta

Первое read-only ревью: **CHANGES REQUIRED** — 3 BLOCKER, 7 MAJOR, 13 MINOR, 2 NIT.
Все BLOCKER и MAJOR закрыты до финального gate; ключевые MINOR тоже.

| Находка | Исправление |
|---|---|
| B1 lease читался из controller.sqlite | `readLiveLease` читает registry (где `createLeaseStore(registry)`); CLI-тест вставляет lease в registry |
| B2 Windows `:` в artifact id ломал export | payload-файл называется SHA-256 id; artifactId остаётся в manifest; тест с `review-verdict:R-1:r1` |
| B3 PEM body оставался после redaction | `SECRET_PATTERNS` режет полный PEM-блок, а truncated fallback — до конца текста; тест проверяет и complete, и broken block |
| M4 audit extras/nested secrets | `readClosedRecord` + сохранение валидированной записи, не raw item; тест extra/nested |
| M5 unbounded manifest/artifact reads | `readBoundedFile` со `statSync`/bounded read; лимиты manifest/artifact |
| M6 export мог создать bundle, который сам не проходит verify | preflight count/sum/largest до загрузки bytes + проверка post-redaction размера каждого body и суммы |
| M7 partial retention reports rolled-back rows | counts коммитятся только после `store.transaction`; rollback-тест с trigger |
| M8 `backupPath` мог быть live DB | публичный `backupPath` удалён: commit всегда создаёт свежий `controller.sqlite` в `backupDir`; live-path rejected; CLI держит свой backup в отдельном `apply/` |
| M9 doctor `ok` для отсутствующих источников | store/reader/registry → warning/unknown; schema `allocations=unknown` |
| M10 deep link на пустой доске не рендерился | notice вынесен из `empty`-ветки, условие по всем зонам; тест пустой доски |
| MINOR | snapshot async guard, board-clock timestamp, deep-link persist key на каждый task id, non-throwing `service.doctor`, unresolved count без cutoff, registry→repair schema witness + known при allocation mismatch, strict attempt binding, shared LEASE_LOST→503, stale docblocks, CLI sanitized errors/no empty home |

Финальный gate после исправлений — `gate-exit=0`, **2789/2789**; evidence — этот каталог.

## 3. Что остаётся открытым (owner-gated)

- **D-31-1 Import:** не реализован. Восстановление — из coherent DB backup; evidence
  bundle остаётся redacted export/verify, не authoritative import.
- **D-31-2 Destructive retention:** artifacts/audit не удаляются. Нужен legal-hold
  предикат на `artifact_publish`, review packages, HumanDecision, context snapshots и
  unresolved operations, плюс окно/quarantine.
- **D-31-3 Doctor:** profile fingerprint drift и quota failures не имеют read-only
  источника; `unknown`/owner-gated.
- **D-31-4 T10:** archived deep link неразличим без server-side признака архива;
  live browser acceptance — за владельцем.
- **D-31-5 Verification:** `enforceVerification` default off; structured producers для
  research/analysis/non-git-ops и per-type allowlist остаются backlog.

## 4. Границы

T05-остаток, T11 performance, T12 a11y, T14 legacy import, T19 packaging/cutover,
T20 Stage 5 closure и plugin-market publication этим срезом не закрываются. Любой
«PASS» выше относится к тестам/exit-кодам, а не к приёмке владельца.


