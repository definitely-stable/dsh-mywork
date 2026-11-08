# T05-C accounting and call lifecycle implementation plan

> **For agentic workers:** use superpowers:executing-plans; independent core and scheduler slices may run in parallel. Run regressions before implementation and obtain independent read-only review after the final gate.

**Goal:** implement the four remaining T05-C slices in the supplied request against `e711e03`.

**Architecture:** model_request remains the spending authority. A dependent model_request_call journal records execution and controls provider slots; scheduler budgets are derived from the same request rows.

**Tech Stack:** existing TypeScript, controller SQLite, structural DSH hooks, node:test; no new dependencies.

**Spec:** [user request](evidence/t05c-accounting-lifecycle-2026-11-07/SPEC.md); plans 24 and 26. Current verification: [REPORT.md](evidence/t05c-accounting-lifecycle-2026-11-07/REPORT.md).

**Progress:** scoped implementation complete; full check exit 0 (2515/2515), independent final read-only review approved, source fingerprint 557/557 unchanged. Delivery/canary and full T05/Stage5 are not claimed.

## Global constraints

- Preserve request key `session:turn:step`, frozen DDL, migration identities and declaration revisions; append allocator migrations.
- Cache rates are optional, provider concurrency is optional per actual provider with no numeric default.
- Wall time is accounting only; no task timeout, planner runtime, account-wide limiter, T17 aggregation or working DSH switch.
- Unknown spend, lost completion and unreadable stores fail closed for exact limits.

## Review focus

- Aggregate tokens with unknown split must not fabricate a price.
- Retry/cancellation must not release possibly billed usage or double-charge an undispatched call.
- Route changes and waiting must revalidate durable ownership and reservation before dispatch.
- Recovery cannot free an active slot on epoch/TTL alone.
- UTC rollover and reject successors must not reuse stale spend or count attempts twice.

## A. Cache semantics

- [x] Add failing core/budget-meter and ledger regressions for four buckets, aggregate-only, missing/zero, contradiction, overflow, rates, replay and price changes.
- [x] Extend contracts/core normalizer/pricer; append accounting-semantics migration; persist per-report delta totals and prices, retain legacy evidence.
- [x] Update rate validator, reservation bounds, exports and existing fixtures; run focused suites after build.

## B. Call lifecycle

- [x] Add lifecycle regressions for separate 30/70 queue/stream clocks, retries, errors, cancellation, duplicate close, backwards time and crash.
- [x] Append call-journal migration and expose ledger lifecycle methods; correlate agent hook coordinates at structural llm/stream boundary against durable reservation.
- [x] Close only in iterator finally; keep missing usage conservative and distinguish not-dispatched.

## C. Provider concurrency

- [x] Add FIFO/cap=2 regressions across workspace/provider, waiting cancellation, retry, reload, stale close and unknown outcomes.
- [x] Atomically acquire provider capacity and activate journal calls; revalidate owner, route cost and reserved budget after waiting.
- [x] Integrate shutdown, activation and safety recovery; expose configured/enforced, active/queued/unknown, peak and wall-time completeness diagnostics.

## D. Scheduler projection and acceptance

- [x] Add actual scheduler regressions for new work, previous attempts/reviews/subagents, unknown spend, successor count, UTC rollover and failed reads.
- [x] Batch task/workspace-day budgets from request book plus durable attempt/review counters; claim charge is known zero, new run steps reset.
- [x] Extend migration pins/source-composition and composed fake-provider acceptance; run negative controls.
- [x] Fresh build, corepack pnpm run check, independent read-only review, fixes and recheck as needed.
- [x] Record evidence and update plans 24/26 only with verified results.
