# P-17 PREP — изолированный staging DSH_HOME + трансформация профиля

- **Срез:** E2-PREP (подготовка P-17; M2-приёмку не открывает), board `task-22`.
- **Исполнитель:** m0-target. **Спека:** [p17-staging-decisions.md](p17-staging-decisions.md) (решения Lead, D-04) +
  [p17-inventory-prep.md](p17-inventory-prep.md) + поправка Lead по `cordis.patch.yml` (не удалять блок 90–163 целиком).
- **База:** repo HEAD `de568f21a3b767348c398ea9b5d22e20ea2fce25`; staging root — **новый** каталог
  `C:\DSH-Backups\migration-20261119-rc5`; live-профиль `C:\Users\Dmitry\.dsh` — **только чтение** (L-07).
- **Статус:** `READY_FOR_REVIEW` (PREP; install/boot/stderr/registry-исполнение — за P-17 execution после M1-gate).
- **Логи (полные):** [p17-staging-prep.log](p17-staging-prep.log); операционные логи также лежат в
  `C:\DSH-Backups\migration-20261119-rc5\logs\` (`p17-patch-line-map.json` — построчная карта патча,
  `p17-prep-summary.json`, `p17-prep-transform.log`, `p17-prep-validate.log`, `p17-prep-validate2.log`,
  `p17-prep-cleanup.log`).

## 1. Раскладка (создана, изолированная)

```
C:\DSH-Backups\migration-20261119-rc5\
  home\profiles\web\            DSH_HOME staging: package.json, cordis.patch.yml, cordis.yml, pnpm-lock.yaml, pnpm-workspace.yaml
  backup-live-home\             read-only копия live-манифестов + SHA256SUMS.txt (P-21 rollback data)
  mywork-pack\                  пусто — tarball'ы 0.2.0 положит P-18
  logs\                         p17-patch-line-map.json, p17-prep-summary.json + prep-логи
  migration-registry.json       sources/hashes/target/bundles/decisions/cutover:false/pending
  start-staging.cmd             DRAFT-wrapper: DSH_HOME=staging, pinned Node 24.22.1, target CLI, LAN-host, port 3081
```

`cutover:false` до M3. Staging никогда не пишет в `C:\Users\Dmitry\.dsh`; live не изменялся
(см. §5, live==backup по SHA256 после всех работ).

## 2. `package.json` — трансформация (D-04, решения §2–§3)

| Действие | Значения |
|---|---|
| **Удалены зависимости (7)** | `@goodandready/dsh-lanmode`, `@linxin666/dsh-client-ui-task-board`, `@linxin666/dsh-remote-web-ui`, `@linxin666/dsh-web-all`, `dsh-locale-ru`, `dsh-locale-ru-plugins`, `dsh-plugin` |
| **Обновлены версии (4)** | `dsh-context ^0.86.0`, `dsh-client-auto-continue ^0.20.1`, `@nonamelego/dsh-catppuccin ^0.7.5`, `misakanet ^3.19.0` |
| **Repoint link'ов (3)** | `@deepseek-ai/dsh-subagent` → `link:C:/Reposit/deepseek-harness/dsh-0.2.2-rc.5/packages/subagent/subagent`; `-subagent-acp` → `…/subagent-acp`; `-tool-subagent` → `…/tool-subagent` |
| **Оставлены как есть** | `dsh-rus` (`link:…/dsh-locale`), `dsh-opencode-go-usage` (GitHub-линия `yascitom/dsh-opencode-go-box`), `dsh-opencode-session ^0.1.1`, `dshmarket ^1.66.8`, `@liustack/modsearch ^5.10.11`, `@dsh-mywork/controller`/`@dsh-mywork/web` — **file: на 0.1.0 tarball'ы без изменений** (P-18 repoint) |
| **`dsh.profile.bundles` = ровно 12** | `@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, `dsh-context`, `dsh-client-auto-continue`, `dshmarket`, `dsh-opencode-session`, `dsh-opencode-go-usage`, `@deepseek-ai/dsh-experimental-auto-review`, `dsh-rus`, `@dsh-mywork/controller`, `@dsh-mywork/web`, `@liustack/modsearch` |
| **Прочее** | `patchReload: live`, `private: true`, `name: dsh-profile-web` — сохранены. Итого 14 зависимостей (было 21) |

Retired-бандлы (`experimental-agent-team-profile`, `experimental-schedule-bundle`) удалены из bundles; `dsh-plugin`
и `@linxin666/*` удалены (D-04: нет 0.2.2-совместимой версии / неактивное семейство) — **ни одного version-exemption**.

## 3. `cordis.patch.yml` — трансформация по поправке Lead

Было: **164 строки / 28 записей**. Удалено **53 строки / 10 записей**; оставлено **111 строк / 18 записей**;
изменена **1 строка** (webserver host). Построчная карта: `logs/p17-patch-line-map.json` (removed/kept/changed
для каждой из 164 исходных строк).

**Удалено (7 orphan-строк + 3 locale/i18n-строки):**

| # | id / блок | Исходные строки |
|---|---|---|
| 1 | `web-ui-skill-explorer` (insert, owner `@linxin666/dsh-web-all`) | L4–8 |
| 2 | `web-ui-ssh` (insert) | L9 |
| 3 | `web-ui-task-board` (config-orphan) | L20–28 |
| 4 | `web-ui-pet` (insert) | L29–36 |
| 5 | `dsh-catppuccin` override (owner-less orphan) | L62–74 |
| 6 | `web-ui-skin-center` (config-orphan) | L78–81 |
| 7 | `web-ui-remote-web-ui` (insert+config) | L82–88 |
| 8 | `locale-ru` (`disabled:true`, плагин удалён) | L98–99 |
| 9 | `locale-ru-plugins` (`disabled:true`) | L100–101 |
| 10 | `web-ui-i18n` (`disabled:true`, для чистоты) | L102–103 |

**Изменено (1):** L93 `host: '0.0.0.0'` → `host: '192.168.31.246'` (staging не биндится на wildcard; port 3080
оставлен, CLI `--port 3081` переопределит).

**Оставлено (18 записей, 111 строк), включая:** `opencode-go-session-header`, `llm-pi-ai`, `agent-default-model`,
`auto-continue` (pause-семантика в конфиге), `ui-settings-general`, `ui-theme`, `agent-preset-registry`, `dsh-context`,
`webserver` (L90–97, host изменён), `locale` preference ru, `ui-chat`, `web` (searchProvider modsearch), `modsearch`,
`subagents-service`, оба antigravity-провайдера (`subagent-provider-antigravity`, `-antigravity-claude`; name
`@deepseek-ai/dsh-subagent-acp`) и оба `tool-subagent`-row (`@deepseek-ai/dsh-tool-subagent`). Комментарии-разделители
`# --- remote-web-ui lan-bind block …, # --- Web Search …, # --- end …` сохранены (блок 90–163 не удалялся).

## 4. Валидации (команды, exit codes)

Все скрипты — pinned Node v24.22.1; YAML-парсер — `js-yaml 4.3.2` из checkout цели
(`C:/Reposit/deepseek-harness/dsh-0.2.2-rc.5/node_modules/js-yaml`; новых зависимостей в репо не добавлялось).

| # | Проверка | Команда | Exit | Наблюдение |
|---|---|---|---|---|
| 1 | Transform + внутренние assert'ы | `node .tmp/p17prep/transform.mjs` | **0** | patch 28→18 записей, removed 10/53 строк, changed 1, deps 14, bundles 12, `failures: []` |
| 2 | **JSON.parse** staging package.json | `node .tmp/p17prep/validate.mjs` | **0** | `jsonParse: ok`, 14 deps, 12 bundles, link'и/версии точные |
| 3 | **YAML parse** staging cordis.patch.yml | тот же | **0** | `yamlParse: ok (array of 18 entries)`; 0 removed-id осталось; webserver host/port проверены; `locale.preference=ru`, `web.searchProvider=modsearch`, antigravity/tool rows на месте |
| 4 | Bundle list == 12 (решения §3) | тот же | **0** | точное совпадение списка и порядка |
| 5 | Removed names scan | тот же + `Select-String` по staging home | **0** | в `package.json`/`cordis.patch.yml` нет `@linxin666`, `dsh-lanmode`, `dsh-locale-ru`, `dsh-plugin`, `web-ui-*`; остались **только в скопированном `pnpm-lock.yaml`** (см. §6) |
| 6 | SHA256 backup/staging == registry | тот же | **0** | `stagingManifestHashes` и `source.liveManifestHashes` совпали |
| 7 | Cleanup staging `pnpm-workspace.yaml` | `node .tmp/p17prep/cleanup-workspace.mjs` | **0** | убраны 2 `minimumReleaseAgeExclude`-строки удалённых плагинов; YAML-объект валиден; hashes/registry обновлены |
| 8 | Повторная независимая валидация | `node .tmp/p17prep/validate.mjs` | **0** | `ok: true`, `failures: []` |
| 9 | Live не тронут | SHA256 live vs backup по 5 файлам | **0 (True)** | `LIVE_UNTOUCHED=True` — live-профиль байт-в-байт равен backup-копии |

**Backup-live-home (P-21 rollback data):** `package.json` `28B78302…`, `cordis.patch.yml` `10EC336D…`,
`cordis.yml` `C300DCF2…`, `pnpm-lock.yaml` `6D2F75A5…`, `pnpm-workspace.yaml` `8B9122A8…` — полный список в
`backup-live-home\SHA256SUMS.txt` и в `migration-registry.json`.
**Staging (registry):** `package.json` `F9334D0F…`, `cordis.patch.yml` `4259AFB0…`, `cordis.yml` `C300DCF2…`,
`pnpm-lock.yaml` `6D2F75A5…`, `pnpm-workspace.yaml` `AD826A4C…`.

## 5. Что осталось для P-17 execution (после M1-gate; P-18 сначала)

1. **P-18:** собрать/положить в `mywork-pack\` tarball'ы controller/web **0.2.0** и заменить в staging
   `package.json` `file:…-0.1.0.tgz` → `file:…/mywork-pack/*-0.2.0.tgz`; пересчитать lock профиля.
2. **Install:** изолированный `DSH_HOME=C:\DSH-Backups\migration-20261119-rc5\home` (никогда не live),
   frozen-aware install; зафиксировать lock/интегрити в `migration-registry.json`.
3. **Boot:** `start-staging.cmd` (или эквивалент) → захватить stdout/stderr в `logs\`; проверить отсутствие
   `skipping profile bundle`/`disabled`-row для MyWork, оба bundle-row активны; `--dump-config` boot-гейт.
4. **Dump-config (не запускался в PREP намеренно):** команда для execution —
   `$env:DSH_HOME='C:\DSH-Backups\migration-20261119-rc5\home'; node C:\Reposit\deepseek-harness\dsh-0.2.2-rc.5\apps\cli\lib\bin.js --profile web --dump-config`.
   Запуск в PREP **не выполнялся**: prepareProfile делает install пакетов (сеть), это зона P-17 execution.
5. **P-19:** acceptance matrix (GUI mount по LAN 192.168.31.246, board snapshot/SSE, auth 401/403, локали ru/en,
   fail-state вместо тишины).
6. **Rollback:** `backup-live-home` + приём из него — P-21; staging удаляется целиком.

## 6. Ограничения / не проверено

- **`pnpm-lock.yaml` в staging — копия live-lock** и всё ещё содержит удалённые плагины (`@linxin666`×59,
  `dsh-lanmode`×3, `dsh-locale-ru`×6, `dsh-plugin`×3): lock пересобирается на install в P-17 execution (после
  P-18-repoint'а tarball'ов); вручную править lock в PREP — неверно. Это осознанный остаток, не дефект препа.
- `cordis.yml` — копия пустого `[]`; по решению он **только генерируется** (`--dump-config`/prepareProfile),
  руками не правится — генерация в P-17 execution.
- `start-staging.cmd` — **DRAFT**: форма CLI-флагов (`web --host … --port 3081 --no-open`) взята из решений §1 и
  live-формы запуска; точная форма/флаги проверяются на boot в P-17 execution.
- Установка/загрузка плагинов, admission на 0.2.2, runtime-поведение — **не выполнялись** (P-17/P-19); все
  решения о совместимости остаются formal-admission, не runtime-доказанными.
- `dsh-plugin`/`lanmode`/linxin/locale-ru удалены **только из staging**; live сохраняет их до cutover (граница
  §4.2 решений Lead). Cutover-набор должен совпасть со staging (P-22 registry).
- Секретов в staging/evidence нет: `opencode-go-session-header` сохраняет лишь путь к логу; API-ключей в профиле нет.
