# P-17 — staging profile: решения Lead по инвентарю (D-04) и раскладка staging

- **Срез:** E2/M2 (P-17), подготовительное решение перед исполнением staging. **Решение принимает Lead** (D-04 делегирован
  владельцем 2026-11-19; baseline D-04=A: инвентарь-зависимое обновление без exemptions).
- **Вход:** [p17-inventory-prep.md](p17-inventory-prep.md) (29 записей, admission replicated from target
  `plugin-compatibility.ts`), [W3 §2](../../../analysis/2026-11-19/ecosystem/REPORT.md), план 29 §6E/§7 P-17, DECISIONS D-04.
- **Статус:** `DECIDED (Lead)`, `READY_FOR_REVIEW` вместе с P-17 evidence; owner может переопределить любую строку до
  P-17 boot. **Ни одного version-exemption** (граница кампании).
- **Правило:** staging — ИЗОЛИРОВАННЫЙ DSH_HOME, live-профиль не используется и не изменяется; все решения обратимы
  удалением staging-каталога.

## 1. Раскладка staging (C:\DSH-Backups\migration-20261119-rc5\, новый каталог)

| Путь | Содержимое |
|---|---|
| `home\` | изолированный `DSH_HOME` для staging (profiles/web, settings) — копия live-профиля, изменённая по §2–§4 |
| `backup-live-home\` | read-only копия критичных файлов live-профиля (package.json, cordis.yml, cordis.patch.yml, pnpm-lock.yaml, settings) + SHA256-список — данные для P-21 rollback drill |
| `mywork-pack\` | tarball'ы MyWork 0.2.0 (P-18), отдельно от live `.tmp/pack` |
| `logs\` | boot/stderr/HTTP-логи staging (P-17/P-19) |
| `migration-registry.json` | registry по методике ledger'а: sources/versions/integrity/manifest hashes/bundle selection/cutover:false |
| `start-staging.cmd` | wrapper: `DSH_HOME=…\home`, pinned Node 24.22.1, target checkout, `--profile web --host <LAN> --port 3081 --no-open` |

`cutover:false` до M3. Staging никогда не пишет в `C:\Users\Dmitry\.dsh`.

## 2. Решения по инвентарю (D-04)

Столбцы: installed → решение → целевая версия/состояние → обоснование.

| Плагин | Installed | Решение | Цель | Обоснование |
|---|---|---|---|---|
| `@deepseek-ai/dsh-base`, `dsh-web-app` | host 0.2.0-rc.2 | **keep (host supplies)** | 0.2.2-rc.5 из target CLI | официальные бандлы поставляются хостом, не устанавливаются из npm (`latest`-теги stale) |
| `@deepseek-ai/dsh-experimental-agent-team-profile` | host 0.2.0-rc.2 | **remove** | — | RETIRED в 0.2.2 (`bundles.ts:37-42`), не зависимость target CLI |
| `@deepseek-ai/dsh-experimental-schedule-bundle` | host 0.2.0-rc.2 | **remove** | — | RETIRED; функции — встроенный Web Schedule |
| `@deepseek-ai/dsh-experimental-auto-review` | host 0.2.0-rc.2 | **update** | 0.2.2-rc.5 (OPTIONAL, не retired) | единственная версия, проходящая admission; остаётся eligible |
| `dsh-context` | 0.62.3 | **update** | `^0.86.0` (0.86.0) | admission проходит; update-кандидат инвентаря |
| `dsh-client-auto-continue` | 0.12.1 | **update** | `^0.20.1` (0.20.1) | то же; заменить global-pause-патч на актуальную семантику при boot |
| `dshmarket` | 1.66.8 | **keep range (resolves newer)** | `^1.66.8` → 1.73.23 | semver-разрешение обновляет в рамках диапазона; admission проходит |
| `dsh-opencode-session` | 0.1.1 | **keep** | 0.1.1 | installed = latest, admission проходит |
| `dsh-opencode-go-usage` | 0.4.0 GitHub-линия | **keep (no project switch)** | GitHub commit `6b020b8` | npm `1.4.2` — другой проект/credential-поведение; замена — отдельное owner-решение (вне D-04) |
| `@liustack/modsearch` | 5.10.11 | **keep range (resolves newer)** | `^5.10.11` → 5.10.14 | admission проходит |
| `@nonamelego/dsh-catppuccin` | 0.5.9 | **update** | `^0.7.5` | admission проходит; тема сохраняется |
| `misakanet` | 2.40.0 (exact) | **update** | `^3.19.0` | exact-пин несовместим с update-линией; admission проходит |
| `dsh-rus` | 0.1.0 local link | **keep** | link `C:\Reposit\deepseek-harness\dsh-locale` | один активный locale-путь (план §6E); plugin-линк живого профиля остаётся |
| `@dsh-mywork/controller`, `@dsh-mywork/web` | 0.1.0 (tarballs) | **update (rebuild)** | 0.2.0 from HEAD (P-18) | старые бандлы admission 0.2.2 отвергает; это не exemption, а repack |
| `@deepseek-ai/dsh-subagent`, `-subagent-acp`, `-tool-subagent` | 0.2.0-rc.2 links на checkout A | **update (repoint link)** | link в `C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5\packages\subagent\…` | убрать mixed-version shadowing; target CLI ship'ит 0.2.2-rc.5 |
| `dsh-plugin` | 1.4.13 | **remove (disable)** | — | **[C]** 0/78 published versions accept cordis 4.1.0 (все exact `4.0.1`); совместимой версии нет ⇒ по D-04 «remove/disable», без exemption. Owner может вернуть, если появится совместимый релиз |
| `@linxin666/*` (web-all, client-ui-task-board, remote-web-ui; transitives skill-explorer/ssh/pet) | 0.4.4 | **remove** | — | семейство неактивно с 2026-10-17, бандлы отсутствуют в `dsh.profile.bundles`, patch-строки orphan; 0.4.19 существует, но включать неактивное семейство в миграцию — scope creep. Может быть возвращено отдельным решением |
| `@goodandready/dsh-lanmode` | 0.8.19 | **remove (duplicate remote path)** | — | не активный bundle; дублирует remote/LAN-путь; LAN-постура проверяется на платформенном `--host` (P-19). Может быть возвращено отдельным решением |
| `dsh-locale-ru`, `dsh-locale-ru-plugins` | 0.1.1 / local link | **remove (one locale path)** | — | один locale-путь = `dsh-rus` (активный bundle); обе строки патча уже `disabled:true`; удалить строки вместе с зависимостями |
| 7 orphan patch rows (web-ui-*, dsh-catppuccin override) | — | **remove rows** | — | владельцы-бандлы убраны/неактивны; строки не должны висеть в staging; 4 name-bearing rows не проверялись на standalone-mount [G] |

## 3. Сводный целевой состав staging

- `dsh.profile.bundles` (12): `@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, `dsh-context`,
  `dsh-client-auto-continue`, `dshmarket`, `dsh-opencode-session`, `dsh-opencode-go-usage`,
  `@deepseek-ai/dsh-experimental-auto-review`, `dsh-rus`, `@dsh-mywork/controller`, `@dsh-mywork/web`,
  `@liustack/modsearch`.
- Зависимости: `dsh-context ^0.86.0`, `dsh-client-auto-continue ^0.20.1`, `dshmarket ^1.66.8` (resolves 1.73.23),
  `dsh-opencode-session 0.1.1`, `dsh-opencode-go-usage` GitHub, `@liustack/modsearch ^5.10.11` (resolves 5.10.14),
  `@nonamelego/dsh-catppuccin ^0.7.5`, `misakanet ^3.19.0`, `dsh-rus link`, subagent-тройка link→target checkout,
  `@dsh-mywork/*` file→`mywork-pack/*-0.2.0.tgz`.
- `cordis.yml` только генерируется (`dsh --profile web --dump-config` → prepareProfile), вручную не правится.
- Все 29 записей получают решение: 11 update, 3 keep, 4 remove/inactive family, 2 retired remove, 9 remove rows/линков —
  ни одного exemption.

## 4. Границы и риски

1. **Runtime-поведение admission-проходящих плагинов не доказано** (инвентарь [G]): staging boot + P-19 acceptance.
2. **`dsh-plugin`/`lanmode`/linxin/locale-ru удаляются из staging, но остаются в live** — это staging-решение; live не
   трогаем до cutover. Cutover-набор должен совпасть со staging (P-22 registry).
3. **`dsh-client-auto-continue` global-pause**: после update проверить, что staging-патч паузы применяется (урок ledger
   §3: один bounded attempt должен оставаться остановленным).
4. **local links (`dsh-rus`, subagent)** зависят от путей внешних checkout'ов; registry фиксирует резолвы/интегрити.
5. **Rollback**: staging удаляется целиком; live-профиль не менялся ⇒ rollback drill (P-21) проверяет восстановление
   launcher/профиля из `backup-live-home`.
6. Любой плагин, который не устанавливается/не монтируется на 0.2.2, получает `remove`/`disable` с записью в P-17
   evidence; exemptions запрещены. Если решение затронет продуктовую функциональность owner'а — фиксируется как
   owner-visible решение, не блокер.
