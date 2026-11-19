# 01 — Установленные сторонние плагины: матрица и перекрытие с MyWork

Версии измерены чтением `package.json` в `C:\Users\Dmitry\.dsh\profiles\web\node_modules\<pkg>\package.json` (live) и `C:\DSH-Backups\migration-20261031-rc5\staging-home\profiles\web\node_modules\<pkg>\package.json` (staged), **не** по `^`-диапазонам манифеста. Профиль — READ-ONLY, ничего не устанавливалось. Уровни: [C] подтверждено файлом, [R] README, [G] вывод, [H] гипотеза.

## 0. Композиционная оговорка (важно для чтения матрицы)

- Текущий файл `C:\Users\Dmitry\.dsh\profiles\web\package.json` перечисляет в `dsh.profile.bundles` 15 бандлов: `@deepseek-ai/dsh-base`, `dsh-web-app`, `dsh-context`, `dsh-client-auto-continue`, `dshmarket`, `dsh-opencode-session`, `dsh-opencode-go-usage`, `@deepseek-ai/dsh-experimental-agent-team-profile`, `@deepseek-ai/dsh-experimental-auto-review`, `dsh-plugin`, `@deepseek-ai/dsh-experimental-schedule-bundle`, `dsh-rus`, `@dsh-mywork/controller`, `@dsh-mywork/web`, `@liustack/modsearch`. [C]
- Семейство `@linxin666/*`, `@goodandready/dsh-lanmode`, `@nonamelego/dsh-catppuccin`, `misakanet`, `dsh-locale-ru-plugins` **установлены, но в этом списке отсутствуют**; при этом `cordis.patch.yml` профиля содержит override-строки `web-ui-task-board`, `web-ui-remote-web-ui`, `web-ui-skill-explorer`, `web-ui-ssh`, `web-ui-pet`, `web-ui-i18n`, `dsh-catppuccin`, lan-bind-блок и др. — эти строки вставляются patch-файлом бандла `@linxin666/dsh-web-all` (`...\dsh-web-all\cordis.patch.yml:14-60`). [C]
- Backup `package.json.bak-20260926-plugin-cleanup` содержит в bundles `@linxin666/dsh-web-all`, `dsh-client-ui-task-board`, `@linxin666/dsh-remote-web-ui`, `@nonamelego/dsh-catppuccin`, `misakanet`, `dsh-locale-ru-plugins` — т.е. текущий список **моложе** и является результатом чистки. **Сверено с sub-01 и проверено лично:** эти плагины установлены, но **не входят в активный стек**; runtime-состояние перестало писаться — `C:\Users\Dmitry\.dsh\task-board\ledger-v2.json` = 17.10.2026 10:35, `...\dsh-usage\provider-snapshots.json` = 17.10.2026 10:36, тогда как `...\dsh-mywork\state` = 07.11.2026, `...\logs\opencode-session.log` = 19.11.2026 02:28. Патч-строки `web-ui-*`/`dsh-catppuccin` в `cordis.patch.yml`, вероятно, потеряли владельца (id приходили из снятых бандлов); поведение загрузчика на orphan-строках не проверялось (запуск CLI вне scope). [C]/[R]
- **Live-рантайм = 0.2.0-rc.2**, а не 0.2.1-rc.5: `C:\Reposit\deepseek-harness\deepseek-harness\package.json` → `@deepseek-ai/dsh-root` 0.2.0-rc.2 (проверено лично). Установленный `@dsh-mywork/controller` 0.1.0 пинит `engines.dsh: 0.2.1-rc.5` **точно** и peer `@deepseek-ai/dsh: 0.2.1-rc.5` **точно**. Старый app-boot (`packages/boot/app-boot/src/profile.ts:655-690`) при несовместимости бандла **молча** кладёт его в `skippedBundles`; гейт сравнивает только peerDependencies с именами `@deepseek-ai/dsh*` (`plugin-compatibility.ts:evaluatePluginCompatibility`), `engines.dsh` не читает. Следствие: на live формально MyWork-бандл должен быть skipped (но state пишется — процесс мог подняться до подмены тарбола; это зона W2). [C]/[H]
- Дубли локальной русификации: в профиле одновременно `dsh-rus` (link на `dsh-locale`), `dsh-locale-ru` 0.1.1 и `dsh-locale-ru-plugins` 0.1.0 → три пути локализации; ledger фиксирует провал drift-аудита словаря (64 записи) — кандидат на retirement. [C]

## 1. Матрица установленных плагинов

| Пакет | Live | Staged | Что делает | Перекрытие с MyWork | Что перенять | Риск совместимости с 0.2.2 | Evidence |
|---|---|---|---|---|---|---|---|
| `@linxin666/dsh-web-all` | 0.4.4 | 0.4.12 | Мета-бандл 18 пакетов (task-board, remote-web-ui, git-graph, market, skills, usage, pet, i18n…); генерирует namespace-строки `web-ui-*` | Среднее: UI-слой | Агрегатор-дистрибуция + namespaced rows («один отдельный title на family») | **Высокий**: churn 0.4.4→0.4.12→0.4.19 за ~2 недели; семейство дробится (team/github/remote) | `...\dsh-web-all\package.json`, `cordis.patch.yml`; npm 0.4.19 (16.11.2026) [C] |
| `@linxin666/dsh-client-ui-task-board` | 0.4.4 | 0.4.12 | 5-колоночный kanban; карточки запускают реальные DSH-сессии, cron, история ≤20, ledger JSON v3, freeze/handover, subtasks, project partition, 8 tools | **Высокое**: board + execution | permission-confirm gate; freeze/handover; bounded history; same-origin fence | Высокий: 5 статусов теряют review/attempts; API 0.4.x нестабилен; `dsh.client.inject` мог измениться | package.json; README (features/security); `src/core/tasks.ts:COLUMNS` [C] |
| `@linxin666/dsh-remote-web-ui` | 0.4.4 | 0.4.12 | Scan-to-pair remote GUI: pairing tokens, device sessions, `/api/pair`, gated `/remote`, LAN bind toggle, cloudflared tunnel, mobile-адаптация | Низкое: auth/remote-слой (не board) | Pairing/token lifecycle, gated-channel модель | Средний: ledger фиксирует CRITICAL open-fence warning posture-probe; пишет managed-блок в профиль | README (Remote Web UI); `dsh-migration-2026-10-31.md:54` [C]/[R] |
| `dsh-context` | 0.62.3 | 0.78.2 | Context Dashboard: KPI/7-дневный token-cost chart, heatmap, composition ring, session cards, `/context` | Низкое–среднее: context fabric/insights | KPI/heatmap UX для MyWork-контекста; measure → не «магия» | Средний: версия сильно отстаёт от staged; panel API | README head; package.json [R] |
| `dsh-client-auto-continue` | 0.12.1 | 0.17.1 | Авто-«continue» после сетевого обрыва/нечеловеческой остановки | Низкое: «удержание работы» на сетевом уровне | Локализация prompt, pause-global семантика | Средний: ledger: session-only toggle не паузил global-плагин (attempts recovery) | README; ledger:43,56 [C] |
| `dsh-plugin` | 1.4.13 | 2.2.5 | Маркетплейс-хаб 10000+ плагинов (dsh-plugin.org / dsh-plugin-hub) | Низкое: дистрибуция | Marketplace install/update UX | Средний: GitHub-only установки = supply-chain риск | README head; lib URLs [R] |
| `dshmarket` | 1.66.8 | 1.73.6 | Визуальный plugin market 4200+ (каталог awesome-dsh-plugin.com), hot disable/enable через patch-строки, update API v1, recovery-экран | Низкое: дистрибуция | Update-check API v1; recovery при сломанном boot | Средний: пишет `cordis.patch.yml` и bundle-дизаблит | README:34-52 [C] |
| `misakanet` | 2.40.0 | 2.50.1 | MCP failure-memory: индексированные «уроки ошибок», evidence-rated | Среднее: review-уроки/evidence | Схема evidence-rated failure lessons (перенести в review/memory MyWork) | Низкий–средний: внешний MCP | README head; package.json [R] |
| `@liustack/modsearch` | 5.10.11 | — | Web/X/page search для моделей без нативного web | Нет | — | Низкий | README head [R] |
| `dsh-opencode-session` | 0.1.1 | 0.1.1 | Стабильный `x-opencode-session` header для OpenCode/Go провайдеров | Нет | — | Низкий (узкий) | README head [R] |
| `dsh-opencode-go-usage` | 0.4.0 (github:yascitom) | 1.4.1 (npm) | Квоты OpenCode Go + per-session token/cache usage widget | Низкое: token meter UX | Per-session/by-model usage drilldown | Средний: live поставлен с GitHub, staged — другой npm-проект; замена проекта | README head; ledger:46 [C] |
| `@goodandready/dsh-lanmode` | 0.8.19 | 0.8.53 | LAN-доступ: mDNS (`dsh.local`), PWA, root CA, QR, auto-TLS, notifications | Среднее: remote/auth слой; **конфликт** с remote-web-ui | mDNS/PWA идеи; не ставить оба remote-пути | **Высокий**: дублирует remote-web-ui; alpha-compat hotfix в README | README head; package.json [C] |
| `@nonamelego/dsh-catppuccin` | 0.5.9 | 0.6.5 | Темы Catppuccin + glassmorphism skin | Нет (theming) | theme-token usage | Низкий | package.json [C] |
| `dsh-locale-ru` | 0.1.1 | 0.1.1 | Русский UI (официальный client-plugin) | Нет (i18n) | i18n регистрация | Низкий | package.json; README [C] |
| `dsh-rus` (link) | 0.1.0 | 0.1.0 | Локальный русский бандл (`C:\Reposit\deepseek-harness\dsh-locale`) | Нет | — | **Высокий** для cutover: drift-аудит FAIL (64 записи) | ledger:48,50 [C] |
| `dsh-locale-ru-plugins` (link) | 0.1.0 | 0.1.0 | Локальный словарь сторонних плагинов | Нет | — | **Высокий** для cutover (локализация — блокер) | ledger:48 [C] |
| `@dsh-mywork/controller` + `/web` | 0.1.0 | — | Сам MyWork (baseline) | — | — | Целевая совместимость 0.2.1-rc.5 (W1/W2) | live `package.json`, `.tmp/pack` [C] |

Официальные экспериментальные бандлы live-профиля (`@deepseek-ai/dsh-experimental-agent-team-profile`, `...-auto-review`, `...-schedule-bundle`) — см. `02-official-capabilities.md`: первые два retired/optional в 0.2.2, auto-review остаётся opt-in. [C]

## 2. Кандидаты на заимствование (≤8)

1. **linxin task-board**: permission-confirmation gate (effective permission > session default → human confirm, у агента нет tool) — в MyWork human decisions. [R]
2. **linxin task-board**: freeze/handover-снимок (goal/progress/next) — для context fabric retry/передачи попытки. [R]
3. **linxin task-board**: bounded execution history (≤20) и revisioned snapshot+idempotent actions — полировка API MyWork. [R]
4. **dsh-context**: KPI/heatmap/session-card dashboard как UX для контекст-инсайтов MyWork. [R]
5. **misakanet**: evidence-rated failure lessons — расширить review-уроки MyWork оценкой доказательности. [R]
6. **dshmarket/dsh-plugin**: plugin-market `update API v1` и официальный index.json — путь публикации MyWork без своего маркета. [R]
7. **web-all**: агрегатор-пакет + отдельные пакеты + namespaced patch-строки — упаковка MyWork (controller/web + optional). [C]
8. **remote-web-ui**: pairing-token lifecycle как отдельный remote-слой (не встраивать в board). [R]

## 3. Избегать / хрупкое

- `@linxin666/*` как зависимость: быстрый churn, meta-bundle из 18 пакетов, генерируемые патчи, cloudflared, запись в профиль — только UX-референс; pin при использовании.
- `lanmode` + `remote-web-ui` одновременно: функциональный конфликт и двойная attack-surface; выбрать один путь.
- Три пути русификации (`dsh-rus`, `dsh-locale-ru`, `dsh-locale-ru-plugins`) с провалившимся drift-аудитом — консолидировать перед cutover.
- `dsh-opencode-go-usage` live (github:yascitom 0.4.0) vs staged (npm 1.4.1): замена проекта — проверить происхождение и integrity.
- `dsh-plugin`/часть каталога — GitHub-only install: supply-chain риск; предпочитать npm + integrity.

## 4. Сверка с `sub-01-installed-plugins.md` (Lead) — spot-verified

Прочитан `sub-01-installed-plugins.md` (Lead-субагент); **лично проверены 4 load-bearing утверждения**, все подтвердились:
1. **Live-рантайм 0.2.0-rc.2** — `C:\Reposit\deepseek-harness\deepseek-harness\package.json` (`@deepseek-ai/dsh-root` 0.2.0-rc.2). [C]
2. **MyWork-контроллер пинит 0.2.1-rc.5 точно** (engines + peer) — установленный `...\node_modules\@dsh-mywork\controller\package.json`. [C]
3. **Неактивность linxin-семейства** — mtime `task-board\ledger-v2.json` = 17.10.2026, `dsh-usage\provider-snapshots.json` = 17.10.2026; MyWork state = 07.11.2026, opencode-session.log = 19.11.2026. [C]
4. **Молчаливый skip несовместимых бандлов** — `rt\packages\boot\app-boot\src\profile.ts:655-690` (`catch → skippedBundles`) + `plugin-compatibility.ts` (только peer `@deepseek-ai/dsh*`, `includePrerelease: true`; `engines.dsh` не читается). [C]

Дополнительно из sub-01, что усиливает матрицу (не перепроверял построчно, помечаю [R]): (a) 5 диапазонов зависимостей live **не допускают** staged-версии (`^0.62.3`, `^0.12.1`, `^1.4.13`, `^1.66.8`, `2.40.0`) — апгрейд потребует правки манифеста; (b) `dsh-plugin` 1.4.13 пинит `cordis: 4.0.1` **точно** (в целевом рантайме 4.0.5) — риск; (c) `dsh-opencode-go-usage` live пропатчен локально (`patchedDependencies`) и патч переписывает typert-кодеки `schema:{parse}` → `create:()=>({parse})` — свидетельство API-дрейфа; (d) `dshmarket` пишет guard «install/update-blocked while agents are running» в `.dsh-market\log.ndjson`; (e) web-all содержит fault-isolating shell (`lib/shell.js`, `lib/degraded.js`, `GET /api/dsh-web-all/degraded`) — падение панели не роняет группу. [R]

**Дополнительные кандидаты на заимствование из sub-01:** fault-isolating shell на строку панели; guard «не менять композицию под работающими агентами» (аналог lease/claim); advisory-карта `dsh.compatibility.dshReleases` (но помнить: гейт её не читает — нужен peer с верхней границей).

## 5. Неопределённости

- [H] Почему MyWork state пишется на live 0.2.0-rc.2 при точном пине 0.2.1-rc.5: процесс мог подняться до подмены тарбола, либо row-admission ведёт себя иначе, чем bundle-skip. Проверяет W2 (deployment truth).
- [H] Игнорирует ли загрузчик orphan-патч-строки (`web-ui-*`, `dsh-catppuccin`) или падает — не проверено (запуск CLI вне scope).
- [H] Семантика `dsh.client.inject` и набор client-модулей у linxin может измениться в 0.2.2 (проверка — W1).
- [H] Staged-версии 0.4.12 и dsh-context 0.78.2 уже старше актуальных npm (0.4.19) — staged нельзя считать «свежим».
- [R] Манифесты staged-пакетов (0.4.12, 0.78.2, 0.17.1, 2.2.5, 1.73.6, 2.50.1, 0.8.53, 0.6.5, 1.4.1) не читались построчно; пины staged неизвестны.
