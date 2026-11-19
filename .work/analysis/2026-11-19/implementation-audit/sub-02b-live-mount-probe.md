# sub-02b — Живой профиль: смонтированы ли бандлы MyWork

Дата: 2026-11-19. Только чтение. Профиль `C:\Users\Dmitry\.dsh\profiles\web`.
Живой сервер: PID 37604, `node --import tsx/esm apps/cli/src/bin.ts web` (cwd = `C:\Reposit\deepseek-harness\deepseek-harness`),
родитель `cmd.exe` PID 41476, старт 19.11 01:55:51, слушает 0.0.0.0:3080. Runtime в дереве: `version 0.2.0-rc.2`,
git HEAD `639ed01539` (2026-09-29). Профиль `web` boot-ится этим процессом: `cordis.yml` перезаписан в 01:55:52
(apps/cli/src/profile-boot.ts:171 пишет корень при каждом `prepareProfile`).

## [C] Вердикт по бандлам

| Бандл | Вердикт | Основание |
|---|---|---|
| `@dsh-mywork/controller` | **тихо пропущен, НЕ смонтирован** | peer `@deepseek-ai/dsh: 0.2.1-rc.5` vs runtime 0.2.0-rc.2; profile.ts:674-682; HTTP: exact-маршрутов нет |
| `@dsh-mywork/web` | **бандл-слой принят, строка `mywork-web` смонтирована, хост-половина пустая** (`apply(){}`); функционально мертва без controller | peer `>=0.1.7-rc.2 <0.3.0-0` удовлетворён; свои маршруты она не объявляет |
| остальные 13 из `dsh.profile.bundles` | совместимы, по версии не пропущены | реплика `evaluatePluginCompatibility` по всем 15 (scratch `compat-scan.mjs`) |

Итог: MyWork на живом хосте не работает; GUI жив, потому что controller не падает, а бесшумно выпадает из композиции.

## [G] Семантика 0.2.0-rc.2 (точные места)

1. Бандл исключается, boot не падает: `packages/boot/app-boot/src/profile.ts:674-676` — `evaluatePluginCompatibility(bundleManifest, exemptions)`;
   при не-exempted issue → `throw new Error(pluginCompatibilityWarning(issue))`; `:680-682` — `catch` → `skippedBundles.push({packageName, reason})`.
   `:647-648` — «skipped without changing the manifest and listed in `skippedBundles`; nothing is printed».
2. Печать только в stderr: `profile.ts:118-122` → `dsh: skipping profile bundle "<name>": <reason>`; вызов `apps/cli/src/profile-boot.ts:170`.
   Живой процесс запущен из `cmd.exe`, stderr ушёл в консоль → файла нет; `hub.log` содержит только `system.start` (20 строк).
3. Сравниваются ТОЛЬКО `peerDependencies` (`plugin-compatibility.ts:68-80`); `engines.dsh` в 0.2.0-rc.2 не участвует.
   `semver.satisfies(runtime, range, { includePrerelease: true })` — `:77`.
4. Освобождения: `compatibility.json` в каталоге профиля (`profile-compatibility.ts:10`), читается `profile.ts:665`.
   В профиле файла НЕТ (`Test-Path` → False), в `C:\Users\Dmitry\.dsh` тоже нет → controller не освобождён.
5. Row-preflight (`compatibility-preflight.ts:89-113`) работает и для существующих профилей, но controller отсекается раньше — на уровне бандла.

Манифесты (установленные): `node_modules\@dsh-mywork\controller\package.json:26` `engines.dsh: "0.2.1-rc.5"`,
`:30` `peerDependencies["@deepseek-ai/dsh"]: "0.2.1-rc.5"`; `node_modules\@dsh-mywork\web\package.json:28`
`dsh.engines.dsh: ">=0.1.7-rc.2 <0.3.0-0"`, `:38` peer тот же. Оба `version 0.1.0`.

Дрейф упаковки: тарбол `web` от 2026-10-17 и его широкий диапазон старше текущего `packages/web/package.json`
в репозитории (там уже `0.2.1-rc.5`) — устаревшая сборка маскирует несовместимость. Тарбол controller от 11-09
совпадает с репозиторием. `dsh-mywork-beads-adapter-0.1.0.tgz` лежит в `.tmp/pack`, но не значится ни в
`dependencies`, ни в `bundles` → не установлен.

## [G] HTTP-пробы (GET, без аутентификации)

| URL | Код | Тело / заголовки |
|---|---|---|
| `/api/mywork/v1/board/snapshot` | 401 | `unauthorized`, без content-type |
| `/api/mywork/v1/events` | 401 | `unauthorized`, без content-type |
| `/api/mywork/v1/board/moves`, `/api/mywork/v1/leases` | 401 | `unauthorized` |
| `/api/nonexistent-probe-xyz` (контроль) | 401 | `unauthorized` — идентично |
| `/` | 401 | index-gate connection |
| `/favicon.ico` | 404 | статика |
| `/plugins/@dsh-mywork/web/client.js` | 404 | не дискриминирует: URL требует `?rev=` (client/modules/src/index.ts:1088-1094) |

Дискриминатор: `webserver.match` сначала exact-таблица, затем longest prefix (`packages/host/webserver/src/index.ts:319-328`).
`/api` — prefix-обработчик connection (`packages/client/connection/src/index.ts:145-158`); его отказ — ровно
`res.writeHead(401); res.end('unauthorized')` (`:152`), без content-type. Собственный fence controller вернул бы
`401` + `content-type: application/json` + `{"ok":false,"error":{"code":"unauthorized","message":"the request is not authenticated"}}`
(`lib/index.js:48071-48100`, маршруты `:48168/:48170/:48172`, регистрация `:49503/:49517`). Наблюдали plain `unauthorized`
на exact-путях MyWork → exact-маршрутов нет → плагин не активен.

## [R] Неизвестное / риски

- Прямой строки skip нет: stderr живого процесса не сохранён. Вывод держится на коде + отсутствии маршрутов + отсутствии освобождения.
- Клиентская половина `web` (116 КБ `lib/client.js`, сборка 2026-10-17; требует `@deepseek-ai/dsh-client-store` и `react`):
  не проверено, импортируется ли она в оболочке 0.2.0-rc.2; панель без controller-маршрутов данных не получит в любом случае.
- `~/.dsh/dsh-mywork/state/*.sqlite` — mtime 07.11 16:28:29, т.е. boot 19.11 их не трогал. Согласуется с «не смонтирован»,
  но доказательством не является (хранилище может открываться лениво).
- Три «прочих» бандла: по peer-проверке все совместимы, т.е. тихих version-skip среди них нет; их дрейф — вопрос сборки/тарболов, не admission.

## [P] Для плана коррекции

1. Зафиксировать целевую пару версий: либо поднять живой рантайм до `0.2.1-rc.5`, либо вернуть controller `peerDependencies`/`engines.dsh`
   к диапазону `<0.3.0-0` (как у web). Сейчас публикация 0.2.1-rc.5 несовместима с фактическим хостом.
2. Пересобрать и переустановить оба бандла из одного коммита (web-тарбол 10-17 устарел), иначе широкий диапазон web снова замаскирует дрейф.
3. Контрольный прогон — только на КОПИИ профиля с отдельным `DSH_HOME` (junction на `node_modules`): `dsh --profile web --dump-config`;
   ожидаемо stderr `dsh: skipping profile bundle "@dsh-mywork/controller"`. На живом home запускать нельзя: `prepareProfile` перезаписывает `cordis.yml`.
4. Критерий «смонтировано» проверять не по 401/200, а по exact-маршруту: после исправления `/api/mywork/v1/board/snapshot`
   без cookie должен отвечать JSON-конвертом MyWork, а не plain `unauthorized`.
