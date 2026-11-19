/**
 * Single source of truth for the MyWork DSH target (plan 29, E-01).
 *
 * Every manifest, gate, test, CI pin and plan-citation check derives the target
 * from this module. Do not duplicate these strings: a copy that drifts is
 * exactly the defect that let the `0.2.1-rc.5` pin survive the 0.2.2 platform
 * release (W2 `sub-06-version-pins.md`: 24 target sites in 12 files, all exact
 * strings, all mutually consistent — and all wrong after the platform moved).
 *
 * Compatibility policy (D-02=A): the supported RANGE is what manifests declare;
 * it is admitted by the 0.2.2 admission code and survives the `0.2.2` final
 * release. The EXACT pin is kept only where reproducibility requires it — the
 * CI/staging CLI install (`CLI_PIN`) — never as `engines.dsh`.
 */

/** Target DSH release: published on the `next` dist-tag on 2026-11-18. */
export const TARGET_VERSION = '0.2.2-rc.5'

/** Commit SHA of the upstream tag `dsh-v0.2.2-rc.5` (authoritative source checkout). */
export const TARGET_COMMIT = '9c2670d3bce5275e0d1610272958121af87787bb'

/** Upstream git tag of the target release. */
export const TARGET_TAG = 'dsh-v0.2.2-rc.5'

/**
 * npm dist-tag channel the target lives on. `latest` is `0.2.2-rc.1` — four
 * rc waves behind and missing the schedule/subagent/projection fixes that the
 * 0.2.2 changes MyWork relies on (W1 §5).
 */
export const TARGET_CHANNEL = 'next'

/**
 * Compatibility range for top-level `engines.dsh` and for peer
 * `@deepseek-ai/dsh` in both delivered bundles (D-02=A).
 */
export const SUPPORTED_RANGE = `^${TARGET_VERSION}`

/** Versions this repository has runtime evidence for. An empty set is a policy error. */
export const TESTED_VERSIONS = [TARGET_VERSION]

/**
 * Versions `SUPPORTED_RANGE` would admit without any repository evidence.
 * These are examples of the admitted-untested class, not tested targets:
 * any of them requires a new compat-gate run and renewed P-10 evidence (R-2).
 */
export const ADMITTED_UNTESTED = ['0.2.2-rc.6', '0.2.3-rc.1', '0.2.3']

/**
 * Versions the compatibility gate and its negative controls must REFUSE.
 * `0.2.1-rc.5` and `0.2.0-rc.2` are historical MyWork targets; keeping them
 * here is what turns the old pin into a falsifiable negative control.
 */
export const RUNTIME_REFUSED = [
  '0.2.0-rc.2',
  '0.2.1-rc.4',
  '0.2.1-rc.5',
  '0.2.1',
  '0.2.2-alpha.2',
  '0.2.2-rc.1',
  '0.3.0',
]

/** Pinned Node.js production runtime (D-06=A). The DSH 0.2.2 floor is `>=24.9.0`. */
export const NODE_VERSION = '24.22.1'

/** Exact npm package pin for CI/staging CLI installs (D-02: exact only here). */
export const CLI_PIN = `@deepseek-ai/dsh@${TARGET_VERSION}`

/** Delta document for the target (created by P-05; the citation gate's positive control). */
export const DELTA_DOC = '.work/plan-v0.3/02-PLATFORM-DELTA-0.2.2-rc.5.md'

/** Local source checkout of the exact target, used as the runtime evidence source (P-09). */
export const DEFAULT_DSH_CHECKOUT = 'C:\\Reposit\\deepseek-harness\\dsh-0.2.2-rc.5'

/**
 * Historical base target of the plan corpus. Read-only and superseded by this
 * campaign — it stays a documented negative control, not a deleted artifact.
 */
export const BASELINE_VERSION = '0.2.1-rc.5'
export const BASELINE_COMMIT = 'b830ec950faba0a46dda564be3e2d854afed94f1'
