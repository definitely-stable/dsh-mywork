/**
 * The composition root of MyWork (F-28…F-31, MW-058, D07; leadership in MW-028).
 *
 * One object owns the runtime: it resolves the layout, opens the registry, hands
 * the leadership runtime the one lease port and the one factory for
 * `controller.sqlite`, and — **only once this controller is the leader** — brings
 * the subsystems up, publishes the ports it owns into the adapter registry, and
 * takes everything down again in the reverse order. There is deliberately no
 * second root: any code that needs a store, a saga, or the scheduler receives it
 * from here.
 *
 * Order is not cosmetic. The registry is opened first because it is both the
 * migration allocator's book and the home of the lease row; leadership is
 * acquired before `controller.sqlite` is opened, so a passive controller never
 * opens a database it may not write to and never hands out a planner that would
 * mutate a scope it does not lead. The lifecycle then reconciles *before* it
 * admits anything, and a durable admission hold keeps the gate closed until the
 * operation that took it settles. Shutdown mirrors that: close admission, settle
 * the work already started, and only then release the lease.
 *
 * The task graph is **not** owned here: the backend row (for example
 * `@dsh-mywork/beads-adapter`) registers itself in `myworkAdapters`, and this
 * root resolves it through the registry on every call. A deployment without a
 * task graph still mounts — the first call that needs one reports
 * `ADAPTER_UNAVAILABLE` instead of failing the composition.
 * @module
 */

import { mkdirSync } from 'node:fs'
import { hostname } from 'node:os'

import {
  adapterUnavailable,
  portContractVersion,
  type AdapterRegistrationHandle,
  type MyWorkAdapters,
} from '@dsh-mywork/adapter-sdk'
import {
  RESOURCE_STATE_CHARGES,
  type AgentRuntimePort,
  type ArtifactPublishPort,
  type AttemptGatePort,
  type AttemptId,
  type AttemptRunPort,
  type AttemptState,
  type ClockPort,
  type ControllerEpoch,
  type DecisionActor,
  type GatePolicy,
  type HumanDecision,
  type ModelCatalogPort,
  type OperationMeta,
  type PublishEvidenceCommand,
  type PublishedEvidence,
  type Result,
  type SchedulerAgent,
  type SessionId,
  type Task,
  type TaskGraphPort,
  type TaskId,
  type TaskStopAndCancelRequest,
  type TaskStopAndCancelResult,
  type WorkAcceptancePort,
  type WorkAcceptanceState,
  type WorkType,
  type WorkspaceId,
  type WorktreePort,
} from '@dsh-mywork/contracts'
import { MyWorkError, defineOperationMeta, fail, systemClock, type BoardTaskFacts } from '@dsh-mywork/core'
import {
  createArtifactGateSink,
  createAttemptGatePort,
  defineGatePolicySource,
  type HeadReader,
} from '@dsh-mywork/gate-runner'
import {
  EVIDENCE_MIGRATIONS,
  createArtifactImportMigration,
  createArtifactRetentionMigration,
  createArtifactStore,
  createAuditLog,
  createAuditRetentionMigration,
  getArtifact,
  readAttemptActivity,
  ARTIFACT_IMPORT_SCHEMA_NAME,
  AUDIT_RETENTION_MIGRATION_NAME,
  type ArtifactStore,
  type AuditLog,
} from '@dsh-mywork/evidence'
import {
  ATTEMPT_WAIT_RECORD_SCHEMA_NAME,
  ATTEMPT_WORKTREE_SCHEMA_NAME,
  ATTEMPT_WORK_TYPE_SCHEMA_NAME,
  CLAIM_SAGA_MIGRATIONS,
  DEFAULT_STALL_AFTER_MS,
  INTEGRATION_SCHEMA_NAME,
  REVIEW_CLAIM_ALLOCATION_KEY,
  REVIEW_CLAIM_SCHEMA_NAME,
  TASK_STOP_INTENT_SCHEMA_NAME,
  createAttemptWaitRecordMigration,
  createAttemptWaitStore,
  createAttemptWorktreeMigration,
  createAttemptWorkTypeMigration,
  createClaimSaga,
  createIntegrationMigration,
  createReconciler,
  createReviewClaimMigration,
  createReviewQueue,
  createStallEscalator,
  createTaskStopIntentMigration,
  createTaskStopIntentStore,
  createWorker,
  detectStalls,
  readAttempt,
  readAttemptWorktree,
  liveStallAttempts,
  stallEscalationRequest,
  type AttemptContextPort,
  type AttemptWaitStore,
  type ClaimSaga,
  type ClaimSagaDeps,
  type IntegrationApprovalPort,
  type IntegrationCommand,
  type IntegrationFinalizeCommand,
  type IntegrationOutcome,
  type RecoveryOutcome,
  type ReviewQueue,
  type StallEscalationOutcome,
  type StallEscalator,
  type TaskStopIntentStore,
  type Worker,
} from '@dsh-mywork/execution'
import {
  LEASE_MIGRATIONS,
  createLeaseStore,
  type ControllerLifecycle,
  type ControllerLifecycleInfo,
  type ControllerStores,
} from '@dsh-mywork/lease'
import { MEMORY_ALLOCATION_KEY, MEMORY_SCHEMA_NAME, createMemoryRecordMigration } from '@dsh-mywork/memory-native'
import {
  PLAN_MUTATION_MIGRATIONS,
  createPlanStore,
  createPlanner,
  type AdmissionHold,
  type PlanStore,
  type Planner,
} from '@dsh-mywork/planner'
import {
  createScheduler,
  type Scheduler,
  type SchedulerAdmitPort,
  type SchedulerSafetyPort,
} from '@dsh-mywork/scheduler'
import {
  MYWORK_MIGRATIONS,
  canonicalMigrations,
  createBackgroundJobMigration,
  openStore,
  readMigrationJournal,
  resolveMyWorkLayout,
  stateDatabasePath,
  type AppliedMigration,
  type Migration,
  type MyWorkLayout,
  type MyWorkStore,
} from '@dsh-mywork/storage'
import { createBudgetMeter, type BudgetMeter, type TokenMeterPort } from './budget-meter.ts'
import { createCatalogObservation, type CatalogObservation } from './catalog-observation.ts'
import type { AgentLivenessPort } from './agent-liveness.ts'
import {
  createRejectContinuation,
  REJECT_OPERATION_PREFIX,
  type RejectContinuation,
  type RejectContinuationRecord,
  type RejectContinuationStats,
} from './reject-continuation.ts'
import {
  createClientSessions,
  resolveMyWorkDeployment,
  type MyWorkClientSessions,
  type MyWorkDeployment,
  type MyWorkDeploymentMode,
  type MyWorkShutdownEntry,
} from './deployment.ts'
import { ControllerRuntimeError } from './errors.ts'
import { createSchedulerStateProjection, type SchedulerStateProjectionSources } from './scheduler-state.ts'
import { createReviewSchedulerSource } from './review-scheduler-source.ts'
import {
  createAgentSchedulerSource,
  createInstanceSchedulerSource,
  createWorkspaceSchedulerSource,
  type InstanceSchedulerSource,
} from './scheduler-sources.ts'
import { createInstanceBindingStore, type InstanceBindingStore } from './instance-binding.ts'
import {
  INSTANCE_BINDING_ALLOCATION_KEY,
  INSTANCE_BINDING_SCHEMA_NAME,
  createInstanceBindingMigration,
} from './instance-binding-schema.ts'
import { createAdmissionJournal, type AdmissionJournal } from './admission-journal.ts'
import {
  DEFAULT_ATTEMPT_LEASE_MS,
  createAdmissionRouting,
  type AdmissionRouting,
} from './admission-routing.ts'
import { createSchedulerArming, type SchedulerArming } from './scheduler-arming.ts'
import {
  createAttemptLaunch,
  type AttemptLaunch,
  type AttemptLaunchRecord,
  type AttemptLaunchStats,
} from './attempt-launch.ts'
import {
  createReviewLaunch,
  type ReviewEvidencePort,
  type ReviewLaunch,
  type ReviewLaunchRecord,
  type ReviewLaunchStats,
  type ReviewRuleRequest,
} from './review-launch.ts'
import {
  createEvidenceFinishCriteria,
  createIntegrationComposition,
  type IntegrationAttentionWriter,
  type IntegrationComposition,
  type IntegrationRecord,
  type IntegrationStats,
} from './integration.ts'
import { createIntegrationApproval } from './integration-approval.ts'
import { createIntegrationAttention } from './integration-attention.ts'
import { createReviewEscalation, type ReviewEscalationPort } from './review-escalation.ts'
import {
  createIntegrationContinuation,
  type IntegrationContinuation,
  type IntegrationContinuationRecord,
  type IntegrationContinuationStats,
} from './integration-continuation.ts'
import { createTeamStateStore, type TeamStateStore } from './team-state.ts'
import { createHumanDecisionCommands, type HumanDecisionCommands } from './human-decision-commands.ts'
import { createTeamDeclarationWriter, type TeamDeclarationWriter } from './team-declarations.ts'
import {
  TEAM_DECLARATION_ALLOCATION_KEY,
  TEAM_DECLARATION_SCHEMA_NAME,
  createTeamDeclarationMigration,
} from './team-declaration-schema.ts'
import {
  createConfigLayerWriter,
  createWorkspaceConfigSource,
  type ConfigLayerWriter,
  type WorkspaceConfigSource,
} from './config-layers.ts'
import {
  CONFIG_LAYER_ALLOCATION_KEY,
  CONFIG_LAYER_SCHEMA_NAME,
  createConfigLayerMigration,
} from './config-layer-schema.ts'
import {
  MODEL_REQUEST_ALLOCATION_KEY,
  MODEL_REQUEST_EVENTS_ALLOCATION_KEY,
  MODEL_REQUEST_EVENTS_SCHEMA_NAME,
  MODEL_REQUEST_PRICING_ALLOCATION_KEY,
  MODEL_REQUEST_PRICING_SCHEMA_NAME,
  MODEL_REQUEST_SCHEMA_NAME,
  createModelRequestEventsMigration,
  createModelRequestMigration,
  createModelRequestPricingMigration,
  MODEL_REQUEST_ACCOUNTING_ALLOCATION_KEY,
  MODEL_REQUEST_ACCOUNTING_SCHEMA_NAME,
  createModelRequestAccountingMigration,
} from './model-request.ts'
import { MODEL_REQUEST_CALL_ALLOCATION_KEY, MODEL_REQUEST_CALL_SCHEMA_NAME, createModelRequestCallMigration } from './model-request-call.ts'
import { createSchedulerBudgetSource } from './scheduler-budget.ts'
import {
  LEGAL_HOLD_ALLOCATION_KEY,
  LEGAL_HOLD_SCHEMA_NAME,
  createLegalHoldMigration,
} from './legal-hold-schema.ts'
import {
  REVIEW_RUN_ALLOCATION_KEY,
  REVIEW_RUN_ESCALATION_ALLOCATION_KEY,
  REVIEW_RUN_ESCALATION_SCHEMA_NAME,
  REVIEW_RUN_SCHEMA_NAME,
  createReviewRunEscalationMigration,
  createReviewRunMigration,
  createReviewRunner,
  type ReviewRunBook,
  type ReviewRunner,
  type ReviewRunRecord,
  type ReviewRunStats,
} from './review-run.ts'
import { createOperatorCommands, type OperatorAvailability, type OperatorCommands } from './operator-commands.ts'
import {
  createIntegrationResume,
  type IntegrationResumeCommand,
  type IntegrationResumeOutcome,
  type IntegrationResumeRecord,
  type IntegrationResumeStats,
  type IntegrationResumeSurface,
} from './integration-resume.ts'
import {
  createDecisionDeliveryPass,
  type DecisionDeliveryPass,
  type DecisionDeliverySurface,
  type DecisionDeliveryReads,
} from './decision-delivery.ts'
import { createHumanWait, createWaitContinuation, type HumanWaitPass, type HumanWaitSurface } from './human-wait.ts'
import { createAttentionCommands, type AttentionCommands } from './attention-commands.ts'
import { createAttentionReader } from './board-attention.ts'
import { createBoardFactsReader } from './board-facts.ts'
import { createHumanDecisionStore } from './human-decision-store.ts'
import { INTEGRATION_CANCEL_SCHEMA_NAME, createIntegrationCancelledMigration } from './integration-cancel-schema.ts'
import {
  ARTIFACT_PUBLISH_ALLOCATION_KEY,
  ARTIFACT_PUBLISH_SCHEMA_NAME,
  createArtifactPublishMigration,
} from './artifact-publish-schema.ts'
import {
  INTEGRATION_WORK_TYPES_ALLOCATION_KEY,
  INTEGRATION_WORK_TYPES_SCHEMA_NAME,
  createIntegrationWorkTypesMigration,
} from './integration-strategies-schema.ts'
import { createArtifactPublication, createEvidencePublisher, readPublishedEvidenceForTasks, type EvidencePublisher } from './publish.ts'
import { createWorkAcceptance } from './work-acceptance.ts'
import {
  WORK_ACCEPTANCE_GATE_ALLOCATION_KEY,
  WORK_ACCEPTANCE_GATE_SCHEMA_NAME,
  createWorkAcceptanceGateMigration,
} from './work-acceptance-gate-schema.ts'
import {
  DECISION_DELIVERY_ALLOCATION_KEY,
  DECISION_DELIVERY_SCHEMA_NAME,
  createDecisionDeliveryMigration,
} from './decision-delivery-schema.ts'
import type { AttemptRunSessionBook } from './attempt-run.ts'
import { createAttemptContextResolver, type AttemptContextResolver } from './attempt-context-resolver.ts'
import {
  TEAM_STATE_ALLOCATION_KEY,
  TEAM_STATE_SCHEMA_NAME,
  createTeamStateMigration,
} from './team-state-schema.ts'
import type { ControllerHeartbeat } from './heartbeat.ts'
import { createMigrationAllocator, type AllocationAdoption, type MigrationAllocator } from './migration-allocator.ts'
import {
  BOARD_PROJECTION_ALLOCATION_KEY,
  BOARD_PROJECTION_SCHEMA_NAME,
  createBoardProjectionMigration,
} from './board-schema.ts'
import {
  ATTEMPT_WAIT_SCHEMA_NAME,
  RUNTIME_BINDING_WAIT_SCHEMA_NAME,
  createAttemptWaitMigration,
  createRuntimeBindingWaitMigration,
} from './human-wait-schema.ts'
import {
  HUMAN_DECISION_ALLOCATION_KEY,
  HUMAN_DECISION_SCHEMA_NAME,
  createHumanDecisionMigration,
} from './human-decision-schema.ts'
import {
  createControllerRuntime,
  type ControllerRuntime,
  type ControllerStartupEntry,
} from './runtime-root.ts'

/**
 * The schema every database starts from, in the canonical order.
 *
 * `openStore` refuses a list whose versions do not strictly increase, and the
 * order below is the one the layers were written against: kernel v1, evidence
 * v2–v3, lease v4, plan mutations v5, claim saga v6. Versions are never typed by
 * hand — every number comes from the package that owns the migration, and the
 * migrations that land **after** this list ask {@link MigrationAllocator} for
 * their number (F-63).
 */
export const MYWORK_DATABASE_MIGRATIONS = canonicalMigrations([
  MYWORK_MIGRATIONS,
  EVIDENCE_MIGRATIONS,
  LEASE_MIGRATIONS,
  PLAN_MUTATION_MIGRATIONS,
  CLAIM_SAGA_MIGRATIONS,
])

/**
 * Allocation key of the integration ledger (`E-28`).
 *
 * Spelled here because the package that owns the migration exports its schema
 * name and factory but no allocation key — the same reason `attempt-worktree`
 * spells its own.
 */
const INTEGRATION_ALLOCATION_KEY = 'integration-operation'

/**
 * Correlation the review path's own operations carry (`E-19`…`E-24`).
 *
 * One value for the whole path, so a correlation id read off a review operation
 * leads back to the step that requested it rather than to the attempt's.
 */
const REVIEW_CORRELATION_ID = 'review-path'

/**
 * Schema that exists as a factory and therefore needs a number from the
 * allocator: the key is the request's stable identity, never a version.
 *
 * `journalName` is the label the migration writes into `schema_migrations`. It
 * is spelled out rather than derived from `key`, because the recovery below
 * reads that label back and a naming convention that drifts (`background_job`
 * against `background-job`) would silently stop matching (F-63b).
 */
const ALLOCATED_MIGRATIONS: readonly {
  readonly key: string
  readonly journalName: string
  readonly create: (version: number) => Migration
}[] = Object.freeze([
  Object.freeze({ key: 'background_job', journalName: 'background-job', create: createBackgroundJobMigration }),
  Object.freeze({ key: 'artifact-retention', journalName: 'artifact-retention', create: createArtifactRetentionMigration }),
  Object.freeze({
    key: REVIEW_CLAIM_ALLOCATION_KEY,
    journalName: REVIEW_CLAIM_SCHEMA_NAME,
    create: (version: number) => createReviewClaimMigration({ version }),
  }),
  // The durable team state the scheduler projection reads workspaces and agents
  // from. It follows `review_claim` because both are handed out by the same
  // allocator book, one number per schema, in this order.
  Object.freeze({
    key: TEAM_STATE_ALLOCATION_KEY,
    journalName: TEAM_STATE_SCHEMA_NAME,
    create: (version: number) => createTeamStateMigration(version),
  }),
  // The durable binding between a live DSH session and the identity it was
  // mounted from. It follows `team-state` for the same reason: one number per
  // schema, handed out by the same allocator book, in this order.
  Object.freeze({
    key: INSTANCE_BINDING_ALLOCATION_KEY,
    journalName: INSTANCE_BINDING_SCHEMA_NAME,
    create: (version: number) => createInstanceBindingMigration(version),
  }),
  // The table that pins the base commit of one attempt's checkout (§19). It is
  // allocated here because the §9 saga is what writes it — and a saga composed
  // with isolation asserts the schema at construction, so a database without this
  // migration cannot run a single isolated attempt. The key is spelled here
  // because the package that owns the migration exports its name and factory but
  // no allocation key; `adoptedAllocations` reads the name back, not the key.
  Object.freeze({
    key: 'attempt-worktree',
    journalName: ATTEMPT_WORKTREE_SCHEMA_NAME,
    create: (version: number) => createAttemptWorktreeMigration(version),
  }),
  // The table that makes one integration per task durable (§19, `E-25`…`E-28`).
  // It is allocated here for the same reason as `attempt-worktree`: this root is
  // what composes the integrator, and `createIntegrator` asserts the schema's
  // version at construction. The key is spelled here because the package that
  // owns the migration exports its schema name and factory but no allocation
  // key; `adoptedAllocations` reads the name back, not the key.
  Object.freeze({
    key: INTEGRATION_ALLOCATION_KEY,
    journalName: INTEGRATION_SCHEMA_NAME,
    create: (version: number) => createIntegrationMigration(version),
  }),
  // The board's own tables (B-12): placements, revisions and accepted moves. It
  // is last because it is the newest: one number per schema, from the same
  // book, in this order — so every database this build already numbered keeps
  // its versions and gains this one on open.
  Object.freeze({
    key: BOARD_PROJECTION_ALLOCATION_KEY,
    journalName: BOARD_PROJECTION_SCHEMA_NAME,
    create: (version: number) => createBoardProjectionMigration(version),
  }),
  // Durable human decisions (ADR-034, T07). Newest, so last: databases this
  // build already numbered keep their versions and gain this one on open.
  Object.freeze({
    key: HUMAN_DECISION_ALLOCATION_KEY,
    journalName: HUMAN_DECISION_SCHEMA_NAME,
    create: (version: number) => createHumanDecisionMigration(version),
  }),
  // The durable memory provider's tables (§23.8, T06). The DDL belongs to
  // `memory-native`; the number comes from this book, after every schema the
  // build already numbered.
  Object.freeze({
    key: MEMORY_ALLOCATION_KEY,
    journalName: MEMORY_SCHEMA_NAME,
    create: (version: number) => createMemoryRecordMigration(version),
  }),
  // An attempt and the instance that ran it may wait for a person (ADR-034,
  // T07-B): both tables are rebuilt with the widened CHECK. Newest, so last.
  Object.freeze({
    key: ATTEMPT_WAIT_SCHEMA_NAME,
    journalName: ATTEMPT_WAIT_SCHEMA_NAME,
    create: (version: number) => createAttemptWaitMigration(version),
  }),
  Object.freeze({
    key: RUNTIME_BINDING_WAIT_SCHEMA_NAME,
    journalName: RUNTIME_BINDING_WAIT_SCHEMA_NAME,
    create: (version: number) => createRuntimeBindingWaitMigration(version),
  }),
  // The revision history of team declarations (T05-A, R-55). Newest, so last.
  Object.freeze({
    key: TEAM_DECLARATION_ALLOCATION_KEY,
    journalName: TEAM_DECLARATION_SCHEMA_NAME,
    create: (version: number) => createTeamDeclarationMigration(version),
  }),
  // The revisioned configuration layer documents (T05-A).
  Object.freeze({
    key: CONFIG_LAYER_ALLOCATION_KEY,
    journalName: CONFIG_LAYER_SCHEMA_NAME,
    create: (version: number) => createConfigLayerMigration(version),
  }),
  // The per-request §30 book of MyWork sessions (T05-C).
  Object.freeze({
    key: MODEL_REQUEST_ALLOCATION_KEY,
    journalName: MODEL_REQUEST_SCHEMA_NAME,
    create: (version: number) => createModelRequestMigration(version),
  }),
  // The event position and the unknown-usage mark of a request row (T05-C
  // review). Newest, so last.
  Object.freeze({
    key: MODEL_REQUEST_EVENTS_ALLOCATION_KEY,
    journalName: MODEL_REQUEST_EVENTS_SCHEMA_NAME,
    create: (version: number) => createModelRequestEventsMigration(version),
  }),
  // The book of autonomous review runs (T05-D1). Newest, so last.
  Object.freeze({
    key: REVIEW_RUN_ALLOCATION_KEY,
    journalName: REVIEW_RUN_SCHEMA_NAME,
    create: (version: number) => createReviewRunMigration(version),
  }),
  // The durable escalation acknowledgement of a review run (T05-D2b review fix):
  // the book's sweep retires a row only after its attention/decision is recorded,
  // and rotates a retried row behind the untouched ones, so a bounded window can
  // never starve a terminal failure out of a human's inbox.
  Object.freeze({
    key: REVIEW_RUN_ESCALATION_ALLOCATION_KEY,
    journalName: REVIEW_RUN_ESCALATION_SCHEMA_NAME,
    create: (version: number) => createReviewRunEscalationMigration(version),
  }),
  // The durable wait record of one attempt that yielded to a person (T08-C).
  // Appended after review-run in this build's frozen order, so a database the
  // previous build numbered keeps every version it recorded.
  Object.freeze({
    key: ATTEMPT_WAIT_RECORD_SCHEMA_NAME,
    journalName: ATTEMPT_WAIT_RECORD_SCHEMA_NAME,
    create: (version: number) => createAttemptWaitRecordMigration(version),
  }),
  // The per-task admission close of a stop-and-cancel (T08-B).
  Object.freeze({
    key: TASK_STOP_INTENT_SCHEMA_NAME,
    journalName: TASK_STOP_INTENT_SCHEMA_NAME,
    create: (version: number) => createTaskStopIntentMigration(version),
  }),
  // The rebuild that makes an integration terminally `cancelled` (T08-B).
  Object.freeze({
    key: INTEGRATION_CANCEL_SCHEMA_NAME,
    journalName: INTEGRATION_CANCEL_SCHEMA_NAME,
    create: (version: number) => createIntegrationCancelledMigration(version),
  }),
  // One delivery per answered decision revision whose attempt is still live
  // (T08-D). Newest, so last.
  Object.freeze({
    key: DECISION_DELIVERY_ALLOCATION_KEY,
    journalName: DECISION_DELIVERY_SCHEMA_NAME,
    create: (version: number) => createDecisionDeliveryMigration(version),
  }),
  // The price of a request and the retry envelope it was admitted against
  // (T05-C tails). Newest, so it is allocated at the tail: every database this
  // build already numbered keeps its versions and gains this one on open.
  Object.freeze({
    key: MODEL_REQUEST_PRICING_ALLOCATION_KEY,
    journalName: MODEL_REQUEST_PRICING_SCHEMA_NAME,
    create: (version: number) => createModelRequestPricingMigration(version),
  }),
  Object.freeze({
    key: MODEL_REQUEST_ACCOUNTING_ALLOCATION_KEY,
    journalName: MODEL_REQUEST_ACCOUNTING_SCHEMA_NAME,
    create: (version: number) => createModelRequestAccountingMigration(version),
  }),
  Object.freeze({
    key: MODEL_REQUEST_CALL_ALLOCATION_KEY,
    journalName: MODEL_REQUEST_CALL_SCHEMA_NAME,
    create: (version: number) => createModelRequestCallMigration(version),
  }),
  // Full T09 (plan 28 §D3): the four migrations the non-Git completion path needs,
  // appended at the tail in one fixed order so a deployed database gains them on
  // its next open and keeps every version it already recorded:
  // 1. `attempt.work_type` — the durable plan B writes;
  // 2. `work-acceptance-gate` — the widened human-decision gate C files the
  //    acceptance under;
  // 3. `artifact-publish` — the immutable publication ledger C records through;
  // 4. `integration-work-types` — the ledger rebuild that admits the non-Git
  //    strategies and the nullable Git binding (D-D1: a git-merge operation keeps
  //    its landing strategy values).
  Object.freeze({
    key: 'attempt-work-type',
    journalName: ATTEMPT_WORK_TYPE_SCHEMA_NAME,
    create: (version: number) => createAttemptWorkTypeMigration(version),
  }),
  Object.freeze({
    key: WORK_ACCEPTANCE_GATE_ALLOCATION_KEY,
    journalName: WORK_ACCEPTANCE_GATE_SCHEMA_NAME,
    create: (version: number) => createWorkAcceptanceGateMigration(version),
  }),
  Object.freeze({
    key: ARTIFACT_PUBLISH_ALLOCATION_KEY,
    journalName: ARTIFACT_PUBLISH_SCHEMA_NAME,
    create: (version: number) => createArtifactPublishMigration(version),
  }),
  Object.freeze({
    key: INTEGRATION_WORK_TYPES_ALLOCATION_KEY,
    journalName: INTEGRATION_WORK_TYPES_SCHEMA_NAME,
    create: (version: number) => createIntegrationWorkTypesMigration(version),
  }),
  // D-31-1 = B: provenance of an evidence bundle imported as derived copies.
  // Appended at the tail after every schema the previous build numbered.
  Object.freeze({
    key: 'artifact-import',
    journalName: ARTIFACT_IMPORT_SCHEMA_NAME,
    create: (version: number) => createArtifactImportMigration(version),
  }),
  // D-31-2: the audit tombstone path first, then the legal-hold table that
  // strengthens both delete guards (artifact and audit) with the explicit holds.
  // All are appended after every schema the previous build numbered.
  Object.freeze({
    key: AUDIT_RETENTION_MIGRATION_NAME,
    journalName: AUDIT_RETENTION_MIGRATION_NAME,
    create: (version: number) => createAuditRetentionMigration(version),
  }),
  Object.freeze({
    key: LEGAL_HOLD_ALLOCATION_KEY,
    journalName: LEGAL_HOLD_SCHEMA_NAME,
    create: (version: number) => createLegalHoldMigration(version),
  }),
])

/**
 * The versions one numbered database already recorded, as allocator adoptions.
 *
 * The allocator's book is `registry.sqlite` and the numbers land in the journal
 * of `controller.sqlite`, so the book can be lost while the record survives. A
 * key whose journal row is absent is simply not adopted: no other build numbered
 * it in this database.
 * @param journal - rows of the target database's `schema_migrations`.
 * @returns one adoption per allocated migration that journal already records.
 */
export function adoptedAllocations(journal: readonly AppliedMigration[]): readonly AllocationAdoption[] {
  const byJournalName = new Map(ALLOCATED_MIGRATIONS.map(request => [request.journalName, request.key]))
  return Object.freeze(journal.flatMap(row => {
    const key = byJournalName.get(row.name)
    return key === undefined ? [] : [Object.freeze({ key, version: row.version })]
  }))
}

/**
 * The whole schema of a database: the base list plus every migration the
 * allocator hands out, in allocation order.
 *
 * Allocation is idempotent per request, so asking twice for the same database
 * reproduces the same list — which is what makes a restart safe.
 * @param allocator - the version allocator of the database being opened.
 * @returns the canonical list, validated for strictly increasing versions.
 */
export function myworkDatabaseMigrations(allocator: MigrationAllocator): readonly Migration[] {
  return canonicalMigrations([
    MYWORK_DATABASE_MIGRATIONS,
    ALLOCATED_MIGRATIONS.map(request => request.create(allocator.allocate({ key: request.key }))),
  ])
}

/** Journal names of every allocated schema migration compiled into this controller build. */
export const KNOWN_ALLOCATED_MIGRATION_NAMES: ReadonlySet<string> = new Set(
  ALLOCATED_MIGRATIONS.map(request => request.journalName),
)

/** Journal name → allocator-book key, for verifying that a journal row kept its allocated version. */
export const ALLOCATED_MIGRATION_JOURNAL_KEYS: ReadonlyMap<string, string> = new Map(
  ALLOCATED_MIGRATIONS.map(request => [request.journalName, request.key]),
)

/** Names of the subsystems the application brings up, in dependency order. */
export type MyWorkSubsystemName = 'evidence' | 'lease' | 'planner' | 'execution' | 'scheduler'

/**
 * The order the subsystems are reported in and stopped in reverse.
 *
 * It is the dependency order, not the order of the calls that happen to create
 * them: the scheduler decides work, so it stops first; the planner and the saga
 * write through the stores, so they stop before the lease closes them; and the
 * evidence stores read the same database, so their (empty) disposal is last.
 */
const MY_WORK_SUBSYSTEM_ORDER: readonly MyWorkSubsystemName[] = Object.freeze([
  'evidence',
  'lease',
  'planner',
  'execution',
  'scheduler',
])

/** One subsystem the application owns and stops in reverse order. */
export interface MyWorkSubsystem {
  /** Which subsystem this is. */
  readonly name: MyWorkSubsystemName
  /** Release it; called once, in reverse order of {@link MY_WORK_SUBSYSTEM_ORDER}. */
  readonly dispose: () => void | Promise<void>
}

/** Options accepted by {@link createMyWorkApplication}. */
export interface MyWorkApplicationOptions {
  /** Time source for every subsystem. Defaults to the system clock (D11). */
  readonly clock?: ClockPort
  /** Resolved layout; wins over {@link MyWorkApplicationOptions.dshHome}. */
  readonly layout?: MyWorkLayout
  /** `$DSH_HOME` to resolve the layout from; tests pass a temporary directory. */
  readonly dshHome?: string
  /** The adapter registry the task graph is resolved from. */
  readonly adapters?: MyWorkAdapters<undefined>
  /** Write lifecycle lines to stderr. Default false. */
  readonly diagnostics?: boolean
  /** Installation scope this controller leads. Defaults to `local`. */
  readonly scopeId?: string
  /** This controller's instance id. Defaults to `<host>:<pid>`. */
  readonly instanceId?: string
  /** Operating-system process id. Defaults to `process.pid`. */
  readonly processId?: number
  /** How long one controller lease lasts. Defaults to 15 seconds. */
  readonly leaseMs?: number
  /**
   * How this deployment runs: `embedded` inside the host process, or `resident`
   * as a headless profile (MW-028 E-44). Defaults to `embedded`.
   *
   * The mode changes what the deployment promises (whether unloading the host row
   * stops it), never where the state lives: both modes use the external state
   * directory the layout resolves.
   */
  readonly mode?: MyWorkDeploymentMode
  /**
   * Lease renewal interval; defaults to a third of {@link MyWorkApplicationOptions.leaseMs}.
   *
   * Must stay strictly below the lease window — a renewal that does not fit
   * inside it would let the lease expire under a live controller.
   */
  readonly heartbeatIntervalMs?: number
  /**
   * The platform token meter (§53, D05, F-51). Optional, because a profile
   * without the `tokenMeter` service still composes — and then no live session
   * can be measured, which this root reports through
   * {@link MyWorkApplication.budgetMeter} instead of replacing the meter with a
   * counter of its own. The DSH row always supplies one, resolved per call
   * (`resolvedTokenMeter`), whose `measure` throws while the platform
   * provides no service.
   */
  readonly tokenMeter?: TokenMeterPort
  /**
   * Authoritative runtime sources for the scheduler projection, overriding the
   * ones this root composes itself.
   *
   * `reviews`, `workspaces`, and `agents` are already wired from the stores this
   * root opens while it leads: each of those resolves lazily, so a store that is
   * not composed fails read() closed instead of reading as an empty collection.
   * A caller that owns a source of its own passes it here instead of the
   * composed one. `instances` is wired from the durable binding table and the
   * {@link MyWorkApplicationOptions.agentLiveness} port, and is left unset only
   * when this deployment has no platform registry to check liveness against.
   */
  readonly schedulerStateSources?: Partial<SchedulerStateProjectionSources>
  /**
   * How long the lease of one admitted attempt stays valid, in milliseconds
   * (step 4; `evidence/runtime-composition-admission.md` §7).
   *
   * A scheduled decision carries no lease window of its own, so the value has to
   * come from the deployment rather than from a guess at the seam. Defaults to
   * {@link DEFAULT_ATTEMPT_LEASE_MS} (15 minutes).
   *
   * It is a **durable statement, not a reaper**: `attempt.lease_expires_at` is
   * written by the §9 saga and no component compares it with a clock today, so an
   * attempt whose saga is never settled keeps the task's slot until a newer saga
   * wins the graph claim or the recovery group (MW-031) closes it.
   */
  readonly attemptLeaseMs?: number
  /**
   * How long a live attempt may stay silent before the §50 detector asks a human
   * (step 5; `evidence/runtime-composition-recovery.md` §4.2).
   *
   * "Silent" is measured from the newest audit milestone of the attempt, and from
   * its creation when it never wrote one: the detector runs on a periodic tick
   * over durable state, so the newest thing that can be read about an attempt *is*
   * its activity, and an attempt that writes no milestone is treated as idle
   * rather than assumed healthy (`§14.3` names that as the fail-closed choice).
   *
   * Defaults to {@link DEFAULT_STALL_AFTER_MS} (30 minutes). The value is
   * validated at composition: it has to be a positive whole number of
   * milliseconds, because a zero or negative window would escalate every live
   * attempt on the first tick, and a fraction of a millisecond is not a duration
   * the durable stamps can express.
   */
  readonly stallAfterMs?: number
  /**
   * Liveness of the platform's live sessions, as the `instances` source reads it.
   *
   * The binding table says which identity a session was mounted from; only the
   * platform can say whether that session is still alive. This root does not
   * carry the DSH context, so the row that does resolves the port
   * (`resolveDshAgentLiveness`) and passes it here.
   *
   * Absent means "this deployment cannot answer the liveness question", and the
   * `instances` source is then **not composed** rather than composed over a port
   * that would report every bound session as dead — the false-zero that would
   * let a tick admit work against capacity that is already in use.
   */
  readonly agentLiveness?: AgentLivenessPort
  /** The model-call journal shares activation and safety recovery with the controller. */
  readonly modelRequestCalls?: { recoverCalls(): void | Promise<void> }
  /**
   * The runtime of one attempt (step 6; `evidence/runtime-composition-worker.md`).
   *
   * This is the paid seam: an `AttemptRunPort` starts the session of one attempt
   * and admits its prompt. It is **injected, never built here** — this root does
   * not carry the DSH context — and the row that does builds the live port behind
   * the deployment's own switch, default off (`index.ts`, `attemptRuntime`).
   *
   * Absent means this deployment does not run attempts at all: a decision still
   * becomes a claim and a durable attempt, exactly as step 4 left it, and nothing
   * touches a port. Present without the isolation or the context, it claims
   * nothing: the scheduler is not armed (`missing-seams`) and an admission is
   * dropped before its claim, because the attempt it made could never start.
   */
  readonly attemptRun?: AttemptRunPort
  /**
   * Worktree isolation of one attempt (§19), and the same triple the §9 saga
   * needs to pin the base commit **before** the attempt exists.
   *
   * It is one option rather than three because the three are one decision: a
   * saga that isolated some attempts and not others would be the failure §19
   * exists to prevent (`service.ts`, `resolveIsolation`), and a worker whose
   * attempt holds no `attempt_worktree` row has no base commit to cut from.
   */
  readonly attemptIsolation?: AttemptIsolation
  /**
   * The frozen-context fabric of one attempt (§21.7).
   *
   * Required with {@link MyWorkApplicationOptions.attemptRun}: a snapshot is the
   * only thing that may reach a prompt (§21.1), and a deployment that has no
   * fabric must not have one invented for it, so this root composes no default.
   */
  readonly attemptContext?: AttemptContextPort
  /**
   * The gates the attempt must show before it may be reviewed (`E-13`…`E-18`).
   *
   * Optional, and its absence is **not** a pass: without `gate-result` records the
   * review queue refuses admission, so a deployment that injects no runner reads
   * as "verification was not run" rather than as a green light (`worker.ts:273-285`).
   */
  readonly attemptGates?: AttemptGatePort
  /**
   * The gate sets of every workspace, declared by the deployment (`R-68`, `E-16`).
   *
   * Step 6 left `attemptGates` injectable and nothing built it, so a deployment
   * had no way to make gates run at all. Given policies, this root composes the
   * runner itself — {@link MyWorkApplicationOptions.attemptGates} still wins when
   * both are supplied, because an injected port is a deliberate choice and a
   * policy list is a declaration.
   *
   * A workspace with no policy is refused, never defaulted (`GATE_UNCONFIGURED`):
   * the absence of a gate set is not a green light.
   */
  readonly gatePolicies?: readonly GatePolicy[]
  /**
   * Reader of the worktree's actual head, used by the composed gate port and by
   * the worker's pin (`R-73`).
   *
   * **Still not defaulted, but no longer refused by construction.** Before step 8
   * the pin an attempt's gates carried was its registration's
   * `headSha ?? baseSha`, and nothing wrote a head: `settleAttemptWorktree` had no
   * caller, so the pin was the *base* commit and a live reader reported a moved
   * checkout for every attempt that committed. Step 8 reads the head in the moment
   * of the gates and pins them to it (`worker.ts`), so injecting a reader is now
   * the supported configuration rather than a request for `GATE_HEAD_MOVED`. It
   * stays optional because a deployment that does not isolate attempts has no
   * worktree to read and keeps the durable registration as its pin.
   */
  readonly gateHeadReader?: HeadReader
  /**
   * The carrier an integration escalates through when it cannot finish (`E-29`),
   * and the human approval gate it files before any Git effect (`T05-D2a`).
   *
   * The two are **one pair** and are injected as one: a conflict record and the
   * release gate are the same escalation policy, and a deployment that replaces
   * one half must say what the other half is. When neither is given, this root
   * composes the production pair — {@link createIntegrationAttention} and
   * {@link createIntegrationApproval} over the controller store and the durable
   * T07-C decision records — so the embedded deployment ships with the gate
   * instead of reporting `'attention'` as a missing seam. Given only one half,
   * the integration is **not** composed and the missing half is named
   * (`'attention'` or `'approval'`): pairing an injected carrier with a production
   * gate the deployment did not state would be the invented fabric this option
   * family exists to prevent.
   *
   * Absent **and** {@link MyWorkApplicationOptions.integrationApproval} absent
   * means the production pair; absent alone means an incomplete pair.
   */
  readonly integrationAttention?: IntegrationAttentionWriter
  /**
   * The human approval gate of the integration (`T05-D2a`), for deployments that
   * replace the pair.
   *
   * Required whenever {@link MyWorkApplicationOptions.integrationAttention} is
   * given and vice versa: see the carrier's documentation. Absent with the carrier
   * absent composes the production gate over the T07-C decision store.
   */
  readonly integrationApproval?: IntegrationApprovalPort
  /**
   * The evidence package a review is admitted on (`E-22`).
   *
   * The second seam of the review path, and injected for the same reason as the
   * carrier above: the refs a review needs — the diff, the worker's report, the
   * context snapshot — are produced by whoever ran the attempt and are not
   * reachable from the attempt's durable row (`R-74`), so a root that invented
   * them would be fabricating evidence. Absent means no review can be requested,
   * and {@link MyWorkApplicationSurface.reviewPath} names `'evidence'`.
   */
  readonly reviewEvidence?: ReviewEvidencePort
  /**
   * T05-D1: the autonomous reviewer. With it, a review the scheduler admits is
   * claimed by the reviewer it chose and examined by a model session of its own;
   * without it a review admission stays unrouted, as before.
   */
  readonly reviewRun?: ReviewRunOptions
  /**
   * T08-D: the agent runtime the decision-answer delivery pass drives, resolved
   * per call. The plugin supplies the same live runtime proxy the attempt port
   * runs on; absent means an answered decision whose attempt is still live is
   * deferred (never failed), because a delivery needs a Host to admit it.
   */
  readonly agentRuntime?: () => AgentRuntimePort | undefined
  /**
   * Whether stored verification-name enforcement runs inside
   * `createEvidenceFinishCriteria` (`T09` criteria verification checks).
   *
   * Default `true` (D-31-5): a task whose work type names verification must
   * prove it, or `done` is refused. `false` is the explicit historical opt-out
   * for a deployment that has not yet produced the structured evidence.
   */
  readonly enforceVerification?: boolean
}

/** What the autonomous reviewer needs from the deployment. */
export interface ReviewRunOptions {
  /** The durable book of review runs; the verdict tool records into the same one. */
  readonly book: ReviewRunBook
  /** A run port for one review, whose session book binds the session to it. */
  readonly runs: (sessions: AttemptRunSessionBook) => AttemptRunPort
  /** Bind a reviewer session to its run in the request book (§30). */
  readonly requests: { registerReview(sessionId: SessionId, runId: string): void }
}

/** The application's resume-integration surface (`T08-E`). */
export interface IntegrationResumeOperations {
  /** True while this controller leads and the recovery pass is composed. */
  composed(): boolean
  /** Continue (or begin) the recovery of one settled integration. */
  resumeIntegration(command: IntegrationResumeCommand): Promise<Result<IntegrationResumeOutcome>>
  /** The retained call records, oldest first. */
  entries(): readonly IntegrationResumeRecord[]
  /** Bounded counters over every call this composition made. */
  stats(): IntegrationResumeStats | undefined
}

/**
 * The worktree isolation of one attempt, as the deployment configures it.
 *
 * `git` is typed structurally from the saga's own dependency, so a test can
 * hand in a fake without the adapter. The production seam is composed from the
 * worktree adapter by `createProductionIsolation` (`attempt-isolation.ts`).
 */
export interface AttemptIsolation {
  /** The port that creates and removes the attempt's checkout. */
  readonly worktrees: WorktreePort
  /** Shared checkout every worktree is cut from. */
  readonly repository: string
  /** Git reader of that checkout, used to pin the base commit. */
  readonly git: NonNullable<ClaimSagaDeps['git']>
}

/**
 * What the attempt launch has done so far (step 6, §38 observability).
 *
 * `composed` and `missing` state whether this deployment can run an attempt at
 * all: a launch needs the runtime, the isolation, and the context fabric, and a
 * root that has only some of them performs no launch. Naming the missing seams
 * is the difference between "nothing to do" and "nothing can be done".
 */
export interface MyWorkAttemptsSurface {
  /** True when every seam a launch needs is composed. */
  readonly composed: boolean
  /** The seams this deployment did not provide, in the order the launch reads them. */
  readonly missing: readonly string[]
  /** The retained launch records, oldest first. */
  entries(): readonly AttemptLaunchRecord[]
  /** A frozen snapshot of the launch counters. */
  stats(): AttemptLaunchStats
}

/**
 * What the integrator was composed from, and what it has done.
 *
 * The same shape as {@link MyWorkAttemptsSurface} and for the same reason: the
 * integrator is the only path to `done`, so a deployment must be able to read
 * whether it exists at all — and, when it does not, which seam it is missing.
 */
export interface MyWorkIntegrationSurface {
  /** True when every seam the integration needs is composed. */
  readonly composed: boolean
  /** The seams this deployment did not provide, in the order the integrator reads them. */
  readonly missing: readonly string[]
  /**
   * The human approval gate the integrator reads before any Git effect (`T05-D2a`).
   *
   * `composed` is a fact of the **pair**: the production gate is part of every
   * deployment that injects neither half, and an injected pair is reported only
   * when both halves were given. It is `false` when the pair is incomplete even if
   * the rest of the integration is composed — a deployment whose gate is not the
   * one it declared must not read as approved.
   */
  readonly approval: {
    /** Whether a complete approval pair was composed (production or injected). */
    readonly composed: boolean
  }
  /** The retained integration records, oldest first. */
  entries(): readonly IntegrationRecord[]
  /** A frozen snapshot of the integration counters. */
  stats(): IntegrationStats
  /**
   * Integrate one task through the composed integrator (`R-77`).
   *
   * The verb step 7 left out. Before it, a deployment had to build the same
   * factories over the same durable state to obtain a verdict at all; now the
   * application the deployment already holds answers. The result is the
   * integrator's own — the same `Result` the delegate returns — so a caller
   * branches on one shape whether or not the subsystem exists. A deployment
   * without one is refused with `ADAPTER_UNAVAILABLE` and the missing seam
   * named, never with a silent no-op.
   * @param command - the attempt, the revision observed, and the operation identity.
   * @returns the integrator's outcome, or the typed refusal this root stands for.
   */
  integrate(command: IntegrationCommand): Promise<Result<IntegrationOutcome>>
  /**
   * Close one integrated task through the composed integrator (`R-77`).
   *
   * The only path to `done` is this one, so a deployment reads a typed refusal
   * here rather than a state that never moved.
   * @param command - the revision observed and the operation identity.
   * @returns the integrator's outcome, or the typed refusal this root stands for.
   */
  finalize(command: IntegrationFinalizeCommand): Promise<Result<IntegrationOutcome>>
}

/**
 * What the review path was composed from, and what it has done (`E-19`…`E-24`).
 *
 * Same shape and same reason as the two surfaces above: without an evidence
 * package no review can be admitted, and the step's acceptance turns on the
 * deployment being able to see whether the path exists at all.
 */
export interface MyWorkReviewPathSurface {
  /** True when the deployment named the evidence seam the path reads. */
  readonly composed: boolean
  /** The seams this deployment did not provide, in the order the path reads them. */
  readonly missing: readonly string[]
  /** The retained review-path records, oldest first. */
  entries(): readonly ReviewLaunchRecord[]
  /** A frozen snapshot of the review path's counters. */
  stats(): ReviewLaunchStats
  /**
   * Decide one queued review through the composed path (`R-77`).
   *
   * Step 7 wired `afterSettle` into the admission continuation and left the
   * ruling to the deployment, which had no way to reach it through the
   * application. This verb is that entry point: the same request the path
   * itself declares, the same record back, and a typed refusal with the missing
   * seam named when this deployment composed no path.
   * @param request - the review, the revision observed, the verdict, and its inputs.
   * @returns the path's record, or the typed refusal this root stands for.
   */
  rule(request: ReviewRuleRequest): Promise<Result<ReviewLaunchRecord>>
}

/**
 * The reconciliation pass that starts approved reviews and resumes open integration
 * operations (`T05-D2a`).
 *
 * The same shape as {@link MyWorkApplication.reviewRunner} and for the same reason:
 * the continuation is what makes an approved review reachable by the integrator,
 * so a deployment must be able to read whether it exists and what its passes did.
 * It carries no verb: the pass is run by this root's own ticks
 * (safety tick, activation, `resumeAdmission`), never by a caller — a second
 * scheduler outside the §16.2 tick would be a second owner of the same state.
 */
export interface MyWorkIntegrationContinuationSurface {
  /** Whether the continuation is composed in this leadership. */
  composed(): boolean
  /** The retained pass outcomes, oldest first. */
  entries(): readonly IntegrationContinuationRecord[]
  /** A frozen snapshot of the counters, or `undefined` when nothing is composed. */
  stats(): IntegrationContinuationStats | undefined
}

/**
 * What the §50 stall detector has done so far (§38 observability).
 *
 * Every number is a lifetime total of this application object and every one of
 * them is a *count of outcomes*, never a judgement: the detector itself decides
 * nothing, the escalator writes nothing but a `needs-attention` transition, and a
 * run of the detector that found nothing is still a run. A counter that did not
 * move is therefore readable as evidence — but only together with `runs`.
 *
 * `unavailable` and `failures` are deliberately apart. A deployment without a
 * mounted `taskgraph` answers `unavailable` on every finding, and that is a fact
 * about the deployment rather than a fault in it; `failures` counts only a throw
 * this composition did not expect — a store that cannot be read, a saga that is
 * not composed — and `lastError` carries its message for the operator.
 */
export interface StallDetectionSnapshot {
  /** Detection passes that ran, one per safety tick that reached this root. */
  readonly runs: number
  /** Findings the pure detector raised across those passes. */
  readonly findings: number
  /** Findings that became a durable `needs-attention` transition. */
  readonly escalated: number
  /** Findings whose task was already in `needs-attention`: the dedup, observed. */
  readonly already: number
  /** Findings the task graph refused with a code of its own. */
  readonly refused: number
  /** Findings the escalation could not place at all: no `taskgraph` adapter is mounted. */
  readonly unavailable: number
  /** Passes that threw unexpectedly; a typed refusal is `refused`, a missing graph is `unavailable`. */
  readonly failures: number
  /** Message of the last unexpected throw; absent while none happened. */
  readonly lastError?: string
}

/**
 *
 * Every getter that reads the database is `undefined` until {@link MyWorkApplication.start}
 * has run — and stays `undefined` on a passive controller, which never opens
 * `controller.sqlite` at all. That is what lets a caller tell "not composed yet"
 * from "composed and passive" from "composed and leading".
 */
export interface MyWorkApplication {
  /** Layout the databases are resolved from; available before `start()`. */
  readonly layout: MyWorkLayout
  /** Mode and external state directory of this deployment; available before `start()`. */
  readonly deployment: MyWorkDeployment
  /** The client layer: a closed tab detaches, it never stops the controller. */
  readonly clients: MyWorkClientSessions
  /** `controller.sqlite`, open once this controller is the leader. */
  readonly store: MyWorkStore | undefined
  /** `registry.sqlite`, open once `start()` resolved. */
  readonly registry: MyWorkStore | undefined
  /** Version allocator of the controller database (F-63). */
  readonly migrations: MigrationAllocator | undefined
  /** Controller lease and lifecycle; defined as soon as `start()` began. */
  readonly lease: ControllerLifecycle<MyWorkStore> | undefined
  /** Evidence stores of `controller.sqlite`. */
  readonly evidence: { readonly artifacts: ArtifactStore; readonly audit: AuditLog } | undefined
  /** The plan mutator. */
  readonly planner: Planner | undefined
  /** The §9 claim saga. */
  readonly saga: ClaimSaga | undefined
  /** Durable review queue over controller.sqlite. */
  readonly reviewQueue: ReviewQueue | undefined
  /**
   * The §16 scheduler runtime; constructed here, armed by its owner (§16.1).
   *
   * `undefined` until this controller is active, exactly like the stores: a
   * passive controller has nothing to decide.
   */
  readonly scheduler: Scheduler | undefined
  /**
   * The §16.1 arming of {@link MyWorkApplication.scheduler}: the startup
   * reconcile, the catalog observation that must precede it, and the typed
   * reason it did not happen.
   *
   * It exists only while this controller is active, and it outlives neither
   * `stop()` nor a failed `start()`: both disarm through it.
   */
  readonly schedulerArming: SchedulerArming | undefined
  /**
   * Durable session↔identity bindings over `controller.sqlite`.
   *
   * `undefined` until this controller leads and opened the database, exactly
   * like the stores above: a closed database must not read as a team with no
   * instances. The row that starts a run binds through this store; the safety
   * reconcile closes through it (§16.2).
   */
  readonly instanceBindings: InstanceBindingStore | undefined
  /**
   * The `instances` projection source this root composes, or `undefined` when
   * this deployment cannot answer the liveness question (`agentLiveness` was
   * not passed).
   *
   * It is the source that carries {@link InstanceSchedulerSource.diagnostics} —
   * the count of live sessions MyWork did not start. A caller that passes its
   * own source through `schedulerStateSources.instances` replaces it in the
   * projection, and reads its diagnostics from its own object.
   *
   * A composed source still refuses `read()` while this controller does not
   * lead, because the binding store it reads does not exist yet.
   */
  readonly instances: InstanceSchedulerSource | undefined
  /**
   * The declaration writer (T05-A, R-55): the one way the workspaces and the
   * roster the scheduler reads are written. `undefined` while this controller
   * does not lead, because the store it writes does not exist yet.
   */
  readonly declarations: TeamDeclarationWriter | undefined
  /** Durable owner decisions (T07-C), resolved against the current leadership per call. */
  readonly humanDecisions: HumanDecisionCommands
  /** Operator resolve-attention commands (T08-A1); `available()` is what the snapshot's `commands` publishes. */
  readonly attention: AttentionCommands
  /**
   * The board's batched authoritative facts (T10): the current attempt and its
   * count, the latest review, the latest decision, the open integration, the
   * evidence refs the review package names and the live session links — read in
   * one bounded pass over the stores that own them.
   */
  readonly boardFacts: (tasks: readonly Task[]) => ReadonlyMap<TaskId, BoardTaskFacts>
  /** `task.stop-and-cancel`, the operator command over this task's work and admission (`T08-B`). */
  readonly operator: OperatorCommands
  /** The evidence-bound recovery of an integration from `needs-attention` (`T08-E`). */
  readonly integrationResume: IntegrationResumeOperations
  /** The delivery state of an answered decision, read through the same rows the pass drives (`T08-D`). */
  readonly decisionDeliveries: DecisionDeliveryReads
  /**
   * T08-C: the waiting-human lifecycle the safety tick drives — lease renewal,
   * expiry settlement, and the delivery pass's own continuation action.
   */
  readonly humanWait: {
    reconcile(meta: OperationMeta, expired?: readonly HumanDecision[]): Promise<HumanWaitPass>
    deliver(meta: OperationMeta): Promise<DecisionDeliveryPass>
  }
  /**
   * The configuration layer writer (T05-A): the one way the documents the §6.3
   * resolver overlays are written. `undefined` while this controller does not
   * lead, for the same reason as {@link MyWorkApplication.declarations}.
   */
  readonly configLayers: ConfigLayerWriter | undefined
  /**
   * The effective configuration of a workspace, resolved from the declared layers
   * on every call. Built once; a read while the database is closed is refused as
   * `ADAPTER_UNAVAILABLE`, never answered with an empty configuration.
   */
  readonly workspaceConfig: WorkspaceConfigSource
  /**
   * The route and configuration of one attempt, resolved per request (T05-A C2):
   * the workspace's declared layers, and the model policy of the blueprint the
   * attempt froze walked against the live catalog. A row that composes the context
   * port resolves through it; this root composes no port itself.
   */
  readonly attemptContextResolver: AttemptContextResolver
  /** Last-observed model catalog; refresh performs I/O, read is snapshot-only. */
  readonly catalog: CatalogObservation
  /**
   * The §53 charge bridge over the injected token meter (F-51, D05).
   *
   * `undefined` when the composition supplied no `tokenMeter` port: every token number
   * MyWork charges has to come from a real measurement, so an absent meter is
   * reported rather than papered over with a number this root would have to
   * invent. Every reading it returns comes from `measure()` on that call.
   */
  readonly budgetMeter: BudgetMeter | undefined
  /** The lease heartbeat of an active controller; absent while passive. */
  readonly heartbeat: ControllerHeartbeat | undefined
  /** Whether mutations may be admitted right now. */
  readonly admitting: boolean
  /** The open admission hold that keeps the gate closed, when there is one. */
  readonly admissionHold: AdmissionHold | undefined
  /** Activation steps completed, in order: `lease → stores → reconcile → admission`. */
  readonly startupTrace: readonly ControllerStartupEntry[]
  /** Shutdown steps completed, in order: `admission → settle → release`. */
  readonly shutdownTrace: readonly MyWorkShutdownEntry[]
  /** Subsystems brought up, in the dependency order the shutdown reverses. */
  readonly services: readonly MyWorkSubsystem[]
  /**
   * The last admissions a tick decided, in order; bounded observability.
   *
   * The surface keeps its array shape because that is what callers already read,
   * but it is no longer unbounded: it is the retained tail of
   * {@link MyWorkApplication.admissionJournal}. It records the **decision**; what
   * the decision became — a routed §9 claim, a deferral, or a typed refusal — is
   * what {@link MyWorkApplication.admissionRouting} records. And a decision is a
   * proposal, not an obligation: the next tick re-derives it from state, so a
   * dropped one is recomputed rather than lost.
   */
  readonly admissions: readonly unknown[]
  /** The bounded journal behind {@link MyWorkApplication.admissions}. */
  readonly admissionJournal: AdmissionJournal
  /**
   * Where each decision went: the §9 claim saga, the ADR020 gate, or a typed
   * refusal (step 4).
   *
   * Routing happens at the sink rather than at `start()` because the gate can
   * close *while* the controller runs — a lost lease or a failed heartbeat closes
   * admission (`lease/src/lifecycle.ts`), and nothing else stops a decision from
   * becoming work.
   */
  readonly admissionRouting: AdmissionRouting
  /**
   * The step-6 launch of one attempt: whether this deployment can run one, and
   * what the launches it performed became.
   *
   * `composed` is false when the deployment did not provide every seam a launch
   * needs, and `missing` names them — a controller that stopped at the claim says
   * so here instead of reporting an empty history that reads like "nothing to do".
   */
  readonly attempts: MyWorkAttemptsSurface
  /**
   * Step 7: the integrator, and the seams it was composed from.
   *
   * The only path to `done` (`core/src/task.ts:59`), so a deployment reads here
   * whether it has one: `composed` is false and `missing` names the seam when it
   * does not.
   */
  readonly integration: MyWorkIntegrationSurface
  /**
   * The evidence/receipt publish application command (full T09, plan 28 §C3/§D3).
   *
   * Publishes one operator-attested deliverable — a design document, a manual
   * receipt, a command receipt, or a cited source — as an immutable, versioned
   * `artifact_publish` row. **T09 adds no transport surface**: this is the
   * application command an operator route (T17) or a test calls, not an HTTP route.
   * The server establishes the owner actor, so the command carries none; replay is
   * by `operationId` (the same operation answers the same publication, a different
   * request under it is a typed conflict, and the same bytes for the same
   * task/kind answer the first record). The body is the contract's carrier: the
   * UTF-8 JSON of the kind's typed payload, and exactly the bytes stored.
   * @param command - operation, task/attempt, kind, media type and the payload body.
   * @param meta - operation identity carried by the answer.
   * @returns the stored artifact and its publication, or the typed refusal.
   */
  readonly publishEvidence: (
    command: PublishEvidenceCommand,
    meta: OperationMeta,
  ) => Promise<Result<PublishedEvidence>>
  /**
   * Re-open a fresh `work-acceptance` question once the newest prior acceptance
   * decision has expired (`T09` expiry re-request).
   */
  readonly rerequestWorkAcceptance: (
    command: {
      readonly taskId: TaskId
      readonly attemptId: AttemptId
      readonly workType: WorkType
    },
    meta: OperationMeta,
  ) => Promise<Result<WorkAcceptanceState>>
  /**
   * Step 7: the production review path — a settled attempt becomes a queued
   * review, and a ruling becomes an approval or a rejection.
   */
  readonly reviewPath: MyWorkReviewPathSurface
  /**
   * The §50 stall detector of this deployment: what it has run, found, and
   * escalated.
   *
   * It is a snapshot rather than a live object because the detector has no
   * handle to hold: the §16.2 safety tick of the scheduler owns the period, and
   * this surface only reports what those ticks did. It exists from composition
   * time — before `start()`, and on a passive controller — because a zeroed
   * snapshot ("nothing ran") is itself the answer to "is stuck work being
   * noticed here?".
   */
  readonly stallDetection: StallDetectionSnapshot
  /**
   * Step 9 (`R-81в`): the path a retry after a rejection takes, and what it has done.
   *
   * Without it the redirect is invisible: "the successor was continued" and "the tick
   * did nothing" would read the same from outside, which is the silence criterion 7 of
   * this step's design forbids.
   */
  readonly rejectContinuation: {
    /** Whether the review path exists — a rejection is what registers what this continues. */
    composed(): boolean
    /** The retained records, oldest first. */
    entries(): readonly RejectContinuationRecord[]
    /** A frozen snapshot of the counters, or `undefined` when nothing is composed. */
    stats(): RejectContinuationStats | undefined
  }
  /**
   * Step 9 (`R-80`): the bindings whose head the last §49 pass finished, and the ones
   * it could only count because no witness said a head had been read.
   */
  readonly headRepair: { readonly headsHealed: number; readonly headsUnwitnessed: number }
  /** T05-D1: the autonomous reviewer and what it has done. */
  readonly reviewRunner: {
    /** Whether the reviewer is composed in this leadership. */
    composed(): boolean
    /** The retained records, oldest first. */
    entries(): readonly ReviewRunRecord[]
    /** A frozen snapshot of the counters, or `undefined` when nothing is composed. */
    stats(): ReviewRunStats | undefined
  }
  /**
   * T05-D2a: the continuation that starts the integration of approved reviews and
   * resumes the open operations a crash or a human gate left behind.
   */
  readonly integrationContinuation: MyWorkIntegrationContinuationSurface
  /** Bring everything up; idempotent. */
  start(): Promise<void>
  /** Take everything down; idempotent and safe to call twice. */
  stop(): Promise<void>
  /** Register in-flight work the shutdown must wait for. */
  trackWork(work: Promise<unknown>): void
  /** Open admission after the durable hold was released. */
  resumeAdmission(): Promise<ControllerLifecycleInfo>
}

/**
 * The refusal a surface verb returns when this deployment composed no subsystem
 * to delegate to (`R-77`).
 *
 * The code is the one the substrate itself uses for a seam it does not have
 * (`integration.ts` pre-flights every call the same way), so a caller branches
 * on one vocabulary whether it reached the surface or the factory behind it. The
 * missing seam rides in `details`, which is what makes the refusal actionable
 * rather than merely negative.
 * @param surface - the surface whose verb was called.
 * @param seam - the single seam name, or `undefined` when several are missing.
 * @param missing - every seam this deployment did not provide.
 * @param meta - operation identity of the refused call.
 * @returns the typed refusal.
 */
function surfaceNotComposed<T>(
  surface: string,
  seam: string | undefined,
  missing: readonly string[],
  meta: OperationMeta,
): Result<T> {
  const named = missing.length === 0 ? 'this deployment composed no such subsystem' : `missing: ${missing.join(', ')}`
  return fail(
    new MyWorkError('ADAPTER_UNAVAILABLE', `dsh-mywork: the ${surface} surface is not composed — ${named}`, {
      details: {
        surface,
        ...(seam === undefined ? {} : { seam }),
        missing: [...missing],
        reason: 'surface-not-composed',
      },
    }),
    meta,
  )
}

/**
 * Create the application of one controller row.
 * @param options - clock, layout, adapter registry, mode, and identity.
 * @returns the application; nothing is opened until {@link MyWorkApplication.start}.
 * @throws {ControllerRuntimeError} `invalid-input` when the deployment mode is unknown.
 */
export function createMyWorkApplication(options: MyWorkApplicationOptions = {}): MyWorkApplication {
  const clock = options.clock ?? systemClock
  const layout = options.layout ?? resolveMyWorkLayout(options.dshHome === undefined ? {} : { dshHome: options.dshHome })
  const deployment = resolveMyWorkDeployment({
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    layout,
  })
  // One client layer per deployment, created at composition time: a client is
  // attached to the deployment, not to the lease instance that happens to lead
  // it, so closing a tab cannot end a controller's life (E-44).
  const clients = createClientSessions()
  const adapters = options.adapters
  const scopeId = options.scopeId ?? 'local'
  const instanceId = options.instanceId ?? `${hostname()}:${String(options.processId ?? process.pid)}`
  const processId = options.processId ?? process.pid
  const leaseMs = options.leaseMs ?? 15_000
  const diagnostics = options.diagnostics ?? false
  // §4.2: the one threshold of the detector, validated where every other option
  // is read. A window that is not a positive whole number of milliseconds is a
  // programming error, not a runtime condition: it would either escalate every
  // live attempt at once or mean nothing against the durable millisecond stamps.
  const stallAfterMs = options.stallAfterMs ?? DEFAULT_STALL_AFTER_MS
  if (!Number.isSafeInteger(stallAfterMs) || stallAfterMs <= 0) {
    throw new ControllerRuntimeError(
      'invalid-input',
      `dsh-mywork: stallAfterMs must be a positive whole number of milliseconds, received ${String(options.stallAfterMs)}`,
      { details: { stallAfterMs: options.stallAfterMs } },
    )
  }
  // Built once, at composition time: the bridge is stateless, so binding it here
  // costs nothing and lets a caller tell "no meter was mounted" from "a meter is
  // mounted and the reading is zero".
  const budgetMeter = options.tokenMeter === undefined ? undefined : createBudgetMeter(options.tokenMeter)
  const catalog = createCatalogObservation(adapters)

  // Step 6: the seams one attempt launch needs, and which of them this deployment
  // provided. The launch is composed only when all three are present, because a
  // partial pipeline has no honest behaviour: an attempt needs somewhere to run
  // (the runtime), a checkout to run in — §19 isolation, which is also where its
  // base commit is pinned before the attempt exists — and a frozen context to run
  // under (§21.7, the only thing that may reach a prompt). Composing two of the
  // three would mean inventing the third or failing every attempt at the same
  // step; naming the missing ones is what this root does instead.
  const missingAttemptSeams: readonly string[] = Object.freeze([
    ...(options.attemptRun === undefined ? ['run'] : []),
    ...(options.attemptIsolation === undefined ? ['isolation'] : []),
    ...(options.attemptContext === undefined ? ['context'] : []),
  ])
  const attemptsComposed = missingAttemptSeams.length === 0
  // A deployment without the runtime runs no attempts, and a decision becomes a
  // claim and a durable attempt as step 4 left it. With the runtime but not the
  // rest, the same claim would hold an attempt that nothing ever starts: those
  // seams are what keeps the scheduler unarmed and the admission unclaimed.
  const strandingSeams: readonly string[] = options.attemptRun === undefined ? Object.freeze([]) : missingAttemptSeams
  /** The counters of a deployment that composed no launch at all. */
  const EMPTY_ATTEMPT_LAUNCH_STATS: AttemptLaunchStats = Object.freeze({
    launched: 0,
    reused: 0,
    deferred: 0,
    refused: 0,
    failed: 0,
    retained: 0,
    evicted: 0,
    byCode: Object.freeze({}),
  })
  // T05-D2a: the integration's human gate is a **pair** — the carrier an
  // escalation is written through, and the approval the integrator files before
  // any Git effect — and a deployment states it as one. Injecting half of it does
  // not entitle this root to invent the other half from its own store: that would
  // pair a declared fabric with an undeclared one, which is the fabricated-fabric
  // failure the review path's `evidence` seam already refuses. When neither half
  // is injected, the production pair is composed below.
  const integrationGateInjected =
    options.integrationAttention !== undefined || options.integrationApproval !== undefined
  const integrationGateMissing: readonly string[] = Object.freeze(
    integrationGateInjected && (options.integrationAttention === undefined || options.integrationApproval === undefined)
      ? [options.integrationAttention === undefined ? 'attention' : 'approval']
      : [],
  )
  // Step 7: an integrator without its gate must not run — a conflict it cannot
  // report is exactly the silent loss `E-29` exists to prevent. The isolation is
  // the second seam for the same reason: the landing needs a checkout and the
  // registrations the attempt was cut through. The gates are the third, and they
  // are read at the moment of landing rather than at composition: an integrator
  // whose gate port is absent answers `deferred` with `integrationSeam: 'gates'`
  // on every call, so a surface that called itself composed would be promising a
  // landing it cannot verify.
  const integrationMissingSeams: readonly string[] = Object.freeze([
    ...integrationGateMissing,
    ...(options.attemptIsolation === undefined ? ['isolation'] : []),
    ...(options.attemptGates !== undefined || options.gatePolicies !== undefined ? [] : ['gates']),
  ])
  /** The counters of a deployment that composed no integrator at all. */
  const EMPTY_INTEGRATION_STATS: IntegrationStats = Object.freeze({
    integrated: 0,
    finalized: 0,
    waiting: 0,
    refused: 0,
    deferred: 0,
    failed: 0,
    retained: 0,
    evicted: 0,
    byCode: Object.freeze({}),
  })
  // Step 7: without an evidence package the queue refuses admission, so a path
  // composed without one would walk the task to `awaiting-review` and leave it
  // there — a state whose only exits are `reviewing` and the failure states. The
  // isolation is the second seam: `approveReview` re-reads the reviewed head
  // through the queue's git port, and a queue composed without one cannot tell a
  // current approval from a stale one, so `rule` would answer `failed` while the
  // surface reported a composed path.
  const reviewPathMissingSeams: readonly string[] = Object.freeze([
    ...(options.reviewEvidence === undefined ? ['evidence'] : []),
    ...(options.attemptIsolation === undefined ? ['isolation'] : []),
  ])
  /** The counters of a deployment that composed no review path at all. */
  const EMPTY_REVIEW_LAUNCH_STATS: ReviewLaunchStats = Object.freeze({
    requested: 0,
    ruled: 0,
    deferred: 0,
    refused: 0,
    failed: 0,
    records: 0,
    evicted: 0,
    byCode: Object.freeze({}),
  })

  let started = false
  /**
   * The chain every lifecycle transition is serialized through (R-59).
   *
   * `start()` and `stop()` each append their turn and wait for the one before it,
   * so a start that arrives while a failed start is unwinding waits instead of
   * composing over the state being taken apart. It resolves rather than rejects:
   * a failed step is reported to its own caller, and the next transition still
   * has to happen.
   */
  let lifecycleChain: Promise<void> = Promise.resolve()
  let controller: MyWorkStore | undefined
  let registry: MyWorkStore | undefined
  let allocator: MigrationAllocator | undefined
  let runtime: ControllerRuntime | undefined
  let artifacts: ArtifactStore | undefined
  let audit: AuditLog | undefined
  let planner: Planner | undefined
  let saga: ClaimSaga | undefined
  let reviewQueue: ReviewQueue | undefined
  /** Step 7: the production review path, composed where the deployment named its seam. */
  let reviewLaunch: ReviewLaunch | undefined
  /**
   * Step 9 (`R-81в`): the path a retry after a rejection takes.
   *
   * Composed only where the review path is, because a rejection is what creates the
   * registered successor it runs. Declared here rather than beside its construction so
   * the admit sink below reads the current one, exactly as `reviewLaunch` does.
   */
  let rejectContinuation: RejectContinuation | undefined
  /** T05-D1: the autonomous reviewer; composed beside the review path it rules through. */
  let reviewRunner: ReviewRunner | undefined
  /** The runner of the last composition, whose records outlive its teardown. */
  let retiredReviewRunner: ReviewRunner | undefined
  /**
   * Step 9 (`R-80`): what the last §49 pass did about half-finished bindings.
   *
   * Kept here rather than inside `lease.reconcileReport`, whose shape belongs to the
   * lease lifecycle and is pinned; a zeroed snapshot **after an activation** means the
   * pass ran and found nothing to finish, which is a different answer from "no pass has
   * run" — on a passive controller, or before `start()`, it means the latter.
   */
  let headRepair: { readonly headsHealed: number; readonly headsUnwitnessed: number } = Object.freeze({
    headsHealed: 0,
    headsUnwitnessed: 0,
  })
  /** Step 7: the integrator, composed where the deployment's gate pair and isolation exist. */
  let integration: IntegrationComposition | undefined
  /** T05-D2a: the pass that starts approved work and resumes waiting operations. */
  let integrationContinuation: IntegrationContinuation | undefined
  /** The continuation of the last composition, whose counters outlive its teardown. */
  let retiredIntegrationContinuation: IntegrationContinuation | undefined
  /** T08-E: the evidence-bound recovery of an integration settled in `needs-attention`. */
  let integrationResume: IntegrationResumeSurface | undefined
  /** T08-B: the operator stop-and-cancel surface. */
  let operator: OperatorCommands | undefined
  /** T08-D: the pass that delivers an answered decision to its live session. */
  let deliveryPass: DecisionDeliverySurface | undefined
  /** T08-B: durable stop intents, read by the claim saga's admission gate. */
  let stopIntents: TaskStopIntentStore | undefined
  /** T08-C: durable human waits of attempts that yielded. */
  let waitStore: AttemptWaitStore | undefined
  let teamState: TeamStateStore | undefined
  /**
   * The head a head-bound decision is asked about, read from the attempt's own
   * checkout or, for a deployment-rooted decision, the declared workspace root.
   *
   * Shared by the owner decision commands and by the delivery pass, so the
   * "answer speaks about the head it saw" rule has exactly one implementation.
   */
  const readDecisionHead = async (decision: HumanDecision): Promise<string | undefined> => {
    const store = controller
    if (store === undefined || options.gateHeadReader === undefined) return undefined
    const attemptId = decision.bindings.attemptId
    let path: string | undefined
    if (attemptId !== undefined) {
      path = store.transaction(tx => {
        const attempt = readAttempt(tx, attemptId)
        if (attempt === undefined) return undefined
        if (attempt.taskId !== decision.bindings.taskId || attempt.workspaceId !== decision.workspaceId) return undefined
        return readAttemptWorktree(tx, attemptId)?.path
      })
    } else {
      path = teamState?.workspaces().find(workspace => workspace.workspaceId === decision.workspaceId)?.root
    }
    return path === undefined ? undefined : options.gateHeadReader(path)
  }
  const humanDecisions = createHumanDecisionCommands({
    store: () => controller,
    currentEpoch: () => runtime?.lifecycle.holdsLease() === true ? runtime.info().epoch : undefined,
    clock,
    readHead: readDecisionHead,
  })
  /**
   * The decision store the board's attention reader reads the latest decision
   * through (T08-A2), rebuilt per call over the currently open store.
   */
  const attentionDecisionStore = () =>
    controller === undefined
      ? undefined
      : createHumanDecisionStore({
          store: controller,
          clock,
          currentEpoch: () => runtime?.lifecycle.holdsLease() === true ? runtime.info().epoch : undefined,
        })
  /** The board's attention facts (T08-A2). */
  const attentionReader = createAttentionReader({
    queue: () => reviewQueue,
    integration: () => integration,
    decisions: attentionDecisionStore,
  })
  /** `task.resolve-attention`, the operator command over a `needs-attention` card (T08-A1). */
  const attention = createAttentionCommands({
    store: () => controller,
    graph: () => graph,
    currentEpoch: () => runtime?.lifecycle.holdsLease() === true ? runtime.info().epoch : undefined,
    clock,
    decisions: humanDecisions,
    queue: () => reviewQueue,
    attention: task => attentionReader.read(task),
  })
  /**
   * The human-wait surface of T08-C is composed where the wait store and the
   * launch exist; until then `reconcile` is a no-op, so a deployment that
   * composes no wait never fails a tick over it.
   */
  let humanWait: HumanWaitSurface | undefined
  let instanceBindings: InstanceBindingStore | undefined
  /**
   * The board's batched authoritative facts (T10): one seam over the stores that
   * own each family, resolved per call so a store that opens after this root is
   * built is the one the next read sees. A store that closes reads as
   * `unavailable` provenance, never as a card without facts.
   */
  const boardFactsReader = createBoardFactsReader({
    queue: () => reviewQueue,
    integration: () => integration,
    decisions: attentionDecisionStore,
    bindings: () => instanceBindings,
    liveness: () => options.agentLiveness,
    epoch: () => runtime?.lifecycle.holdsLease() === true ? runtime.info().epoch : undefined,
    publications: () => controller === undefined ? undefined : {
      publicationsForTasks: taskIds => readPublishedEvidenceForTasks(controller, taskIds),
    },
  })
  let declarations: TeamDeclarationWriter | undefined
  let configLayers: ConfigLayerWriter | undefined
  let scheduler: Scheduler | undefined
  let arming: SchedulerArming | undefined
  let planStore: PlanStore | undefined
  /**
   * The attempt pipeline of this root (step 6).
   *
   * Built where the stores open and dropped where they close, like every other
   * composition of this root: a worker is meaningless without the store its saga
   * settles through, and a launch that survived a shutdown would start attempts
   * against a closed database. The launch *surface* is not dropped: the records
   * it kept are evidence of what this deployment did.
   */
  let worker: Worker | undefined
  let handles: readonly AdapterRegistrationHandle<unknown>[] = []
  let startupTrace: readonly ControllerStartupEntry[] = []
  let shutdownTrace: readonly MyWorkShutdownEntry[] = []
  let openHold: AdmissionHold | undefined
  /**
   * Whether the lifecycle took the opened stores over.
   *
   * It is what decides who closes them: the lifecycle does, from its own
   * disposal, once `openStores` returned; before that a failed start still owns
   * the handles it opened and has to close them itself.
   */
  let storesHandedOver = false
  let teardown: Promise<void> | undefined
  const up = new Map<MyWorkSubsystemName, MyWorkSubsystem>()
  /**
   * The bounded journal of the decisions a tick made (§16.2).
   *
   * The scheduler hands every admission to {@link SchedulerAdmitPort}. A decision
   * is a proposal, not an obligation: the next tick re-derives it from state, so
   * this root records a bounded tail of them rather than a queue — and what each
   * decision became is recorded by {@link admissionRouting} below.
   */
  const admissionJournal = createAdmissionJournal({ clock })

  /**
   * The task graph, resolved through the registry on every call.
   *
   * The port is a forwarding proxy rather than a captured instance because the
   * backend row may mount after this root does (and may be replaced): capturing
   * one would freeze whichever adapter happened to be registered first.
   */
  const graph: TaskGraphPort = new Proxy({} as TaskGraphPort, {
    get(_target, property) {
      return async (...args: unknown[]): Promise<unknown> => {
        if (adapters === undefined) {
          throw adapterUnavailable(
            'dsh-mywork: no adapter registry is mounted, so no task graph can be resolved',
          )
        }
        const adapter = adapters.require<TaskGraphPort>('taskgraph')
        const member = (adapter as unknown as Record<string, unknown>)[String(property)]
        if (typeof member !== 'function') {
          throw adapterUnavailable(
            `dsh-mywork: the registered task graph does not implement "${String(property)}"`,
          )
        }
        return await (member as (...inner: unknown[]) => unknown).apply(adapter, args)
      }
    },
  })

  /**
   * The graph the claim saga writes attempt bindings through (`R-76`).
   *
   * `bindAttempt` is optional on `TaskGraphPort`, and the forwarding proxy above
   * cannot be asked whether a backend serves a member: it answers a function for
   * **every** property and only refuses when the call is made (`:988-1006`). A
   * `typeof port.bindAttempt === 'function'` probe is therefore vacuously true in
   * exactly the composition a deployment runs, and the "this backend cannot
   * record a binding" case would surface as a generic adapter failure. This
   * wrapper supplies the member unconditionally and turns the missing operation
   * into a typed refusal whose reason is readable — the saga never probes, it
   * simply calls and records what came back (`R-76`, ADR-035).
   *
   * The check stays **lazy**: the backend row may mount after this root does, so
   * presence is decided when the call is made, not when the proxy is built.
   */
  const bindingGraph: TaskGraphPort = new Proxy(graph, {
    get(target, property, receiver) {
      if (property !== 'bindAttempt') return Reflect.get(target, property, receiver)
      return async (command: unknown): Promise<unknown> => {
        if (adapters === undefined) {
          throw adapterUnavailable(
            'dsh-mywork: no adapter registry is mounted, so no task graph can be resolved',
          )
        }
        const adapter = adapters.require<TaskGraphPort>('taskgraph')
        const member = (adapter as unknown as Record<string, unknown>).bindAttempt
        if (typeof member !== 'function') {
          throw new MyWorkError(
            'ADAPTER_UNAVAILABLE',
            'dsh-mywork: the registered task graph cannot record which attempt owns a task',
            { details: { operation: 'bindAttempt', reason: 'binding-unsupported' } },
          )
        }
        return await (member as (inner: unknown) => unknown).apply(adapter, [command])
      }
    },
  })

  /**
   * The §9 routing of a decision, and the gate it passes (step 4).
   *
   * Every dependency is a thunk except the graph, because at this point in the
   * composition the controller store is not open yet: the saga does not exist
   * until `start()` opens it, and the gate does not exist until the runtime is
   * created. Resolving both per decision is also the behaviour that matters — a
   * controller that lost its lease between two ticks must not send work, and a
   * snapshot captured at composition time could not see that.
   *
   * The lease window is the one deployment value this seam cannot read from the
   * decision, so it is an explicit option with a named default rather than a
   * number invented here (see {@link MyWorkApplicationOptions.attemptLeaseMs}).
   */
  const admissionRouting = createAdmissionRouting({
    claims: () => saga,
    graph,
    admitting: () => runtime?.admitting ?? false,
    epoch: () => runtime?.info().epoch,
    leaseMs: options.attemptLeaseMs ?? DEFAULT_ATTEMPT_LEASE_MS,
    clock,
    ...(diagnostics ? { diagnostics: true } : {}),
  })

  /**
   * The declared identities an attempt is launched and routed under.
   *
   * The source the scheduler itself read the decision from wins: a preset
   * resolved elsewhere could compose a session the admission never named. A
   * source that refuses to answer is "no identity", not a guess.
   */
  const declaredAgents = async (): Promise<readonly SchedulerAgent[] | undefined> => {
    const source = options.schedulerStateSources?.agents
    if (source !== undefined) {
      try {
        return await source.read()
      } catch {
        return undefined
      }
    }
    return teamState?.agents()
  }

  /**
   * The step-6 launch of one attempt, or nothing when this deployment has no
   * runtime to run one.
   *
   * Built at composition time and stable across a stop: the records it kept are
   * evidence of what this deployment did, and a restart must not erase them —
   * which is why the worker is a resolver rather than a captured instance.
   */
  const attemptLaunch: AttemptLaunch | undefined = attemptsComposed
    ? createAttemptLaunch({
        worker: () => worker,
        store: () => controller,
        graph,
        // T08-B/C: the owner stop of a live attempt, and the durable waits a
        // resumed launch continues. Both are resolvers, so a deployment without
        // them keeps the pre-T08 launch behaviour exactly.
        ...(options.attemptRun === undefined
          ? {}
          : { stopOwner: (request, meta) => options.attemptRun!.stop(request, meta) }),
        waits: () => waitStore,
        agents: declaredAgents,
        // §19: the checkout the saga cuts every worktree from. The precheck
        // claims a decision only for a workspace rooted in it.
        ...(options.attemptIsolation === undefined ? {} : { repository: options.attemptIsolation.repository }),
        workspaces: async () => {
          const source = options.schedulerStateSources?.workspaces
          if (source !== undefined) {
            try {
              return await source.read()
            } catch {
              return undefined
            }
          }
          return teamState?.workspaces()
        },
        admitting: () => runtime?.admitting ?? false,
        bindings: () => instanceBindings,
        leaseMs: options.attemptLeaseMs ?? DEFAULT_ATTEMPT_LEASE_MS,
        clock,
        ...(diagnostics ? { diagnostics: true } : {}),
        // The same §50 escalator the reaper and the detector share (declared
        // below): one dedup book over one graph.
        escalator: { escalate: requests => stallEscalator.escalate(requests) },
      })
    : undefined

  /**
   * The state a tick decides against.
   *
   * This is a real projection boundary rather than a literal empty observation.
   * Task readiness is re-read from its owning TaskGraph port, while model
   * availability comes only from the last completed CatalogObservation. Reviews,
   * workspaces, durable identities, and now instances come from the stores their
   * owning slices compose — and those stores exist only while this controller
   * leads, so every one of those sources resolves lazily and a store that is not
   * composed fails closed instead of reading as an empty collection.
   *
   * `instances` is now wired: the durable `runtime_binding` table says which
   * identity a live session was mounted from, and the platform registry says
   * whether that session is still alive. Which live session belongs to which
   * durable identity is therefore read, never guessed (PR #5,
   * `evidence/runtime-review-automation-invariant.md`).
   *
   * It is composed **only when this deployment can answer the liveness
   * question** — `agentLiveness` is passed by the row that owns the DSH context.
   * A deployment without that registry would otherwise observe zero instances
   * while the work is running, which is the false-zero this projection exists to
   * prevent; instead the source is left uncomposed, and `missingSources()` keeps
   * naming `instances` so the incompleteness is stated rather than papered over.
   *
   * Closing the binding of a session that disappeared is the safety reconcile's
   * job (§16.2), and it is an explicit `InstanceBindingStore.reconcile()` call —
   * a read never writes. This root hands that call to the scheduler's own safety
   * path (`scheduler-arming.ts`) instead of running a loop of its own next to it:
   * one timer, one owner, one place where a refusal is counted.
   */
  const reviewSource = createReviewSchedulerSource(() => reviewQueue)
  const workspaceSource = createWorkspaceSchedulerSource(() => teamState)
  const agentSource = createAgentSchedulerSource(() => teamState)
  // The effective configuration reads the layer documents from the controller
  // store of this leadership, resolved per call like the sources above.
  const workspaceConfig = createWorkspaceConfigSource(() => controller)
  const attemptContextResolver = createAttemptContextResolver({
    workspaceConfig: () => workspaceConfig,
    // The attempt's own agent, as the saga recorded it: a read, never a transaction.
    attemptAgent: attemptId => {
      const row = controller?.read(reader => reader.get('SELECT agent_id FROM attempt WHERE attempt_id = ?', attemptId))
      return typeof row?.agent_id === 'string' ? row.agent_id : undefined
    },
    agents: declaredAgents,
    catalog: () => {
      const resolved = adapters?.resolve<ModelCatalogPort>('model-catalog')
      return resolved?.ok === true ? resolved.adapter : undefined
    },
  })
  /**
   * T05-D2a: the production human gate of the integration, built once per
   * composition over resolvers.
   *
   * The store does not exist until `start()` opens it, and a later leadership
   * rebuilds it: a captured instance would be a handle to a database the next
   * leadership already closed, so both carriers read the current one through
   * `store: () => controller` — exactly as `humanDecisions` above does.
   *
   * They are composed **only when the deployment injected neither half** of the
   * pair (`MyWorkApplicationOptions.integrationAttention` documents why): a
   * deployment that named one half has not named the other, and this root must not
   * pair it with a production fabric it never asked for.
   *
   * The approval is bound to the workspace's declared configuration revision when
   * the deployment can resolve one (`§6.3`/`§35`): a configuration changed after
   * the question was asked makes the answer stale. A resolution this root cannot
   * perform leaves the decision unbound — the gate is still a release gate, it is
   * simply not a configuration gate, and that limit is stated rather than hidden.
   */
  const integrationGateEpoch = (): ControllerEpoch | undefined =>
    runtime?.lifecycle.holdsLease() === true ? runtime.info().epoch : undefined
  const integrationGateConfigRevision = (workspaceId: WorkspaceId): number | undefined => {
    const resolved = workspaceConfig.resolve(workspaceId, defineOperationMeta({
      operationId: `integration-approval:config-revision:${String(workspaceId)}`,
      correlationId: 'integration',
    }))
    return resolved.ok ? resolved.value.configRevision : undefined
  }
  /**
   * The server-established owner identity this root stamps (full T09; plan 28 §C3).
   *
   * The embedded deployment has one operator identity (`{kind:'owner', id:'owner'}`,
   * the shape the attention/decision routes stamp and the integration-resume
   * provenance records). The publish command carries no actor of its own — the
   * contract's carrier rule forbids one — so this composition establishes it here and
   * the payload must carry the same identity or the publisher refuses it.
   */
  const EVIDENCE_PUBLISH_ACTOR: DecisionActor = Object.freeze({ kind: 'owner', id: 'owner' })
  /**
   * Full T09 (plan 28 §D2): the two non-Git ports and the publish application
   * command, composed unconditionally over resolvers.
   *
   * They are built once per application, like the integration gate pair, because
   * each reads the current store through its resolver: the store exists only while
   * this controller leads, and a captured instance would keep writing a database
   * the next leadership already closed. Wiring them unconditionally is the point —
   * a deployment that can integrate must be able to publish and accept, so their
   * absence is a composition mistake (both carriers throw at construction), never a
   * `done` nobody can justify.
   */
  const workAcceptance: WorkAcceptancePort = createWorkAcceptance({
    store: () => controller,
    graph: () => graph,
    clock,
    currentEpoch: integrationGateEpoch,
  })
  const artifactPublication: ArtifactPublishPort = createArtifactPublication({
    store: () => controller,
    graph: () => graph,
    clock,
    currentEpoch: integrationGateEpoch,
    publisher: EVIDENCE_PUBLISH_ACTOR,
  })
  const evidencePublisher: EvidencePublisher = createEvidencePublisher({
    store: () => controller,
    graph: () => graph,
    clock,
    currentEpoch: integrationGateEpoch,
  })
  const productionIntegrationAttention: IntegrationAttentionWriter | undefined = integrationGateInjected
    ? undefined
    : createIntegrationAttention({
        store: () => controller,
        clock,
        currentEpoch: integrationGateEpoch,
      })
  const productionIntegrationApproval: IntegrationApprovalPort | undefined = integrationGateInjected
    ? undefined
    : createIntegrationApproval({
        store: () => controller,
        clock,
        currentEpoch: integrationGateEpoch,
        configRevision: integrationGateConfigRevision,
      })
  /** The pair the integration is composed with: the injected half wins, production when none was. */
  const integrationAttentionPort: IntegrationAttentionWriter | undefined =
    options.integrationAttention ?? productionIntegrationAttention
  const integrationApprovalPort: IntegrationApprovalPort | undefined =
    options.integrationApproval ?? productionIntegrationApproval
  /**
   * T05-D2b: the carrier a failed or escalated review leaves its durable attention
   * through.
   *
   * Built once per composition over the same resolvers as the integration pair: it
   * holds no state of its own — the store exists only while `start()` keeps it open,
   * and a later leadership opens another — so a captured instance would be a stale
   * handle. It reads the current store per call and is fenced by the same lease epoch
   * the decision commands are, which is why nothing here needs clearing on teardown:
   * a stopped controller resolves no store and holds no lease, so the carrier cannot
   * write.
   */
  const reviewEscalation: ReviewEscalationPort = createReviewEscalation({
    store: () => controller,
    clock,
    currentEpoch: integrationGateEpoch,
  })
  const composedInstanceSource: InstanceSchedulerSource | undefined = options.agentLiveness === undefined
    ? undefined
    : createInstanceSchedulerSource({
        bindings: () => instanceBindings,
        team: () => teamState,
        liveness: () => options.agentLiveness,
      })
  // A caller that owns an `instances` source of its own passes it through
  // `schedulerStateSources`; this root's composed one is the fallback, and it
  // exists only when the liveness question has an answer here.
  const instanceSource = options.schedulerStateSources?.instances ?? composedInstanceSource
  const schedulerSources: Partial<SchedulerStateProjectionSources> = Object.freeze({
    ...options.schedulerStateSources,
    reviews: options.schedulerStateSources?.reviews ?? reviewSource,
    workspaces: options.schedulerStateSources?.workspaces ?? workspaceSource,
    agents: options.schedulerStateSources?.agents ?? agentSource,
    // `exactOptionalPropertyTypes` is on, so an absent source is an absent key
    // rather than a key holding `undefined`: the projection reads composition
    // from `sources[name] === undefined`, and both spellings agree there, but
    // only this one keeps the object's declared type honest.
    ...(instanceSource === undefined ? {} : { instances: instanceSource }),
  })
  const state = createSchedulerStateProjection({
    graph,
    catalog,
    sources: schedulerSources,
    budgets: createSchedulerBudgetSource({ store: () => controller, clock }),
    workerAgentId: taskId => {
      const attempt = saga?.attemptOf(taskId)
      return attempt?.operationId.startsWith(REJECT_OPERATION_PREFIX) ? attempt.agentId : undefined
    },
    reservations: (agents, instances) => {
      if (saga === undefined || instanceBindings === undefined) {
        throw new ControllerRuntimeError('state-unavailable', 'dsh-mywork: executing attempts have no capacity source')
      }
      // T08-C (MASTER D-24): capacity is derived from the durable attempt rows,
      // never from the in-memory launches — an empty launch set after a restart
      // must not read as "nothing runs". A waiting-human attempt charges one
      // active attempt and no pool slot, which is the §7.4 table.
      const chargeable = new Set<AttemptState>(['leased', 'starting', 'running', 'waiting-human', 'settling'])
      const chargedInstances = new Set(instances
        .filter(instance => RESOURCE_STATE_CHARGES[instance.resource].poolSlot)
        .map(instance => instance.instanceId))
      const chargedAttempts = new Set(instanceBindings.openBindings()
        .filter(binding => chargedInstances.has(binding.instanceId))
        .map(binding => binding.attemptId))
      return saga.liveAttempts()
        .filter(attempt => chargeable.has(attempt.state) && !chargedAttempts.has(attempt.id))
        .flatMap(attempt => {
          const agent = agents.find(candidate => candidate.identity.id === attempt.agentId)
          // A durable attempt row can exist before the scheduler projection sees a
          // declared identity for it (the claim writes the row, the launch binds the
          // session). Such an attempt is not a capacity reservation yet — the
          // admission that would run it is refused for the missing identity by the
          // scheduler itself — so it is skipped here rather than failing the whole
          // tick. Started work always has a declared identity, and that one is
          // counted (and refuses a missing pool by throwing).
          if (agent === undefined) return []
          return [{
            attemptId: attempt.id,
            agentId: attempt.agentId,
            pool: agent.blueprint.pool,
            roleId: agent.identity.roleId,
            workspaceId: attempt.workspaceId,
            resource: attempt.state === 'waiting-human' ? 'waiting-human' as const : 'model-active' as const,
          }]
        })
    },
  })

  /**
   * The one §50 escalator of this composition (§10.4).
   *
   * It is created here, at composition time, rather than inside the
   * `phase === 'active'` block, because **two** callers need the same object and
   * the earlier of them runs before that block: the §49 reaper escalates the
   * tasks whose lease it revoked while the activation is still reconciling, and
   * the detector escalates its findings on the first safety tick that follows.
   * Two escalators would be two dedup books over one graph; one object is what
   * makes "the task's own state is the dedup" true.
   *
   * It holds no state of its own — everything it writes goes through the task
   * graph, which is resolved per call — so creating it before this controller
   * leads costs nothing, and a passive controller never calls it.
   */
  const stallEscalator: StallEscalator = createStallEscalator({ graph, clock })

  /**
   * The §50 counters behind {@link MyWorkApplication.stallDetection}.
   *
   * Held in one mutable record rather than in the returned snapshot because the
   * snapshot has to be a frozen value: a caller that read it mid-pass would
   * otherwise watch `findings` grow while `escalated` had not moved yet.
   */
  const stall = {
    runs: 0,
    findings: 0,
    escalated: 0,
    already: 0,
    refused: 0,
    unavailable: 0,
    failures: 0,
    lastError: undefined as string | undefined,
  }

  /**
   * Fold the outcomes of one escalation run into the counters.
   *
   * One outcome, one counter: the escalator answers with what the graph said, so
   * a refusal the graph named with a code is `refused`, a graph that could not be
   * read at all is `unavailable` (a deployment without a mounted `taskgraph`
   * answers that way, and it is a fact about the deployment, not a fault), and
   * `escalated` is the transition that was actually written.
   *
   * The diagnostic line is written **on the transition**, not on the pass: a
   * detector that reported every tick would be a log that grows with the clock,
   * and the operator question is "what changed", not "what was checked".
   */
  function countEscalations(outcomes: readonly StallEscalationOutcome[]): void {
    const moved: string[] = []
    for (const outcome of outcomes) {
      if (outcome.outcome === 'escalated') {
        stall.escalated += 1
        moved.push(outcome.taskId)
      } else if (outcome.outcome === 'already') {
        stall.already += 1
      } else if (outcome.outcome === 'refused') {
        stall.refused += 1
      } else {
        stall.unavailable += 1
      }
    }
    if (!diagnostics || moved.length === 0) return
    // A family of its own: not the startup reconcile's line and not the arming's,
    // so neither of those pins has to be re-read when this one appears.
    process.stderr.write(
      `dsh-mywork: stall escalated ${String(moved.length)} task(s) to needs-attention: ${moved.join(', ')}\n`,
    )
  }

  /**
   * One §50 stall-detection pass, run by the safety tick after the §16.2
   * reconciliation of that same tick (§4.4).
   *
   * The pass is a reader. It takes one clock reading, the live attempts of the
   * saga, and the newest audit milestone of each attempt, and turns them into
   * findings; everything durable happens in the escalator. Nothing is allowed to
   * escape this function — its caller is a periodic timer, and a pass that threw
   * would be a timer that stops being periodic (R-62) — so an unexpected throw
   * becomes `failures` and `lastError` instead.
   *
   * It runs whenever the stores are open — composed by the activation, dropped by
   * the shutdown — and it is deliberately **not** gated on
   * {@link MyWorkApplication.admitting}: that gate is closed by an ADR020 hold as
   * well as by a lost lease, and a controller that is paused is still the one
   * watching this state. What keeps a superseded controller from writing a second
   * effect is the graph's own revision guard and the task's own state, not a flag
   * read here. A pass without the stores is counted as a failure rather than
   * reported as "no stalled work", because an unanswerable question is not a
   * negative answer.
   *
   * The scope is the whole controller rather than one workspace: this root leads
   * an installation, and a pass narrowed to a workspace would leave the attempts
   * of every other workspace unrepaired.
   */
  async function detectStallPass(): Promise<void> {
    stall.runs += 1
    try {
      const openSaga = saga
      const store = controller
      if (openSaga === undefined || store === undefined) {
        stall.failures += 1
        stall.lastError = 'the claim saga and the controller store are only composed while this controller leads'
        return
      }
      const attempts = liveStallAttempts(openSaga.liveAttempts())
      // `MAX(occurred_at)` per attempt, asked of the table's owner: this runs on
      // every safety tick, and reading the whole log to reduce it here would make
      // a health check cost the size of the journal.
      const activity = store.read(reader => readAttemptActivity(reader))
      const findings = detectStalls({ now: clock.now(), attempts, activity, stallAfterMs })
      stall.findings += findings.length
      if (findings.length === 0) return
      countEscalations(await stallEscalator.escalate(findings.map(stallEscalationRequest)))
    } catch (error) {
      stall.failures += 1
      stall.lastError = error instanceof Error ? error.message : String(error)
    }
  }

  /**
   * The §49 recovery pass, run exactly once per activation (§4.1).
   *
   * It is the one place an expired attempt lease is taken away. The lease of an
   * attempt is a durable statement that nobody renews, so an activation — the
   * moment at which no runtime is bound to those attempts yet — is the only
   * moment at which revoking one cannot kill healthy work; a periodic reaper
   * would. Today's attempts are also the reason the pass reads the clock rather
   * than a timer: what makes an attempt reclaimable is the stamp the saga wrote,
   * not the age of this process.
   *
   * The pass never starts work. What it revokes is escalated to
   * `needs-attention` and a human decides what happens next; the counts it hands
   * back are what the lifecycle publishes, and nothing else about it leaves this
   * function — `entries` and `attention` stay in the layer that produced them
   * (§6).
   */
  async function recoverUnfinishedWork(): Promise<RecoveryOutcome> {
    const openSaga = saga
    if (openSaga === undefined) {
      // The hook runs inside the activation that opened the store, so a missing
      // saga is not a state this composition can be in: refusing loudly here is
      // better than reporting "nothing to recover" for a pass that never looked.
      throw new ControllerRuntimeError(
        'not-active',
        'dsh-mywork: the recovery pass needs the claim saga of the activation that is reconciling',
      )
    }
    const reconciler = createReconciler({
      saga: openSaga,
      clock,
      decidedBy: instanceId,
      // The epoch is read per pass rather than captured: a controller that lost
      // its lease between the acquisition and this hook must not authorize a
      // settlement, and `undefined` is a legitimate answer here — the pass then
      // reports `skipped`/`epoch-unavailable` and touches nothing.
      epoch: () => runtime?.info().epoch,
      // "Unknown is not dead". Without a liveness port this deployment cannot say
      // whether an agent exists, so the key is left out entirely and the pass
      // reports `skipped`/`liveness-unknown` instead of revoking on a guess. With
      // one, the platform registry is asked about the agent the attempt was
      // granted to, and an id it does not know answers `false` — "gone" — which
      // revokes the attempt and asks a human, rather than leaving a task's slot
      // held on an assumption.
      ...(options.agentLiveness === undefined
        ? {}
        : { liveness: (agentId: string) => options.agentLiveness?.isLive(agentId) }),
      // `R-80`: the §49 pass also finishes a binding whose head was read but never
      // written — the window between the settle and the head write. Both halves are
      // needed and neither is invented here: the store is what lets the pass see the
      // population at all (a terminal attempt with an unsettled binding), and the
      // reader is the **witness** that a head was read in the first place.
      //
      // The witness is the run's own report body, written before the settlement, so it
      // survives the window. A base-pinned gate result is deliberately **not** accepted
      // as a witness: a deployment that mounted no head reader writes exactly that, and
      // healing it would record a head nobody read.
      store: () => controller,
      heads: async (attemptId: string) => {
        const open = controller
        if (open === undefined) return undefined
        const witnessed = open.transaction(tx => {
          const row = tx.get(
            "SELECT artifact_id, hash FROM artifacts WHERE attempt_id = ? AND kind = 'worker-report' ORDER BY created_at DESC LIMIT 1",
            attemptId,
          )
          if (row === undefined) return undefined
          try {
            const artifact = getArtifact(tx, {
              artifactId: String(row['artifact_id']),
              hash: String(row['hash']),
            })
            const body = JSON.parse(new TextDecoder().decode(artifact.bytes)) as {
              readonly worktree?: { readonly headShaRead?: unknown }
            }
            const head = body.worktree?.headShaRead
            return typeof head === 'string' && /^[0-9a-f]{40}$/.test(head) ? head : undefined
          } catch {
            // An unreadable or malformed witness is silence, not a licence to write:
            // the pass counts it (`headsUnwitnessed`) instead of guessing a head.
            return undefined
          }
        })
        return witnessed
      },
    })
    const outcome = await reconciler.reconcile()
    if (outcome.attention.length > 0) {
      // The same escalator the detector uses (§10.4): one writer of the
      // `needs-attention` transition, and one dedup — the task's own state.
      await stallEscalator.escalate(outcome.attention)
    }
    return outcome
  }

  /**
   * The join between the scheduler and the arming that owns its safety port.
   *
   * The scheduler takes its safety port at construction, and the arming takes the
   * scheduler at construction, so one of the two has to be reached lazily. The
   * forwarder resolves the arming per safety tick instead: neither object holds
   * the other at construction time, and a tick that somehow arrives before
   * `arm()` reconciles nothing rather than failing.
   *
   * The order inside one tick is the design (§4.4): the §16.2 compensation of the
   * arming first — it closes the bindings of sessions that disappeared, which is
   * state the detector's own read must see — and the §50 pass second. After both,
   * the owner-decision expiry sweep settles every gate whose deadline passed, and
   * only then the two continuations run (T05-D1 reviewer, then T05-D2a integration)
   * so neither reads a decision the sweep is about to close. One timer, one owner,
   * one place where a refusal is counted, which is also why the detector has no
   * timer of its own (R-62 names that as the price).
   */
  const safetyForward: SchedulerSafetyPort = {
    reconcile: async () => {
      await arming?.safety.reconcile()
      await options.modelRequestCalls?.recoverCalls()
      await detectStallPass()
      // T08-C: the expired gate a human did not answer is what the wait surface
      // settles into `timed-out` + needs-attention, so its outcome is kept rather
      // than discarded: the expiry sweep and the wait lifecycle are one decision.
      const expired = humanDecisions.expire(
        defineOperationMeta({ operationId: 'human-decisions:expire', correlationId: 'human-decisions' }),
      )
      const expiredDecisions = expired.ok ? expired.value : undefined
      // T05-D1: the same tick retries the review runs a passing cause stopped — a
      // verdict whose ruling was refused, a run that never reached its session.
      // Tracked rather than awaited: an adopted session may still be thinking, and
      // the runner's own in-flight set keeps a second pass off a run under way.
      const openRunner = reviewRunner
      if (openRunner !== undefined && runtime !== undefined) {
        runtime.trackWork(openRunner.reconcile({ admitting: runtime.admitting }))
      }
      // T05-D2a: and the same tick carries the integration of what the review line
      // left approved. It runs after the expiry sweep and after the review runner —
      // a gate that expired in this tick is settled before the continuation reads
      // it, and a verdict the runner ruled in this tick is at worst picked up by the
      // next one. Tracked, never awaited: an integration may run gate processes.
      const openContinuation = integrationContinuation
      if (openContinuation !== undefined && runtime !== undefined) {
        runtime.trackWork(openContinuation.reconcile({ admitting: runtime.admitting }))
      }
      // T08-B: the same tick finishes the stop intents a crash or a bounded wait
      // left open. It runs after the continuations because a stop must see the
      // integration ledger state the continuation may have just advanced.
      const openOperator = operator
      if (openOperator !== undefined && runtime !== undefined) {
        runtime.trackWork(openOperator.reconcile(defineOperationMeta({
          operationId: 'operator:reconcile',
          correlationId: 'operator',
        })))
      }
      // T08-D: and the answers a human gave whose sessions still owe a prompt. It
      // runs last: an answer expired in this tick has no delivery to make, and an
      // attempt stopped in this tick has no session to deliver to.
      const openDelivery = deliveryPass
      if (openDelivery !== undefined && runtime !== undefined) {
        runtime.trackWork(openDelivery.reconcile({ admitting: runtime.admitting }))
      }
      // T08-C: the durable human waits — renew/adopt the lease of a waiting
      // attempt and expire the ones whose gate deadline passed. The surface is
      // composed where the wait store and the launch exist.
      const openWait = humanWait
      if (openWait !== undefined && runtime !== undefined) {
        runtime.trackWork(openWait.reconcile(defineOperationMeta({
          operationId: 'human-wait:reconcile',
          correlationId: 'human-wait',
        }), expiredDecisions))
      }
    },
  }

  /**
   * The sink for admissions.
   *
   * Two records, in this order and for two different questions: the journal
   * answers "what did the tick decide", the routing answers "what became of it".
   * The decision is written first so it stays observable even if the claim path
   * is slow, and the routing never throws for anything a configured deployment
   * can produce — a refusal is an outcome, not a failed tick (`runTick` counts a
   * thrown sink as a failed tick and sends no further admission of that plan).
   */
  const journalAdmit: SchedulerAdmitPort = admissionJournal.admit
  /**
   * The routing port, taken once so the sink below reads like the journal one.
   *
   * `AdmissionRouting.admit` is a `SchedulerAdmitPort` (the same shape the journal
   * publishes), so the decision is handed to the port object rather than to the
   * router itself.
   */
  const routingAdmit: SchedulerAdmitPort = admissionRouting.admit
  /**
   * The sink, extended by step 6 with the launch of the attempt the decision became.
   *
   * The launch is **not awaited**: a tick must not wait minutes for an attempt,
   * and the decision it acted on is already durable. It is registered as tracked
   * work instead, so the lifecycle waits for it at shutdown rather than leaving a
   * session behind. A decision that the routing did not route to an attempt
   * (a deferral, a refusal, a review) ends here exactly as it did before.
   */
  const admit: SchedulerAdmitPort = {
    admit: async (admission, plan) => {
      journalAdmit.admit(admission, plan)
      if (diagnostics) {
        process.stderr.write(`dsh-mywork: scheduler admitted ${JSON.stringify(admission)}\n`)
      }
      if (attemptLaunch !== undefined) {
        // Step 6: ask before the claim whether this deployment can run the
        // attempt at all. A decision it cannot execute is not claimed, so the
        // task's only lease slot is not held by work that never starts, and §50
        // does not escalate an attempt nobody ever ran (design falsification,
        // finding A4).
        const verdict = await attemptLaunch.precheck(admission)
        if (!verdict.ok) return
      } else if (strandingSeams.length > 0 && admission.kind === 'worker') {
        // The same question for a partial launch, which has no precheck to ask:
        // the arming keeps the timer off, and a tick run by hand stops here too.
        // Only a worker decision starts an attempt; a review decision goes on, as
        // the precheck lets it.
        if (diagnostics) {
          process.stderr.write(`dsh-mywork: admission of ${admission.taskId} not claimed: missing launch seams ${strandingSeams.join(', ')}\n`)
        }
        return
      }
      // T05-D1: a review decision goes to the autonomous reviewer, which claims it
      // through `ReviewQueue.claimReview` — never through the §9 saga, whose claim
      // would move the task against the attempt under review. Tracked, not awaited:
      // the reviewer's session is as long as a worker's, and the shutdown waits for it.
      if (admission.kind === 'review' && reviewRunner !== undefined && runtime !== undefined && runtime.admitting) {
        runtime.trackWork(reviewRunner.admit(admission))
        return
      }
      // Step 9 (`R-81в`): a decision whose task holds the successor a rejection
      // registered is not claimed — it is *continued*. The redirect sits after the
      // precheck and before the routing, so the **routing's** §9 claim is never invoked
      // for that task and the registered attempt is the one that runs. (The worker's own
      // `saga.claim` still runs, and it is what adopts the attempt and projects the
      // task — see FREEZE delta 5; "no claim at all" would be false.)
      //
      // It is guarded by the same admission gate the claim is: with the gate closed,
      // the decision falls through to the routing, which defers it, and the task stays
      // in `ready` with its successor — so the tick after the gate reopens continues
      // it. Moving the task into `assigned` under a closed gate would strand it there.
      if (rejectContinuation !== undefined && (runtime?.admitting ?? false)) {
        const continued = await rejectContinuation.admit(admission)
        if (continued !== undefined) return
      }
      await routingAdmit.admit(admission, plan)
      if (attemptLaunch === undefined || runtime === undefined) return
      const entry = admissionRouting.entries().at(-1)
      if (entry === undefined || entry.outcome !== 'routed') return
      if (entry.attemptId === undefined || entry.operationId === undefined) return
      // Bound before the continuation: the narrowing above does not survive into a
      // callback, and the continuation must name the same attempt the launch ran.
      const launchedAttemptId = entry.attemptId
      runtime.trackWork(
        attemptLaunch.launch({
          admission,
          attemptId: launchedAttemptId,
          operationId: entry.operationId,
        }).then(record => {
          // Step 7: the settle is where this root's part ends and the review
          // path's begins. The launch is still not awaited by the tick — the
          // continuation is part of the same tracked work, so the lifecycle waits
          // for it at shutdown exactly as it waits for the launch.
          if (reviewLaunch === undefined) return undefined
          if (record.outcome !== 'launched') return undefined
          const settledAttemptId = record.attemptId ?? launchedAttemptId
          // The operation identity is derived from the pair the review is about,
          // so a repeat of this continuation is the same operation rather than a
          // second review request.
          return reviewLaunch.afterSettle({
            taskId: admission.taskId,
            attemptId: settledAttemptId,
            workspaceId: admission.workspaceId,
            // `R-74`: the references travel from the run that produced them into
            // the evidence seam. They are passed verbatim and never rebuilt from
            // durable state; without them the review path refuses before it walks
            // the task, which is what keeps a fabricated package out. The spread is
            // what "the run produced none" means: the field is absent, not
            // explicitly empty.
            ...(record.artifactRefs === undefined ? {} : { artifactRefs: record.artifactRefs }),
            meta: defineOperationMeta({
              operationId: `review-request:${admission.taskId}:${settledAttemptId}`,
              correlationId: REVIEW_CORRELATION_ID,
            }),
          })
        }),
      )
    },
  }

  /** Publish the ports this root owns; the task graph row publishes itself. */
  function publish(): void {
    const leases = registry ?? controller
    if (adapters === undefined || artifacts === undefined || leases === undefined) return
    const published: AdapterRegistrationHandle<unknown>[] = [
      adapters.register({
        kind: 'artifact-store',
        id: 'mywork-evidence',
        contractVersion: portContractVersion('artifact-store'),
        capabilities: Object.freeze({}),
        create: () => artifacts,
      }),
      adapters.register({
        kind: 'lease-store',
        id: 'mywork-lease',
        contractVersion: portContractVersion('lease-store'),
        capabilities: Object.freeze({}),
        create: () => createLeaseStore(leases),
      }),
    ]
    handles = Object.freeze(published)
  }

  /**
   * The plan façade of the open controller database.
   *
   * It is created on first use rather than at store-open time, because the two
   * hooks that read it — reconciliation and the admission hold — are exactly the
   * two places a controller must not guess: a database whose plan journal survived
   * while its tables did not has to fail *there*, before any work is admitted.
   * @throws {ControllerRuntimeError} `not-active` when no controller store is open.
   */
  function plans(): PlanStore {
    if (controller === undefined) {
      throw new ControllerRuntimeError(
        'not-active',
        'dsh-mywork: the plan tables are only reachable while this controller holds the controller database',
      )
    }
    planStore ??= createPlanStore(controller)
    return planStore
  }

  /** Close a store without letting a second close mask the original failure. */
  function closeQuietly(store: MyWorkStore | undefined): void {
    if (store === undefined) return
    try {
      store.close()
    } catch {
      // Already closed — by the lifecycle, or by an earlier unwind.
    }
  }

  /** One subsystem entry, so the map keeps the name literal of its key. */
  function subsystem(name: MyWorkSubsystemName, dispose: () => void | Promise<void>): MyWorkSubsystem {
    return Object.freeze({ name, dispose })
  }

  /** Snapshot both traces, so they survive the runtime they came from. */
  function captureTraces(): void {
    if (runtime === undefined) return
    startupTrace = runtime.startupTrace
    shutdownTrace = runtime.shutdownTrace
  }

  /** Forget everything this root opened, so a later `start()` composes afresh. */
  function clearComposition(): void {
    handles = []
    up.clear()
    controller = undefined
    registry = undefined
    allocator = undefined
    runtime = undefined
    artifacts = undefined
    audit = undefined
    planner = undefined
    saga = undefined
    reviewQueue = undefined
    reviewLaunch = undefined
    retiredReviewRunner = reviewRunner ?? retiredReviewRunner
    reviewRunner = undefined
    integration = undefined
    integrationResume = undefined
    operator = undefined
    deliveryPass = undefined
    stopIntents = undefined
    waitStore = undefined
    humanWait = undefined
    // The continuation drives the composition this call is forgetting, so it is
    // dropped with it; its counters survive as the evidence of what it did, like
    // the review runner's records above.
    retiredIntegrationContinuation = integrationContinuation ?? retiredIntegrationContinuation
    integrationContinuation = undefined
    teamState = undefined
    instanceBindings = undefined
    declarations = undefined
    configLayers = undefined
    scheduler = undefined
    arming = undefined
    planStore = undefined
    // The worker drives the store this call is forgetting; the launch surface
    // itself is not forgotten, because the records it kept are evidence of what
    // this deployment already did.
    worker = undefined
    storesHandedOver = false
    openHold = undefined
  }

  /**
   * One shutdown, used by both `stop()` and a failed `start()`.
   *
   * The runtime runs the three ordered steps; what is left here is the half it
   * cannot see: a start that failed *before* the lifecycle owned the stores has
   * to close the handles it opened, or the next attempt finds the files locked.
   */
  async function unwind(): Promise<void> {
    const active = runtime
    if (active !== undefined) {
      try {
        await active.shutdown()
      } finally {
        // Captured even when a step failed: the trace says how far the shutdown
        // got, which is exactly what an operator needs to see.
        startupTrace = active.startupTrace
        shutdownTrace = active.shutdownTrace
      }
    }
    if (!storesHandedOver) {
      closeQuietly(controller)
      closeQuietly(registry)
    }
    clearComposition()
    // The flag and the composition must agree: after any unwind this controller is
    // not running, whatever a start that finished just before this teardown said.
    // Without this, a successful start followed by a concurrent stop left `started`
    // true over an empty composition, and the next `start()` answered "started"
    // without composing anything (F12 of the step's review).
    started = false
  }

  /**
   * The one shutdown of this application.
   *
   * Memoised rather than flagged: a caller that arrives while the settle step is
   * still waiting must wait for the same shutdown, not be told "already stopped"
   * while a database handle is still open.
   */
  function shutdownOnce(): Promise<void> {
    teardown ??= unwind().finally(() => {
      teardown = undefined
    })
    return teardown
  }

  return {
    layout,
    deployment,
    clients,
    get store() {
      return controller
    },
    get registry() {
      return registry
    },
    get migrations() {
      return allocator
    },
    get lease(): ControllerLifecycle<MyWorkStore> | undefined {
      return runtime?.lifecycle
    },
    get evidence() {
      return artifacts === undefined || audit === undefined
        ? undefined
        : { artifacts, audit }
    },
    get planner() {
      return planner
    },
    get saga() {
      return saga
    },
    get reviewQueue() {
      return reviewQueue
    },
    get scheduler() {
      return scheduler
    },
    get schedulerArming() {
      return arming
    },
    get instanceBindings(): InstanceBindingStore | undefined {
      return instanceBindings
    },
    instances: composedInstanceSource,
    get declarations(): TeamDeclarationWriter | undefined {
      return declarations
    },
    get configLayers(): ConfigLayerWriter | undefined {
      return configLayers
    },
    workspaceConfig,
    attemptContextResolver,
    catalog,
    get budgetMeter() {
      return budgetMeter
    },
    get heartbeat() {
      return runtime?.heartbeat
    },
    get admitting() {
      return runtime?.admitting ?? false
    },
    get admissionHold() {
      return openHold
    },
    get startupTrace() {
      // The live trace while a runtime exists, the last snapshot after it: a
      // caller observing an activation or a shutdown in flight must see the steps
      // that already completed, not the empty field `stop()` will fill in later.
      return runtime?.startupTrace ?? startupTrace
    },
    get shutdownTrace() {
      return runtime?.shutdownTrace ?? shutdownTrace
    },
    get services() {
      return Object.freeze(MY_WORK_SUBSYSTEM_ORDER.flatMap(name => {
        const service = up.get(name)
        return service === undefined ? [] : [service]
      }))
    },
    get admissions() {
      return Object.freeze(admissionJournal.entries().map(entry => entry.admission))
    },
    admissionJournal,
    admissionRouting,
    humanDecisions,
    attention,
    boardFacts: tasks => boardFactsReader.readMany(tasks),
    /**
     * T08-B: the operator's stop command. A stable façade over the per-leadership
     * composition: after a stop it answers `available() === false` with the reason
     * instead of disappearing, and the retained records of the last composition
     * remain readable through the engine that made them.
     */
    operator: Object.freeze({
      async stopAndCancel(
        input: { readonly request: TaskStopAndCancelRequest; readonly actor: DecisionActor },
        meta: OperationMeta,
      ): Promise<Result<TaskStopAndCancelResult>> {
        const current = operator
        if (current === undefined) {
          return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the operator surface is not composed', {
            details: Object.freeze({ missing: Object.freeze(['operator']) }),
          }), meta)
        }
        return await current.stopAndCancel(input, meta)
      },
      available: (): OperatorAvailability =>
        operator?.available() ?? Object.freeze({ available: false, reason: 'not-composed' }),
      async reconcile(meta: OperationMeta) {
        const current = operator
        return current === undefined
          ? Object.freeze({ considered: 0, settled: 0, escalated: 0, pending: 0 })
          : await current.reconcile(meta)
      },
    }),
    /** T08-E: the recovery of an integration settled in `needs-attention`. */
    integrationResume: Object.freeze({
      composed: () => integrationResume !== undefined && integration !== undefined,
      async resumeIntegration(command: IntegrationResumeCommand): Promise<Result<IntegrationResumeOutcome>> {
        const current = integrationResume
        if (current === undefined) {
          return fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the integration resume surface is not composed', {
            details: Object.freeze({ missing: Object.freeze(['integration']) }),
          }), command?.meta ?? defineOperationMeta({ operationId: 'integration-resume:refused', correlationId: 'integration-resume' }))
        }
        return await current.resumeIntegration(command)
      },
      entries: (): readonly IntegrationResumeRecord[] => integrationResume?.entries() ?? Object.freeze([]),
      stats: (): IntegrationResumeStats | undefined => integrationResume?.stats(),
    }),
    /** T08-D: the delivery state of an answered decision. */
    decisionDeliveries: Object.freeze({
      ofDecision(decisionId: string, meta: OperationMeta) {
        const current = deliveryPass
        return current === undefined
          ? fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the delivery pass is not composed', {
              details: Object.freeze({ missing: Object.freeze(['delivery']) }),
            }), meta)
          : current.reads.ofDecision(decisionId, meta)
      },
      ofTask(taskId: TaskId, meta: OperationMeta) {
        const current = deliveryPass
        return current === undefined
          ? fail(new MyWorkError('ADAPTER_UNAVAILABLE', 'dsh-mywork: the delivery pass is not composed', {
              details: Object.freeze({ missing: Object.freeze(['delivery']) }),
            }), meta)
          : current.reads.ofTask(taskId, meta)
      },
    }),
    /**
     * T08-C: the waiting-human lifecycle. The façade keeps the surface stable
     * across leadership: before composition it answers an empty pass, after a
     * teardown it answers an empty pass again rather than disappearing.
     */
    humanWait: Object.freeze({
      async reconcile(meta: OperationMeta, expired?: readonly HumanDecision[]): Promise<HumanWaitPass> {
        const current = humanWait
        return current === undefined
          ? Object.freeze({
              at: clock.now(),
              renewed: 0,
              adopted: 0,
              closed: 0,
              settled: 0,
              escalated: 0,
              records: Object.freeze([]),
            }) as HumanWaitPass
          : await current.reconcile(meta, expired)
      },
      async deliver(meta: OperationMeta): Promise<DecisionDeliveryPass> {
        const current = humanWait
        return current === undefined
          ? Object.freeze({
              at: clock.now(),
              admitting: false,
              recovered: 0,
              claimed: 0,
              probed: 0,
              accepted: 0,
              queued: 0,
              delivered: 0,
              unknown: 0,
              failed: 0,
              deferred: 0,
              records: Object.freeze([]),
            }) as DecisionDeliveryPass
          : await current.deliver(meta)
      },
    }),
    attempts: Object.freeze({
      composed: attemptsComposed,
      missing: missingAttemptSeams,
      entries: (): readonly AttemptLaunchRecord[] => attemptLaunch?.entries() ?? Object.freeze([]),
      stats: (): AttemptLaunchStats => attemptLaunch?.stats() ?? EMPTY_ATTEMPT_LAUNCH_STATS,
    }),
    // Step 9 (`R-81в`): reserved rather than `undefined` where the review path was not
    // composed, so a deployment can tell "composed and idle" from "not composed at all".
    //
    // `composed` is derived from **both** halves on purpose: this module is torn down by
    // `clearComposition()` alongside the review path, and an answer read from this object
    // alone would keep saying `true` after `stop()` — the two surfaces would disagree
    // about one question, and this one would be wrong in the optimistic direction
    // (delta-verification finding N1). The retained records survive the teardown, as the
    // attempts surface's do; only the "is it composed" answer follows the composition.
    reviewRunner: Object.freeze({
      composed: () => reviewRunner !== undefined && reviewLaunch !== undefined,
      entries: (): readonly ReviewRunRecord[] => (reviewRunner ?? retiredReviewRunner)?.entries() ?? Object.freeze([]),
      stats: (): ReviewRunStats | undefined => (reviewRunner ?? retiredReviewRunner)?.stats(),
    }),
    rejectContinuation: Object.freeze({
      composed: () => rejectContinuation !== undefined && reviewLaunch !== undefined,
      entries: (): readonly RejectContinuationRecord[] => rejectContinuation?.entries() ?? Object.freeze([]),
      stats: (): RejectContinuationStats | undefined =>
        rejectContinuation !== undefined && reviewLaunch !== undefined ? rejectContinuation.stats() : undefined,
    }),
    /**
     * T05-D2a: the continuation that carries approved reviews into the integrator.
     *
     * The same retention rule as `reviewRunner`: the records and counters of the
     * last composition survive its teardown as evidence of what the deployment did,
     * while `composed()` follows the live composition so a stopped controller never
     * claims a pass it cannot run.
     */
    integrationContinuation: Object.freeze({
      composed: () => integrationContinuation !== undefined && integration !== undefined,
      entries: (): readonly IntegrationContinuationRecord[] =>
        (integrationContinuation ?? retiredIntegrationContinuation)?.entries() ?? Object.freeze([]),
      stats: (): IntegrationContinuationStats | undefined =>
        (integrationContinuation ?? retiredIntegrationContinuation)?.stats(),
    }),
    // Step 9 (`R-80`): the head repairs of the last §49 pass. It is not folded into
    // `lease.reconcileReport` on purpose — that shape belongs to the lease lifecycle and
    // is pinned in six places — and without it "a head was finished" would be
    // indistinguishable from "the pass found nothing".
    get headRepair(): { readonly headsHealed: number; readonly headsUnwitnessed: number } {
      return headRepair
    },
    integration: Object.freeze({
      // A getter, not a value: the subsystem is composed in `openStores`, long
      // after this literal is built, so a `composed` captured here would answer
      // `false` for the whole life of the application. It is derived from the
      // missing-seam list rather than from the object alone, so the two can never
      // disagree — `composed` is exactly "nothing is missing", the invariant
      // `attempts` has always had.
      get composed() {
        return integration !== undefined && integrationMissingSeams.length === 0
      },
      missing: Object.freeze(integrationMissingSeams),
      // The gate pair is a composition fact, not a counter: `true` exactly when both
      // halves are available to the integrator — the production pair in a deployment
      // that injected neither, or the injected pair when both were given.
      approval: Object.freeze({
        composed: integrationAttentionPort !== undefined && integrationApprovalPort !== undefined,
      }),
      entries: (): readonly IntegrationRecord[] => integration?.entries() ?? Object.freeze([]),
      stats: (): IntegrationStats => integration?.stats() ?? EMPTY_INTEGRATION_STATS,
      // `R-77`: the verb, not just the reading. Delegation is deliberate — the
      // refusal below is the same code the integrator itself uses for a seam it
      // does not have, so the two are indistinguishable to a caller that only
      // wants to know whether the integration happened.
      integrate: async (command: IntegrationCommand): Promise<Result<IntegrationOutcome>> =>
        integration === undefined
          ? surfaceNotComposed<IntegrationOutcome>('integration', integrationMissingSeams[0], integrationMissingSeams, command.meta)
          : await integration.integrate(command),
      finalize: async (command: IntegrationFinalizeCommand): Promise<Result<IntegrationOutcome>> =>
        integration === undefined
          ? surfaceNotComposed<IntegrationOutcome>('integration', integrationMissingSeams[0], integrationMissingSeams, command.meta)
          : await integration.finalize(command),
    }),
    /**
     * Full T09 (plan 28 §C3/§D3): the publish application command.
     *
     * Delegates to the publisher composed above; the actor is this root's
     * server-established owner identity, never a command field. A deployment that is
     * not leading answers the publisher's own `ADAPTER_UNAVAILABLE` (the store
     * resolver answers nothing), never a silent no-op.
     */
    publishEvidence: async (
      command: PublishEvidenceCommand,
      meta: OperationMeta,
    ): Promise<Result<PublishedEvidence>> => evidencePublisher.publishEvidence(command, EVIDENCE_PUBLISH_ACTOR, meta),
    rerequestWorkAcceptance: async (
      command: { readonly taskId: TaskId; readonly attemptId: AttemptId; readonly workType: WorkType },
      meta: OperationMeta,
    ): Promise<Result<WorkAcceptanceState>> => workAcceptance.rerequest !== undefined
      ? workAcceptance.rerequest(command.taskId, command.attemptId, command.workType, meta)
      : fail(new MyWorkError('CAPABILITY_UNSUPPORTED', 'dsh-mywork: work acceptance port does not support re-request'), meta),
    reviewPath: Object.freeze({
      get composed() {
        return reviewLaunch !== undefined && reviewPathMissingSeams.length === 0
      },
      missing: Object.freeze(reviewPathMissingSeams),
      entries: (): readonly ReviewLaunchRecord[] => reviewLaunch?.entries() ?? Object.freeze([]),
      stats: (): ReviewLaunchStats => reviewLaunch?.stats() ?? EMPTY_REVIEW_LAUNCH_STATS,
      // `R-77`: the ruling is the deployment's call, and this is where the
      // deployment reaches it. A path that was never composed refuses with the
      // seam named instead of returning a record that never happened.
      rule: async (request: ReviewRuleRequest): Promise<Result<ReviewLaunchRecord>> =>
        reviewLaunch === undefined
          ? surfaceNotComposed<ReviewLaunchRecord>('reviewPath', reviewPathMissingSeams[0], reviewPathMissingSeams, request.meta)
          : await reviewLaunch.rule(request),
    }),
    get stallDetection(): StallDetectionSnapshot {
      // A snapshot, not the record itself: a caller must not be able to move a
      // counter, and a pass that is running must not be observed half-counted.
      return Object.freeze({
        runs: stall.runs,
        findings: stall.findings,
        escalated: stall.escalated,
        already: stall.already,
        refused: stall.refused,
        unavailable: stall.unavailable,
        failures: stall.failures,
        ...(stall.lastError === undefined ? {} : { lastError: stall.lastError }),
      })
    },

    async start(): Promise<void> {
      if (started) {
        // A start is already in flight, or this controller is already up. Waiting
        // for the turn tells the caller which of the two it is: a start that failed
        // leaves the flag false, and answering "started" then would be a lie (F2 of
        // the step's review).
        await lifecycleChain
        if (started) return
        throw new ControllerRuntimeError(
          'not-active',
          'dsh-mywork: the start already in flight did not complete, so this controller is not running',
        )
      }
      started = true
      // R-59: one lifecycle transition at a time. A start that begins while a
      // failed start is still unwinding would compose over the very handles that
      // unwind is closing — and the `clearComposition()` at its end would then
      // wipe the fresh composition instead of the old one. The chain makes the
      // second caller wait for its turn rather than race it.
      const turn = lifecycleChain
      let releaseTurn: () => void = () => undefined
      lifecycleChain = new Promise<void>(resolve => {
        releaseTurn = resolve
      })
      await turn
      // Re-asserted after the wait: the step we waited for may have been a failing
      // start, whose unwind clears the flag on its way out.
      started = true
      try {
        // The state directory is the one thing the layout does not create: a fresh
        // $DSH_HOME has no dsh-mywork tree at all.
        mkdirSync(layout.stateDir, { recursive: true })
        registry = await openStore({
          path: stateDatabasePath(layout, 'registry'),
          migrations: MYWORK_DATABASE_MIGRATIONS,
        })
        // The registry is the allocator's book of record: it is opened first, so a
        // migration that exists as a factory receives its number **before** the
        // database it lands in is opened. The numbers are therefore decided once,
        // and the controller database opens straight onto its final schema.
        //
        // The book is not the only record, though: the numbers it hands out are
        // written into the controller's journal, which survives the book (F-63b).
        // Reading that journal first means a lost book *adopts* the versions the
        // controller already recorded instead of renumbering migrations onto them
        // — a renumbering the journal check cannot see, because it compares
        // versions and not names, so it would end with a schema change that never
        // runs while the stamp says it did.
        const controllerPath = stateDatabasePath(layout, 'controller')
        allocator = createMigrationAllocator(registry, {
          now: () => clock.now(),
          adopt: adoptedAllocations(readMigrationJournal(controllerPath)),
        })
        const book = allocator

        runtime = createControllerRuntime({
          deployment,
          clients,
          clock,
          scopeId,
          instanceId,
          processId,
          leaseMs,
          leases: createLeaseStore(registry),
          storage: {
            registry,
            // Leadership is already held when this runs: the lifecycle calls it
            // from inside `activate`, after its own acquisition.
            openController: async (): Promise<MyWorkStore> => {
              controller = await openStore({
                path: controllerPath,
                migrations: myworkDatabaseMigrations(book),
              })
              storesHandedOver = true
              artifacts = createArtifactStore(controller, clock)
              audit = createAuditLog(controller)
              planner = createPlanner({ store: controller, graph, clock })
              // T08-B/C: the durable stores of a human stop and a human wait. They
              // exist exactly while this controller leads, like every store the
              // composition opens; the surfaces above resolve them per call.
              stopIntents = createTaskStopIntentStore({ store: controller, clock })
              waitStore = createAttemptWaitStore({ store: controller, clock })
              saga = createClaimSaga({
                store: controller,
                // T08-B: the claim reads the open stop intent of the task before it
                // inserts one, so a task an operator is stopping admits no attempt.
                stopIntents,
                // `R-76`: the binding write goes through the wrapper, not the raw
                // proxy, so a backend without the optional operation is refused by
                // name instead of by a generic adapter failure.
                graph: bindingGraph,
                clock,
                // §19: when the deployment names an isolation, the saga pins the
                // base commit and cuts the attempt's checkout **inside** the claim,
                // so a launch reads the attempt's worktree rather than inventing a
                // base. Absent means the saga runs exactly as it did before
                // isolation existed, and the launch refuses with `NO_WORKTREE`.
                ...(options.attemptIsolation === undefined
                  ? {}
                  : {
                      worktrees: options.attemptIsolation.worktrees,
                      repository: options.attemptIsolation.repository,
                      git: options.attemptIsolation.git,
                    }),
              })
              // Step 6: the pipeline that executes one attempt, composed where the
              // store it settles through exists. Every port was resolved at
              // composition time and re-bound here — the worker itself holds the
              // open database, so it is created per leadership and dropped in
              // `clearComposition` like the stores it drives.
              const seamRun = options.attemptRun
              const seamIsolation = options.attemptIsolation
              const seamContext = options.attemptContext
              // Step 7 / R-68: a deployment that declares gate policies gets a
              // runner, and nothing else does. The port is built here, where the
              // artifact store it records every log into and the clock it stamps
              // them with both exist — and only when the deployment did not
              // inject a port of its own, which stays the stronger statement.
              const composedGates: AttemptGatePort | undefined = options.attemptGates
                ?? (options.gatePolicies === undefined
                  ? undefined
                  : createAttemptGatePort({
                      policies: defineGatePolicySource(options.gatePolicies),
                      clock,
                      artifacts: createArtifactGateSink(artifacts),
                      ...(options.gateHeadReader === undefined ? {} : { readHead: options.gateHeadReader }),
                    }))
              if (seamRun !== undefined && seamIsolation !== undefined && seamContext !== undefined) {
                worker = createWorker({
                  store: controller,
                  saga,
                  worktrees: seamIsolation.worktrees,
                  context: seamContext,
                  runtime: seamRun,
                  ...(composedGates === undefined ? {} : { gates: composedGates }),
                  // `R-73`: with a head reader the worker reads the attempt's head
                  // in the moment of the gates and pins them to it, instead of
                  // pinning the base commit the worktree was cut from. The same
                  // reader serves the gate port above, so the pin, the verdicts and
                  // the approval speak about one head. Without it the pin stays the
                  // durable registration, exactly as before the fix.
                  ...(options.gateHeadReader === undefined ? {} : { readHead: options.gateHeadReader }),
                  evidence: artifacts,
                  // T08-C: the wait store the worker persists a yielded turn into,
                  // and the decision reader it takes the wait's deadline from.
                  // Without them a yield is refused (the attempt is not settled),
                  // which is why the production worker must be composed with both.
                  waits: () => waitStore,
                  readDecision: decisionId => attentionDecisionStore()?.getDecision(decisionId),
                  clock,
                })
              }
              const reviewMigration = createReviewClaimMigration({
                version: book.allocate({ key: REVIEW_CLAIM_ALLOCATION_KEY }),
              })
              reviewQueue = createReviewQueue({
                store: controller,
                graph,
                clock,
                migration: reviewMigration,
                // Step 7: the queue re-reads the reviewed head when an approval is
                // granted (`approveReview`), and a queue without a git port cannot
                // tell a current approval from a stale one. The port comes from the
                // same isolation seam the saga cuts worktrees with, so a deployment
                // that isolates attempts is exactly the one that can approve them.
                ...(seamIsolation === undefined ? {} : { git: seamIsolation.git }),
              })
              // Step 7: the production review path. Composed per leadership beside
              // the queue it rules on, and only where the deployment named the
              // evidence seam: a review requested on a package this root invented
              // would be evidence of nothing.
              reviewLaunch = options.reviewEvidence === undefined
                ? undefined
                : createReviewLaunch({
                    store: () => controller,
                    graph,
                    queue: () => reviewQueue,
                    evidence: () => options.reviewEvidence,
                    clock,
                    ...(diagnostics ? { diagnostics: true } : {}),
                  })
              if (diagnostics) {
                process.stderr.write(
                  reviewPathMissingSeams.length === 0
                    ? 'dsh-mywork: review path composed\n'
                    : `dsh-mywork: review path not composed (missing-seams): ${reviewPathMissingSeams.join(', ')}\n`,
                )
              }
              // Step 9 (`R-81в`): the retry after a rejection. It exists only where the
              // review path does — a rejection is what registers the successor it runs —
              // and it is deliberately **not** routed through the §9 claim: a claim
              // would settle the registered successor as `stale` and mint a second
              // attempt, which is the doubling `R-81в` forbids.
              rejectContinuation = reviewLaunch === undefined || attemptLaunch === undefined
                ? undefined
                : createRejectContinuation({
                    store: () => controller,
                    graph,
                    attempts: () => attemptLaunch,
                    review: () => reviewLaunch,
                    clock,
                    ...(diagnostics ? { diagnostics: true } : {}),
                  })
              // T05-D1: the autonomous reviewer, composed where the review path is and
              // the deployment provided a session runtime for it. The reviewer's grant
              // and preset are its declared blueprint's, read per call, so a declaration
              // changed meanwhile is the one that is used.
              const reviewRun = options.reviewRun
              reviewRunner = reviewLaunch === undefined || reviewRun === undefined
                ? undefined
                : createReviewRunner({
                    store: () => controller,
                    queue: () => reviewQueue,
                    launch: () => reviewLaunch,
                    // T05-D2b: the durable attention/decision carrier a failed or
                    // escalated review leaves its evidence through. Production always
                    // composes it; the runner keeps the pre-D2b behaviour without one.
                    escalation: reviewEscalation,
                    book: reviewRun.book,
                    runs: reviewRun.runs,
                    requests: reviewRun.requests,
                    reviewer: (agentId, blueprintId) => {
                      const agent = teamState?.agents().find(candidate =>
                        candidate.identity.id === agentId && candidate.blueprint.id === blueprintId)
                      return agent === undefined
                        ? undefined
                        : {
                            permissions: agent.blueprint.permissions,
                            ...(agent.blueprint.preset === undefined ? {} : { preset: agent.blueprint.preset }),
                          }
                    },
                    artifact: ref => {
                      if (artifacts === undefined) throw new Error('the evidence store is not open')
                      return artifacts.get(ref).bytes
                    },
                    task: async taskId => {
                      const task = await graph.get(taskId)
                      return { title: task.title, ...(task.description === undefined ? {} : { description: task.description }) }
                    },
                    // §30: a rejection reopens the task only within its declared review loops.
                    budget: workspaceId => teamState?.workspaces().find(workspace => workspace.workspaceId === workspaceId)?.budget,
                    workspaceRoot: async workspaceId => {
                      const source = options.schedulerStateSources?.workspaces
                      if (source !== undefined) {
                        try {
                          const fromSource = (await source.read())?.find(workspace => workspace.workspaceId === workspaceId)?.root
                          if (fromSource !== undefined) return fromSource
                        } catch {
                          // Fall back to teamState below when declared source throws.
                        }
                      }
                      return teamState?.workspaces().find(workspace => workspace.workspaceId === workspaceId)?.root
                    },
                    ...(options.gateHeadReader === undefined ? {} : { readHead: options.gateHeadReader }),
                    controllerEpoch: () => (runtime?.lifecycle.isWriter() === true ? runtime.info().epoch : undefined),
                    leaseMs: options.attemptLeaseMs ?? DEFAULT_ATTEMPT_LEASE_MS,
                    clock,
                  })
              // Step 7 / T05-D2a: the integrator, composed where the deployment's
              // human-gate pair and its isolation exist. It is rebuilt per leadership
              // like every other subsystem, and it is the **only** path to `done`
              // (`core/src/task.ts:59`). A missing half of the gate or the checkout
              // means nothing is composed: an integration that cannot report a
              // conflict, or land through a checkout it does not have, must not run,
              // so its absence is reported rather than repaired.
              integration = seamIsolation === undefined
                || integrationAttentionPort === undefined
                || integrationApprovalPort === undefined
                ? undefined
                : createIntegrationComposition({
                    controllerEpoch: integrationGateEpoch,
                    store: () => controller,
                    graph,
                    queue: () => reviewQueue,
                    git: () => seamIsolation.git,
                    gates: () => composedGates,
                    attention: integrationAttentionPort,
                    approval: integrationApprovalPort,
                    // T09 (plan 26 §B4, ADR028): the completion gate is *always*
                    // composed here, over the evidence store this deployment opens.
                    // Omitting it would be a composition that can integrate but
                    // never honestly finish, so it is passed unconditionally rather
                    // than behind the optional seams above.
                    finishCriteria: createEvidenceFinishCriteria({
                      store: () => controller,
                      // Full T09 (plan 28 §D2): the acceptance projection reads the
                      // task's newest `work-acceptance` decision through the T07-C
                      // decision store, and the clock makes a past-deadline pending
                      // decision report `expired` before the expiry sweep writes it.
                      decisions: store => createHumanDecisionStore({
                        store,
                        clock,
                        currentEpoch: integrationGateEpoch,
                      }),
                      clock,
                      // D-31-5: verification-name enforcement is global and on by
                      // default; a deployment that needs the historical two-field
                      // path opts out explicitly with `enforceVerification: false`.
                      enforceVerification: options.enforceVerification !== false,
                    }),
                    // Full T09 (plan 28 §D1/D2): the non-Git completion path's two
                    // ports, composed unconditionally and asserted where they are
                    // wired. The acceptance is the separate human question of an
                    // `always` work type; the publication is the immutable effect the
                    // finalize re-reads. Both resolve the store per call.
                    acceptance: workAcceptance,
                    publication: artifactPublication,
                    clock,
                    // The number the allocator handed this schema in this database,
                    // read back rather than typed: the migration list above is what
                    // applies it, and allocation is idempotent per key.
                    integrationSchemaVersion: () => book.allocate({ key: INTEGRATION_ALLOCATION_KEY }),
                    // The common checkout the attempt's branch lands in, and the
                    // registrations its worktree was cut through (`E-26`).
                    checkout: seamIsolation.repository,
                    worktrees: seamIsolation.worktrees,
                    ...(diagnostics ? { diagnostics: true } : {}),
                  })
              // T05-D2a: the reconciliation pass that carries an approved review
              // into the integrator and resumes the operations a human gate or a
              // crash left open. Composed beside the four things it reads — the
              // store, the graph, the review queue and the integration — and dropped
              // with them in `clearComposition`; its counters are the evidence a
              // deployment reads to see that the pass ran (`integrationContinuation`).
              integrationContinuation = integration === undefined || reviewQueue === undefined
                ? undefined
                : createIntegrationContinuation({
                    store: () => controller,
                    graph,
                    queue: () => reviewQueue,
                    integration: () => integration,
                    clock,
                    controllerEpoch: integrationGateEpoch,
                    ...(diagnostics ? { diagnostics: true } : {}),
                  })
              // T08-E: the evidence-bound recovery of an integration the deployment
              // settled in `needs-attention`. It needs the same coupling the
              // integrator does (isolation, ledger, gate pair) plus the integrator's
              // own recovery verb; absent those, the application refuses the command
              // as a surface that was never composed.
              integrationResume = integration === undefined
                || integrationApprovalPort === undefined
                || seamIsolation === undefined
                ? undefined
                : createIntegrationResume({
                    store: () => controller,
                    graph,
                    git: () => seamIsolation.git,
                    worktrees: seamIsolation.worktrees,
                    checkout: seamIsolation.repository,
                    approval: integrationApprovalPort,
                    resume: { resumeIntegration: command => integration!.resumeIntegration(command) },
                    clock,
                    currentEpoch: integrationGateEpoch,
                  })
              // T08-B: the operator's stop-and-cancel surface. Every seam is a
              // resolver, so a deployment that composes no saga or no run port
              // answers `available() === false` with the concrete reason instead of
              // pretending the command exists.
              operator = createOperatorCommands({
                store: () => controller,
                graph: () => graph,
                currentEpoch: integrationGateEpoch,
                saga: () => saga,
                stops: () => stopIntents,
                runs: () => options.attemptRun,
                queue: () => reviewQueue,
                decisions: () => humanDecisions,
                integration: () => integration,
                git: () => seamIsolation?.git,
                liveness: () => options.agentLiveness,
                checkout: () => seamIsolation?.repository,
                launch: () => attemptLaunch,
                clock,
                ...(diagnostics ? { diagnostics: true } : {}),
              })
              // T08-D: the pass that delivers an answered decision to the session
              // that owed it. Its wait-continuation seam is composed below (T08-C),
              // so a delivered answer resumes a waiting attempt; its capacity seam
              // stays absent until a deployment implements
              // `DecisionDeliveryCapacityPort`, and a waiting delivery then defers,
              // never fails, because a human's answer is not lost by a missing seam.
              deliveryPass = createDecisionDeliveryPass({
                store: () => controller,
                runtime: () => options.agentRuntime?.(),
                graph,
                readHead: readDecisionHead,
                clock,
                currentEpoch: integrationGateEpoch,
                // T08-C: the one continuation action a `waiting-human` answer
                // needs — resume the attempt, then start its observer, in that
                // order. A delivery pass without this seam defers a waiting
                // delivery instead of failing it.
                waitContinuation: createWaitContinuation({
                  store: () => controller,
                  waits: () => waitStore,
                  decisions: () => attentionDecisionStore(),
                  launch: () => attemptLaunch,
                  clock,
                  trackWork: work => runtime?.trackWork(work),
                }),
                ...(diagnostics ? { diagnostics: true } : {}),
              })
              // T08-C: the waiting-human lifecycle. Renew/adopt durable waits, and
              // settle the gates whose deadline passed into `timed-out` + the
              // catalogue's existing deadline reason.
              humanWait = createHumanWait({
                store: () => controller,
                waits: () => waitStore,
                saga: () => saga,
                graph: () => graph,
                controllerEpoch: integrationGateEpoch,
                clock,
                deliveryPass: () => deliveryPass,
                decisions: () => attentionDecisionStore(),
              })
              // The team state the scheduler projection reads workspaces and
              // identities from. Its tables were created by the allocated
              // `team-state` migration when this database opened, so the store
              // works over the same handle the rest of this root composes over;
              // it is rebuilt on every open and dropped again in
              // `clearComposition`, because a closed database must never read as
              // declared-but-empty team state.
              teamState = createTeamStateStore(controller)
              // The durable binding between a live session and the identity it
              // was mounted from. Its table was created by the allocated
              // `instance-binding` migration when this database opened, so the
              // store works over the same handle as the rest of this root; it is
              // rebuilt on every open and dropped again in `clearComposition`,
              // because a closed database must never read as "no instances run".
              instanceBindings = createInstanceBindingStore(controller, { clock })
              // A writer's epoch is this leadership's only while the durable lease
              // still names it: a lease that expired or was taken over keeps the
              // remembered epoch until a heartbeat notices, and a declaration must
              // not commit in that window (`ControllerLifecycle.isWriter`).
              const leadingEpoch = (): ControllerEpoch | undefined =>
                runtime?.lifecycle.isWriter() === true ? runtime.info().epoch : undefined
              // The declarations are written through the same handle, under the
              // epoch of this leadership, and the models a role names are checked
              // against the catalog the deployment mounted, resolved per call.
              declarations = createTeamDeclarationWriter({
                store: controller,
                clock,
                currentEpoch: leadingEpoch,
                catalog: () => {
                  const resolved = adapters?.resolve<ModelCatalogPort>('model-catalog')
                  return resolved?.ok === true ? resolved.adapter : undefined
                },
              })
              configLayers = createConfigLayerWriter({
                store: controller,
                clock,
                currentEpoch: leadingEpoch,
              })
              up.set('evidence', subsystem('evidence', () => undefined))
              return controller
            },
            close: (stores: ControllerStores<MyWorkStore>): void => {
              closeQuietly(stores.controller)
              closeQuietly(stores.registry)
            },
          },
          // §16.1: the state is reconciled before the first admission, never
          // after. The line reports what the pass *found* — the staged plan
          // operations, the open sagas, and the stale controller lease the
          // acquisition already superseded — and the report below states what the
          // pass *did*, which is the definition the lifecycle reads
          // (`lease/src/lifecycle.ts:56-61`).
          reconcile: async (stores: ControllerStores<MyWorkStore>, leadership) => {
            await options.modelRequestCalls?.recoverCalls()
            const pendingOperations = plans().pending().length
            const openClaims = saga?.openIntents().length ?? 0
            if (diagnostics) {
              process.stderr.write(
                `dsh-mywork: reconciled ${stores.controller.path}: ${String(pendingOperations)} staged operation(s), `
                + `${String(openClaims)} open claim(s), ${String(leadership.staleLeasesReclaimed)} stale lease(s)\n`,
              )
            }
            const recovery = await recoverUnfinishedWork()
            headRepair = Object.freeze({
              headsHealed: recovery.headsHealed,
              headsUnwitnessed: recovery.headsUnwitnessed,
            })
            return Object.freeze({
              operations: recovery.operations,
              leases: leadership.staleLeasesReclaimed + recovery.leases,
            })
          },
          // ADR020: a staged plan mutation that has not settled keeps the gate
          // closed, and the row — not a flag — is what says so. The hold is read
          // through the plan store's own façade; the installation is consulted as
          // a whole, because this controller has exactly one admission gate.
          admissionHold: () => {
            openHold = plans().openHold()
            return openHold !== undefined
          },
          // Shutdown step one: nothing may resolve a port this root is about to
          // take down. The durable gate is closed by the lease disposal in step
          // three, which is why the work started meanwhile is awaited in between.
          closeAdmission: () => {
            for (const handle of handles) handle.unregister()
            handles = []
          },
          // Shutdown step two: the scheduler's own stop waits for the tick that is
          // running and for every tick already queued behind it. Disarming through
          // the arming that owns it is what records that it happened.
          settle: async () => {
            await arming?.disarm('stopped')
          },
          // Shutdown step three, before the runtime releases the lease: the
          // subsystems stop in reverse dependency order.
          release: async () => {
            for (const name of [...MY_WORK_SUBSYSTEM_ORDER].reverse()) {
              if (name === 'lease') continue
              await up.get(name)?.dispose()
            }
          },
          ...(options.heartbeatIntervalMs === undefined
            ? {}
            : { heartbeatIntervalMs: options.heartbeatIntervalMs }),
        })
        // The lease is released by the runtime's own release step, after this
        // root's subsystems stopped. Registering the same idempotent call here
        // keeps one owner per subsystem in the list the host observes.
        const leaseRuntime = runtime
        up.set('lease', subsystem('lease', () => leaseRuntime.lifecycle.dispose()))

        const info = await runtime.activate()
        if (info.phase === 'active') {
          const expired = humanDecisions.expire(
            defineOperationMeta({ operationId: 'human-decisions:expire', correlationId: 'human-decisions' }),
          )
          const expiredDecisions = expired.ok ? expired.value : undefined
          scheduler = createScheduler({ state, admit, clock, safety: safetyForward })
          up.set('planner', subsystem('planner', () => undefined))
          up.set('execution', subsystem('execution', () => undefined))
          // §16.1: the catalog is observed, then the safety timer is armed — the
          // startup reconcile reads the world once before the first decision, and
          // the timer covers the events nobody delivered (§16.2). Arming is
          // conditional and never fatal: a deployment whose observation is
          // incomplete is not armed at all (a timer that could only fail is the
          // failure it would produce), and every other refusal is bounded by the
          // runtime's own consecutive-failure limit rather than turned into an
          // `app.start()` that cannot complete.
          const schedulerRuntime = scheduler
          const armingRuntime = createSchedulerArming({
            scheduler: schedulerRuntime,
            state,
            catalog,
            bindings: () => instanceBindings,
            liveness: () => options.agentLiveness,
            missingSeams: () => strandingSeams,
            clock,
            ...(diagnostics ? { diagnostics: true } : {}),
          })
          arming = armingRuntime
          up.set('scheduler', subsystem('scheduler', () => armingRuntime.disarm('stopped')))
          publish()
          await armingRuntime.arm()
          // T05-D1: the review runs a previous process left are finished — a bound
          // session is adopted, a recorded verdict is ruled, and one that never
          // bound its session (so never prompted the model) is started again. Their
          // reviews are no longer queued, so no admission would ever reach them.
          // Under an admission hold no new session starts; `resumeAdmission` runs
          // the pass again. Tracked, not awaited: an adopted session may still be
          // thinking.
          const openRunner = reviewRunner
          if (openRunner !== undefined) runtime.trackWork(openRunner.reconcile({ admitting: runtime.admitting }))
          // T05-D2a: and the integrations a previous process left waiting (or the
          // approved reviews this deployment may now start) are picked up by the
          // same tracked pass. Its activation run is the reason an approval filed
          // before a restart is read again without waiting for the first tick.
          const openContinuation = integrationContinuation
          if (openContinuation !== undefined) {
            runtime.trackWork(openContinuation.reconcile({ admitting: runtime.admitting }))
          }
          // T08-B/C/D: the operator stop recovery, the human waits and the
          // decision-answer deliveries a previous process left open are picked up
          // by the same tracked activation passes.
          const openOperator = operator
          if (openOperator !== undefined) {
            runtime.trackWork(openOperator.reconcile(defineOperationMeta({
              operationId: 'operator:reconcile:activation',
              correlationId: 'operator',
            })))
          }
          const openWait = humanWait
          if (openWait !== undefined) {
            runtime.trackWork(openWait.reconcile(defineOperationMeta({
              operationId: 'human-wait:reconcile:activation',
              correlationId: 'human-wait',
            }), expiredDecisions))
          }
          const openDelivery = deliveryPass
          if (openDelivery !== undefined) {
            runtime.trackWork(openDelivery.reconcile({ admitting: runtime.admitting }))
          }
        }
      } catch (error) {
        // A start that failed halfway must not leave a lease, a store handle, or
        // a half-composed subsystem behind: the next attempt is a fresh one. The
        // traces are captured first, because they are the evidence of how far the
        // activation got before it failed.
        captureTraces()
        try {
          await shutdownOnce()
        } catch {
          // The activation failure is the one to report; a shutdown that failed
          // on top of it has already been recorded in the shutdown trace.
        } finally {
          // Cleared only once the unwind has finished (R-59): clearing the flag
          // first is what let a concurrent start compose while this call was
          // still taking the old composition apart.
          started = false
        }
        throw error
      } finally {
        captureTraces()
        releaseTurn()
      }
    },

    async stop(): Promise<void> {
      if (!started && teardown === undefined) return
      started = false
      // The same chain as `start()` (R-59): a stop that arrived while a start was
      // still unwinding has to wait for it, or it would close a composition the
      // start is about to finish building.
      const turn = lifecycleChain
      let releaseTurn: () => void = () => undefined
      lifecycleChain = new Promise<void>(resolve => {
        releaseTurn = resolve
      })
      try {
        await turn
        await shutdownOnce()
      } finally {
        releaseTurn()
      }
    },

    trackWork(work: Promise<unknown>): void {
      if (runtime === undefined) {
        throw new ControllerRuntimeError(
          'not-active',
          'dsh-mywork: only a started controller can register in-flight work',
        )
      }
      runtime.trackWork(work)
    },

    async resumeAdmission(): Promise<ControllerLifecycleInfo> {
      if (runtime === undefined) {
        throw new ControllerRuntimeError(
          'not-active',
          'dsh-mywork: only a started controller can resume admission',
        )
      }
      const info = await runtime.resumeAdmission()
      openHold = undefined
      // The review runs a hold deferred start now, not at the next safety tick.
      const openRunner = reviewRunner
      if (openRunner !== undefined && runtime.admitting) runtime.trackWork(openRunner.reconcile({ admitting: true }))
      // T05-D2a: the same for the integration continuation — the hold deferred both
      // the starts of approved reviews and the resume of waiting operations; one
      // pass now is the tick that would otherwise have done it. Only starts are
      // gated by admission, which the pass itself reads from `admitting`.
      const openContinuation = integrationContinuation
      if (openContinuation !== undefined && runtime.admitting) {
        runtime.trackWork(openContinuation.reconcile({ admitting: true }))
      }
      // T08: a hold deferred the stop recovery and the deliveries too; one pass
      // now is the tick that would otherwise have done it.
      const openOperator = operator
      if (openOperator !== undefined && runtime.admitting) {
        runtime.trackWork(openOperator.reconcile(defineOperationMeta({
          operationId: 'operator:reconcile:resume',
          correlationId: 'operator',
        })))
      }
      const openDelivery = deliveryPass
      if (openDelivery !== undefined && runtime.admitting) {
        runtime.trackWork(openDelivery.reconcile({ admitting: true }))
      }
      return info
    },
  }
}
