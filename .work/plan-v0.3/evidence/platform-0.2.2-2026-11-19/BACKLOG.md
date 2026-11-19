# Campaign 29 — открытый backlog NIT/follow-ups (append-only)

Записываются только находки, которые **не** блокируют текущий milestone: NIT от независимых ревью и
осознанно отложенные follow-ups. BLOCKER/MAJOR сюда не попадают — они чинятся в срезе, который их нашёл.
Владелец backlog — Lead; закрытие — по мере P-33 (triage) или соответствующего Tier2/Tier3 среза.
Обновлено 2026-11-20 после M3/M4 (append-only; закрытые строки не удаляются, помечаются RESOLVED).

| ID | Источник | Находка | Disposition | Закрыть в |
|---|---|---|---|---|
| BL-01 | V-M1-delta D1 | Preflight mount-guard проверяет текст/имя, но не доказывает, что `start()` реально обёрнут в `ctx.effect`; мутация «start вне effect» остаётся зелёной | P-25 добавил class-коды/doctor, но этот конкретный зуб не усилен; NIT остаётся | следующее касание preflight / P-33 |
| BL-02 | P-13 §3 honest partial | BoardPanel fail-state render отсутствовал | **RESOLVED** — `4f7fd0f` (task-36), 10 тестов, negative controls; вошёл в cutover repack3 tarballs | — |
| BL-03 | V-M1 NIT 3.7 | 0.2.2-fallback сохраняет `event.time` (optional); при расширении материализации проверить остальные поля `SessionEvent` | Ревизия при следующем касании dsh-session.ts | P-33/post-M3 |
| BL-04 | W2 sub-06 / V-M0 §5 | «single-run, log not preserved» утверждения p01:36, p02:14, p04:57 — помечены в evidence | Принято как историческое; P-33 пометил | P-33 (markers applied) |
| BL-05 | cutover v3 OQ-12/R-1 | Residual entry points: старый консольный запуск и shortcuts после cutover использовать нельзя; новый старт — `%USERPROFILE%\.dsh\bin\dsh-web.cmd` | Записано в `POST-SWITCH-OWNER-NOTES.md`, `P23-switch-result.json` (8 residuals, ownerAction) | owner decision (shortcuts) |
| BL-06 | cutover v3 OQ-14 | Quarantine/backup retention: 650+ MB, не автоудалять; retention end = P-24 + ≥7 дней; ACL от `C:\DSH-Backups` | Зафиксировано; удаление — только owner-решение | owner (после P-24+7d) |
| BL-07 | V-M1 §5 NIT | `p09` tag provenance: локальный тег `analysis-dsh-v0.2.2-rc.5`; upstream tag не фетчился offline; SHA == TARGET_COMMIT | SHA-доказательство достаточно; при появлении сети можно фетчить upstream-тег | post-M3 (optional) |
| BL-08 | V-M1-delta D3 | task-37 «Lead-approved alternative» недоказуем в репо; альтернатива разрешена самим ревью | Принято: evidence p13 §7 + m1-delta-review.md | — |
| BL-09 | P-19/P-24 | `panelState:"unavailable"` на live: в профиле нет taskgraph/board backend адаптера; board не показывает задачи (честная деградация, не пустая панель) | Owner-решение: включить taskgraph-адаптер (beads/board backend) отдельным срезом; не входит в кампанию | owner / T05-класс backlog |
| BL-10 | P-26/D-08 | `docs/plugin-market/index.json` — draft, publication НЕ выполнялась; source: git на кампанийный commit | Owner-решение о публикации (D-08); перед публикацией заменить source/publishTimestamp | owner (после M3) |
| BL-11 | P-29/P-30/P-31 | Tier3 ADR Proposed, не adopted: subagent transport (borrow semantics, keep MyWork runtime), board feed (keep snapshot+SSE), hosted forge/worktrees/team-run (deferred, archive-cleanup risk) | Owner decision; в кампании не включать по умолчанию | owner |
| BL-12 | P-28 | SSE reconnecting indicator/apply-guard/semantic data-* реализованы и покрыты тестами, но браузерная/визуальная приёмка headless не выполнена | Owner-visible: проверить в GUI после open | owner (post-cutover) |
| BL-13 | P-24 gate | P-24 полный гейт шёл в mixed-tree (M4-срезы правили дерево) и дал 8 падений; на frozen HEAD остались 2 (runtime.test deferred-mount fake, ui-attributes allowlist), оба исправлены task-49/50; авторитетный — P-34 gate на frozen HEAD | Закрыто фиксами + P-34 | — |
| BL-14 | P-33 triage | 12 runtime R-*: 6 наблюдались/закрыты по шагам 9/10, 6 — `trigger not observed` на первом 0.2.2 deployment (R-62,R-64,R-65,R-66,R-75,R-86) — НЕ закрыты | Триггерные R-* остаются открытыми; наблюдать при следующих деплоях | по триггеру |

**Границы:** backlog не заменяет evidence; каждая строка ссылается на источник. При закрытии — дописать
`RESOLVED <date> <commit/evidence>` в строку (append-only).
