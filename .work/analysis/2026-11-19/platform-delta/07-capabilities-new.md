# 07 — Новые/официальные возможности 0.2.2 и решение adopt/borrow/keep-own (slice из Lead-субагента)

Источник: `.work/analysis/2026-11-19/platform-delta/sub-07-new-capabilities.md` (81 строка, матрица ~22 возможностей с анкорами `v22:path:line`). Ниже — сжатие для плана коррекции + 3 утверждения, перепроверенные мной по тегу. Уровни [C]/[R]/[G]/[P].

## Матрица решения

| Возможность | ADOPT / BORROW / KEEP-OWN / IGNORE | Обоснование (сжато) |
|---|---|---|
| `ctx.subagents` (`subagent`, `subagent_fork`, `send_message`, `interrupt_agent`, `list_agents`, континуируемые дети) | **ADOPT как execution transport** | MyWork сам гоняет воркеров через `sessionController.prompt`/адаптеры; платформа даёт именованных детей, континуацию, дерево, внешних провайдеров [C] |
| `ctx.agentTeams` + `team_task_*` (`blockedBy`, `writeScopes`, CAS `revision`) | **BORROW словарь/семантику**, не заменять Beads | Доска Team живёт в дереве сессий и не переживает их; MyWork-граф durable — оставить своим [C] |
| `ctx.goals` (durable цель, round-driver, `maxGoalRounds`) | **BORROW round-модель**, следить за двойными раундами | Не конфликтовать с автопродолжением MyWork; [P] проверить `/goal` vs свои раунды |
| `ctx.sessionProjections` (`wire`, `stateVersion`, checkpoints, `changes[]`, `onEventChanged`) | **ADOPT** при переходе на live-состояние | Платформа уже даёт то, что MyWork возит своим SSE; но свой SSE доски — валидный KEEP до рефакторинга [C] |
| `ctx.typert` (типизированный Host↔Client RPC) | **ADOPT точечно** | Снимает рукописный wire; оценить генерацию для клиентского бандла (один метод доски на пробу) [C] |
| `ctx.worktrees` (create/restore, `retainOnArchive`, cleanup) | **BORROW/интеграция** | MyWork имеет `worktree-adapter`; проверить совместимость с гейтами по точному head и архивацией (06) [C][R] |
| `ctx.jobs` (owner-fenced фон, доставка завершения) | **BORROW контракт**, не полагаться на восстановление | Процесс-локален, без лидерства/фенсинга; attempt-учёт MyWork не переносить [C] |
| `schedule_*` (RFC 5545, Host-wide) | **BORROW для календарных задач**, не для детерминированного планировщика | Платформенный schedule — календарь; планировщик MyWork остаётся своим [C] |
| `present`/`workspace/changes`/`ui-deliverables` | **BORROW UX доставки** | Не заменяет evidence/audit MyWork [C] |
| `ctx.forge.merge({headSha})`, `readiness`, review threads | **BORROW** CAS-паттерн для integrator | Совпадает с exact-head инвариантом MyWork; интегрировать при использовании GitHub [C] |
| `plugin_market`/plugin-manager/Discover | **BORROW/распространение** | Для поставки MyWork сторонним пользователям [C] |
| `ctx.inspector` / `session-inspector` | **BORROW диагностика** | Сырой лог/CDP — полезно для отладки доски, не как продуктовая фича [C] |
| `auto-review` (перехват каждого tool call) | **IGNORE как «ревью»** | Это per-call approval, не независимое ревью результата; MyWork-ревью (review-escalation, gate-runner) остаётся своим [C] |
| `ralph` | **IGNORE/REFERENCE** | Цикл свежих агентов поверх `workflowEngine`, верит отчёту воркера — не заменяет независимое ревью [C] |
| `hook-protocol` + bridges (Claude Code/Codex) | **IGNORE (пока)** | Точки перехвата, не состояние; может пригодиться для внешних интеграций [C] |
| `runtime-diagnostics` | **IGNORE** | Пакета в теге нет [C] (поиск по ls-tree) |

## KEEP-OWN (уникальное у MyWork; не дублировать платформой)

[C] Durable межсессионный граф задач (Beads 1.3.0, discovered work, replanning); детерминированный событийный планировщик; attempt/lease/fence с идемпотентностью и single-controller; независимое ревью результата; evidence/audit + immutable артефакты; детерминированные гейты с точным head; memory-native (в 0.2.2 платформенного memory-пакета нет); human decisions как durable-объект; транзакционный storage-контур (версии SQLite, WAL, mutation+outbox, inbox-дедуп) — подтверждено `sub-07` со ссылками на пакеты/README.

## Моя перепроверка (3+ load-bearing утверждений sub-07)

| Утверждение | Проверка | Вердикт |
|---|---|---|
| `ctx.agentTeams` — сервис Team-доски | `v22:packages/team/agent-team/src/index.ts:28` (`agentTeams: TeamService`), `:61` `super(ctx, 'agentTeams')`; тег `v21` не содержит `packages/team` вообще | [C] CONFIRMED (новый пакет) |
| `ctx.subagents` — runtime-сервис делегирования | `v22:packages/subagent/subagent/src/index.ts:133` `subagents: SubagentRuntime` | [C] CONFIRMED |
| `ctx.sessionProjections` — реестр live-состояния | `v22:packages/session/session-projection/src/index.ts:32` `sessionProjections: SessionProjectionRegistry` | [C] CONFIRMED |
| `dsh-base` уже монтирует tool-* (goal/todo/team/subagent/workflow/jobs) | `v22:packages/bundle/base/cordis.patch.yml:289` `tool-jobs`, `:371` `tool-agent-team`, `:386` `tool-subagent-control`, `:391` `tool-subagent`, `:415` `tool-workflow` (полный список — sub-07) | [C] CONFIRMED (частично: goal/todo не в первых 12 строках grep, но присутствуют по sub-07) |
| `auto-review` — approval на tool call, не ревью | по гайдам/пакету `packages/experimental/auto-review` — согласен с sub-07; в этом проходе повторно не проверял | [G] (принято как есть) |

## Что важно для плана v0.4

1. [P] Приоритет ADOPT: `ctx.subagents` (execution), `ctx.sessionProjections` (live-состояние), `ctx.typert` (RPC), `ctx.forge.merge(headSha)` (integrator), `plugin_market` (распространение). Всё остальное — borrow/keep-own по таблице.
2. [R] **Не** переносить ревью на `auto-review` (per-tool approval) и не заменять планировщик на `schedule`/`workflow`.
3. [G] Проверить конфликт тул-имён: `dsh-base` уже монтирует `tool-goal/todo/agent-team/subagent/workflow/jobs` — если MyWork добавляет свои tools с теми же именами/`id`, будет коллизия; проверить `cordis.patch.yml` и tool-регистрации MyWork (W2).
4. [G] Точные сигнатуры `ctx.subagents` (`startActivation`/`sendMessage`/`interrupt`, `subagent/delivery-unavailable`) — смотреть на 0.2.2-rc.5, не по README; часть описана backfill-гайдами `v0.2.1-rc.2/*`.
