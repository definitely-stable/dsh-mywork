# 04 — Канонический открытый объём Stage 5 (интеграция проверенного инвентаря)

Основа: `sub-04-open-work.md` (полный инвентарь, 151 строка; подготовлен Lead-субагентом и **спот-верифицирован** мной — см. §3). Здесь — сжатая, decision-готовая версия и привязка к доказательствам. Уровни: [C] доставлено и заявлено с evidence/gate; [H] частично / honest partial; [G] пробел/не подтверждено; [R] отложенный дефект с триггером; [P] предложение.
Дата среза документов: 2026-11-09 (HEAD `e990018`, docs-коммит поверх кампании T09); перепроверено 2026-11-19 без запуска кода кампании.

## 1. Статус последней зелёной границы

- **[C]** Последний полный зелёный gate кампании: **2630/2630 tests, exit 0**, база `67f1c23`; typecheck 15/15, build 15, fingerprint 553/553; длительность тестовой фазы 840 133 ms (`evidence/t09-full-2026-11-08/REPORT.md:3,9,67`). HEAD `e990018` — docs-коммит поверх (`git log`: «record the independent D/E fix verification»), т.е. кода после зелёного прогона не менялось.
- **[C]** Сам T09 закрыт **только в объявленном объёме**; пять non-Git integration paths реализованы, но остаются 5-6 явных границ (см. §2).
- **[G]** Stage 5 **не закрыт** ни одним документом: T02/T03/T04 не подтверждены, T11…T22 открыты (`sub-04-open-work.md:43`); live cutover/paid canary нигде не заявлены.
- **[C] Кампании-предшественники (из sub-04 §3)**: 25 review-fixes — **честный exit 1** (2375 PASS / 1 ENV failure / 0 skip); 26 tails — exit 0, 2472/2472; 27 T05-C — exit 0, 2515/2515 (`e711e03`); 28 full T09 — exit 0, 2630/2630 (`67f1c23`). Считать базу 25 «зелёной» нельзя. Мой прогон 2026-11-19 — 2630/2630 на HEAD `e990018` (см. `03-gates.md`), т.е. зелёная граница воспроизведена.

## 2. Открытые работы, которые действительно надо планировать

| # | Работа | Статус | Якорь (план/код) | Что именно осталось |
|---|---|---|---|---|
| 1 | **T05** (целиком) | [H] | `.work/plan-v0.3/24-STAGE5-CONTINUATION-2026-11-02.md:35,365` | T17 HTTP/CLI aggregation `budgetVerdict`/doctor; отдельный runtime для auxiliary calls; planner/optimizer runtime; сквозная цепь worker→reviewer→successor→approve→human gate→done как acceptance (`24:38`) |
| 2 | **T09** — 5 границ | [H] | `24:34,44,424`; `28…REPORT:53-58` | (a) ADR028:403 no-worktree execution `non-git-ops`; (b) non-diff review path; (c) verification-name evaluator (11 имён); (d) expiry re-request acceptance; (e) HTTP/CLI publish route (T17) + GUI published evidence (T10) |
| 3 | **T17** aggregation + publish | [G] | `24:512` | `ModelRequestLedger.diagnostics()` есть, агрегации/doctor/export/repair/retention и publish route нет |
| 4 | **T10** GUI published evidence + deep link | [H] | `24:435` | deep link к карточке, recovery-verbs (`resume-integration`), evidence refs только из последнего review package (`28:20`), общий performance gate |
| 5 | **B-37** остаток | [C]/[H] | `24:42`; контракт закрыт T08 (`26df393`) | `review-failed` не создаёт HumanDecision; deadline 24h — константа; GUI inbox → T08/T10 (в матрице `readiness:63` B-37 «частично» — устаревшая строка до T08) |
| 6 | **T04** compatibility/SQLite (вход в rc.5) | [G]? | `24:353,363` | заявленной доставки нет; фактически подтверждать: gate на 0.2.1-rc.5 checkout, SQLite WAL policy — часть есть в `03-gates.md` |
| 7 | **T11/T12** performance/bulk/a11y | [G]/[H] | `24:447,460` | bulk/multi-select (B-34 «частично»), полная a11y-матрица/AT, performance gate |
| 8 | **T19** clean-machine packaging/cutover rehearsal | [G] | `24:536` | 64 locale drift, remote warning, target plugins, completed canary — **прямо связано с cutover** (см. 02 §4) |
| 9 | **T13…T18, T20…T22** | [G] | `24:471-573` | graph/calendar, Idea Bank, legacy reader/preview/import, Team/Settings/Role Lab, procedure runtime, learner, закрытие Stage 5, offline Harness² |
| 10 | **Open R-* (реестр §16)** | 30 строк без закрытия (классификация sub-04) | `01-MASTER-PLAN.md:492-656`; сводка `sub-04-open-work.md:47-84` | 17 «отправлено» (текстовые дефекты плана), 1 «открыто», 12 «записано с триггером» (runtime: R-62/R-64/R-65/R-66/R-72/R-75/R-79/R-80/R-81/R-82/R-83/R-86) |

Сквозные зависимости (по `24…§11` и sub-04): **T17 → T09e/T05**; **T10 → T09e**; **T09 (b→c→d)** — порядок «review admission → criteria evaluation»; **T04 → всё platform-bound**; T19 зависит от T05/T08/T12/T14/T17.

## 3. Что я проверил лично (спот-верификация sub-04)

- **[C]** `67f1c23` + «2630/2630» + «пять non-Git integration paths» — `evidence/t09-full-2026-11-08/REPORT.md:3,9,67` (совпадает с sub-04).
- **[C]** R-02 действительно на `01-MASTER-PLAN.md:499` (арифметика матриц) — совпадает.
- **[C]** Моя грубая перепроверка §16: в диапазоне строк 492-656 — 109 строк с `R-NN`, из них ~34 без слова «исправлено» (sub-04 классифицирует 30 «без закрытия» после исключения R-95…R-106 и строк-заголовков); расхождение в счёте — методика фильтра, не противоречие по существу.
- **[C]** `HEAD` = `e990018da232e1dd7f543604a527638e8a52fc64` (полный SHA, проверено).
- **[G]** Остальные строки таблиц sub-04 приняты как **заявления планов** (он это явно оговаривает, `sub-04-open-work.md:6,12`); код кампании я не перепроверял — это не входило в бюджет W2.

## 4. Следующие действия (порядок зависимостей, [P])

1. **T17** (aggregation + HTTP/CLI publish) — разблокирует T09e и T05.
2. **T10** (GUI published evidence + deep link) — потребляет publish-артефакты.
3. **T09 b→c→d** (non-diff review → verification evaluator → expiry re-request).
4. **T09a** ADR028:403 no-worktree — требует нового execution plan и не-Git-bound review.
5. **T19/cutover-подготовка** — после T04-подтверждения и решения по платформе (0.2.2) — см. `02-runtime-deployment.md` §4 и `05-fragility-rank.md` #1/#6/#7.
6. **R-* runtime-триггеры** (R-81 reject-плечо, R-82 maxReviewLoops, R-79/R-80 artifact/head durability) — включать в ближайшие T-срезы, а не отдельной кампанией.
