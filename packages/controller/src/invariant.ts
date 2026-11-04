/**
 * MyWork's own runtime invariants (MW-074, Q-36).
 *
 * Each invariant is a rule one of MyWork's flows guarantees when it writes, read
 * back from what the store holds: a flow that skipped the rule, or an edit made
 * outside MyWork, shows up here instead of quietly steering later decisions.
 * The checks read authoritative rows — attempts, artifacts, gate decisions,
 * audit — never the presence of a service.
 *
 * The platform's invariant-registry seam is deliberately not used: it is not
 * mounted in the live profile and is removed in the next platform release, so a
 * registration there would bind MyWork to a contract on its way out.
 * @module
 */

import { ATTEMPT_STATES, ATTEMPT_TERMINAL_STATES } from '@dsh-mywork/contracts'
import { MyWorkError } from '@dsh-mywork/core'
import { contextSnapshotArtifactId, evidenceIdentifier } from '@dsh-mywork/execution'
import type { SqlReader } from '@dsh-mywork/storage'

/** One record that breaks an invariant. */
export interface InvariantViolation {
  /** The record, by its identity. */
  readonly subject: string
  /** What is wrong with it. */
  readonly detail: string
}

/** One rule and its check. */
export interface MyWorkInvariant {
  /** Stable identifier. */
  readonly id: string
  /** Package whose flow guarantees the rule; a violation is attributed to it. */
  readonly owner: string
  /** The rule, in one sentence. */
  readonly statement: string
  /**
   * The records that break the rule, at most {@link INVARIANT_SAMPLE_LIMIT}.
   * @param reader - read-only statements over the MyWork store.
   * @throws when a table the check reads is absent — the rule is then unchecked, not held.
   */
  check(reader: SqlReader): readonly InvariantViolation[]
}

/** What one check found. */
export interface InvariantFinding {
  /** The invariant. */
  readonly id: string
  /** Its owner. */
  readonly owner: string
  /** `unchecked` when the store could not answer the check; never counted as held. */
  readonly status: 'held' | 'violated' | 'unchecked'
  /** The breaking records, when violated. */
  readonly violations: readonly InvariantViolation[]
  /** Why the check could not run, when unchecked. */
  readonly reason?: string
}

/** The result of one pass over the invariants. */
export interface InvariantReport {
  /** True when no invariant is violated; an unchecked one does not count as held. */
  readonly held: boolean
  /** One finding per invariant, in the order they were given. */
  readonly findings: readonly InvariantFinding[]
}

/** Most breaking records one check reports; the count past it is not needed to act. */
export const INVARIANT_SAMPLE_LIMIT = 20

/** Attempt states after which the attempt holds no lease slot. */
const TERMINAL = new Set<string>(ATTEMPT_TERMINAL_STATES)
const KNOWN_STATES = new Set<string>(ATTEMPT_STATES)

/**
 * A completed attempt ran a session, and the worker writes the frozen context
 * before any session starts (§21.7): its context snapshot is on record, or was
 * marked for deletion by retention.
 */
const completedAttemptHasContext: MyWorkInvariant = Object.freeze({
  id: 'attempt.completed-has-context-snapshot',
  owner: '@dsh-mywork/execution',
  statement: 'every completed attempt has its frozen context snapshot on record',
  check(reader: SqlReader): readonly InvariantViolation[] {
    // One statement sees one snapshot even when another controller commits during the check.
    const rows = reader.all(`
      SELECT 'attempt' AS source, attempt_id AS id, created_at AS at
      FROM attempt WHERE state = 'completed'
      UNION ALL SELECT 'snapshot', artifact_id, 0 FROM artifacts WHERE kind = 'context-snapshot'
      UNION ALL SELECT 'snapshot', artifact_id, 0 FROM artifact_tombstone
      ORDER BY at, id
    `)
    const snapshots = new Set(rows.filter(row => row.source === 'snapshot').map(row => String(row.id)))
    const found: InvariantViolation[] = []
    for (const row of rows) {
      if (row.source !== 'attempt') continue
      const attemptId = String(row.id)
      const artifactId = contextSnapshotArtifactId(attemptId)
      if (snapshots.has(artifactId)) continue
      found.push(Object.freeze({ subject: attemptId, detail: `no context snapshot "${artifactId}"` }))
      if (found.length === INVARIANT_SAMPLE_LIMIT) break
    }
    return Object.freeze(found)
  },
})

/**
 * An attempt is in a state of the lifecycle, and `settled_at` is written by the
 * statement that moves it to a terminal state (`execution/src/store.ts`). An
 * attempt waiting for a person (`waiting-human`, plan 24 §7.4) is live and
 * unsettled: it keeps its task while the decision is open.
 */
const attemptLifecycleConsistent: MyWorkInvariant = Object.freeze({
  id: 'attempt.lifecycle-consistent',
  owner: '@dsh-mywork/execution',
  statement: 'every attempt is in a lifecycle state, and it is settled exactly when that state is terminal',
  check(reader: SqlReader): readonly InvariantViolation[] {
    const found: InvariantViolation[] = []
    for (const row of reader.all('SELECT attempt_id, state, settled_at FROM attempt ORDER BY created_at, attempt_id')) {
      const state = String(row.state)
      const settled = row.settled_at !== null && row.settled_at !== undefined
      const detail = !KNOWN_STATES.has(state)
        ? `state "${state}" is not an attempt state`
        : TERMINAL.has(state) && !settled
          ? `terminal state "${state}" without settled_at, so it still holds its task's slot`
          : !TERMINAL.has(state) && settled
            ? `live state "${state}" with settled_at, so its task's slot was freed under it`
            : undefined
      if (detail === undefined) continue
      found.push(Object.freeze({ subject: String(row.attempt_id), detail }))
      if (found.length === INVARIANT_SAMPLE_LIMIT) break
    }
    return Object.freeze(found)
  },
})

/**
 * A gate decision and its audit entry are written by one transaction
 * (`planner/src/service.ts`): a decision without its `gate.decided` entry was
 * written by something else.
 */
const gateDecisionAudited: MyWorkInvariant = Object.freeze({
  id: 'gate.decision-audited',
  owner: '@dsh-mywork/planner',
  statement: 'every gate decision has its gate.decided audit entry',
  check(reader: SqlReader): readonly InvariantViolation[] {
    const rows = reader.all(`
      SELECT 'decision' AS source, decision_id AS id, decided_at AS at FROM blocker_gate_decision
      UNION ALL SELECT 'audit', audit_id, 0 FROM audit_events WHERE type = 'gate.decided'
      ORDER BY at, id
    `)
    const audited = new Set(rows.filter(row => row.source === 'audit').map(row => String(row.id)))
    const found: InvariantViolation[] = []
    for (const row of rows) {
      if (row.source !== 'decision') continue
      const decisionId = String(row.id)
      const auditId = evidenceIdentifier(`audit-${decisionId}`)
      if (audited.has(auditId)) continue
      found.push(Object.freeze({ subject: decisionId, detail: `no gate.decided audit entry "${auditId}"` }))
      if (found.length === INVARIANT_SAMPLE_LIMIT) break
    }
    return Object.freeze(found)
  },
})

/** The invariants MyWork checks, in the order they are reported. */
export const MYWORK_INVARIANTS: readonly MyWorkInvariant[] = Object.freeze([
  completedAttemptHasContext,
  attemptLifecycleConsistent,
  gateDecisionAudited,
])

/**
 * Run the checks over one store.
 * @param reader - read-only statements over the MyWork store.
 * @param invariants - the rules to check; all of MyWork's by default.
 */
export function checkInvariants(reader: SqlReader, invariants: readonly MyWorkInvariant[] = MYWORK_INVARIANTS): InvariantReport {
  const findings = invariants.map((invariant): InvariantFinding => {
    let violations: readonly InvariantViolation[]
    try {
      violations = invariant.check(reader)
    } catch (error) {
      return Object.freeze({
        id: invariant.id,
        owner: invariant.owner,
        status: 'unchecked' as const,
        violations: Object.freeze([]),
        reason: error instanceof Error ? error.message : String(error),
      })
    }
    return Object.freeze({
      id: invariant.id,
      owner: invariant.owner,
      status: violations.length === 0 ? 'held' as const : 'violated' as const,
      violations,
    })
  })
  return Object.freeze({
    held: findings.every(finding => finding.status !== 'violated'),
    findings: Object.freeze(findings),
  })
}

/**
 * The error a violated finding is reported as.
 * @param finding - a finding whose status is `violated`.
 */
export function invariantError(finding: InvariantFinding): MyWorkError {
  const first = finding.violations[0]
  return new MyWorkError(
    'INVARIANT_VIOLATED',
    `dsh-mywork: invariant "${finding.id}" violated by "${finding.owner}": ${finding.violations.length} record(s)`
      + (first === undefined ? '' : `, first ${first.subject} — ${first.detail}`),
    { details: { invariant: finding.id, owner: finding.owner, violations: finding.violations } },
  )
}

/**
 * Run the checks and throw on the first violated invariant.
 * @param reader - read-only statements over the MyWork store.
 * @param invariants - the rules to check; all of MyWork's by default.
 * @returns the report, when nothing is violated.
 * @throws {MyWorkError} `INVARIANT_VIOLATED`, naming the invariant and its owner.
 */
export function assertInvariants(reader: SqlReader, invariants: readonly MyWorkInvariant[] = MYWORK_INVARIANTS): InvariantReport {
  const report = checkInvariants(reader, invariants)
  const violated = report.findings.find(finding => finding.status === 'violated')
  if (violated !== undefined) throw invariantError(violated)
  return report
}
