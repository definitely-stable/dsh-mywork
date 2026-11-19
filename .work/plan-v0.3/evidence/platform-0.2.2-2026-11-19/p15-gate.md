# P-15 — полный канонический гейт M1 (passed)

- **Срез:** E1 close (M1 gate), plan task P-15; board `task-13`. **Исполнитель:** Lead.
- **Дата:** 2026-11-20 00:35–01:30 +05. **Статус:** `READY_FOR_REVIEW` (не PASS; приёмка — owner; независимое ревью — V-M1/task-15).
- **HEAD:** `40c815e` (фикс фикстуры) — гейт запущен на этом коммите; рабочее дерево чистое кроме pre-existing owner dirs.
- **Полный лог:** `p15-gate.log` (GATE_EXIT=0, GATE_DURATION_S=1390.6).

## 1. Итог гейта (attempt 5 — принятый)

| Шаг | Exit | Факты |
|---|---|---|
| runtime | 0 | `node=24.22.1, pinned=true, sqlite=3.53.4, sqliteWalResetSafe=true, accepted=true, reasons=[]` |
| typecheck | 0 | `Scope: 15 of 16 workspace projects`; `tsc --noEmit` по 15 проектам без ошибок |
| build | 0 | 15 пакетов; controller `lib/index.js` 2.26 MB; web `lib/client.js` 210426 B |
| smoke | 0 | `smoke: all steps passed` (mount/unload на изолированном home; E-03 preflight в smoke-контексте корректно REFUSED — ожидаемо) |
| tests | 0 | **2707 tests / 2707 pass / 0 fail / 0 cancelled / 0 skipped / 0 todo**; duration 969.4 s |
| plan citations | 0 | `PASS (scope=full)`, `version=0.2.2-rc.5 commit=9c2670d3b target=repository`; 24 advisory line-refs (не enforced) |
| ledgers | 0 | `PASS (scope=repository-only)`; 56 карточек, status mismatches 0, derivability ok |
| **Итого** | **0** | ~23.2 мин |

Totals выросли с 2630 (базовая линия) до **2707** (+77 новых тестов кампании), 0 fail/skip.

## 2. Форма запуска (F-02/L-03) — и почему попытки 1–2 упали

Принятая форма:
- pinned Node `C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe` (v24.22.1) первым в PATH;
- **shell-free `pnpm.cmd` шим** в `.tmp/pnpm-launch` (вызывает pinned Node + explicit `pnpm.mjs` 12.4.2) — ДОБАВЛЕН в PATH;
- `$env:npm_execpath` = explicit `pnpm.mjs`; `TEMP/TMP` вне репо; `NODE_OPTIONS=--max-old-space-size=8192`;
- `node <pnpm.mjs> run check`.

Ловушка F-02 (вторая грань): `scripts/workspace.mjs` запускает вложенные `pnpm`-шаги через `runPnpm`, который резолвит `npm_execpath`/`corepack`/PATH. При живом PATH без рабочего pnpm он падает на сломанный shim `C:\Reposit\deepseek-harness\deepseek-harness\node_modules\.bin\pnpm` (`ENOENT`). Attempt 1: без шима → typecheck step spawn ENOENT. Attempt 2: шим с extensionless `pnpm` файлом → probe выбрал его как exe → ENOENT. Attempt 3+: только `pnpm.cmd` первым на PATH → cmd-shim branch, гейт прошёл дальше. Логи: `p15-gate-attempt1.log`, `p15-gate-attempt2.log`.

## 3. Дефекты, найденные полным гейтом, и их фиксы (ценное доказательство зубов)

| Attempt | Результат | Дефект | Fix |
|---|---|---|---|
| 3 | 2706 tests, **2705 pass / 1 fail** | `tests/boundaries.test.mjs:891`: `controller: packages/controller/src/index.ts must not import "../../../scripts/dsh-target.mjs"` — E-03 preflight нарушил infra boundary (parent-relative import запрещён) | `bca7e4c`: target facts выводятся из **собственного манифеста** (`new URL('../package.json', import.meta.url)` + `node:fs`); chain single-source закреплён тестом в `preflight.test.mjs` (derived == scripts/dsh-target.mjs). Boundary-правило НЕ ослаблено. Лог: `p15-gate-attempt3-failed.log` |
| 4 | 2628 tests, **2623 pass / 5 fail** | 5 attention-suite: `ENOENT .tmp/t08-attention-libs/packages/controller/package.json` — стабильная фикстура копировала только `lib/index.js`, а контроллер читает свой манифест | `40c815e`: фикстура копирует `package.json` вместе с бандлом (реальный installed package всегда его несёт). `p15-gate-attempt4-failed.log`; attention+boundaries 116/116 после удаления stale snapshot |
| 5 | **2707/2707, exit 0** | — (принятый прогон) | `p15-gate.log` |

Это ровно то, для чего E-02/E-08 нужен полный гейт: focused-прогоны дефекты не видели.

## 4. Границы — что P-15 НЕ доказывает

1. **GitHub-runner CI не исполнялся** (нет dispatch): доказаны локальные прогоны + parse-тесты.
2. **Runtime-монтирование MyWork в staging/на 0.2.2 не проверено** — P-17/P-19 (M2).
3. `verify-profile` end-to-end на локальном CLI 0.2.0-rc.2 невозможен; зелёный — CI gate P / P-18 (staging).
4. Полный гейт доказывает код на pinned Node 24.22.1; Node 26.13.0 системно отвергается check-runtime по политике.

## 5. Статус

**M1 gate `READY_FOR_REVIEW`** — полный канонический check exit 0, 2707/2707, 0 fail/skip, typecheck/build/smoke/plan/ledgers зелёные, два дефекта найдены и исправлены с evidence. Дальше: независимое ревью V-M1 (task-15) → M2 (P-18/P-17 execution).

## 6. V-M1 NIT-правки этого файла (task-37)

- `GATE_DURATION_S` в §1 шапке приведён к значению лога: **1390.6** (было 1390.7 — NIT 3.4).
- Дубликаты логов удалены по NIT 3.3: `p15-gate-attempt4.log` (байт-копия `p15-gate.log`, SHA256 `D45BA86E…`) и `p15-gate-attempt3.log` (байт-копия `p15-gate-attempt3-failed.log`, SHA256 `2836B1F6…`). Реальные `-failed`-логи и принятый `p15-gate.log` сохранены; ссылки в §3 ведут на `-failed`/принятый лог.
- V-M1 verdict: `verification/m1-review.md` — PASS WITH FINDINGS; delta-фиксы MAJOR/MINOR/NIT и их мутационная проверка — `p13-preflight.md` §7.
