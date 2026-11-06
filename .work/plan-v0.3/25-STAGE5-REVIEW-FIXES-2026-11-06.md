# Stage 5 — исправления ревью и SSE, 2026-11-06

**Goal:** закрыть шесть замечаний ревью 2026-11-05 и S5-08, сохранив архитектуру MyWork и актуальную документацию.
**Spec:** согласованный пользователем план в чате; `24-STAGE5-CONTINUATION-2026-11-02.md`, ADR-034/037, `evidence/stage5-deep-review-2026-11-05/REVIEW.md`.
**Architecture:** существующие SQLite/journal/outbox, lease/epoch, runtime-порты и HTTP/SSE. Никаких новых очередей, framework или provider dependencies.

- [x] Принять уже доставленные SQL, escalation acknowledgement/rotation, stop/yield и scheduler fixes по актуальным regression tests.
- [x] Fencing integration/continuation/recovery: epoch локальна вызову, проверяется перед effects и journal writes; `LEASE_LOST` не запускает cleanup/effects старого owner. Admission hold при действующем lease допускает recovery; terminal replay остаётся чтением.
- [x] Reviewer unknown/refusal/exception сохраняет bound run для adoption той же session; recorded verdict приоритетен; настоящий terminal без verdict остаётся failed/escalated.
- [x] SSE: при первом `write === false` cleanup + destroy, дальнейших writes нет; каждый `onopen` клиента запрашивает snapshot через существующий inflight coalescing.
- [x] Targeted RED→GREEN, полный check на неизменном срезе, отдельный учёт environment failures, независимое итоговое review. Общий запуск: 2375/2376; один Git/TEMP ENV failure, затронутый suite 6/6 на коротком TEMP. Формальный exit общего check — 1, не замаскирован под PASS.
- [x] Обновить current status плана/карты/README и additive ADR-034; сохранить исторические evidence; выпустить [fix report](evidence/stage5-review-fixes-2026-11-06/REPORT.md).

**Interfaces:** обязательный `controllerEpoch(): ControllerEpoch | undefined` у integrator/composition/continuation; существующее `OperationMeta.controllerEpoch` переносит captured epoch. Изменяющие пути без owner fail-closed. HTTP payloads/operation IDs/enum vocabulary не расширяются.

**Review focus:** lease loss во время await и после уже начатого commit; два concurrent вызова разных эпох; неизвестный исход reviewer и поздний verdict; crash между escalation и acknowledgement; slow SSE writer/reconnect/cleanup.

**Acceptance:** lease takeover и admission hold; fresh/upgrade SQL; >16 failures и durable rotation; stop/yield run+resume; reservation counters; reviewer outage→healthy без нового prompt; slow Writable и reconnect snapshot; typecheck/build/smoke/tests/citations/ledgers. Paid canary, live profile/cutover и весь остаток Stage5 не входят в этот срез.
