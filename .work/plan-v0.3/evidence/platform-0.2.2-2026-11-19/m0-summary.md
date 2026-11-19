# M0 — close pack: target & gates (кампания 29)

- **Срез:** E0/M0 (P-01…P-08), board `task-12`. **Исполнитель:** Lead. **Дата:** 2026-11-19 ~23:17 +05.
- **База:** repo `H:\Repo\DSH-MyWork`, ветка `stage5/board-surface`, HEAD `e990018` (не двигался; campaign-файлы в рабочем дереве, коммит — после закрытия M0).
- **Статус:** `READY_FOR_REVIEW` (не PASS; приёмка — owner; независимое ревью — V-M0/task-14).
- **Полный лог M0 focused + мутаций:** `m0-focused.log`.

## 1. Focused gate M0 (все — pinned Node 24.22.1, полная env-форма L-03)

| Команда | Exit | Наблюдение |
|---|---|---|
| `node --test tests/dsh-target.test.mjs tests/dsh-target-version.test.mjs tests/dsh-gates-wiring.test.mjs tests/ci-pins.test.mjs tests/peer-gate.test.mjs tests/plan-citations-gate.test.mjs tests/ui-package.test.mjs tests/publish-manifest.test.mjs tests/scripts-pack-idempotent.test.mjs` | **0** | **41 tests, 41 pass, 0 fail, 0 cancelled, 0 skipped** |
| `node scripts/check-plan-citations.mjs` | **0** | `PASS (scope=full)`, `target=repository` (явно: repository-scoped, not runtime-verified) |
| `node scripts/check-plan-citations.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` | **0** | `PASS (scope=full)`, `target=checkout`, version/commit из дерева (`0.2.2-rc.5` / `9c2670d3b`) |
| `git diff --check` | **0** | whitespace-ошибок нет (только autocrlf-warnings) |

## 2. Мутационный контроль M0 (независимо, с backup+restore и SHA-проверкой)

Backups: `.tmp/m0-mutations/`; pre-mutation SHA256: controller `E04E6860…`, root `474D165A…`, ci `1BBAFDB3…`.

| # | Мутация | Ожидание | Наблюдение | Откат |
|---|---|---|---|---|
| M-A | `packages/controller/package.json` `engines.dsh` вернуть в exact `0.2.1-rc.5` | RED | exit **1**, 2 fail: `both delivered MyWork bundles declare the supported DSH range (D-02)` + `P-01 both delivered bundles declare the supported range (D-02)` | SHA совпал == pre-mutation |
| M-B | удалить npm-скрипт `verify:dsh-build` из root `package.json` | RED | exit **1**, 1 fail: `P-03 each DSH verify gate has a root npm script that invokes it` | SHA совпал |
| M-C | удалить job `node22-refusal` из `ci.yml` | RED | exit **1**, 3 fail: `P-04 the Node-22 refusal negative control is alive…`, `P-04 split gates structure`, `peer-gate: every production CI job runs the pin…` | SHA совпал |
| — | post-restore re-run (5 файлов) | GREEN | exit **0**, 19/19 pass | — |

Мутации подтверждают E-02 (гейты не «зубы без челюсти»): старый пин, отсутствие вызова verify-гейта и удаление negative control краснят тесты, а не остаются зелёными.

## 3. Соответствие exit-критериям M0 (план §7 M0 / §8 п.1)

| Критерий | Где доказано | Статус |
|---|---|---|
| `dsh-target.mjs` — единственный источник; манифесты/CI/README/тесты проверяются против него | p01-target.md, p02-manifests.md, p04-ci.md, p05-p07-docs.md; 41/41 focused | выполнено |
| `verify-dsh-build`/`verify-dsh-compatibility` вызываются npm + CI и дают PASS на точном checkout | p03-gates.md, p04-ci.md; реальный прогон: `DSH preflight: PASS (0.2.2-rc.5 @ 9c2670d3bc, 371 verified client artifacts)`, compat 22 вердикта; старый checkout → exit 1 (negative control) | выполнено для source-гейтов; `verify-profile` end-to-end — P-18/staging |
| timeline: P-02 manifest/version ripple + smoke | p02-manifests.md: smoke exit 0, `version=0.2.0`; typecheck 0 | выполнено |
| P-05 citation-гейт + delta-док, P-06 docs, P-07 stейл-комментарии | p05-p07-docs.md: citation PASS (repo+checkout), delta создан, README live/staging/target, «единственная целевая» отсутствует, мутации red | выполнено |
| P-08 negative control Node 22 сохранён | p08-node22.md; peer-gate 4/4; тела job — только комментарии | выполнено (структурно+unit; реальный Node 22 — первый CI dispatch) |
| Evidence на каждый срез | p01…p08 присутствуют, каждый с командами/exit codes/мутациями | выполнено |

## 4. Границы — что M0 не доказывает

1. **Полный канонический `pnpm run check` не запускался** — это P-15 после M1-срезов (P-10…P-14). M0 focused — 41 test, не 2630+.
2. **CI-workflow на GitHub-раннере не исполнялся** (нет dispatch): доказаны YAML-parse, parse-тесты и локальные прогоны скриптов; первый реальный CI-run — owner-visible.
3. **Runtime-монтирование MyWork на 0.2.2 не проверено** — это staging P-17/P-19; `verify-profile` на локальном CLI 0.2.0-rc.2 невозможен, green — CI gate P / P-18.
4. **`dsh-plugin`-совместимость и профильные решения** — P-17 (prep уже снят: `p17-inventory-prep.md`), не M0.
5. Диспозиция плана: plan 29 — только additive-маркеры (7 строк + §13 R29-REV-1), исходные факты датированной базы не переписаны.

## 5. Evidence map

| Срез | Evidence |
|---|---|
| P-01 | `p01-target.md` (+ `.log`) |
| P-02 | `p02-manifests.md` (+ `.log`) |
| P-03 | `p03-gates.md`, `p03-compat.log`, `p03-build.log` |
| P-04 | `p04-ci.md` |
| P-05/P-06/P-07 | `p05-p07-docs.md` (+ `.log`) |
| P-08 | `p08-node22.md` (+ `p08-*.log`) |
| M0 close | этот файл + `m0-focused.log` |

## 6. Статус

**M0 `READY_FOR_REVIEW`.** Все exit-критерии M0 закрыты с мутационными доказательствами; открытые границы перечислены честно. Дальше: независимое ревью V-M0 (fresh, read-only) → M1-срезы (P-10/P-11/P-12/P-13/P-14) → P-15 полный гейт → V-M1.

## 7. V-M0 независимая верификация — disposition (append-only, 2026-11-19 ~23:45)

**Вердикт V-M0: `PASS WITH FINDINGS`** — `verification/m0-review.md` (fresh read-only, ~26 команд, 4 мутации).
M0-состояние воспроизведено полностью: focused 41/41, citation PASS (repo+checkout), `verify-dsh-build` PASS
(371 artifact), `verify-dsh-compat` PASS (22 вердикта), мутации A/B/C дали ровно заявленные RED, откаты SHA-равны.
Ниже — disposition находок (fix-очередь ведётся на task board).

| Finding | Severity | Disposition |
|---|---|---|
| §3.1 wiring/ci-pins считают закомментированный вызов внутри `run: \|` исполняемым («comment-out» оставляет 10/10 green) | **MAJOR** | fix task-23 (фильтр `#`-строк в обоих парсерах + регрессионный тест); **должен попасть до P-15/M1 gate** |
| §3.2 `01-MASTER-PLAN.md:125/193/292` — retired range `<0.3.0-0` без historical-маркера; citation-гейт ловит только `<0.2.0` | MINOR | fix task-24 (additive-маркеры + расширение правила `<0.3.0-0` + тест-класс) |
| §3.3 утверждение `git grep 'единственная целевая' → пусто (весь репозиторий)` не воспроизводится post-commit; критерий M0 (README) выполнен | MINOR | fix task-24 (append-only correction в p05-p07-docs.md; точная область `-- README.md`) |
| §3.4 base-SHA/«no commits» в evidence устарели относительно `de568f2` | NIT | принято: M0 закрыт в коммиты `838ee9e` (product) + `de568f2` (docs/evidence) 23:21; это указано здесь и в §6 |
| §3.5 три утверждения без сохранённого лога (p01:36, p02:14, p04:57) | NIT | fix task-24 (append-only «single-run, log not preserved» / сохранение лога) |

**База ревью:** V-M0 стартовал на `e990018`, перебазировался на `de568f2` после кампанийных коммитов; содержимое
M0-файлов идентично доказательствам (SHA256 контролей совпали с `m0-focused.log`). Вердикт не выявляет дефектов
продукта — MAJOR относится к зубам enforcement-тестов, не к текущей проводке CI.

**Приёмка M0 не выдана:** статус остаётся `READY_FOR_REVIEW`; MAJOR-fix обязателен до закрытия M1-gate.
