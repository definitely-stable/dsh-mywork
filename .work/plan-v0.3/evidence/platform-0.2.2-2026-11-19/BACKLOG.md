# Campaign 29 — открытый backlog NIT/follow-ups (append-only)

Записываются только находки, которые **не** блокируют текущий milestone: NIT от независимых ревью и
осознанно отложенные follow-ups. BLOCKER/MAJOR сюда не попадают — они чинятся в срезе, который их нашёл.
Владелец backlog — Lead; закрытие — по мере P-33 (triage) или соответствующего Tier2/Tier3 среза.

| ID | Источник | Находка | Disposition | Закрыть в |
|---|---|---|---|---|
| BL-01 | V-M1-delta D1 | Preflight mount-guard проверяет текст `selfCheck.stop()`/`start()` и имя `ctx.effect`, но не доказывает, что `start()` действительно обёрнут в `ctx.effect`: мутация «start вне effect» остаётся зелёной (2/2). | Записать как NIT; тест-зуб можно усилить при следующем касании P-25 (product preflight/attention) | P-25 / P-33 |
| BL-02 | V-M1 §6.6 / P-13 §3 honest partial | `BoardPanel` не рендерит web fail-state (тихая пустота возможна); структура состояния есть, рендер — Tier2 | Активно закрывается task-36 (E3-prep P-25/P-28), не backlog после его принятия | task-36 |
| BL-03 | V-M1 NIT 3.7 (частично) | 0.2.2-fallback теперь сохраняет `event.time` (optional); при будущем расширении fallback-материализации проверить остальные поля `SessionEvent` | Ревизия при следующем касании dsh-session.ts | P-25 / post-M3 |
| BL-04 | W2 sub-06 / V-M0 §5 | «single-run, log not preserved» утверждения p01:36, p02:14, p04:57 — помечены в evidence, повторный лог не воспроизводим | Принято как историческое; P-33 пометит окончательно | P-33 |
| BL-05 | cutover v3 OQ-12/R-1 | Residual entry points: старый консольный `cmd /k pnpm --dir <old checkout> dsh web`, desktop shortcuts — после cutover owner не должен их использовать; новый старт — `%USERPROFILE%\.dsh\bin\dsh-web.cmd` | Документировано в cutover README; owner-visible | P-24 / owner |
| BL-06 | cutover v3 OQ-14 | Quarantine/backup retention: 650.4 MB, не автоудалять; конец retention = P-24 + ≥7 дней, ACL от `C:\DSH-Backups` | Owner decision после P-24 | P-24 / owner |
| BL-07 | V-M1 §5 NIT | `p09` tag provenance: локальный тег `analysis-dsh-v0.2.2-rc.5` (upstream `dsh-v0.2.2-rc.5` не фетчился из-за offline); SHA совпадает с `TARGET_COMMIT` — доказательство по SHA, не по имени тега | Зафиксировано; при появлении сети можно фетчить upstream-тег для provenance | post-M3 |
| BL-08 | V-M1-delta D3 | task-37 «Lead-approved alternative» недоказуем в репо (отчёта task-37 нет; есть p13-preflight.md §7) — альтернатива разрешена самим ревью §3.1(1) | Принято: evidence — p13 §7 + m1-delta-review.md | — |

**Границы:** backlog не заменяет evidence; каждая строка ссылается на источник. При закрытии — дописать
`RESOLVED <date> <commit/evidence>` в строку (append-only).
