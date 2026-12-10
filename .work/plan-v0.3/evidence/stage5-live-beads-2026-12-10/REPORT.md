# Live-композиция доски — beads taskgraph в живом профиле (2026-12-10)

**Кампания:** план 24 §1.1, append-only; закрывает разрыв live-развёртывания, найденный
глубоким ревью среза T12 (см. §3).
**База:** ветка `stage5/board-surface`, поверх `9c9c659` (T12) и `9230295` (pnpm-лаунчер).

## 1. Разрыв, который закрыт

Живая доска отвечала `unavailable` с самого cutover 2026-11-19: в профиль
`C:\Users\Dmitry\.dsh\profiles\web` ушли только два бандла (`@dsh-mywork/controller`,
`@dsh-mywork/web`). Контроллер при каждом чтении делает `adapters.resolve('taskgraph')`
(`controller/src/index.ts:1569-1572`) — реестр был пуст, снапшот честно отвечал
`unavailable`. `bd` (1.3.4) на PATH и живая база `H:\Repo\DSH-MyWork\.beads` при этом
существовали — не хватало только строки-адаптера в профиле и канала её публикации
(тот же класс дефекта, что F-1 для web).

## 2. Реализация

1. **Публикация третьим бандлом** (коммит `65d9b2f`): `packages/beads-adapter`
   получил собственный `cordis.patch.yml` (строка `mywork-beads-taskgraph`,
   `name: '@dsh-mywork/beads-adapter/plugin'`), декларацию `dsh.bundle.patch`
   в манифесте — её загрузчик DSH требует от каждого пакета в `dsh.profile.bundles`
   (`dsh-0.2.2-rc.5/scripts/verify-product-use.ts:198`,
   `local-bundle-registry.ts:744`) — и третий тарбол в `scripts/pack.mjs`.
   Строка по-прежнему ничего не чинит сама (ADR023: не делает `bd init`, не поднимает
   демон, не перенаправляет базу) — «автозапуск» здесь означает монтаж строки,
   после которого доска доступна при каждом старте без нажатий.
2. **Живой профиль `profiles/web`**: dep-тарбол
   `file:C:/DSH-Backups/migration-20261119-rc5/mywork-pack/dsh-mywork-beads-adapter-0.1.0.tgz`,
   запись в `dsh.profile.bundles`, конфиг строки в `cordis.patch.yml` профиля:
   `cwd: 'H:/Repo/DSH-MyWork'`, `timeoutMs: 60000` (дефолт команды — 30 с,
   `beads-adapter/src/runner.ts:95`; запас против ≈1–3 с/процесс из плана 33).
   Pack-каталог `migration-20261119-rc5\mywork-pack\` на диске отсутствовал —
   восстановлен со всеми тремя тарболами (controller/web/beads).
3. **Установка**: pinned Node 24.22.1 + pnpm 12, `pnpm install` exit 0, lockfile
   обновлён; установленная копия проверена (`lib/plugin.js`, `cordis.patch.yml`,
   импорт строки из профиля печатает `row loads: @dsh-mywork/beads-adapter`).
   Собранный бандл самодостаточен — ноль внешних импортов `@dsh-mywork/*`/`@deepseek-ai/*`.

## 3. Живая приёмка (2026-12-10, штатный лончер `dsh-web.cmd` → cutover start-target)

| Проверка | Результат |
|---|---|
| `GET /api/mywork/v1/doctor` | **HTTP 200**, `taskgraph.adapter: ok — "beads (taskgraph/v1) is registered"` |
| `controller.lease` | ok, `phase=active; epoch=13; holdsLease=true` |
| `GET /api/mywork/v1/board/snapshot` (до данных) | `panelState: empty` — читается, не `unavailable` |
| `bd stats` | 0 issues — база живая и пустая; доска честно пуста |
| `bd create "Проверка живой доски MyWork"` | `mw-kq9`, status open |
| Снапшот после | **`panelState: ready`**, карточка `mw-kq9 [ready]` в зоне `ready`, `boardRevision: 3`, `moves` опубликована (`rezoneTargets.ready=[blocked,cancelled]`, `reasonRequired=[blocked,cancelled]`) |

Полный путь `bd CLI → адаптер → реестр → контроллер → снапшот` подтверждён живьём;
карточка оставлена на доске как первая реальная — перенос по drag/`M`/`Ctrl+A`
принимает владелец.

## 4. Границы (осознанные)

- **Развёртывание «только доска»**: worker-швы (`run`, `isolation`, `context`) в живом
  профиле намеренно отсутствуют — doctor честно предупреждает (`execution.attempts`,
  `execution.review-path`, `execution.integration` warnings), планировщик не взводится,
  попытки не запускаются. Memory-строка beads (`./memory-plugin`) остаётся opt-in.
- **Постоянный экземпляр веба** — за владельцем (`dsh-web.cmd`); приёмочный экземпляр
  этого прогона жил под сессией исполнителя и гаснет с ней (durable-состояние — SQLite —
  переживает рестарт; lease восстанавливается reconcile).
- **`bd serve` (HTTP)** записан как будущая измеряемая опция против ≈1–3 с/процесс
  (план 33 уже отметил remote SLO отдельным замером); не принят: контракт адаптера
  верифицирован по exit-кодам CLI (ADR023), а serve-v0 документирует оговорки
  перезапросной атомарности на embedded-Dolt.
- CI: живой профиль не является CI-поверхностью; репо-гейт среза — упаковка/тесты
  (pack idempotency 16/16, adapter-rows/boundaries 34/34, publish-manifest 9/9).

Stage 5 не закрывается; открытые задачи — план 24 §1.1.
