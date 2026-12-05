# 31 — Stage 5: закрытие остатков T17/T09/T10 и зелёная граница, 2026-11-26

> **Ревизия 2026-11-26 (subagent review).** Исходный v0.3 правильно фиксировал срез, но
> переоценивал достижимость import, retention и CLI в одном проходе. Настоящая версия
> сохраняет анализ и делит кампанию на **безопасное закрытие** и **owner-gated остаток**:
> destructive-удаление артефактов/audit, authoritative import и profile/quota doctor
> не выдаются за закрытые. Все изменения и причины — в §9.

**Goal:** довести уже реализованный в рабочем дереве срез (T17 doctor/export/repair/publish,
T09 non-diff/no-worktree/verification/expiry, T10 deep link/published evidence) до
проверяемого, документированного и воспроизводимого состояния: исправить когерентность
export, закрыть безопасную часть retention/CLI/doctor, активировать только те проверки,
которые действительно доказаны, обновить план/README/evidence и пройти полный канонический
гейт на закреплённом Node 24.22.1. Import, удаление артефактов/audit и doctor-проверки без
источника данных остаются открытыми и требуют решения владельца.

**Architecture:** не вводить второй framework и второй authority. Все работы идут поверх
существующих `MyWorkStore`, `ArtifactStore`, `AuditLog`, `board_operation`,
`artifact_publish`, `HumanDecision` и `MigrationAllocator`. Destructive-операции —
backup-first, dry-run by default, explicit commit, unknown schema fail-closed. Чтение для
операторских команд — с когерентного снимка, а не с живого writer'а.

**Spec:** [24 §T17/T09/T10](24-STAGE5-CONTINUATION-2026-11-02.md), [план 28](28-FULL-T09-2026-11-08.md),
[кампания 29 REPORT](evidence/platform-0.2.2-2026-11-19/REPORT.md), [README](../../README.md).
ADR028 в рабочем дереве **отсутствует** (в `docs/decisions` только ADR-029…031, в
`.work/plan-v0.3/adr` — ADR-029…037); ссылаться на несуществующий файл и редактировать его
нельзя. ADR-029…031 — Proposed, не adopted.

**Дата:** 2026-11-26 (Asia/Yekaterinburg). **Статус:** план следующего среза; приёмка
принадлежит владельцу. Пункты с пометкой **[owner-gated]** не начинаются без явного решения.

---

## 1. Анализ текущей стадии

### 1.1. Что уже принято и не переписывается

| Слой | Состояние | Доказательство |
|---|---|---|
| Foundation + execution pipeline | admission → claim → worktree → context snapshot → session → settle, review, integration, human gates | README, тесты `admission-*`, `worker-*`, `review-*`, `integrator-*` |
| Stage 5 T05/T07/T08 | human decisions, resolve-attention, stop-and-cancel, delivery/yield | план 24 §1.1, evidence 25/26/27 |
| Full T09 (объявленный объём) | 6 work types, non-Git integration paths, publish/manual-receipt, work-acceptance | план 28, E2E `work-types-e2e` 12 сценариев |
| Platform migration | DSH `0.2.2-rc.5`, cutover и post-cutover | кампания 29 REPORT, P-23/P-24 |
| T10 facts/session links/evidence route | батчевые facts, live session links, bounded evidence | план 26/24 §1.1 |

### 1.2. Что лежит в рабочем дереве (незакоммиченный срез, 2026-11-26)

45 modified + 11 untracked на момент снятия baseline; новых тестовых наборов — 4.
После снятия baseline добавился `pre-baseline.txt`, поэтому текущий `git status` показывает
12 untracked; учитывать только через `git status --untracked-files=all`. Срез реализует:

- **T17 doctor**: `packages/controller/src/doctor.ts`, `GET /api/mywork/v1/doctor`,
  `MyWorkController.doctor()`, `attachOperationalDiagnostics`, проверки runtime/sqlite/
  storage/lease/taskgraph/catalog/board pending/decisions. Model-request diagnostics
  приходят не из `doctor.ts`, а из `MyWorkController.modelRequestDiagnostics()`
  (`packages/controller/src/index.ts:2308-2346`); это надо учитывать при формулировке
  «doctor выводит model-request».
- **T17 export**: `packages/evidence/src/export.ts` — versioned manifest, redaction,
  `originalHash` vs `exportedHash`, path containment, secret scan, `verifyEvidenceExport`;
  `coherentSqliteBackup`; `walCheckpointPassive`.
- **T17 repair**: `packages/controller/src/repair.ts` — dry-run/commit, unknown schema refusal,
  terminal board-op pruning, corrupt placement removal, WAL checkpoint result.
  Важно: `repairDerivedProjections` в dry-run всё равно вызывает `walCheckpointPassive`
  (`repair.ts:124-126`), а это PRAGMA, а не «нулевая запись»; см. §9, находка R-2.
- **T17 publish route**: `POST /api/mywork/v1/evidence/publish`, общий `http-envelope.ts`,
  строгий envelope/fence/CAS/replay.
- **T09**: `non-git-ops` execution `no-worktree` (ADR028:403), non-diff review path,
  `evaluateStoredVerifications` + `enforceVerification` (opt-in), expiry re-request
  `WorkAcceptancePort.rerequest`.
- **T10**: published evidence из `artifact_publish` в карточке, deep link `?task=`/`#task=`,
  `parseDeepLinkTaskId`, `selectCard`.

Проверено на текущем дереве:

- `pre-baseline.txt` фиксирует **12/12 PASS** (T09 remainders, repair, export, publish) и
  **163/163 PASS** (worker/work-types/launch/web/board/scheduler/target).
- прямой `tsc --noEmit` по всем 15 пакетам — без диагностик; `check-runtime` на pinned
  Node — PASS (Node 24.22.1, SQLite 3.53.4, WAL-reset safe).
- окружение: системный `node v26.13.1`; portable pinned Node **уже есть**:
  `.tmp/toolchain/node-v24.22.1-win-x64/node.exe`, версия `v24.22.1`. Утверждение
  исходного плана «pinned Node на PATH отсутствует» верно только для PATH, но не для
  репозитория: загрузка не нужна.
- На 2026-11-26 ~17:38 в рабочем дереве **уже выполнялся полный `workspace check`** на
  pinned Node (`.tmp/checks/26344/`, процессы `with-build-lock` → `workspace.mjs check`).
  Пока он идёт, нельзя запускать второй build/test/gate: `tsdown` с `clean: true` удаляет
  `packages/*/lib`, и параллельный прогон получает ложные `missing build output`.
  Повторный reviewer-прогон 12/12 прошёл; 163/163 в этот момент воспроизвести нельзя —
  это коллизия сборки, а не падение тестов. Ждать завершения активного gate и брать его
  лог как baseline, а не запускать свой.

### 1.3. Что остаётся открытым после этого среза

1. **T17 import отсутствует, и в исходной формулировке нереализуем безопасно.**
   `ArtifactStore.put()` открывает собственную транзакцию на каждый артефакт
   (`packages/evidence/src/store.ts:126-133`), поэтому «put + audit в одной транзакции»
   через публичные `ArtifactStore`/`AuditLog` невозможно. Manifest v1 не содержит
   `correlationId` (обязателен для `ArtifactPutRequest`, `packages/contracts/src/artifact.ts:173-194`)
   и `causationId`; `putArtifact` ставит `createdAt = now` (`artifacts.ts:133-183`), а не
   исходное время. Импорт audit в `audit_events` — это не derived-copy, а дописывание
   чужой authoritative history; позиции, ссылки на отсутствующие task/attempt/review и
   `artifact_publish` при этом не сохраняются. Подробный разбор — §9, B-1.
2. **T17 retention не оркестрирован, а destructive-часть не имеет legal hold.**
   Есть примитивы (`pruneOutbox`, `pruneInboxDedup`, `pruneAuditEvents`,
   `listArtifactDeletionCandidates`, `pruneArtifacts`, board pruning), но:
   кандидаты артефактов проверяют только tombstone + audit (`artifacts.ts:358-365`) и не
   знают о `artifact_publish`, review package, HumanDecision, context snapshot/checkpoint;
   `pruneAuditEvents` снимает единственную защиту артефактов (`storage/src/retention.ts:108-118`);
   production-пути, который ставит tombstone, нет. Удаление артефактов/audit в этом срезе
   должно быть **owner-gated**, а не «включено по умолчанию».
3. **T17 CLI отсутствует.** Экспорт/импорт/repair/backup доступны только как библиотеки или
   HTTP publish; оператор не имеет локального безопасного входа. Простое «открыть store с
   теми же migrations, что `apply()`» неверно для dry-run: `openStore` всегда применяет
   миграции (`storage/src/store.ts:118-145`), а allocator пишет в registry
   (`migration-allocator.ts:270-309`); `repair` dry-run ещё и делает checkpoint. Нужен
   snapshot/read-only режим и явная проверка live lease.
4. **T17 doctor неполон по §T17:** нет schema journal/allocations, profile fingerprint drift,
   явных missing seams (`reviewPath`/`integration`), quota failures; `runtime.node` не
   сигнализирует отклонение от pinned-линии. При этом:
   - `storage.schema` и `execution.seams` **закрываемы** на существующих surface'ах
     (`app.attempts.missing`, `app.integration.missing`, `app.reviewPath.missing`,
     `app.evidence`, `store.migrations`, `KNOWN_ALLOCATED_MIGRATION_NAMES`);
   - profile fingerprint drift **не имеет read-only источника** в controller;
   - quota failures **не существуют** в текущих model-request diagnostics (там book/usage/
     retries/rates/wall-time/provider, `model-request.ts:1292-1318`), поэтому `quota` —
     `unknown`/owner-gated, не выдуманный `ok`.
5. **T09 activation:** `enforceVerification` нигде не включается в `apply()`; в `Config`
   (`index.ts:1087-1162`) такого поля нет, `createMyWorkApplication` его не получает.
   Глобальный boolean не может быть «только для code»; для code-only нужен per-type
   allowlist или отдельный provider. Старые комментарии в `integration.ts` всё ещё
   описывают «acceptance: none» (`integration.ts:728-737`).
   `WorkAcceptancePort.rerequest` имеет application-метод, но нет HTTP/CLI-пути; перед
   публикацией route нужно закрыть дыру: `rerequest` не проверяет, что `attemptId`
   совпадает с `bindings.attemptId` просроченного решения и что `workType` совпадает с
   durable `attempt.work_type` (`work-acceptance.ts:627-689`).
6. **T10:** deep link и published evidence уже реализованы и покрыты:
   `parseDeepLinkTaskId`/`createBoardViewStore` (`packages/web/src/client/index.ts:65-98,326-329`),
   слияние `artifact_publish` в `card.evidence` (`board-facts.ts:510-540`), UI-список с
   kind/availability (`view.ts:1331-1375`), тест `board-facts.test.mjs:776-822`.
   Остаётся не «сделать заново», а: (а) timestamp в списке evidence; (б) честное notice
   для deep link, которого нет в snapshot; (в) browser-level acceptance, который в этом
   срезе не автоматизируется. «Archived» отличить невозможно: в `BoardCard`/`BoardSnapshot`
   нет признака архива (`contracts/src/board.ts:715-786,805-834`), а snapshot содержит
   только видимые зоны.
7. **Документация/evidence:** README и план 24 §1.1 не отражают срез; нет evidence REPORT;
   нет решения по ADR028 deviation (файла ADR028 нет) и по opt-in verification.
8. **Гейт:** полный canonical check на pinned Node ещё не зафиксирован на этом дереве;
   текущие focused-прогоны — не замена. Активный gate нужно дождаться и записать, а не
   запускать второй.

### 1.4. Вывод

Срез не «начинать заново», а **закрывать безопасную часть**. Порядок:
W0 baseline → W1 когерентный/строгий export → W3 retention без artifact/audit deletion →
W4 CLI на snapshot'е → W5 T09 hardening/route → W6 T10 остаток → W7 doctor closure →
W8 docs/evidence → W9 full gate/review. W2 import выполняется только после решения
владельца D-31-1; destructive retention — только после D-31-2. T05-остаток и
T11/T12/T14/T19/T20 остаются следующим кампаниям; этот план их не смешивает.

---

## 2. Границы и инварианты

**В scope (M1 — безопасное закрытие):**

- T17 export: когерентный snapshot чтения, строгая проверка manifest, честный отчёт о
  binary/unscanned, исправление текущих export-тестов.
- T17 repair: dry-run без checkpoint (или checkpoint только на commit), backup-first commit,
  unknown schema refusal; существующая логика не переписывается.
- T17 retention: план и commit только для terminal board ops, delivered outbox, inbox dedup;
  artifact/audit deletion — нет.
- T17 CLI: export, verify-export, backup (registry+controller), repair, retention
  (безопасные семейства); import — только если D-31-1 разрешит derived-copy.
- T17 doctor: schema journal/allocations, missing seams, runtime.node warning; profile/quota —
  unknown/owner-gated.
- T09: конфиг `enforceVerification` (default off) + doctor-отчёт; hardening `rerequest`;
  HTTP route (после hardening); обновление stale docblock.
- T10: timestamp evidence, deep-link notice «нет на этом snapshot», browser-level — owner.
- Документация, evidence REPORT, полный gate, независимое ревью.

**Не в scope / [owner-gated]:**

- Authoritative import (восстановление оригинальных artifact id/audit/positions) и audit
  import; полное восстановление state — только из coherent DB backup.
- Удаление артефактов и audit (`pruneArtifacts`, `pruneAuditEvents`, tombstone marking).
- Profile fingerprint drift и quota failures как настоящие doctor-проверки без источника.
- «Archived» deep-link сценарий и live browser acceptance.
- T05 сквозная model-цепь; T11 performance; T12 a11y; T14 legacy import; T19 cutover;
  T20 Stage 5 closure; plugin-market publication (D-08).
- Новый scheduler/lease/store, второй composition root, прямой SQL вне repair/retention.

**Инварианты (нарушение = BLOCKER):**

1. Doctor **не мутирует** store/profile; никаких init/repair/checkpoint в read path.
2. Import (если разрешён) создаёт **только derived copies** и не пишет `audit_events`;
   authoritative history не перезаписывается и не дополняется чужой историей.
3. Destructive-операция по умолчанию — dry-run; commit только явным флагом и только после
   coherent backup; без backup commit невозможен по типу API.
4. Dry-run не пишет **domain rows**; открытие store с миграциями/allocator для dry-run
   запрещено — используется когерентный снимок. `repair` dry-run не делает checkpoint.
5. Redacted export нельзя выдавать за original: `originalHash != exportedHash`; import
   redacted допускается только как derived copy с явным флагом. Binary bodies не
   сканируются и честно report'ятся как `unscanned`; export не называется «secret-free».
6. Pending/unresolved state, open HumanDecision, published artifacts, review/attempt
   evidence и recovery evidence **не удаляются**. Пока нет legal-hold таблицы/предиката,
   удаление артефактов/audit запрещено.
7. Один writer на store; CLI write-команды отказывают при live lease. Read-команды
   работают со снимка. `--allow-live` для мутаций не существует.
8. Все новые команды проходят через существующие application/domain/authority функции;
   прямой SQL — только в repair/retention, где это projection/retention и есть typed report.
9. Один framework и один authority; никаких новых зависимостей для UI/CLI.

---

## 3. Работы

### W0 — Baseline, toolchain и фиксация дерева

**Цель:** воспроизводимая граница до изменений, без перезаписи чужого WIP и без гонки с
активным gate.

- [ ] W0-1. Проверить существующий `.work/plan-v0.3/evidence/stage5-remainders-2026-11-26/pre-baseline.txt`
      (HEAD `b619b26`, 45 modified + 11 untracked, 12/12 и 163/163, pinned check PASS).
      Не перезаписывать его; дополнять только append-only, если нужен новый факт.
- [ ] W0-2. Зафиксировать `git status --porcelain --untracked-files=all`, `git diff --stat`,
      список untracked в `pre-baseline.txt`/`baseline-extra.txt`. Не делать
      `reset/clean/stash`; WIP считается входом среза.
- [ ] W0-3. Если активный `workspace check` ещё идёт — **дождаться** его завершения и
      скопировать `.tmp/checks/<pid>/` (runtime/typecheck/build/smoke/tests/plan/ledgers)
      в evidence. Не запускать второй build/test. Если он уже завершён — взять его totals.
- [ ] W0-4. Toolchain: pinned Node уже есть по пути
      `.tmp/toolchain/node-v24.22.1-win-x64/node.exe` (`v24.22.1`, SQLite 3.53.4,
      `check-runtime` PASS). Использовать exact path; не выдавать системный Node 26 за
      production gate. `npm_execpath` → corepack pnpm 12.4.2; `TEMP/TMP` — вне репозитория.
- [ ] W0-5. Проверить, что `.tmp/`, `lib/`, `.claude/` и runtime-базы не попадут в commit;
      определить staging-список. `.claude/` — чужой untracked, не коммитить.
- [ ] W0-6. Записать в baseline: активный gate уже был; повторный 163/163 не выполнялся,
      чтобы не пересекаться со сборкой. Это ограничение наблюдения, не PASS.

**Acceptance:** baseline существует и дополнен; HEAD/status/totals записаны; ни один
существующий файл не потерян; нет параллельного build/test.

### W1 — T17 export: когерентность и строгая проверка

**Files:** `packages/storage/src/store.ts` (add read snapshot), `packages/storage/src/index.ts`,
`packages/evidence/src/store.ts`, `packages/evidence/src/export.ts`,
`packages/evidence/src/index.ts`, `tests/evidence-export.test.mjs`,
`tests/storage/read-snapshot.test.mjs` (create).

**Проблема:** `exportEvidenceBundle` читает artifacts и audit через `store.read`
(`export.ts:148-156`), а `read()` не открывает транзакцию: каждая SQL-команда — отдельный
read; writer между ними даёт несогласованный bundle. Комментарий «coherently via read()»
неверен (`storage/src/store.ts:59-80`).

**Interfaces (P):**

```ts
// storage
export interface MyWorkStore {
  /** Optional BEGIN DEFERRED read snapshot: one consistent view, no write lock, no disk I/O inside. */
  snapshot?<T>(body: (reader: SqlReader) => T): T
}
// evidence
export interface EvidenceStore {
  read<T>(body: (reader: SqlReader) => T): T
  snapshot?<T>(body: (reader: SqlReader) => T): T
}
export interface EvidenceExportResult {
  // ...existing
  readonly coherent: boolean // true only when read through a real snapshot
}
export interface EvidenceExportBundle {
  readonly manifest: EvidenceExportManifest
  readonly artifacts: ReadonlyMap<string, Uint8Array>
  readonly bundleDigest: string
}
export function readEvidenceExportBundle(bundleDir: string): EvidenceExportBundle
export function verifyEvidenceExport(bundleDir: string): EvidenceExportVerification
```

- [ ] W1-1. Добавить `MyWorkStore.snapshot()`: `BEGIN DEFERRED`, read-only statements,
      `COMMIT`/`ROLLBACK` в `finally`, без `BEGIN IMMEDIATE`; не удерживать write lock.
      `EvidenceStore.snapshot` — структурный optional; `exportEvidenceBundle` использует
      `snapshot` и ставит `coherent: true`; без него — `read` и `coherent: false`.
- [ ] W1-2. `readEvidenceExportBundle` — единственный parser manifest: `verifyEvidenceExport`
      делегирует ему и возвращает counts; import (W2), если будет, использует только его.
      Не парсить manifest дважды с разными правилами. `bundleDigest` — SHA-256 канонического
      manifest (artifacts, отсортированные по `artifactId`, с `exportedHash`/`path`) плюс
      фактические hash'и файлов; один и тот же bundle даёт один digest на всех платформах.
- [ ] W1-3. Строгая валидация manifest v1: schema, `exportedAt`, массивы, верхние границы
      (entries/bytes), `artifactId` по `EVIDENCE_ID_SHAPE` и `MAX_ID_LENGTH` (64),
      `kind` из `ARTIFACT_KINDS`, `workspaceId`/`contentType`/`createdAt`, `size` =
      длине файла, `originalSize >= size`, `exportedHash` = hash файла, `redacted` flag,
      `redacted=true ⇒ originalHash != exportedHash`, дубликаты `artifactId`/`path`
      запрещены, `path` без absolute/`..`/symlink в **каждом** сегменте (realpath containment).
      Audit entries валидировать `validateAuditEntry` (schema/type/ids/time), дубликаты
      `auditId` запрещены.
- [ ] W1-4. Secret scan: только text-like (`tryDecodeUtf8`) тела и audit; binary не
      сканируется. Вернуть/записать `unscannedBinary` count; README и evidence REPORT
      говорят «redaction is best-effort for text, binary is copied byte-for-byte», а не
      «secret-free».
- [ ] W1-5. Test: concurrent writer + `snapshot` видит одно состояние (writer commit между
      двумя `all` не попадает в snapshot); `read` fallback даёт `coherent:false`; strict
      verifier rejects id/kind/duplicate/oversize/negative time/binary hash; symlink parent
      (skip on Windows if symlink creation is not permitted, record skip); redacted hash
      invariant; audit duplicate/conflict.
- [ ] W1-6. `exportEvidenceBundle` не пишет file до закрытия snapshot; disk I/O — после
      `COMMIT`; outDir создаётся один раз; ошибка записи не оставляет частичный manifest
      (atomic temp+rename уже есть, `export.ts:80-84`).

**Acceptance:** `tests/evidence-export.test.mjs` и `tests/storage/read-snapshot.test.mjs`
PASS; export на реальном store имеет `coherent:true`; verify rejects перечисленные
искажения; binary/unscanned честно отражён; публичная сигнатура `verifyEvidenceExport`
совместима с текущими тестами.

### W2 — T17 import: только derived-copy, только после D-31-1 **[owner-gated]**

**Решение D-31-1 (владелец):** выбрать один вариант:

- **A. Не реализовывать import в этой кампании** (T17 import остаётся открытым; export/
  backup — достаточный операторский путь). Это самый безопасный default.
- **B. Derived-copy import** (рекомендуется, если import нужен): bundle v1 читается как
  копия evidence, оригинальные id/audit не восстанавливаются; каждая копия имеет
  `imp-…` id и запись в `artifact_import`; audit не импортируется.
- **C. Authoritative restore** — только из coherent DB backup, не из evidence bundle;
  отдельная кампания, не этот план.

Без выбора A/B/C W2 **не начинать**. Ниже — спецификация B; A означает, что W2
заменяется записью «import: not implemented, owner decision A» в README/REPORT.

**Files (B):** `packages/evidence/src/import-schema.ts` (create),
`packages/evidence/src/import.ts` (create), `packages/evidence/src/index.ts`,
`packages/controller/src/app.ts` (allocated migration key `artifact-import`),
`packages/evidence/src/schema.ts` (only if the base evidence list must expose the schema),
`tests/evidence-import.test.mjs` (create).

**Interfaces (P):**

```ts
export const ARTIFACT_IMPORT_SCHEMA_NAME = 'artifact-import'
export function createArtifactImportMigration(version: number): Migration

export interface EvidenceImportOptions {
  readonly bundleDir: string
  readonly store: EvidenceStore
  readonly dryRun?: boolean // default true
  readonly allowRedacted?: boolean // default false
  readonly clock?: EvidenceClock
}
export interface ImportArtifactPlan {
  readonly sourceArtifactId: string
  readonly derivedArtifactId: string
  readonly sourceHash: string // manifest originalHash
  readonly exportedHash: string
  readonly redacted: boolean
  readonly kind: ArtifactKind
  readonly workspaceId: string
  readonly contentType: string
}
export interface EvidenceImportPlan {
  readonly schema: string
  readonly bundleDigest: string
  readonly artifacts: readonly ImportArtifactPlan[]
  readonly conflicts: readonly string[]
  readonly redacted: number
  readonly skipped: number
  readonly auditExported: number
  readonly auditImported: 0
  readonly auditReason: 'authoritative-audit-not-imported'
}
export interface EvidenceImportResult {
  readonly plan: EvidenceImportPlan
  readonly applied: boolean
  readonly imported: number
  readonly skipped: number
}
export function planEvidenceImport(options: EvidenceImportOptions): EvidenceImportPlan
export function importEvidenceBundle(options: EvidenceImportOptions): EvidenceImportResult
```

**Правила:**

- [ ] W2-1. Derived id: `imp-` + `sha256(bundleDigest + '\0' + sourceArtifactId + '\0' + exportedHash).slice(0,32)`
      (36 chars, `EVIDENCE_ID_SHAPE`). Никогда не использовать оригинальный `artifactId`.
- [ ] W2-2. `correlationId` = `imp-` + `bundleDigest.slice(0,32)`; `createdAt = clock.now()`
      (время импорта). `kind`/`workspaceId`/`contentType`/`taskId`/`attemptId`/`reviewId`
      копировать; `causationId` не выдумывать. `sourceHash`/`originalSize` только в
      `artifact_import`, не в artifacts.
- [ ] W2-3. `artifact_import` table: `(artifact_id PK, bundle_digest, original_artifact_id,
      original_hash, exported_hash, redacted INTEGER, manifest_schema TEXT, imported_at INTEGER)`;
      запись в той же транзакции, что artifact. Таблица создаётся allocated migration
      `artifact-import`; ключ добавить в `ALLOCATED_MIGRATIONS` и `KNOWN_ALLOCATED_MIGRATION_NAMES`.
- [ ] W2-4. Одна транзакция `store.transaction(tx => { for plan: putArtifact(tx, ...); tx.run(insert artifact_import) })`.
      Не использовать `ArtifactStore.put`/`AuditLog.append` внутри (они откроют вложенную
      транзакцию); использовать `putArtifact`/SQL executor.
- [ ] W2-5. Redacted: `redacted=true` и `allowRedacted=false` → typed refusal
      `redacted-copy-requires-explicit-flag`; при `true` — derived copy, `artifact_import.redacted=1`.
      Unredacted тоже derived copy; «оригинальный id» не восстанавливается.
- [ ] W2-6. Idempotent replay: тот же bundle + тот же source artifact → тот же derived id;
      существующая строка с тем же hash/метаданными → `created:false`/skip; иной hash или
      metadata → conflict, весь import отказан (no partial commit).
- [ ] W2-7. Audit: **никогда** не писать в `audit_events`; `auditExported` считать, в plan
      вернуть `auditImported:0` и reason. Bundles' audit остаётся для чтения/инспекции.
- [ ] W2-8. Secret scan до записи: `readEvidenceExportBundle` уже сканирует text; import
      дополнительно проверяет id/workspace/contentType через `readId`/`readContentType`;
      binary — `unscanned` (не обещать очистку).
- [ ] W2-9. Typed refusals: unknown schema, missing file, hash mismatch, path escape,
      truncated manifest, duplicate id, conflict, redacted disabled, store closed,
      import schema missing. Сообщения не содержат absolute path/stack; только
      bundle-relative имя.
- [ ] W2-10. Tests: dry-run zero writes; replay; derived id deterministic; original id not
      present; redacted refusal/allowed; audit table unchanged; `artifact_import` row;
      tamper/traversal/secret; transaction rollback (fake store throws on import row insert);
      conflict whole-import refusal; binary unscanned report.
- [ ] W2-11. Controller re-export only if needed; do not add CLI `import` unless W4 sees the
      approved module.

**Acceptance:** focused `tests/evidence-import.test.mjs` PASS; `audit_events` row count
unchanged; no original artifact id written; `artifact_import` provenance exists; verifier is
the only manifest gate; immutable/append-only invariants hold. Если D-31-1 = A —
acceptance: README/REPORT честно фиксируют import как открытый, кода import нет.

### W3 — T17 retention: безопасные семейства, без artifact/audit deletion

**Files:** `packages/controller/src/retention.ts` (create), `packages/controller/src/index.ts`,
`packages/storage/src/retention.ts` (only if a needed primitive is absent),
`tests/controller-retention.test.mjs` (create).

**Interfaces (P):**

```ts
export interface RetentionWindows {
  readonly boardOperationsOlderThanMs: number
  readonly outboxOlderThanMs: number
  readonly inboxOlderThanMs: number
}
export interface RetentionReport {
  readonly dryRun: boolean
  readonly now: number
  readonly boardOperationsPrunable: number
  readonly boardOperationsPruned: number
  readonly outboxPrunable: number
  readonly outboxPruned: number
  readonly inboxPrunable: number
  readonly inboxPruned: number
  readonly unresolvedBoardOps: number
  readonly pendingDecisions: number
  readonly artifactCandidates: number // report only; never deleted here
  readonly publishedArtifacts: number // report only
  readonly held: readonly string[]
  readonly backup?: CoherentBackupResult
  readonly walCheckpoint?: WalCheckpointResult // undefined on dry-run
}
export function planRetention(options: {
  readonly store: MyWorkStore
  readonly windows: RetentionWindows
  readonly now: number
}): Result<RetentionReport>
export function applyRetention(options:
  | { readonly store: MyWorkStore; readonly windows: RetentionWindows; readonly now: number; readonly dryRun: true }
  | { readonly store: MyWorkStore; readonly windows: RetentionWindows; readonly now: number; readonly dryRun: false; readonly backupDir: string }
): Promise<Result<RetentionReport>>
```

- [ ] W3-1. `planRetention` только читает; никаких `openStore`, allocator, миграций,
      checkpoint, `markArtifactForDeletion`. Cutoff = `now - window`; окна — положительные
      safe integers с минимумом (board ≥ 1 день, outbox/inbox ≥ 1 день; defaults:
      board 30 дней как `BOARD_OPERATION_RETENTION_MS`, outbox/inbox 30 дней; owner может
      поднять). Абсолютный `--before` не использовать.
- [ ] W3-2. `held` всегда включает: `board: unresolved`, `decisions: pending`,
      `artifacts: deletion-disabled-until-legal-hold`,
      `audit: deletion-disabled-until-owner-policy`; counts unresolved/pending/
      artifactCandidates/publishedArtifacts — только report. Показывать `publishedArtifacts`
      через `artifact_publish` (если таблица есть; иначе `unknown`), чтобы оператор видел,
      что было бы затронуто.
- [ ] W3-3. Commit: `coherentSqliteBackup` в `<backupDir>/controller.sqlite` **до** любого
      delete (`controller.sqlite` обязателен; registry бэкапит CLI, W4-4); backup failure →
      typed refusal, ноль deletes. Затем board ops — `createBoardPersistence(store).pruneOperations(cutoff)`
      (у него собственная транзакция; не вызывать внутри `store.transaction`, иначе
      `transaction-conflict`), outbox/inbox — одной `store.transaction` (`pruneOutbox`,
      `pruneInboxDedup`). После коммита — `walCheckpointPassive`; `busy:true`/`complete:false`
      report'ится, не выдаётся за успех. Семейства коммитятся раздельно; при падении
      второго — typed partial report, backup уже есть, board counts уже записаны.
- [ ] W3-4. **Не вызывать** `pruneArtifacts`, `pruneAuditEvents`, `markArtifactForDeletion`.
      `artifactCandidates` можно посчитать через `listArtifactDeletionCandidates` только
      для отчёта (если таблица tombstone есть); удаление — owner-gated D-31-2.
- [ ] W3-5. D-31-2 (владелец): чтобы включить artifact/audit deletion, нужны:
      (а) legal-hold предикат/таблица, покрывающая `artifact_publish`, `review_claim.evidence`,
      `human_decision` bindings/gate artifacts, `attempt` context snapshot/checkpoint,
      `integration_operation` и unresolved operations; (б) владельческое окно и
      quarantine/backup; (в) отдельная миграция и тест «published/reviewed/pending never
      deleted». Без этого — не реализовывать.
- [ ] W3-6. Tests: dry-run counts, zero domain writes (row counts + `schema_migrations`
      unchanged); unresolved/pending preserved; backup before delete; backup failure no
      delete; checkpoint busy reported; unknown schema/closed store; audit/artifact counts
      unchanged; no `pruneArtifacts` call (spy/inject); duration floors.
- [ ] W3-7. Keep `repairDerivedProjections` scoped to repair; retention не перегружает его.
      Repair dry-run: вынести checkpoint из dry-run или сделать `checkpoint: false` по
      умолчанию для dry-run; commit — checkpoint после prune.

**Acceptance:** `tests/controller-retention.test.mjs` PASS; dry-run zero domain writes;
commit without backup impossible by type; `artifact`/`audit` row counts unchanged; backup
exists before first delete; busy checkpoint honest.

### W4 — T17 CLI: локальный операторский путь на снимке

**Files:** `scripts/mywork-ops.mjs` (create), `packages/controller/src/operator-store.ts`
(create), `packages/controller/src/index.ts` (export helper as needed),
`package.json` (script `ops:mywork` if useful), `tests/mywork-ops.test.mjs` (create),
README operator section.

**Commands (P):**

```text
mywork-ops export --out <dir> [--home <DSH_HOME>]
mywork-ops verify-export --bundle <dir>
mywork-ops backup --out <dir>
mywork-ops repair [--home <DSH_HOME>] [--commit --backup <dir>] [--board-older-than 30d]
mywork-ops retention [--home <DSH_HOME>] [--commit --backup <dir>]
  [--board-older-than 30d] [--outbox-older-than 30d] [--inbox-older-than 30d]
mywork-ops import --bundle <dir> [--commit --backup <dir>] [--allow-redacted]  # only if W2 B
```

- [ ] W4-1. `openOperatorStores({ layout, writable })`: для read-команд — coherent snapshot
      обоих DB в temp (`VACUUM INTO`), открыть снимок с текущими миграциями/allocator;
      для write-команд — сначала backup в указанный каталог, затем открыть live в точной
      последовательности `apply()`: `readMigrationJournal(controller)` →
      `openStore(registry, MYWORK_DATABASE_MIGRATIONS)` →
      `createMigrationAllocator(registry, { adopt: adoptedAllocations(journal) })` →
      `openStore(controller, myworkDatabaseMigrations(book))`. Не дублировать список
      миграций/ключей; использовать экспортированные `myworkDatabaseMigrations`,
      `adoptedAllocations`, `KNOWN_ALLOCATED_MIGRATION_NAMES`.
- [ ] W4-2. `--home` defaults to `DSH_HOME`/`resolveMyWorkLayout`; refuse relative/invalid
      state path; print resolved layout (basename only in errors). `TEMP/TMP` — outside repo;
      refuse backup/out dir inside repo? At minimum warn and require explicit `--out` absolute.
- [ ] W4-3. Live writer guard: read `controller_lease` from registry; if `lease_until > now`
      (or lease row present with unexpired lease), write commands refuse with typed
      `live-controller` (exit 1). Read commands allowed only on snapshot; `--allow-live`
      **не существует** для import/repair/retention/backup. Если lease expired/stale —
      разрешить, но SQLite busy всё равно fail-closed.
- [ ] W4-4. `backup --out <dir>`: create new/empty dir (refuse non-empty), coherent backup
      `registry.sqlite` **и** `controller.sqlite` (не один файл!), `backup.json` с
      basenames/byte sizes/SHA-256/`check-runtime` JSON/createdAt; no overwrite.
      `retention/repair/import --commit` требуют `--backup <dir>` и используют тот же backup.
- [ ] W4-5. Output: one JSON document on stdout (`{ ok, command, ... }` or `{ ok:false,
      error:{code,message} }`), human summary on stderr; exit `0` ok, `1` typed refusal,
      `2` usage. Never print secrets/bodies/headers/absolute source paths in error messages.
- [ ] W4-6. Defaults dry-run; `--commit` required for writes. `repair` dry-run не делает
      checkpoint; commit делает prune + checkpoint. `retention` commit только безопасные
      семейства.
- [ ] W4-7. Tests spawn `process.execPath` (pinned Node in gate) on temp `DSH_HOME`:
      prepare store via library; assert JSON/exit; dry-run row counts unchanged; commit
      requires backup; live lease refusal (insert unexpired lease); registry+controller
      backup both present/restorable; unknown flag 2; missing bundle 1; path traversal 1;
      no absolute path in stderr; `verify-export` opens no store (temp home remains empty).
- [ ] W4-8. README operator section exact commands/warnings; no claim CLI is a daemon; no
      `import` claim unless W2 B.

**Acceptance:** spawned CLI tests PASS; no direct SQL outside import/repair/retention
modules; no mutation without `--commit`; live write refused; backup contains both DBs.

### W5 — T09 activation, hardening и operator path

**Files:** `packages/controller/src/index.ts` (`Config`), `packages/controller/src/app.ts`,
`packages/controller/src/integration.ts`, `packages/controller/src/work-acceptance.ts`,
`packages/controller/src/work-acceptance-routes.ts` (create),
`packages/controller/src/web-routes.ts`, `packages/controller/src/index.ts` mount,
`tests/work-acceptance-routes.test.mjs` (create), `tests/t09-remainders.test.mjs` (extend).

- [ ] W5-1. `enforceVerification`: добавить `Config.enforceVerification?: boolean`
      (default `false`), передать в `createMyWorkApplication`
      (`options.enforceVerification` уже существует, `app.ts:899-902`), и в
      `createEvidenceFinishCriteria`. Это **глобальный** boolean: при `true` проверяются
      verification names всех типов, у которых есть `criteria.verification`. Не утверждать
      «только для code» и «для типов, где producers уже готовы»: code-only потребует
      per-type allowlist/provider и отдельного теста; это backlog, не этот срез.
      Doctor detail: `execution.verification` = `off` / `on (all work types)`; effective
      значение читать из composition, не угадывать.
- [ ] W5-2. Перед HTTP route закрыть `rerequest`:
      (а) `attemptFactsOf` читает `work_type`; если он есть, `resolveWorkTypePlan(durable)`
      должен совпасть с переданным `workType`, иначе typed `CONTRACT_MISMATCH`
      `work-type-mismatch`; (б) `existing.value.bindings?.attemptId` должен совпадать с
      `attemptId`, иначе `TASK_CONFLICT` `acceptance-attempt-mismatch`; (в)
      `expireDueDecisions` обернуть в try/catch и вернуть typed `ADAPTER_UNAVAILABLE`
      `decision-expiry-failed`; (г) не открывать новое решение, если latest уже `pending`/
      `answered` (существующие проверки сохранить). Tests: forged workType, foreign
      attempt, expiry throw, deterministic replacement, replay.
- [ ] W5-3. `POST /api/mywork/v1/work-acceptance/rerequest`:
      strict `application/json`, closed body `{ operationId, taskId, attemptId, workType }`
      (extra keys refused; no actor), `connection` fence, `OperationMeta` with
      `operationId` from body and constant correlation `work-acceptance-rerequest-http`;
      call `app.rerequestWorkAcceptance`; map `ok` 200, `TASK_CONFLICT`/
      `GATE_ALREADY_ANSWERED`/`OPERATION_ID_REUSED` 409, `SECURITY_DENIED` 403,
      `ADAPTER_UNAVAILABLE`/`LEASE_LOST` 503, malformed 400. Route mounted only when the
      handler is passed; `createBoardRouteSet`/`index.ts` wiring; no UI control this slice.
- [ ] W5-4. Update stale `integration.ts` docblock (728-737): acceptance is no longer
      hard-coded `none`; describe `deps.decisions`/`clock` and the expired projection.
- [ ] W5-5. Document: verification names are evaluator-level opt-in; the remaining producer
      work (structured citations/design docs/command receipts) is a T09 follow-up. Do not
      claim T09 verification is globally enforced.

**Acceptance:** route tests PASS; forged workType/attempt refused; replay/CAS/fence;
route absent when handler absent; no default behavior change (default off); doctor names
effective verification mode.

### W6 — T10: deep link notice и evidence timestamp (без переписывания готового)

**Files:** `packages/web/src/client/view.ts`, `packages/web/src/client/locales.ts`,
`packages/web/src/client/index.ts` (only if persisted-store precedence needs a fix),
`tests/web-board.test.mjs`, `tests/web-p28-ui.test.mjs`, `tests/board-facts.test.mjs`
(only if contract changes).

- [ ] W6-1. Deep link уже реализован (`parseDeepLinkTaskId`, `createBoardViewStore`,
      `mountBoard` initial card). Не добавлять второй parser. Проверить:
      (а) `?task=`/`#task=` выигрывает у persisted `expandedCardId` на первом mount;
      если `defineStore` persist перетирает init — исправить в `mountBoard`/store
      (например, после hydrate вызвать `selectCard(initialCardId)` только при наличии
      deep link); (б) неизвестный id показывает неразрушающее notice
      `data-mw-deeplink-missing` с `t('deepLink.notFound')` и **не** очищает focus lane;
      (в) не писать «archived»: в snapshot нет признака архива, честный текст —
      «задача не найдена на этом снимке (архив/вне видимых зон)».
- [ ] W6-2. Published evidence уже слито в `card.evidence` (`board-facts.ts:510-540`) и
      рендерится одним inspector'ом (`view.ts:1331-1375`). Не добавлять вторую секцию/
      второй inspector. Добавить timestamp: `item.at` уже есть в `EvidenceSummary`;
      отрисовать relative time (`relativeAge`) с `data-mw-evidence-at`; availability уже
      есть (`item.available`). Duplicate collapse уже есть и покрыт
      `board-facts.test.mjs:776-822`; не дублировать тест.
- [ ] W6-3. Locale keys en+ru: `deepLink.notFound`, `evidence.at` (или переиспользовать
      `time.*`); `evidence.kind.*` уже покрывает closed display kinds; raw kind label
      остаётся видимым как label. No untranslated raw kind names in visible UI beyond the
      explicit label.
- [ ] W6-4. Tests: mount with fake `globalThis.window.location` opens card; unknown id
      notice; persisted focus not cleared; evidence timestamp anchor; existing published/
      mixed/duplicate test remains green; no second inspector. Browser-level live acceptance
      — owner gate, not claimed.
- [ ] W6-5. Do not add dependencies and do not change six visible columns/inspector identity.

**Acceptance:** focused web/board tests PASS; deep-link unknown is honest (no archived
claim); published evidence timestamp present; existing published-evidence coverage not
duplicated; no second inspector.

### W7 — Doctor closure: закрываемое, unknown и owner-gated

**Files:** `packages/controller/src/schema-witness.ts` (create),
`packages/controller/src/repair.ts` (reuse witness), `packages/controller/src/doctor.ts`,
`packages/controller/src/index.ts` (pass verification/effective config if needed),
`tests/doctor.test.mjs` (create) or `tests/board-mount.test.mjs` (extend).

- [ ] W7-1. `storage.schema`: вынести `inspectSchema(store, allocatorStore?)` из `repair.ts` в
      `schema-witness.ts`; вернуть `{ known, version, applied, unknown, missing,
      allocations, allocationMismatch }`. `known` — та же логика, что `hasKnownSchema`
      (`repair.ts:46-71`): base names по версии + `KNOWN_ALLOCATED_MIGRATION_NAMES`;
      `missing` — base/allocated names, ожидаемые build'ом, но отсутствующие в journal;
      `unknown` — записи, которых build не знает. `allocations` — строки
      `migration_allocations` из `app.registry` (если registry открыт): count/max version;
      `allocationMismatch` — ключ/версия, которые journal и книга аллокатора описывают
      по-разному. Detail: `schema=…; applied=…; allocations=…; unknown=…; missing=…;
      mismatch=…`; severity warning при unknown/missing/mismatch/absent registry, error при
      unreadable. Не дублировать списки в doctor. Если registry не открыт — `unknown`, не `ok`.
- [ ] W7-2. `execution.seams`: на существующих surface'ах, без новых app API:
      `app.attempts.composed/missing` (`app.ts:1460-1464`), `app.reviewPath.composed/missing`
      (`1528-1531`), `app.integration.composed/missing` + `approval.composed`
      (`1504-1508`), `app.evidence` presence. Checks:
      `execution.attempts`, `execution.review-path`, `execution.integration`,
      `execution.evidence`; severity warning при missing/absent, detail перечисляет
      `missing`. `agentRuntime`/`gatePolicies` напрямую не опубликованы — не выдумывать
      отдельный check; `integration.missing` уже называет `gates`, `attempts.missing` —
      `run`/`isolation`/`context`. Если нужен `agentRuntime`, это отдельное app-surface
      изменение, не этот срез.
- [ ] W7-3. `runtime.node`: severity `warning` при major != 24; detail содержит exact
      `process.versions.node` и pinned major/patch policy (`24.22.1`). Константу держать
      в controller (не импортировать `scripts/`); тест выбирает ожидание по фактическому
      major, чтобы Node 26 не делал тест красным, но и не выдавал ok.
- [ ] W7-4. Model-request: `service.doctor()` уже добавляет `model-request.*`
      (`index.ts:2327-2346`); не дублировать в `doctor.ts`. `model-request.quota` в этом
      build'е **нет** (есть book/usage/retries/rates/wall-time/provider,
      `model-request.ts:1292-1318`): либо не добавлять check, либо `severity:'warning'`,
      detail `unknown: no quota counter in this build` — но не `ok`. T17 bullet «quota
      failures» остаётся owner-gated D-31-3.
- [ ] W7-5. Profile fingerprint drift: read-only источника в controller нет. Не читать/
      не писать live profile, не импортировать `scripts/verify-profile.mjs`. Либо
      `profile.fingerprint` severity `warning` detail `unknown: no read-only profile source
      in this composition`, либо не добавлять; в REPORT — owner-gated D-31-3. `unknown`
      не считать `ok`.
- [ ] W7-6. Doctor остаётся pure read: тест с throwing store/graph/adapter/doctor readers;
      `service.doctor()` не бросает; `GET /api/mywork/v1/doctor` возвращает `{ok:true,value}`;
      ни одна проверка не делает `transaction`/`walCheckpoint`/init/repair. `inspect`
      уже ловит throw (`doctor.ts:11-18`), но store getter/`app.store` тоже проверить.
- [ ] W7-7. Tests: schema unknown/missing/fresh; seams composed/missing; runtime.node on
      actual Node; model-request check presence/absence; profile unknown; no writes
      (row counts/schema version unchanged); stable check ids/severity vocabulary.

**Acceptance:** `tests/doctor.test.mjs` (or extended board-mount) PASS; no store writes;
every check has stable id/severity; `unknown` is not `ok`; T17 doctor bullets explicitly
classified as closed/partial/owner-gated in REPORT.

### W8 — Documentation, evidence, and status truth

**Files:** `README.md`, `.work/plan-v0.3/README.md`,
`.work/plan-v0.3/24-STAGE5-CONTINUATION-2026-11-02.md` (append-only status),
new `.work/plan-v0.3/evidence/stage5-remainders-2026-11-26/REPORT.md`,
`docs/plugin-market/index.json` only if version/source changes.
**Не редактировать** `ADR-028-work-types.md`: файла нет; ссылку в плане исправить на
план 24/28. Если владелец даст источник ADR028 — additive amendment отдельным решением.

- [ ] W8-1. README: current status line with date; list what is closed (T09 declared
      boundaries, T10 deep link/published evidence partial, T17 doctor/export/repair/
      publish/CLI safe subset) and what is not (T05 remainder, T11/T12/T14/T19, import
      per D-31-1, artifact/audit retention per D-31-2, live GUI/browser acceptance).
      Do not claim Stage 5 closed; do not claim `enforceVerification` on.
- [ ] W8-2. Plan 24 §1.1: append-only paragraph naming this campaign, its evidence, explicit
      boundaries; do not rewrite history.
- [ ] W8-3. Plan-v0.3 README: pointer to plan 31 and one-line outcome.
- [ ] W8-4. Evidence REPORT with: base/head, active gate log, scope, files, tests/exit codes,
      runtime fingerprint (`check-runtime` JSON), source fingerprint, what is closed,
      what is not, review verdicts, owner decisions D-31-1…D-31-5, risks. No "PASS" for
      owner acceptance. Include the fact that the 163/163 baseline came from
      `pre-baseline.txt`, and any rerun that could not be performed while a build was active.
- [ ] W8-5. Document `enforceVerification` opt-in (global, default off) and the remaining
      producer gap; document derived-copy import/no audit if W2 B; document retention
      safe subset and artifact/audit owner gate.
- [ ] W8-6. Update `docs/plugin-market/index.json` only if version/source changes; otherwise
      note no change.

**Acceptance:** `check:plan` PASS, `check:ledgers` PASS; README/plan statuses do not claim
Stage 5 closed; broken ADR028 link removed; REPORT truthfully lists open items.

### W9 — Full gate, independent review, commit

- [ ] W9-1. Before starting, confirm no other `workspace check`/build is running; take
      `.tmp/locks/workspace.lock` via `with-build-lock`. Use pinned Node exact path.
- [ ] W9-2. Full canonical gate:
      `node scripts/with-build-lock.mjs workspace <pinned-node> scripts/workspace.mjs check`
      with `TEMP/TMP` outside repo and explicit `npm_execpath` on
      `C:\Users\Dmitry\AppData\Local\node\corepack\v1\pnpm\12.4.2\bin\pnpm.mjs`.
      Record exit, totals, fail/cancelled/skipped, typecheck/build/smoke, plan citations,
      ledgers. Do not run a second build before/after inside the same gate.
- [ ] W9-3. Source fingerprint before/after: SHA-256 of `git ls-files -co --exclude-standard`
      filtered to exclude `.claude/`, `.tmp/`, `packages/*/lib/`, `node_modules/`, runtime
      `*.sqlite*`/logs; `tests/lib/` is source and stays. Sorted; compare lists, require
      `changed: []`. Record exact command in REPORT.
- [ ] W9-4. `git diff --check`; no untracked runtime data; staging list matches evidence.
- [ ] W9-5. Independent read-only review via a fresh subagent: no implementation, no plan
      editing; require BLOCKER/MAJOR/MINOR/NIT with file:line and reproduction.
- [ ] W9-6. Fix every BLOCKER/MAJOR; record MINOR/NIT disposition. Re-run affected focused
      tests and the full gate after fixes; do not hide flakes.
- [ ] W9-7. Commit slices only after green gate; no AI attribution; do not commit `.claude/`,
      `.tmp/`, `lib/`, runtime DBs, inherited unrelated evidence unless it belongs to the slice.
- [ ] W9-8. Evidence: final gate log, fingerprint, review file, delta verification, REPORT.

**Acceptance:** full gate exit 0 on pinned Node; independent review has no BLOCKER/MAJOR;
evidence linked from README/plan 24; working tree contains only intended files; owner
decisions D-31-1…D-31-5 recorded.

---

## 4. Порядок и зависимости

```text
W0 baseline / wait for active gate
 ├─ W1 export coherence/strictness ───────────────┐
 ├─ W3 retention safe subset ─────────────────────┤
 ├─ W5 T09 hardening/verification/route ──────────┤
 ├─ W6 T10 timestamp/notice ──────────────────────┤
 ├─ W7 doctor closure ────────────────────────────┤
 └─ W2 import (only D-31-1 = B) ──────────────────┤
                                                  W4 CLI (needs W1/W3; W2 only if B)
                                                  W8 docs/evidence
                                                  W9 full gate/review/commit
```

Правила: W1/W3 можно делать параллельно; W2 — после W1 (нужен `readEvidenceExportBundle`)
и только после D-31-1; W4 зависит от W1/W3 (и W2 B); W5/W6/W7 независимы; W8/W9 только
после кода. Не начинать W9, пока активный gate не завершён. W2 не блокирует закрытие
остальных пунктов.

---

## 5. Verification protocol

1. **Focused before full:** каждый work item добавляет/расширяет один тестовый файл и
   прогоняется `node scripts/run-tests.mjs <file>` под pinned Node; failure не переносится
   в следующий item. Перед focused-прогоном убедиться, что build не идёт (иначе
   `missing build output` — ложный fail).
2. **Build:** `node scripts/with-build-lock.mjs workspace <pinned-node> scripts/workspace.mjs build`
   (или полный `check`, который включает build); не запускать два build параллельно.
3. **Full check:** `node scripts/with-build-lock.mjs workspace <pinned-node> scripts/workspace.mjs check`
   с `TEMP/TMP` вне репозитория и `npm_execpath` на pnpm.mjs. Один gate за раз.
4. **Totals:** фиксировать tests/pass/fail/cancelled/skipped, typecheck projects, build
   packages, smoke, plan citations scope, ledger counts; отдельно — код возврата.
5. **Fingerprint:** SHA-256 всех source-файлов до/после gate по `git ls-files -co
   --exclude-standard` с исключениями `.claude/`, `.tmp/`, `packages/*/lib/`,
   `node_modules/`, runtime DB/log; `tests/lib/` — source. `changed: []`.
6. **Independent review:** fresh subagent, read-only, no plan editing; findings categorized;
   delta verification after fixes.
7. **Honesty:** любой непройденный пункт остаётся открытым в REPORT; никаких «PASS» вместо
   owner acceptance; binary/unscanned, derived copies и open import/retention называются
   своими именами.

---

## 6. Риски и stop-conditions

| Риск | Вероятность | Импакт | Мера |
|---|---|---|---|
| Import перезапишет authoritative row | средняя | BLOCKER | W2 только derived copies; audit не импортировать; `artifact_import`; original id запрещён |
| Retention удалит recovery evidence | средняя | BLOCKER | artifact/audit deletion выключено; legal hold owner-gated; backup-first |
| CLI dry-run пишет (migrations/allocator/checkpoint) | высокая | HIGH | snapshot/temp DB; read-only команды не открывают live с миграциями; repair dry-run без checkpoint |
| CLI запустится против live writer | средняя | HIGH | lease check; write-команды refuse; `--allow-live` отсутствует |
| Export читает несогласованный snapshot | высокая | HIGH | W1 `snapshot`/`BEGIN DEFERRED`; тест с concurrent writer |
| Redacted/binary export выдаётся за безопасный | средняя | HIGH | `unscanned` count; README warning; не «secret-free» |
| Doctor начнёт мутировать store/profile | низкая | BLOCKER | read-only tests; unknown вместо fake ok; no checkpoint |
| Profile/quota выданы за проверенные | средняя | MEDIUM | unknown/owner-gated D-31-3; не выдумывать check |
| T09 route откроет чужой attempt/workType | средняя | HIGH | W5-2 hardening до route; forged tests |
| T10 «archived» обещан, но не доказуем | высокая | MEDIUM | честный текст «не найден на snapshot»; browser owner gate |
| Активный gate/build пересечётся с новым | высокая | HIGH | W0 wait; with-build-lock; no parallel tests |
| Node 24.22.1 недоступен | низкая | MEDIUM | portable уже есть; иначе честная граница, не Node 26 |
| Scope creep в T05/T11/T12 | высокая | MEDIUM | non-goals; новые задачи только в backlog |
| Full gate flake (lock/timing) | средняя | MEDIUM | rerun with evidence, investigate first-run log, do not hide |

**Stop:** активный gate не завершён/упал и это не объяснено; D-31-1/D-31-2 не выбраны;
попытка удалить artifact/audit без legal hold; import пытается писать `audit_events` или
оригинальные id; dry-run изменил domain rows; doctor сделал запись; T09 route не имеет
hardening; два подряд инфраструктурных отказа gate; обнаружение, что существующий WIP
сломан не нашим изменением — фиксировать и не «чинить» вслепую.

---

## 7. Backlog после кампании (не реализуется здесь)

1. **T05 remainder:** сквозная цепь worker → reviewer model run → reject → successor →
   approve → human gate → done; auxiliary-call runtime; planner/optimizer.
2. **T09 producer gap:** structured citations/design-doc/command-receipt payloads, затем
   `enforceVerification` code-only (per-type allowlist) и all-types (после shadow).
3. **T17 import/retention owner-gated:** authoritative restore из DB backup; legal-hold
   таблица/предикат для artifacts/audit; quarantine.
4. **T17 doctor owner-gated:** profile fingerprint drift, quota failures — нужен read-only
   источник/порт.
5. **T11:** `bench-board.mjs`, p50/p95, SSE backpressure, memory lazy-load.
6. **T12:** bulk/multi-select, full a11y matrix, screen reader/browser acceptance.
7. **T14/T19:** legacy import, clean-machine packaging, cutover rehearsal, locale drift.
8. **T20:** Stage 5 closure and operational v0.1 acceptance.
9. **Plugin-market publication** (owner decision D-08) и **live browser acceptance** (owner).
10. **T10 archived deep link:** только после server-side признака архива/доступности.

---

## 8. Acceptance checklist

- [ ] `tests/evidence-export.test.mjs` / `tests/storage/read-snapshot.test.mjs` PASS;
      export `coherent:true`; strict manifest rejects; binary `unscanned` reported.
- [ ] W2 (если D-31-1 = B): `tests/evidence-import.test.mjs` PASS; derived ids only;
      `audit_events` unchanged; `artifact_import` provenance; dry-run zero writes; rollback.
- [ ] W2 (если D-31-1 = A): README/REPORT явно фиксируют import как открытый; кода import нет.
- [ ] `tests/controller-retention.test.mjs` PASS; unresolved/pending held; backup-before-
      delete; busy checkpoint honest; artifact/audit row counts unchanged.
- [ ] `tests/mywork-ops.test.mjs` PASS; CLI exit codes/JSON; snapshot dry-run; live write
      refused; backup contains registry+controller; no mutation without `--commit`.
- [ ] `tests/work-acceptance-routes.test.mjs` PASS; forged workType/attempt refused;
      replay/fence; route absent when handler absent; config default off.
- [ ] `tests/web-board.test.mjs` / `tests/web-p28-ui.test.mjs` PASS; deep-link notice;
      evidence timestamp; existing published/mixed/duplicate coverage remains.
- [ ] `tests/doctor.test.mjs` (or board-mount) PASS; schema/seams/node; unknown ≠ ok; no throw
      with throwing deps; no writes.
- [ ] README/plan 24/plan 31/evidence REPORT truthful; Stage 5 not claimed closed; broken
      ADR028 link removed.
- [ ] Full gate exit 0 on pinned Node 24.22.1; totals and fingerprint recorded; no concurrent
      build/test.
- [ ] Independent review: no BLOCKER/MAJOR; MINOR/NIT disposition recorded.
- [ ] Owner decisions D-31-1…D-31-5 recorded; open items not hidden.
- [ ] Commits clean; no AI attribution; no runtime/temp artifacts.

---

## 9. Ревизия плана (subagent review, 2026-11-26)

Ниже — что изменено против исходного v0.3 и почему. Исходный анализ §1.1/§1.3 сохранён;
уточнения не отменяют факты среза, а снимают невыполнимые/небезопасные шаги.

### 9.1. BLOCKER-находки

**B-1. `importEvidenceBundle` в исходном виде нереализуем и нечестен.**
- `ArtifactStore.put()` — одна транзакция на вызов (`packages/evidence/src/store.ts:126-133`),
  `ArtifactStore.put` нельзя вызвать внутри `store.transaction` (вложенная транзакция
  запрещена, `storage/src/store.ts:205-212`). «put artifacts + append audit в одной
  транзакции» через публичные `ArtifactStore`/`AuditLog` невозможно; нужен прямой
  `putArtifact(tx, …)`/SQL executor.
- Manifest v1 (`export.ts:34-50`) не содержит `correlationId`, обязательный для
  `ArtifactPutRequest` (`contracts/src/artifact.ts:173-194`), и `causationId`.
  `putArtifact` ставит `createdAt = now` (`artifacts.ts:133-183`), поэтому исходное время
  не сохраняется. Импорт под оригинальным id создал бы артефакт с выдуманными метаданными,
  неотличимый от authoritative.
- «Если id есть и hash совпадает — idempotent skip» недостаточно: `sameArtifact`
  сравнивает kind/workspace/correlationId/contentType/size/taskId/… (`artifacts.ts:105-119`),
  а manifest не даёт correlationId. Skip по одному hash скрыл бы конфликт метаданных.
- Импорт audit в `audit_events` — не derived-copy: это authoritative append чужой истории;
  позиции (`position`) не сохраняются, audit может ссылаться на task/attempt/review/
  publication, которых в целевом store нет. `appendAuditEntry` при совпадении id с иным
  содержимым бросает `audit-conflict` (`audit.ts:127-159`); «append only absent» молча
  выбросил бы противоречие. `skippedAudit`/`dangling` — hand-wave, а не provenance.
- Derived id `${artifactId}.redacted.${hash.slice(0,12)}` может превысить 64-char
  `MAX_ID_LENGTH` (`metadata.ts:41`) и не хранит durable `originalHash`; префикс в id —
  не доказательство происхождения.
- Bundle не содержит `artifact_publish` (version/CAS/actor), поэтому это не полный
  restore опубликованных доказательств; `verifyEvidenceExport` не строг для import
  (не проверяет id/kind/дубликаты/размеры/audit fields/symlink-родителей/границы массивов).
- `exportEvidenceBundle` читает artifacts и audit через `store.read` (`export.ts:148-156`),
  а `read()` не транзакция; writer между SQL-командами даёт несогласованный bundle.
  Комментарий «coherently via read()» противоречит `storage/src/store.ts:59-80`.
→ В плане W1 — когерентный snapshot и строгий verifier; W2 — только derived-copy + новая
таблица `artifact_import`, audit не импортируется, оригинальные id запрещены, решение
D-31-1. Authoritative restore — только из coherent DB backup.

**B-2. Retention в исходном виде может удалить recovery evidence.**
- Кандидаты артефактов: tombstone + `created_at` + отсутствие audit-ссылки
  (`artifacts.ts:358-365`). Нет проверки `artifact_publish`, `review_claim.evidence`,
  `human_decision`, `attempt` context snapshot/checkpoint, `integration_operation`,
  unresolved operations. `pruneAuditEvents` снимает guard и удаляет audit
  (`storage/src/retention.ts:108-118`), после чего artifact-ссылки исчезают; `auditBefore`
  в policy делал это доступным.
- Production-пути, который ставит tombstone, нет; `markArtifactForDeletion` вызывается
  только тестами. Либо удаление недостижимо, либо оператор ставит tombstone без legal hold —
  оба варианта не дают обещанного §T17 «references/legal hold protect recovery evidence».
→ В плане destructive artifact/audit deletion вынесено в D-31-2; W3 удаляет только
terminal board ops/delivered outbox/inbox dedup. Backup — registry+controller для CLI.

**B-3. CLI «open store with migrations» нарушает dry-run и read-only.**
- `openStore` всегда вызывает `runMigrations` (`storage/src/store.ts:118-145`); allocator
  `allocate()` пишет `migration_allocations` (`migration-allocator.ts:270-309`). Даже
  «dry-run» на старом store меняет schema/registry. `repairDerivedProjections` dry-run
  вызывает `walCheckpointPassive` (`repair.ts:124-126`) — PRAGMA checkpoint, не нулевая
  запись. `repair`/`retention` принимают уже открытый store; готового «operator open»
  helper'а нет, а копировать `ALLOCATED_MIGRATIONS` в CLI — второй source of truth.
- `--allow-live` для destructive-команд в исходном плане небезопасен: нет проверки lease,
  нет гарантии, что controller не пишет.
- `backup --out <file>` бэкапит только controller; registry (allocator book/lease) теряется.
→ В плане W4: `openOperatorStores`/snapshot, точная последовательность как в `apply()`,
lease check, backup directory с обоими DB, никакого `--allow-live` для мутаций.

**B-4. T09 route без hardening открывает чужой attempt/workType.**
- `rerequest` проверяет task/workspace попытки, но не `bindings.attemptId` просроченного
  решения и не durable `attempt.work_type` (`work-acceptance.ts:627-689`). HTTP route с
  клиентским `workType`/`attemptId` позволил бы открыть acceptance для другого settled
  attempt той же задачи или подменить тип. `expireDueDecisions` не обёрнут в try/catch.
→ В плане W5-2 hardening **до** route; W5-3 route только после тестов.

### 9.2. MAJOR/MEDIUM-находки

**M-1. Doctor-обещания исходного плана частично невыполнимы.**
- `profile fingerprint drift`: read-only источника в controller нет; `verify-profile.mjs`
  работает с профилем снаружи. Нельзя «добавить проверку» без порта/пути; в плане —
  `unknown`/D-31-3, не fake ok.
- `quota failures`: в model-request diagnostics нет quota-счётчика (только book/usage/
  retries/rates/wall-time/provider, `model-request.ts:1292-1318`); в плане — не выдумывать,
  D-31-3.
- `agentRuntime`/`gatePolicies` не опубликованы на `MyWorkApplication`; использовать
  `app.attempts.missing`/`app.integration.missing`/`app.reviewPath.missing`, которые уже
  есть (`app.ts:1460-1464,1504-1508,1528-1531`). `model-request.*` уже добавляется
  `service.doctor()` (`index.ts:2327-2346`); не дублировать в `doctor.ts`.
- `storage.schema` логика `hasKnownSchema` приватна в `repair.ts:46-71`; вынести в
  `schema-witness.ts`, иначе будет дублирование списков.
- `runtime.node` сейчас всегда `ok` (`doctor.ts:60`); нужен warning при major != 24.

**M-2. T10 в исходном плане переоценён.**
- Published evidence уже слито в `card.evidence` (`board-facts.ts:510-540`) и покрыто
  `board-facts.test.mjs:776-822`; UI уже рендерит kind/availability
  (`view.ts:1331-1375`), locale `evidence.kind.*` уже есть. W5-2/W5-3/W5-4 исходного
  плана в значительной части — работа уже сделанная.
- «Archived» deep link невозможен: в `BoardCard`/`BoardSnapshot` нет признака архива
  (`contracts/src/board.ts:715-786,805-834`); snapshot содержит только видимые зоны.
  Честный текст — «не найден на этом снимке», без archived claim.
- Browser-level deep link не покрыт: тест `web-p28-ui.test.mjs:171-185` проверяет только
  pure parser/view store, не `mountBoard` с `window.location` и persisted store.
- Timestamp `item.at` в UI не отображается; это единственный реальный UI-остаток
  published evidence (плюс notice).

**M-3. Verification/Config в исходном плане неверно описан.**
- `enforceVerification` есть как `MyWorkApplicationOptions` (`app.ts:899-902`), но не в
  `Config` (`index.ts:1087-1162`) и не передаётся из `apply()`; нужно добавить поле и
  passthrough. Это глобальный boolean; «для типов, где producers готовы» — не реализуемо
  без per-type allowlist/provider. Code-only — backlog.
- `integration.ts:728-737` всё ещё говорит `acceptance: none`/«no non-Git paths», хотя
  `decisions`/`clock` уже читаются (`integration.ts:775-830`); docblock stale.

**M-4. Ссылки/факты исходного плана.**
- `ADR028` ссылка `../decisions/ADR-028-work-types.md` битая: файла нет ни в
  `docs/decisions` (там 029-031), ни в `.work/plan-v0.3/adr` (029-037). Не редактировать
  несуществующий ADR; писать в план 24/28/README.
- Pinned Node не «на PATH отсутствует, нужен download»: portable
  `.tmp/toolchain/node-v24.22.1-win-x64/node.exe` есть, `check-runtime` PASS (SQLite 3.53.4).
- На момент ревизии уже идёт полный pinned gate (`.tmp/checks/26344`); повторный 163/163
  не исполнялся, чтобы не пересечься с `tsdown clean`. Это ограничение наблюдения, а не
  PASS/FAIL кода.
- 2746/2746 — исторический финальный gate кампании 29 (README); REPORT M1 фиксирует
  2707/2707. В плане не смешивать эти числа.

### 9.3. Что изменено в задачах

1. **Порядок:** W1 теперь export coherence/strictness, W2 — import (owner-gated), W3 —
   retention safe subset, W4 — CLI, W5 — T09, W6 — T10, W7 — doctor, W8 — docs, W9 — gate.
2. **Import:** убраны original-id import, audit import, `skippedAudit`/dangling и
   `${artifactId}.redacted.*`; добавлены derived id, `artifact_import`, D-31-1 A/B/C.
3. **Retention:** убраны `auditBefore`, `pruneAuditEvents`, `pruneArtifacts`,
   artifact deletion; добавлены duration windows/floors, legal-hold report, D-31-2,
   backup-first typed commit.
4. **CLI:** убраны `--before`, `--allow-live` для мутаций, однофайловый backup; добавлены
   snapshot/temp read path, `openOperatorStores`, lease guard, backup directory с registry+
   controller, exit codes, sanitized errors.
5. **T09:** добавлены Config passthrough, глобальный характер verification, hardening
   `rerequest` (attempt/workType/expiry), route после hardening, stale docblock.
6. **T10:** убраны «сделать published evidence заново» и «archived»; оставлены timestamp,
   deep-link notice «не найден на снимке», persisted-vs-URL precedence, browser owner gate.
7. **Doctor:** schema/seams/node закрываемы; profile/quota unknown/owner-gated; model-request
   не дублировать; `schema-witness` shared.
8. **Verification:** добавлены wait for active gate, with-build-lock, snapshot dry-run,
   fingerprint command, explicit binary/unscanned honesty, no parallel build/test.
9. **Stop-conditions:** добавлены D-31-1/D-31-2, dry-run domain writes, audit/original-id
   import, live writer, doctor mutation, route hardening.

### 9.4. Owner decisions, остающиеся открытыми

| ID | Решение | Default в плане |
|---|---|---|
| D-31-1 | Import: A — не делать; B — derived-copy + `artifact_import`; C — restore только из DB backup | A, пока владелец не выбрал B |
| D-31-2 | Destructive retention artifacts/audit: legal-hold таблица/предикат, окна, quarantine | Не делать |
| D-31-3 | Doctor profile fingerprint/quota: источник/порт или оставить unknown | unknown/owner-gated |
| D-31-4 | T10 archived deep link/live browser acceptance: server-side признак архива и браузерный прогон | Не обещать; owner gate |
| D-31-5 | Verification activation: оставить off; code-only/all-types — только после producer evidence + shadow | off |

### 9.5. Что осталось непроверенным в этой ревизии

- Полный gate на pinned Node не запускался reviewer'ом: в дереве уже шёл чужой
  `workspace check`; его результат нужно взять из `.tmp/checks/<pid>/` после завершения.
- 163/163 не воспроизведён в момент ревизии из-за активного `tsdown clean`; цифра взята
  из `pre-baseline.txt`. Это нужно явно указать в REPORT, не выдавая за новый прогон.
- W2 B (derived import) не реализован; его оценка — архитектурная, не подтверждённая
  тестами. Перед реализацией нужен D-31-1.
- W3 destructive retention не реализован; legal-hold предикат требует отдельного
  проектирования и миграции.

**Итог ревизии:** план стал уже и честнее. Безопасно закрываемы export, repair, retention
safe subset, CLI read/write safe subset, T09 hardening/route, T10 timestamp/notice,
doctor schema/seams/node, docs/evidence/full gate. Import, artifact/audit deletion,
profile/quota doctor, archived deep link и authoritative restore остаются открытыми и
owner-gated; Stage 5 этим планом не закрывается.

---

## 10. Статус реализации (append-only, 2026-11-26)

- **W0:** baseline снят (`pre-baseline.txt`); активный gate завершён, повторный build/test без lock не запускался.
- **W1:** `MyWorkStore.snapshot()` + `EvidenceStore.snapshot?`; `readEvidenceExportBundle` — единственный strict parser; `coherent`/`unscannedBinary`; tests 5/5 + snapshot 2/2.
- **W2 (D-31-1 = A):** import не реализован; README/REPORT называют его открытым, восстановление — из DB backup.
- **W3:** `planRetention`/`applyRetention` — safe subset, backup-first, artifacts/audit в `held`; dry-run без checkpoint; tests 5/5.
- **W4:** `scripts/mywork-ops.mjs` + `openOperatorStores`/`backupOperatorState`/`readControllerLease`; tests 7/7; live lease отказ, backup обоих DB, exit codes.
- **W5:** `rerequest` hardening (attempt binding, durable workType, expiry typed refusal); `Config.enforceVerification` (default off) + doctor; HTTP route; tests route 5/5, t09 3/3.
- **W6:** evidence timestamp, deep-link `data-mw-deeplink-missing`, persisted-focus precedence; tests web 5/5, ui-attributes 2/2.
- **W7:** `schema-witness.ts`, doctor schema/seams/runtime-node; profile/quota — честный unknown; board-mount 9/9.
- **W8:** README, план 24 §1.1, plan-v0.3 README, evidence REPORT; check:plan PASS, ledgers PASS.
- **W9:** canonical gate `gate-exit=0`, tests **2789/2789**, fail/cancelled/skipped 0, pinned Node 24.22.1; fingerprint 613 files, aggregate `7bc5719…`; независимое ревью — CHANGES REQUIRED (3 BLOCKER / 7 MAJOR / 13 MINOR / 2 NIT), все BLOCKER/MAJOR и ключевые MINOR закрыты, delta-проверка partial-пунктов тоже исправлена, повторный gate зелёный.
- **Owner-gated остаток:** D-31-1 import, D-31-2 destructive artifact/audit retention, D-31-3 profile/quota doctor, D-31-4 archived deep link/browser acceptance, D-31-5 global verification enforcement. Stage 5 не закрыт.


