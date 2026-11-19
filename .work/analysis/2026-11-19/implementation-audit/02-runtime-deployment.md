# 02 — Runtime/deployment truth: живой GUI, исходники, tarball'ы, установленный профиль, staging

Дата среза: 2026-11-19 02:10–02:30 (Asia/Yekaterinburg). MyWork: `H:\Repo\DSH-MyWork`, ветка `stage5/board-surface`, HEAD `e990018`.
Уровни: **[C]** подтверждено первоисточником (файл/код/команда), **[R]** риск/вывод из кода без прямого runtime-лога, **[G]** пробел в доказательствах, **[H]** историческое, **[P]** предложение.

## 1. Итог в трёх пунктах

1. **[C]** Живой GUI на 127.0.0.1:3080 обслуживает **старый DSH 0.2.0-rc.2** (`apps/cli/package.json`=`0.2.0-rc.2`; тег `dsh-v0.2.0-rc.2`=`639ed01539`), запущенный из рабочего checkout'а A (`C:\Reposit\deepseek-harness\deepseek-harness`) через `tsx` (PID 37604, старт 19.11.2026 01:55:51, Node `C:\Program Files\nodejs\node.exe` = v26.13.0).
2. **[R]** Установленный в живом профиле `@dsh-mywork/controller` (peer/engines ровно `0.2.1-rc.5`) на старом хосте **отвергается admission-проверкой** (peer не удовлетворён; `engines.dsh` старый код вообще не читает) → его строка композиции выключается с предупреждением в stderr. `@dsh-mywork/web` (старый range-манифест `>=0.1.7-rc.2 <0.3.0-0`) **допускается**, но это пустая host-половина + клиентский бандл. Прямого boot-лога нет — **[G]**.
3. **[C]** Cutover **не выполнялся** (`migration-registry.json`: `"cutover": false`, updated 2026-11-02; `.work/reports/dsh-migration-2026-10-31.md:3` «Preparation only; no cutover»). Живой профиль после подготовки **дрейфанул** (хеши `package.json`/`pnpm-lock.yaml` не совпадают с зафиксированными 02.11), а установленный controller — **старая сборка** (07.11) относительно текущего tarball'а (09.11) и исходников HEAD.

## 2. Версионная матрица (все значения проверены командами)

| Слой | Что именно | Версия/идентификатор | Доказательство |
|---|---|---|---|
| Живой хост | DSH checkout A, tag | `dsh-v0.2.0-rc.2` = `639ed01539...` | `git log --oneline -1`/`git describe` в A; `apps/cli/package.json:version: 0.2.0-rc.2` |
| Живой процесс | PID 37604, старт 2026-11-19 01:55:51 | `node --import tsx/esm apps/cli/src/bin.ts "web"`, node v26.13.0 | `Get-CimInstance Win32_Process` (ExecutablePath `C:\Program Files\nodejs\node.exe`) |
| Живой профиль | `C:\Users\Dmitry\.dsh\profiles\web` | `dsh.profile.bundles` включает `@dsh-mywork/controller`, `@dsh-mywork/web`; `patchReload: live` | `profiles/web/package.json:39-51` (bundles), `cordis.yml` mtime 01:55:52 (= boot) |
| Установленный controller | `profiles/web/node_modules/@dsh-mywork/controller` | 0.1.0, `engines.dsh: "0.2.1-rc.5"`, peer `@deepseek-ai/dsh: "0.2.1-rc.5"`; mtime 07.11 16:26 | node_modules пакет `package.json`; `dsh-mywork/state/*.sqlite` mtime 07.11 16:28 |
| Установленный web | `profiles/web/node_modules/@dsh-mywork/web` | 0.1.0, `dsh.engines.dsh: ">=0.1.7-rc.2 <0.3.0-0"`, peer range; `dsh.client.platform: web` | node_modules пакет `package.json` |
| Исходники | `packages/controller/package.json` | `engines.dsh: "0.2.1-rc.5"`, peer dsh `0.2.1-rc.5`, `dsh.bundle.patch` | controller `package.json:19-21,28-30,32-34` |
| Исходники | `packages/web/package.json` | `engines.dsh: "0.2.1-rc.5"`, peer dsh `0.2.1-rc.5`, `dsh.bundle.patch` + `dsh.client.platform: web` | web `package.json:26-31,38-44` |
| Packed tarball | `.tmp/pack/dsh-mywork-controller-0.1.0.tgz` | 09.11.2026 05:19, sha512 `wIbUpTOhR2jL…`; manifest = текущий exact-pin | `tar -xOf … package/package.json`; SHA-512 файла |
| Packed tarball | `.tmp/pack/dsh-mywork-web-0.1.0.tgz` | 17.10.2026 16:28, sha512 `Xl+0pAw6…` (совпадает с lock) | то же |
| Lock профиля | `profiles/web/pnpm-lock.yaml:86-88` | controller integrity `sha512-uHn5ZRND…` ≠ sha текущего tarball'а `wIbUp…` → **tarball пересобран после install** | сравнение base64 SHA-512 |
| Staging checkout | `C:\Reposit\deepseek-harness\dsh-0.2.1-rc.5` | tag `dsh-v0.2.1-rc.5` = `b830ec950...`, `@deepseek-ai/dsh-app-boot` 0.2.1-rc.5 | `git log/describe`; `packages/boot/app-boot/package.json` |
| Staging data | `C:/DSH-Backups/migration-20261031-rc5` | `staging-home/profiles/web` от 02.11 20:09; tarball'ы из `.tmp/dsh-migration-20261031/pack-final/`; `migration-registry.json` target `b830ec950…`, `cutover: false` | файлы staging |
| Дрейф живого профиля | registry записал `manifestSha256=25d489ff…`, `lockSha256=d7c5d778…` | сейчас `28b78302…` и `6d2f75a5…` (не совпадают) | `Get-FileHash`; live `package.json` mtime 07.11 16:29 |

Дополнительно: live-профиль и staging-home **расходятся по пинам сторонних плагинов** — live: `@linxin666/dsh-web-all ^0.4.4`, `dsh-plugin ^1.4.13`, `dsh-context ^0.62.3`, `misakanet 2.40.0`; staged: `0.4.12`, `2.2.5`, `0.78.2`, `2.50.1` (live `package.json`; staged `staging-home/profiles/web/package.json`). То есть подготовка 02.11 валидировала **другой набор плагинов**, не текущий живой.

## 3. Реальное поведение совместимости (проверено исполнением обоих реализаций)

Скрипт `.tmp/analysis-2026-11-19/impl-audit/admission-matrix.mjs` импортировал *реальные* реализации admission из двух checkout'ов и прогнал текущие/установленные манифесты для 6 версий DSH; лог — `admission-matrix.log`.

- **[C]** DSH 0.2.0-rc.2 читает **только `peerDependencies`** `@deepseek-ai/dsh*`; `engines.dsh` игнорируется (A: `packages/boot/app-boot/src/plugin-compatibility.ts:1,118-136`).
- **[C]** DSH 0.2.1-rc.5: «own `engines.dsh` range decides alone and peerDependencies are ignored» (B: `.../plugin-compatibility.ts:10-19,73-100`); появился ключ `requirements` вместо `peers`.
- **[C]** Матрица (ключевые строки):
  - A-реализация, installed controller, DSH `0.2.0-rc.2` → `DENY {"@deepseek-ai/dsh":"0.2.1-rc.5"}`;
  - A-реализация, installed web, любой из 6 версий → `ACCEPT` (range допускает и 0.2.0-rc.2, и 0.2.2);
  - A-реализация, source controller/web, `0.2.0-rc.2` → `DENY`; `0.2.1-rc.5` → `ACCEPT`;
  - B-реализация, source controller/web → `ACCEPT` только ровно `0.2.1-rc.5`, `DENY` для `0.2.0-rc.2`, `0.2.1-rc.4`, `0.2.2-alpha.2`, `0.2.2-rc.1`, `0.2.2-rc.5` (`{"engines.dsh":"0.2.1-rc.5"}`);
  - B-реализация, installed web (range) → `ACCEPT` всех проверенных, включая 0.2.2-*.
- **[C] Ключевой механизм: отказ происходит на уровне BUNDLE, а не строки.** Старый хост при загрузке профиля перебирает `dsh.profile.bundles`, читает манифест каждого бандла и вызывает `evaluatePluginCompatibility(bundleManifest)`; при несовпадении бросает `pluginCompatibilityWarning`, ловит и кладёт бандл в `skippedBundles` — **его patch-файл вообще не применяется** (A: `packages/boot/app-boot/src/profile.ts:666-683`; комментарий :674 «A bundle is not a plugin row, so row admission never reads its own peers»; `loadProfileDirectory` :655-689). Сообщение печатается один раз лончером в stderr: `dsh: skipping profile bundle "<name>": <reason>` (`profile.ts:118-121`; вызов — **`apps/cli/src/profile-boot.ts:170`**). Ничего не пишется в файлы/логи. В профиле отсутствует `compatibility.json` (exemption-файл, `profile-compatibility.ts:10`, читается `profile.ts:665`) → controller не освобождён (`Test-Path` → False).
- **[C] Runtime-дискриминатор (HTTP, read-only GET, подтверждён независимо и в `sub-02b-live-mount-probe.md` §HTTP):** `GET /api/mywork/v1/board/snapshot` отвечает **plain `401` без `content-type`** — идентично контрольному `GET /api/nonexistent-probe-xyz` (оба `401`, пустое тело/без заголовка типа). Это отказ prefix-обработчика `connection` для всего `/api`, а не собственный fence контроллера (тот вернул бы `401` + `application/json` + конверт `{"ok":false,"error":{...}}`). Значит, exact-маршрутов MyWork на живом сервере **нет** → controller не активен. Исполнено: `Invoke-WebRequest` к 127.0.0.1:3080 (без токена), 2026-11-19.
- **[C] Вердикт по каждому бандлу на живом хосте 0.2.0-rc.2** (по установленным манифестам + матрице §3):
  - `@dsh-mywork/controller` — установлен с `peerDependencies["@deepseek-ai/dsh"] = "0.2.1-rc.5"` (exact) и `engines.dsh = "0.2.1-rc.5"`; старый impl читает только peers → **DENY → bundle silently skipped**: патч `mywork-controller` не применён, сервисы `myworkController`/`myworkAdapters` и все маршруты `/api/mywork/v1/*` **отсутствуют**;
  - `@dsh-mywork/web` — установлен со старым range-манифестом `>=0.1.7-rc.2 <0.3.0-0` → **ACCEPT → bundle применён**: строка `mywork-web` монтируется (host-face пустой, `packages/web/src/index.ts:20-25`) и клиентская половина грузится платформенным client-scan'ом (`dsh.client.platform: web`).
- **[R]** Следствие для живого GUI: панель MyWork клиентски присутствует, но «мёртвая» — нет controller-маршрутов и данных (board snapshot/events отдают 404). Плюс устаревшая/разъехавшаяся пара пакетов (§2) означает, что даже при совместимом хосте включилась бы не та сборка.
- **[R] Косвенное подтверждение**: состояние MyWork не обновлялось с 07.11 — `C:\Users\Dmitry\.dsh\dsh-mywork\state\controller.sqlite` и `registry.sqlite` mtime 07.11 16:28, при boot'е 19.11 01:55 следов записи нет; `C:\Users\Dmitry\.dsh\storages\workspace.json` (платформенный) обновился 19.11 01:56:20.
- **[G]** Прямой строки `skipping profile bundle` нет: stderr живого `dsh web` (запуск из `cmd.exe`) не сохраняется, `C:\Users\Dmitry\.dsh\logs` содержит только `opencode-session.log` и старый `startup-2026-09-27…log` (28.09). Вывод §3 держится на: (а) коде старого хоста, (б) установленных манифестах, (в) исполненной матрице admission, (г) отсутствии exact-маршрутов по HTTP-дискриминатору. Для следующего cutover обязательно захватывать stderr/лог boot'а.
- **[H] Уточнение по артефактам**: установленный `web` — старая сборка 17.10 (`lib/client.js` 116 420 B), текущая сборка HEAD — ~206–211 KB → даже широкий range-манифест установленного web «маскирует» несовместимость/дрейф (`sub-02b` §Манифесты; проверено размерами файлов).

## 4. Что произойдёт при cutover сейчас (пошагово)

1. **Останов** живого `dsh web` (PID 37604): GUI на 3080 недоступен на всё время cutover — down-time, т.к. второй сервер на тот же профиль/порт не поднять.
2. **Запуск 0.2.1-rc.5**: либо собранный CLI из `C:\Reposit\deepseek-harness\dsh-0.2.1-rc.5`, либо дистрибутив npm; на этой машине сейчас есть только исходниковый запуск старого хоста, Node доступен v26.13.0 (production-лайн DSH 0.2.1 требует Node 24.9+ — см. CI/README MyWork и upgrade-guide платформы).
3. **Admission**: установленный controller уже имеет ровно `0.2.1-rc.5` в engines/peer → новый хост его **допустит**; установленный web (старый range) тоже допускается. Но это **старые сборки**: controller в профиле — 07.11 (`lib/index.js` sha256 `eec9252e…`), текущий tarball — 09.11 (`3da1c6bf…`), т.е. в GUI поедет устаревший код относительно HEAD `e990018`.
4. **Reinstall профиля** из актуальных tarball'ов: `file:H:/Repo/DSH-MyWork/.tmp/pack/*.tgz` → `pnpm install` в профиле (сейчас lock держит старую integrity controller'а → потребуется пересчёт/обновление lock; tarball'ы в `.tmp/pack` от 09.11, web — от 17.10 и совпадает с установленным). Альтернатива — `pnpm run pack:local` заново от HEAD и переустановка.
5. **Композиция**: профиль уже перечисляет оба bundle'а (`package.json:39-51`), отдельных MyWork-строк в `profiles/web/cordis.patch.yml` нет и не нужно; блок `webserver host: '0.0.0.0', port: 3080` сохраняется (это lan-bind remote-web-ui, менять не требуется).
6. **Verification**: `node scripts/verify-dsh-compatibility.mjs --dsh-checkout C:\Reposit\deepseek-harness\dsh-0.2.1-rc.5` → `PASS` (см. `03-gates.md`, лог `verify-dsh-compatibility.log`); `pnpm run verify:profile` (mount-доказательство); smoke GUI; проверить, что `mywork-controller` строка смонтирована и `/api/mywork/v1/board/snapshot` отвечает 200/401, а не 404.
7. **Известные блокеры cutover** (из ledger): полная локализация и приёмка remote UI/плагинов, sizing canary'я — `.work/reports/dsh-migration-2026-10-31.md:77-83`; подготовка была только на staging-home, а не на текущем живом профиле.

## 5. Выводы для решения

- **[C]** Живой «продакшн» GUI сейчас — это dev-запуск **0.2.0-rc.2 из исходников**, а не установленный релиз; MyWork в нём работает в режиме «web смонтирован, controller отвергнут» — то есть продукт в живом GUI фактически **не функционирует**, что и объясняет отсутствие свежих данных MyWork.
- **[C]** Staging-подготовка 02.11 (target `b830ec950`) устарела относительно текущего профиля и текущих tarball'ов; переносить её «как есть» нельзя.
- **[R]** Cutover требует: (а) Node-совместимый launcher для 0.2.1-rc.5, (б) пересборку/переустановку MyWork-пакетов от HEAD, (в) захват boot-лога для проверки admission, (г) приёмку сторонних плагинов на новых версиях.
