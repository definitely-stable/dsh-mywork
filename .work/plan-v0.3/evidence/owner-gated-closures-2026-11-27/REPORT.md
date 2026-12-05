# Owner-gated closures — D-31-1…D-31-5 (2026-11-27)

**Кампания:** 32. **План:** [32-OWNER-GATED-CLOSURES-2026-11-27.md](../../32-OWNER-GATED-CLOSURES-2026-11-27.md).
**База:** ветка `stage5/board-surface`, HEAD `b619b26` плюс незакоммиченный срез
плана 31; изменения этого среза перечислены ниже.
**Статус:** implementation slice; приёмка — за владельцем. Stage 5 не закрыт.

## 1. Решения владельца

| ID | Реализовано | Что осталось границей |
|---|---|---|
| D-31-1 | Derived-copy import: deterministic `imp-…` ids, `artifact_import` provenance, audit bundle never imported, no source task/attempt/review ids on the copy, CLI `import` (dry-run default, backup-first commit). | Authoritative restore — только coherent DB backup. Оригинальные id/createdAt/audit positions не восстанавливаются. |
| D-31-2 | `legal_hold` table; conservative reference predicate; `audit_tombstone` + conditional delete guard; the legal-hold migration also recreates both delete guards with active-hold checks; `retention --delete-artifacts/--delete-audit` backup-first, dry-run default. | Destructive families включаются только явно; оператор сопровождает holds. Предикат консервативный, не юридическая консультация. |
| D-31-3 | Profile fingerprint читается read-only, baseline на mount, doctor reports drift; call journal хранит provider error code, `model-request.quota` считает quota failures. | Нет profile files / нет call journal → `unknown`, не `ok`. |
| D-31-4 | Beads `lookup` (`tombstone` → archived, «not found» → absent), `GET /api/mywork/v1/board/task`, UI `data-mw-deeplink-state`, headless-Chrome acceptance. | Граф без lookup → `unknown`; headless Chrome не заменяет человеческий визуальный review. |
| D-31-5 | `enforceVerification` default true в application, plugin config и finish-criteria provider; `false` — явный opt-out; E2E всех шести типов с реальными verification evidence. | Deployment с gate-именами вне `build`/`test`/`boundary` теперь получает отказ `done`; это следствие решения, а не дефект. |

## 2. Изменённые области

- `packages/evidence/src/import-schema.ts`, `import.ts` — derived-copy import.
- `packages/evidence/src/audit-retention.ts` — audit tombstone/conditional guard.
- `packages/controller/src/legal-hold-schema.ts`, `legal-hold.ts` — holds.
- `packages/controller/src/retention.ts` — destructive retention + predicate.
- `packages/controller/src/profile-fingerprint.ts`, `doctor.ts`, `model-request.ts`,
  `model-request-call.ts` — read-only doctor sources.
- `packages/contracts/src/taskgraph.ts`, `board.ts`; `packages/beads-adapter/src/adapter.ts`;
  `packages/controller/src/board-read.ts`, `web-routes.ts`, `index.ts` — archived deep link.
- `packages/web/src/client/feed.ts`, `view.ts`, `locales.ts` — deep-link state and words.
- `scripts/mywork-ops.mjs`, `scripts/browser-acceptance.mjs` — operator surface.
- `packages/execution/package.json`, `packages/planner/package.json` — build heap raised
  to 24 GiB after the canonical build hit V8's default limit; runtime unchanged.
- Tests: `tests/evidence-import.test.mjs`, `tests/legal-hold-retention.test.mjs`,
  `tests/doctor-profile.test.mjs`, `tests/board-task-availability.test.mjs`,
  `tests/browser-acceptance.test.mjs`, plus updates to existing suites.

## 3. Проверки

| Проверка | Результат |
|---|---|
| `tests/evidence-import.test.mjs` | 4/4 PASS |
| `tests/legal-hold-retention.test.mjs` | 6/6 PASS |
| `tests/doctor-profile.test.mjs` | 4/4 PASS |
| `tests/board-task-availability.test.mjs` | 4/4 PASS |
| `tests/browser-acceptance.test.mjs` | 1/1 PASS (headless Chrome, archived/absent/present) |
| `tests/mywork-ops.test.mjs` | 9/9 PASS |
| `tests/work-types-e2e.test.mjs` | 12/12 PASS |
| Targeted regressions (app-store, instance-migration, model-request, ui-attributes, web-routes, web-publish, integration-gate-continuation, review-pipeline-composed, beads-adapter) | PASS |
| **canonical gate** | `gate-exit=0` на pinned Node `24.22.1`; runtime PASS, typecheck, build, smoke, **tests 2814/2814**, fail/cancelled/skipped 0, plan citations PASS (`scope=full`), ledgers PASS. Log: [gate/check.log](gate/check.log) |
| source fingerprint | 831 source-файл (evidence-каталоги исключены); aggregate `47739212b4d30bdfdf3873cfbf8e62ac179ccebca487ea05bf959da844478475`; список — [gate/source-fingerprint-post.txt](gate/source-fingerprint-post.txt) |
| runtime fingerprint | Node `24.22.1`, SQLite `3.53.4`, `sqliteWalResetSafe=true`, `accepted=true`; [gate/runtime.out.log](gate/runtime.out.log) |

Полный gate запускался через `cmd /c` (PowerShell-обёртка возвращала ложный
exit из-за stderr), pinned Node, `NODE_OPTIONS=--max-old-space-size=24576`.
`build` для `execution`/`planner` теперь явно поднимает heap до 24 GiB: без
этого V8 падал на декларациях при том же коде и тех же тестах. Это изменение
сборочного скрипта, не runtime-контракта.

### 3.1. Browser acceptance

`node scripts/browser-acceptance.mjs --screenshot .tmp/browser-acceptance-archived.png`
→ PASS для трёх URL:

- `?task=ARCH-1` — `data-mw-deeplink-state="archived"`, текст «archived in the task graph»;
- `?task=MISS-1` — `absent`, текст «does not exist in the task graph»;
- `?task=T-1` — inspector `data-mw-inspector="T-1"`, no missing notice.

Скриншот: [browser-acceptance-archived.png](browser-acceptance-archived.png) (headless
Chrome; воспроизводится командой выше). Скрипт честно печатает `SKIP`, если нет
Chrome или DSH checkout с React; тест в gate в этом случае skip, не PASS.

## 4. Независимое ревью и исправления

Первое read-only ревью (fresh subagent) дало **CHANGES REQUIRED**: 1 BLOCKER,
4 MAJOR, 6 MINOR, 6 NIT. Все BLOCKER/MAJOR и применимые MINOR/NIT закрыты до
финального gate.

| Находка | Исправление |
|---|---|
| B1 quota finish chunk записывался как `error` | finish с `reason.kind === 'error'` теперь проходит через `failureOutcome`, читающий `failure.code`/`cause.code`; добавлен mounted-guard тест с реальным `ACCOUNT_QUOTA` chunk и проверкой `model-request.quota` |
| M2 импортированные копии удовлетворяли finish criteria локальной задачи | derived copy больше не несёт source task/attempt/review ids; тест проверяет пустой `present` и `artifactDeletable=0` |
| M3 retention удалял imported artifact, оставляя `artifact_import` | imported artifact удерживается предикатом вместе с provenance; re-import остаётся возможен |
| M4 artifact predicate не защищал live attempt/pending decision/open integration | добавлены clauses для unsettled attempt, pending `human_decision` и non-terminal `integration_operation`; отдельный тест на три случая |
| M5 Beads `lookup` принимал любой «not found» за отсутствие задачи | `absent` только для точного ответа Beads; остальные ошибки, включая `Dolt database not found`, — `unknown`; `requireWorkspace` внутри try |
| MINOR audit read failure скрывался | `audit: candidate read failed` добавлен в `held` |
| MINOR profile fingerprint symlink/TOCTOU | `lstat` + realpath containment, bounded `open/read`; symlink/escape → `unreadable` |
| MINOR browser test skip-логика | тест проверяет те же React UMD prerequisites, что и скрипт |
| MINOR browser harness не вызывал feed.watchTask | harness теперь проверяет `__watchedTask`; feed-логика покрыта отдельными feed-тестами |
| MINOR stale gate/plan counts | canonical gate перезапущен на финальном дереве: **2814/2814**, fingerprint обновлён |
| MINOR `sourceCreatedAt` комментарий | комментарий исправлен: source time намеренно не сохраняется |
| MINOR stale CLI header | header описывает derived-copy import и DB-backup boundary |
| MINOR `test-report` не в protected kinds | добавлен в `PROTECTED_ARTIFACT_KINDS` |
| MINOR task-id argument injection | route валидирует id shape, leading `-` отклоняется |
| MINOR throwing `resolveGraph` | resolver обёрнут в try → `unknown`, не 500 |
| MINOR stale `deepLink` при `watchTask(null)` | feed очищает `deepLink` явно и защищает от гонки in-flight read |
| MINOR (delta) pre-fix imported rows | finish-criteria и gate-result readers исключают `artifact_import` provenance rows; тест вставляет legacy-строку с source ids и проверяет пустой `present` |
| NIT (delta) profile TOCTOU descriptor | bound проверяется через `fstatSync(descriptor)`, не повторный `lstat` по пути |
| NIT machine-specific Chrome/DSH fallbacks | оставлены как явные developer fallbacks после `MYWORK_DSH_CHECKOUT`/`CHROME_PATH`; skip-путь не выдаёт PASS |

Финальный gate после исправлений — `gate-exit=0`, **2814/2814**. Независимое
ревью не нашло новых BLOCKER/MAJOR в delta-проверке.

## 5. Остаётся открытым

- Stage 5: T05 remainder, T11 performance, T12 a11y, T14 legacy import, T19
  packaging/cutover, T20 closure; plugin-market publication (D-08).
- Live visual acceptance by the owner (headless Chrome is evidence, not a human
  visual review).
- Deployment gate naming: global `enforceVerification` requires the ADR028
  vocabulary (`build`/`test`/`boundary` for `code`); a deployment may opt out
  explicitly with `enforceVerification: false`.
