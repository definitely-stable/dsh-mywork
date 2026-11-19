# V-M0 — независимая верификация

**Объект:** кампания 29, §7 M0 (P-01…P-08), close-pack `m0-summary.md`; решения `DECISIONS.md` (D-01…D-10, E-01…E-05, L-01…L-07).
**Режим:** независимое read-only ревью (автор работы — не я). **Исполнитель:** V-M0/task-14.
**Дата:** 2026-11-19 ~23:20–23:40 +05 (Asia/Yekaterinburg).

**База ревью (важно):** на старте ревью (23:20) HEAD был `e990018`, как и записано в evidence; в 23:21 в дереве появились коммиты `838ee9e` (product) и `de568f2` (docs/evidence), то есть close-pack был закоммичен до первого моего прогона. Я перебазировался на **`de568f2`**; SHA256 трёх мутационных целей совпали с pre-mutation hashes из `m0-focused.log:35`, поэтому проверка относится к тому же содержимому, что и доказательства автора. Во время ревью сторонний writer изменил два не относящихся к M0 tracked-файла (`packages/web/src/client/locales.ts`, `tests/web-board.test.mjs`) — я их не трогал; M0-файлы остались неизменны.

---

## 1. Вердикт

**PASS WITH FINDINGS.** Продуктовое состояние M0 воспроизводится полностью: focused 41/41, citation-гейт PASS в обоих режимах, `verify-dsh-build`/`compat` PASS на точном checkout, три мутационных контроля дают ровно заявленные RED, откаты SHA-равны. Найден один **MAJOR**: wiring-тесты считают закомментированный вызов гейта внутри `run: |` исполняемым, поэтому «отключение гейта комментарием» оставляет 10/10 зелёными — это дефект зубов E-02, а не текущей проводки; плюс два MINOR по evidence/остаточному range и два NIT.

---

## 2. Проверенные команды

Окружение всех прогонов — доказанная форма L-03: pinned Node `C:\Users\Dmitry\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe` (v24.22.1) первым в PATH; `$env:npm_execpath` = `H:\.pnpm-store\v11\links\@\pnpm\12.4.2\f6c04c51569ad17329595648978a95bb61c85b87174d5701d9eef91259f69e26\node_modules\pnpm\bin\pnpm.mjs`; `$env:TEMP=$env:TMP='C:\Users\Dmitry\AppData\Local\Temp'`. Логи — `.tmp/m0-review/` (gitignored).

| # | Команда | Exit | Наблюдение (моё) |
|---|---|---|---|
| 1 | `node --test tests/dsh-target.test.mjs tests/dsh-target-version.test.mjs tests/dsh-gates-wiring.test.mjs tests/ci-pins.test.mjs tests/peer-gate.test.mjs tests/plan-citations-gate.test.mjs tests/ui-package.test.mjs tests/publish-manifest.test.mjs tests/scripts-pack-idempotent.test.mjs` | **0** | `tests 41 / pass 41 / fail 0 / skipped 0` — совпадает с `m0-summary.md:12` (лог `focused.log`) |
| 2 | `node scripts/check-plan-citations.mjs` | **0** | `PASS (scope=full)`, `version=0.2.2-rc.5 commit=9c2670d3b target=repository`, строка «repository-scoped, not runtime-verified» присутствует |
| 3 | `node scripts/check-plan-citations.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` | **0** | `PASS (scope=full)`, `target=checkout`, version/commit из checkout; checkout HEAD = `9c2670d3bce5…`, дерево чистое (`git status` 0 строк) |
| 4 | `git diff --check` | **0** | whitespace-ошибок нет; на текущем чистом дереве только autocrlf-warning про `locales.ts` |
| 5 | `node scripts/verify-dsh-compatibility.mjs --dsh-checkout …\dsh-0.2.2-rc.5` | **0** | `DSH compatibility: PASS (0.2.2-rc.5 @ 9c2670d3bc; 22 real admission verdicts across controller/web)` — ровно 22 вердикта, как в `p03-gates.md:41` |
| 6 | `node scripts/verify-dsh-build.mjs --dsh-checkout …\dsh-0.2.2-rc.5` | **0** | `DSH preflight: PASS (0.2.2-rc.5 @ 9c2670d3bc, 371 verified client artifacts)` — 371, как заявлено |
| 7 | `node scripts/verify-dsh-build.mjs` (без args) | **1** | usage-assertion; mandatory `--dsh-checkout` работает (негативный контроль) |
| 8 | `node scripts/verify-dsh-compatibility.mjs` (без args) | **1** | usage-assertion |
| 9 | `node scripts/verify-dsh-compatibility.mjs --dsh-checkout …\dsh-0.2.1-rc.5` | **1** | отказ по SHA: старый checkout не проходит (retired negative control) |
| 10 | `node scripts/check-runtime.mjs` | **0** | `check-runtime: PASS`, `accepted:true`, pinned Node 24.22.1 |
| 11 | `node --test tests/runner-canon.test.mjs tests/workspace-check.test.mjs` | **0** | 9/9 pass — canon/workspace не сломаны новыми скриптами |
| 12 | **Мутация A** `packages/controller/package.json`: `engines.dsh` → exact `0.2.1-rc.5`; затем `node --test tests/dsh-target.test.mjs tests/dsh-target-version.test.mjs` | **1** | 5 tests, 3 pass / **2 fail**: `both delivered MyWork bundles declare the supported DSH range (D-02)` + `P-01 both delivered bundles declare the supported range (D-02)`; откат: SHA `E04E6860…` == pre, `git status` чист |
| 13 | **Мутация B** удалить `"verify:dsh-build"` из root `package.json`; затем `node --test tests/dsh-gates-wiring.test.mjs tests/ci-pins.test.mjs` | **1** | 10 tests, 9 pass / **1 fail**: `P-03 each DSH verify gate has a root npm script that invokes it`; ci-pins остался зелёным (об этом ниже, §3.1); откат: SHA `474D165A…` == pre |
| 14 | **Мутация C** удалить job `node22-refusal` из `ci.yml`; затем `node --test tests/peer-gate.test.mjs tests/ci-pins.test.mjs` | **1** | 10 tests, 7 pass / **3 fail**: `P-04 the Node-22 refusal negative control is alive and still refuses`, `P-04 the workflow still has the split gates and valid basic structure`, `every production CI job runs the pin the runtime gate enforces`; откат: SHA `1BBAFDB3…` == pre |
| 15 | **Доп. мутация (моя, falsification теста):** закомментировать обе строки `node scripts/verify-dsh-build.mjs …` / `verify-dsh-compatibility.mjs …` **внутри** `run: |`; затем `node --test tests/dsh-gates-wiring.test.mjs tests/ci-pins.test.mjs` | **0** | 10/10 pass — тест **не отличает** комментарий от исполняемой команды (§3.1); откат SHA `1BBAFDB3…` == pre |
| 16 | post-restore: 5 файлов (`dsh-target`, `dsh-target-version`, `dsh-gates-wiring`, `ci-pins`, `peer-gate`) | **0** | 19/19 pass — совпадает с `m0-focused.log:74-77` |
| 17 | `git grep -n '0.2.1-rc.5' -- . ':(exclude).work/**'` | 0 | 11 вхождений в 7 файлах; все — константы/комментарии historical, negative controls тестов, README-пометка «историческая база»; активных target-claim нет |
| 18 | `git grep -n 'b830ec950' -- . ':(exclude).work/**'` | 0 | одно вхождение: `scripts/dsh-target.mjs:80` `BASELINE_COMMIT` (historical) |
| 19 | `git grep -n '>=\?0\.1\.7-rc\.2' -- …` (активные поверхности) | 0 | README/pnpm-workspace/manifests/delta — пусто; plan 29:41/:283 — факт установленного/текст требования P-07; **остались** `01-MASTER-PLAN.md:125,193,292` без historical-маркера (§3.2) |
| 20 | `git grep -n 'единственная целевая' -- .` | **0** | **не пусто**: `29-…md:281`, `tests/dsh-target.test.mjs:81`, evidence-файлы; README-специфичная проверка пуста (§3.3) |
| 21 | Поиск `compatibility.json` / `version-exemption` в репо и `C:\Users\Dmitry\.dsh` | — | не найдено ни одного exemption-файла; live-профиль только читал |
| 22 | Секреты в evidence (`sk-…`, `ghp_…`, `BEGIN … PRIVATE KEY`, `Authorization:`, `password=`) | — | `NO_MATCHES` по всем `.md/.log` evidence-каталога, включая p09/p17 |

---

## 3. Findings

### 3.1 MAJOR — wiring-тесты не видят закомментированный вызов гейта внутри `run: |`

**Файлы/строки:** `tests/dsh-gates-wiring.test.mjs:69-73` (накопление `body.push(line)` без фильтра комментариев), `:92` (`executed`); `tests/ci-pins.test.mjs:85-93` и `:102`; заявления о свойстве — `tests/dsh-gates-wiring.test.mjs:7-8` («a comment … can never satisfy it»), `tests/ci-pins.test.mjs:4-5` («never about comment prose»).

**Что не так.** Block-scalar тело `run: |` парсится построчно; строки, начинающиеся с `#`, попадают в `executed`. PowerShell их не исполняет, но тест считает, что гейт вызван. Я заменил обе фактические команды на `# node scripts/verify-dsh-… --dsh-checkout …` — `node --test tests/dsh-gates-wiring.test.mjs tests/ci-pins.test.mjs` дал **10/10 pass, exit 0** (лог `.tmp/m0-review/mut-comment.log`; откат SHA `1BBAFDB3…` == pre). То есть CI-шаг мог бы стать no-op, а «зубы» E-02/P-03/P-04 остались бы зелёными.

**Почему это важно.** E-02 звучит буквально «гейт, который никто не вызывает, считается удалённым»; закомментированный вызов — это ровно «не вызывается». Вероятный сценарий (отладка CI: закомментировать две строки, забыть вернуть) проходит все проверки. Докстринги тестов обещают больше, чем тесты делают.

**Минимальный фикс.** В обоих хелперах при накоплении block body пропускать строки с `line.trim().startsWith('#')` (и для plain-scalar ветки не принимать значение, начинающееся с `#`); затем `executed.includes('node scripts/verify-…')`. Добавить эту мутацию в тест (comment-out → RED). Это одна-две строки на файл.

**Почему не BLOCKER.** Текущий `ci.yml` действительно содержит исполняемые вызовы (я проверил тела и прогнал скрипты локально); дефект — в доказательстве, а не в проводке.

### 3.2 MINOR — остаточный retired-range `<0.3.0-0` в активном master plan и слепое пятно citation-гейта

**Файлы/строки:** `.work/plan-v0.3/01-MASTER-PLAN.md:125`, `:193`, `:292` — «публикуем … `>=0.1.7-rc.2 <0.3.0-0`» без historical-маркера; `scripts/check-plan-citations.mjs:75` — `SUPERSEDED_RANGE = '>=0.1.7-rc.2 <0.2.0'`, правило `:324` проверяет только этот (более старый) диапазон, а не `<0.3.0-0`.

**Что не так.** P-07 в плане требует «`git grep` не находит устаревший range-claim вне historical». Формально это не выполнено: master plan — активный документ (сам гейт в комментарии `:31` называет его active), а три строки содержат retired-range в инструктивном наклонении («публикуем»). Гейт их не ловит, потому что ищет `<0.2.0`; `<0.3.0-0` не покрыт. Автор это **не скрывает**: `p05-p07-docs.md:96-102` перечисляет master plan как датированную запись и кандидата P-33. Поэтому MINOR, а не MAJOR.

**Почему важно.** Это второй источник истины о совместимости в активном планировочном документе; читатель master plan получит снятый диапазон, а гейт цитат подтвердит «PASS». P-07 в `m0-summary.md:37` отмечен «выполнено» без оговорки о partial.

**Минимальный фикс.** Дописать historical-маркер к трём строкам (P-33, как и запланировано) **или** расширить `SUPERSEDED_RANGE`/правило на `<0.3.0-0` с тем же маркерным исключением; в `m0-summary` пометить P-07 как partial с указателем на P-33.

### 3.3 MINOR — утверждение «`git grep 'единственная целевая'` → пусто (весь репозиторий)» не воспроизводится на HEAD

**Файлы/строки:** `p05-p07-docs.md:77` и `:142` (плюс `m0-summary.md:37` в мягкой форме).

**Что не так.** На `de568f2` `git grep -n 'единственная целевая' -- .` завершается **exit 0** и находит: `.work/plan-v0.3/29-…md:281` (текст требования P-06 в кавычках), `tests/dsh-target.test.mjs:81` (негативная проверка README), `p01-target.md:28`, `p05-p07-docs.md:68` и др. В момент среза кампания была untracked, поэтому `git grep` (только tracked) действительно был пуст; после коммита `de568f2` команда «весь репозиторий» даёт другой результат. Собственно критерий M0 — «в README нет claim» — выполнен: `git grep -- README.md` пуст, тест `dsh-target.test.mjs:81` зелёный.

**Почему важно.** Ревьюер, повторяющий команду из evidence, получает расхождение и вынужден выяснять, что именно проверялось. Это подрывает доверие к соседним grep-утверждениям.

**Минимальный фикс.** Записать команду с точной областью (`-- README.md`) или добавить оговорку «на момент среза campaign-файлы были untracked; проверялся только README».

### 3.4 NIT — base-SHA/«no commits» в evidence устарели относительно HEAD

**Файлы/строки:** `m0-summary.md:3-4` («HEAD `e990018` … campaign-файлы в рабочем дереве, коммит — после закрытия»), `p03-gates.md:62`, `p04-ci.md:81`, `p08-node22.md:53` («no commits, no push»).

**Что не так.** На HEAD `de568f2` уже есть коммиты `838ee9e` + `de568f2` (23:21), сделанные после записи close-pack (mtime `m0-summary` 23:18:40). Для самого среза это было верно в момент записи, и L-02 разрешает локальные коммиты, но в закоммиченном виде evidence утверждает состояние, которого больше нет. Проверка от этого не страдает: все мои прогоны на `de568f2` дали те же числа, а pre-mutation SHA256 совпали с `m0-focused.log:35`.

**Минимальный фикс.** Одна строка-примечание в `m0-summary` с SHA коммитов, в которые вошёл close-pack, либо обновление фразы «commit — после закрытия M0» на фактический SHA.

### 3.5 NIT — единичные утверждения без сохранённого лога

**Файлы/строки:** `p01-target.md:36` (in-memory mutation-probe: команда/лог не сохранены), `p02-manifests.md:14` (`team_task_get task-1 → completed rev3` — борда мне недоступна, см. §6), `p04-ci.md:57` (реальный YAML-parse через `yaml@2.9.0`: в evidence-каталоге лога нет).

**Почему важно.** L-01 требует команду+exit+наблюдение на каждый срез; для трёх утверждений проверяема только проза, а не артефакт. Не влияет на вердикт: остальные утверждения этих срезов воспроизведены.

**Минимальный фикс.** Сохранить логи в evidence или явно помечать утверждение как «single-run, log not preserved».

---

## 4. Что проверено и сочтено корректным

1. **Единый источник.** `scripts/dsh-target.mjs` (80 строк): `TARGET_VERSION='0.2.2-rc.5'`, `TARGET_COMMIT='9c2670d3bce5275e0d1610272958121af87787bb'`, `TARGET_TAG`, `SUPPORTED_RANGE` производный, `TESTED_VERSIONS=[target]`, `RUNTIME_REFUSED` — 7 версий, включая `0.2.1-rc.5`/`0.3.0`, `NODE_VERSION='24.22.1'`, `BASELINE_*` помечены historical. Дублирования target-строки в гейтах нет (проверено wiring-тестом и чтением).
2. **Манифесты.** controller/web: version `0.2.0`, `engines.dsh = ^0.2.2-rc.5`, peer `@deepseek-ai/dsh = ^0.2.2-rc.5`, nested `dsh.engines` отсутствует; Cordis 4.1.0 — известное M1/P-12 изменение, не M0-дефект.
3. **CI.** exact pin `@deepseek-ai/dsh@0.2.2-rc.5` (единственный в файле); шаг `DSH CLI matches the pinned target` читает `TARGET_VERSION` из модуля и `throw` при расхождении; оба source-гейта видны как исполняемые `run:`-тела, шаг условен по `vars.DSH_CHECKOUT` с документированной границей local/staging; `node22-refusal` жив (Node 22.19.0, три refusal-assertion); acceptance-jobs на `24.22.1`. Diff `e990018..HEAD` по ci.yml показывает функционально только смену пина и добавление шагов; тело node22-job изменено только комментариями.
4. **Focused gate.** 41/41 exit 0; после всех моих мутаций и откатов — 19/19 exit 0; SHA256 целей совпали с pre-mutation значениями автора (`E04E6860…`, `474D165A…`, `1BBAFDB3…`), `git status` по ним чист.
5. **Мутации автора воспроизведены точно:** A — 2 fail (обе named-проверки manifest range), B — 1 fail (`P-03 each DSH verify gate has a root npm script…`; ci-pins при этом зелёный — это соответствует заявлению `m0-summary.md:24`, а не «wiring/ci-pins RED» из моего промпта), C — 3 fail (обе ci-pins + peer-gate).
6. **Source-гейты.** `verify-dsh-build` PASS (371 artifact), `verify-dsh-compat` PASS (22 вердикта), no-arg → exit 1, retired checkout → exit 1. Это подтверждает и «PASS на точном checkout», и «старый checkout краснеет».
7. **Citation-гейт.** PASS в repository- и checkout-режимах; `target=repository` явно печатается; positive controls не самореферентны (тесты с synthetic `dsh-target.mjs` — 11/11).
8. **Docs/статус.** README: статус-блок target/staging/live, `0.2.2-rc.5` и `^0.2.2-rc.5`, live честно назван нерабочим до cutover; «единственная целевая» в README отсутствует; старый range отсутствует в README/pnpm-workspace/manifests/delta; plan-v0.3 README D04 переписан на `SUPPORTED_RANGE`, строка статуса помечена historical.
9. **Plan 29.** 424 строки, ровно 7 маркеров historical на строках 3, 5, 17, 40, 42, 43, 291; §13 R29-REV-1 присутствует; факты датированной базы не переписаны (additive).
10. **P-08.** Job `node22-refusal` сохранён, тело содержит 22.19.0 / SQLite 3.50.4 / `sqliteWalResetSafe=false` / Node-line reason; запрещённый тест «в CI нет node < 24.9» отсутствует (`git grep` exit 1); `check-runtime` под pinned Node PASS; probe-лог `p08-probe.log` подтверждает policy-вердикт.
11. **Exemptions/секреты.** Ни `compatibility.json`, ни `version-exemption`/`allow-version` в репозитории и live-профиле не найдено; секретов в evidence-логах нет.
12. **Границы честно перечислены** в `m0-summary.md:41-47`, `p03:59-60`, `p04:75-80`, `p08:51-53`: full `check` (P-15), GitHub-runner CI, runtime mount P-17/P-19, verify-profile e2e — не M0, и они не выданы за доказанные.

---

## 5. Невоспроизводимые утверждения отчёта

| Утверждение | Где | Что при моём прогоне |
|---|---|---|
| HEAD `e990018`, campaign-файлы uncommitted | `m0-summary.md:3-4` | HEAD `de568f2`; коммиты `838ee9e`/`de568f2` (23:21). Содержимое M0-файлов идентично (SHA совпали), но base-строка устарела. |
| `git grep 'единственная целевая'` → пусто, «весь репозиторий» | `p05-p07-docs.md:77,142` | exit 0, вхождения в plan 29:281, `tests/dsh-target.test.mjs:81`, evidence. README-специфично — пусто (критерий выполнен). |
| P-07 «git grep не находит устаревший range-claim вне historical» | план §7 P-07; `m0-summary.md:37` | master plan 125/193/292 содержат `<0.3.0-0>` без маркера; гейт это не ловит (см. §3.2). |
| `p02` slice-diffstat «8 files, 33 insertions(+), 18 deletions(-)» | `p02-manifests.md:48` | Не воспроизводимо на финальном дереве: P-12 уже изменил controller Cordis 4.1.0; slice-time состояния нет ни в коммите, ни в копии. Лог `p02-manifests.log` есть, но diff не сохранён. |
| YAML-parse `yaml@2.9.0` | `p04-ci.md:57` | Лог в evidence-каталоге отсутствует; повторно не запускал (нужен парсер из checkout-store). |
| Board-состояние `task-1 completed rev3` | `p02-manifests.md:14` | Team-task инструментов в моём toolset нет (см. §6); проверить нельзя. |
| «M-1 удалил job block 2160 chars» | `p08-node22.md:43` | Длину не мерил; класс мутации (удаление job → 3 RED) воспроизведён. |

---

## 6. Что осталось непроверенным и почему

1. **Исполнение `ci.yml` на GitHub-runner** — нет dispatch; проверены только текст/парсеры/локальные скрипты. Это объявленная граница M0, не дефект.
2. **`verify-profile` end-to-end** — локальный `dsh` CLI = `0.2.0-rc.2`, который не монтирует ни retired pin, ни `^0.2.2-rc.5`; F-05 проверен структурно + wiring-тестом (и мутацией автора), зелёный e2e — CI gate P / P-18.
3. **Полный `pnpm run check` (P-15), runtime mount P-17/P-19, staging/cutover** — вне M0 по плану; я их не запускал.
4. **Доступность `@deepseek-ai/dsh@0.2.2-rc.5` в npm** — проверял source-checkout `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5` (HEAD `9c2670d3…`, чистый), а не registry.
5. **Live-профиль** — только read-only поиск exemption-файлов; ничего не писал, DSH_HOME не менял.
6. **Task-14 (claim/complete)** — в моём toolset отсутствуют `team_task_get`/`team_task_update`; HTTP API GUI отдаёт 401, CLI `dsh` не имеет team-команд. Поэтому задачу я не заклеймил и не закрыл; борду не трогал. Вердикт передан родителю сообщением.
7. **P-10/P-11/P-12 (M1)** — вне scope; `tests/cordis-pins.test.mjs` и Cordis 4.1.0 присутствуют в дереве как известное M1-изменение и не оценивались. Замечу лишь, что коммит `838ee9e` смешивает M0 и P-12 — на вердикт M0 не влияет (по указанию родителя), но атомарность коммита не идеальна.
8. **Параллельный writer** — во время ревью изменились `packages/web/src/client/locales.ts` и `tests/web-board.test.mjs`; это не мои и не M0-файлы, но дерево в момент ревью двигалось. M0-цели (controller manifest, root package.json, ci.yml) остались с pre-mutation SHA.
