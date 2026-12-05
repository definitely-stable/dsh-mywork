/**
 * Host entry of the MyWork controller plugin.
 *
 * `apply` publishes two services on the host context — `myworkController` (the
 * control-plane snapshot) and `myworkAdapters` (the adapter registry of §44) —
 * and registers the shutdown effects that settle them when the plugin unloads.
 * The package is a DSH bundle: `cordis.patch.yml` inserts this row into any
 * profile that lists `@dsh-mywork/controller`.
 * @module @dsh-mywork/controller
 */

import { readFileSync } from 'node:fs'

import { Service, type Context } from '@deepseek-ai/cordis'

import {
  createAdapterRegistry,
  type AdapterCapabilityManifest,
  type AdapterKey,
  type AdapterKind,
  type AdapterRegistration,
  type AdapterRegistrationHandle,
  type AdapterRegistry,
  type AdapterRegistryObserver,
  type AdapterRequirement,
  type AdapterResolution,
  type MyWorkAdapters,
} from '@dsh-mywork/adapter-sdk'
import {
  MYWORK_ADAPTERS_SERVICE,
  MYWORK_CLOCK_SERVICE,
  MYWORK_CONTROLLER_SERVICE,
  type AgentRuntimePort,
  type AttemptRunPort,
  type AttemptRunYieldProbe,
  type ClockPort,
  type ControllerInfo,
  type DiagnosticReport,
  type ModelRateTable,
  type MyWorkController,
  type TaskGraphPort,
} from '@dsh-mywork/contracts'
import {
  boardMoves,
  controllerInfo,
  controllerUptimeMs,
  initialControllerState,
  knownAmount,
  mountController,
  mountDiagnostic,
  resolveControllerConfig,
  stopController,
  stopDiagnostic,
  systemClock,
  type ControllerConfig,
  type ControllerState,
} from '@dsh-mywork/core'
import { readGatePolicies } from '@dsh-mywork/gate-runner'
import { readAttempt } from '@dsh-mywork/execution'
import { readSqliteRuntime, resolveMyWorkLayout, type MyWorkStore } from '@dsh-mywork/storage'
import { mountModelCatalog, mountModelCatalogWhenLlmReady } from './model-catalog.ts'
import { operationalDiagnostics } from './doctor.ts'
import {
  profileFingerprintDrift,
  readProfileFingerprint,
  type ProfileFingerprint,
} from './profile-fingerprint.ts'
import {
  DSH_AGENT_RUNTIME_KIND,
  SESSION_QUERY_DIAGNOSTICS_CODES,
  collectSessionQueryDiagnostics,
  mountDshRuntime,
  resolveDshAgentLiveness,
  sessionQueryDiagnosticsDisabled,
  type DshRuntimeMount,
  type DshRuntimeRefusal,
  type SessionQueryDiagnosticsReport,
} from './dsh-session.ts'
import { createProductionIsolation, readAttemptIsolationConfig } from './attempt-isolation.ts'
import { createAttemptContextPort } from './attempt-context.ts'
import { resolvedTokenMeter } from './budget-meter.ts'
import { createProductionReviewEvidence } from './review-evidence.ts'
import {
  createAttemptRunCheckpointStore,
  createAttemptRunPort,
  type AttemptRunCheckpointStore,
  type AttemptRunSessionBook,
} from './attempt-run.ts'
import { createModelRequestLedger, mountModelRequestGuard, readModelRates, type ModelRequestHost } from './model-request.ts'
import { readCompletedModelRequests } from './model-request-recovery.ts'
import type { AttentionCommands } from './attention-commands.ts'
import { createReviewRunBook, mountReviewVerdictTool, type ReviewVerdictToolHost } from './review-run.ts'
import { workspaceFromRow } from './team-state.ts'
import { TEAM_WORKSPACE_FIELDS, TEAM_WORKSPACE_TABLE } from './team-state-schema.ts'
import { createMyWorkApplication } from './app.ts'
import { BOARD_OPERATION_RETENTION_MS, createBoardCommandService, type BoardCommandService } from './board-commands.ts'
import { BOARD_FRESH_MS, BOARD_READ_TIMEOUT_MS, BOARD_TIMER_MAX_MS, createBoardReadService, isTimerBudget } from './board-read.ts'
import { createBoardEvidenceReader, type BoardEvidenceReads } from './board-facts.ts'
import { createBoardPersistence, type BoardPersistence, type BoardStoreBackend } from './board-store.ts'
import { checkInvariants, invariantError, type InvariantReport } from './invariant.ts'
import {
  createBoardRouteSet,
  type BoardRouteConnection,
  type BoardWebRoute,
  type EvidencePublishCommandHandler,
  type WorkAcceptanceRerequestHandler,
} from './web-routes.ts'
import type { HumanDecisionCommands } from './human-decision-commands.ts'
import { createAttemptRunYieldProbe } from './human-wait.ts'
import type { DecisionDeliveryReads } from './decision-delivery.ts'

/** The composition root and the database schema it owns, as this package's surface. */
export {
  MYWORK_DATABASE_MIGRATIONS,
  adoptedAllocations,
  createMyWorkApplication,
  myworkDatabaseMigrations,
  type MyWorkApplication,
  type MyWorkApplicationOptions,
  type MyWorkIntegrationContinuationSurface,
  type MyWorkIntegrationSurface,
  type MyWorkReviewPathSurface,
  type MyWorkSubsystem,
  type MyWorkSubsystemName,
} from './app.ts'

/**
 * The step-7 production review path: a settled attempt becomes a queued review,
 * and a ruling becomes an approval or a rejection (`E-19`…`E-24`).
 */
export {
  REVIEW_EVENT_BY_OUTCOME,
  REVIEW_LAUNCH_CAPACITY,
  createReviewLaunch,
  type ReviewEvidencePort,
  type ReviewEvidenceRequest,
  type ReviewLaunch,
  type ReviewLaunchDeps,
  type ReviewLaunchOutcome,
  type ReviewLaunchRecord,
  type ReviewLaunchStats,
  type ReviewRuleRequest,
  type ReviewSettleRequest,
} from './review-launch.ts'

/** Controller-owned projection that feeds one deterministic scheduler tick. */
export {
  SCHEDULER_STATE_REQUIRED_SOURCES,
  createSchedulerStateProjection,
  type SchedulerCatalogObservationSource,
  type SchedulerProjectionSource,
  type SchedulerStateProjection,
  type SchedulerStateProjectionDeps,
  type SchedulerStateProjectionSources,
  type SchedulerStateSourceName,
} from './scheduler-state.ts'

/** Explicit I/O boundary that refreshes and caches the model catalog. */
export {
  EMPTY_CATALOG_SNAPSHOT,
  createCatalogObservation,
  type CatalogObservation,
} from './catalog-observation.ts'

/** Read-only mapping from the durable review queue into scheduler candidates. */
export {
  createReviewSchedulerSource,
  type ReviewSchedulerSource,
} from './review-scheduler-source.ts'

/** The durable authority of the declared teams and the scheduler sources over it. */
export {
  createTeamStateStore,
  type TeamStateStore,
  type TeamStateStoreOptions,
} from './team-state.ts'

/** The allocated migration that creates the team-state tables (F-63). */
export {
  TEAM_STATE_ALLOCATION_KEY,
  HARNESS_POLICY_CHECK,
  TEAM_STATE_SCHEMA_NAME,
  TEAM_AGENT_FIELDS,
  TEAM_AGENT_TABLE,
  TEAM_WORKSPACE_FIELDS,
  TEAM_WORKSPACE_TABLE,
  createTeamStateMigration,
} from './team-state-schema.ts'

/** The workspace and agent projections over the durable team state. */
export {
  createAgentSchedulerSource,
  createInstanceSchedulerSource,
  createWorkspaceSchedulerSource,
  type InstanceSchedulerSource,
  type InstanceSourceDeps,
  type InstanceSourceDiagnostics,
} from './scheduler-sources.ts'

/** The durable session↔identity binding and the producer vocabulary of §15 states. */
export {
  INSTANCE_BINDING_RECORD_FIELDS,
  INSTANCE_ID_PREFIX,
  RESOURCE_STATE_PRODUCERS,
  createInstanceBindingStore,
  instanceIdOf,
  type CloseInstanceBinding,
  type InstanceBindingRecord,
  type InstanceBindingStore,
  type InstanceBindingStoreOptions,
  type OpenInstanceBinding,
  type ReconcileInstanceBindings,
  type ResourceStateProducer,
  type TransitionInstanceBinding,
} from './instance-binding.ts'

/** The allocated migration that creates the instance-binding table (F-63). */
export {
  INSTANCE_BINDING_ALLOCATION_KEY,
  INSTANCE_BINDING_FIELDS,
  INSTANCE_BINDING_SCHEMA_NAME,
  INSTANCE_BINDING_TABLE,
  createInstanceBindingMigration,
} from './instance-binding-schema.ts'

/** Liveness of the platform's live agents, as the instances projection reads it. */
export {
  createAgentLivenessPort,
  type AgentLivenessPort,
  type AgentLivenessSource,
  type LiveAgentRef,
} from './agent-liveness.ts'

/**
 * Step 9 (`R-81в`): the path the retry after a rejection takes.
 *
 * The module is reached through this barrel only — `tsdown` bundles what the entry
 * reaches, so an unexported module is absent from `lib/index.js` rather than merely
 * private, and a consumer could not tell the difference from a missing feature.
 */
export {
  CONTINUATION_OPERATION_PREFIX,
  REJECT_CONTINUATION_CAPACITY,
  REJECT_CONTINUATION_CODES,
  REJECT_CONTINUATION_CORRELATION_ID,
  REJECT_OPERATION_PREFIX,
  createRejectContinuation,
  type RejectContinuation,
  type RejectContinuationDeps,
  type RejectContinuationOutcome,
  type RejectContinuationRecord,
  type RejectContinuationStats,
} from './reject-continuation.ts'

/** The deployment modes, the client layer, and the one graceful shutdown (E-44). */
export {
  MYWORK_DEPLOYMENT_MODES,
  MYWORK_SHUTDOWN_STEPS,
  createClientSessions,
  createGracefulShutdown,
  resolveMyWorkDeployment,
  type MyWorkClientSession,
  type MyWorkClientSessions,
  type MyWorkDeployment,
  type MyWorkDeploymentMode,
  type MyWorkGracefulShutdown,
  type MyWorkGracefulShutdownOptions,
  type MyWorkShutdownEntry,
  type MyWorkShutdownProbe,
  type MyWorkShutdownStep,
  type ResolveMyWorkDeploymentOptions,
} from './deployment.ts'

/** The typed failures of the controller runtime (MW-028). */
export {
  CONTROLLER_RUNTIME_ERROR_CODES,
  ControllerRuntimeError,
  isControllerRuntimeError,
  type ControllerRuntimeErrorCode,
  type ControllerRuntimeErrorOptions,
} from './errors.ts'

/** The clock-driven lease heartbeat (E-43). */
export {
  heartbeatIntervalMs,
  startControllerHeartbeat,
  type ControllerHeartbeat,
  type ControllerHeartbeatOptions,
  type HeartbeatLifecycle,
} from './heartbeat.ts'

/** The leadership runtime behind the composition root (E-42…E-45). */
export {
  MYWORK_STARTUP_STEPS,
  createControllerRuntime,
  type ControllerLeadershipObservation,
  type ControllerRuntime,
  type ControllerRuntimeOptions,
  type ControllerStartupEntry,
  type ControllerStartupStepName,
  type MyWorkRuntimeStorage,
} from './runtime-root.ts'

/** The migration-version allocator of the composition layer (F-63). */
export {
  MigrationAllocatorError,
  createMigrationAllocator,
  isMigrationAllocatorError,
  type Allocation,
  type AllocationAdoption,
  type MigrationAllocator,
  type MigrationAllocatorErrorCode,
  type MigrationAllocatorOptions,
  type MigrationRequest,
} from './migration-allocator.ts'

/** The §29 catalog binding the controller mounts, re-exported as its public surface. */
export {
  DSH_LLM_SERVICE,
  DSH_MODEL_CATALOG_ADAPTER_ID,
  DSH_MODEL_CATALOG_CAPABILITIES,
  DSH_MODEL_CATALOG_KIND,
  DshModelCatalog,
  mountModelCatalog,
  mountModelCatalogWhenLlmReady,
  type DshLlmRegistry,
} from './model-catalog.ts'

/** The §16.1 arming of the scheduler and the §16.2 event inventory. */
export {
  createSchedulerArming,
  type SchedulerArming,
  type SchedulerArmingDeps,
  type SchedulerArmingSnapshot,
  type SchedulerDisarmReason,
  type SchedulerSafetySnapshot,
} from './scheduler-arming.ts'
export {
  ADMISSION_JOURNAL_CAPACITY,
  createAdmissionJournal,
  type AdmissionJournal,
  type AdmissionJournalEntry,
  type AdmissionJournalStats,
} from './admission-journal.ts'
/** The §9 routing of a scheduler decision and the ADR020 gate it passes (step 4). */
export {
  ADMISSION_ROUTING_CAPACITY,
  ADMISSION_ROUTING_CODES,
  DEFAULT_ATTEMPT_LEASE_MS,
  createAdmissionRouting,
  schedulerClaimOperationId,
  type AdmissionRouteEntry,
  type AdmissionRouteOutcome,
  type AdmissionRouting,
  type AdmissionRoutingDeps,
  type AdmissionRoutingStats,
  type SchedulerClaimPort,
} from './admission-routing.ts'
export {
  SCHEDULER_EVENT_PRODUCERS,
  producedSchedulerEvents,
  unproducedSchedulerEvents,
  type SchedulerEventProducer,
} from './scheduler-events.ts'
/** The step-6 launch of one attempt (admission → worktree → context → session → settle). */
export {
  ATTEMPT_LAUNCH_CAPACITY,
  ATTEMPT_LAUNCH_CORRELATION_ID,
  ATTEMPT_LAUNCH_END_UNKNOWN_CODE,
  LAUNCH_EVENT_BY_OUTCOME,
  buildAttemptInstructions,
  createAttemptLaunch,
  frozenRevisionsOf,
  type AttemptLaunch,
  type AttemptLaunchDeps,
  type AttemptLaunchOutcome,
  type AttemptLaunchPrecheck,
  type AttemptLaunchRecord,
  type AttemptLaunchRequest,
  type AttemptLaunchStats,
  type AttemptResumeRequest,
} from './attempt-launch.ts'
/**
 * The step-7 composition of the integrator: the three ports the module declares,
 * built here, and the §16.2 event its finalization produces.
 */
export {
  INTEGRATION_CAPACITY,
  INTEGRATION_CORRELATION_ID,
  INTEGRATION_EVENT_BY_STATE,
  createEvidenceFinishCriteria,
  createIntegrationComposition,
  evaluateStoredVerifications,
  type EvidenceFinishCriteriaDeps,
  type IntegrationAttentionWriter,
  type IntegrationComposition,
  type IntegrationCompositionDeps,
  type IntegrationRecord,
  type IntegrationRunOutcome,
  type IntegrationStats,
  type StoredVerificationInput,
} from './integration.ts'
/**
 * The production human gate of the integration (`T05-D2a`): the approval port the
 * integrator files and reads through, built over the T07-C durable decision store.
 */
export {
  DEFAULT_INTEGRATION_APPROVAL_DEADLINE_MS,
  INTEGRATION_APPROVAL_CHOICES,
  INTEGRATION_APPROVAL_DECISION_PREFIX,
  INTEGRATION_APPROVAL_GATE,
  INTEGRATION_APPROVAL_REASON_REQUIRED,
  createIntegrationApproval,
  integrationApprovalDecisionId,
  type IntegrationApprovalDeps,
  type IntegrationDecisionStore,
} from './integration-approval.ts'
/**
 * The production carrier of the integrator's `needs-attention` record and its
 * conflict decision request (`T05-D2a`).
 */
export {
  INTEGRATION_ATTENTION_SCHEMA,
  INTEGRATION_CONFLICT_DECISION_PREFIX,
  INTEGRATION_CONFLICT_GATE,
  createIntegrationAttention,
  integrationConflictDecisionId,
  type IntegrationAttentionDeps,
} from './integration-attention.ts'
/**
 * The reconciliation pass that starts approved reviews and resumes open
 * integration operations (`T05-D2a`).
 */
export {
  DEFAULT_MAX_INTEGRATION_STARTS_PER_PASS,
  INTEGRATION_CONTINUATION_CAPACITY,
  INTEGRATION_CONTINUATION_CORRELATION_ID,
  INTEGRATION_OPERATION_PREFIX,
  createIntegrationContinuation,
  integrationOperationId,
  type IntegrationContinuation,
  type IntegrationContinuationDeps,
  type IntegrationContinuationOutcome,
  type IntegrationContinuationPass,
  type IntegrationContinuationRecord,
  type IntegrationContinuationStats,
} from './integration-continuation.ts'
/** The production worktree isolation of one deployment (§19, T05-A). */
export {
  ATTEMPT_BRANCH_PREFIX,
  ATTEMPT_WORKTREE_RETENTION_MS,
  ATTEMPT_WORKTREES_DIR_NAME,
  createDurableWorktreeRegistry,
  createProductionIsolation,
  readAttemptIsolationConfig,
  type AttemptIsolationConfig,
  type ProductionIsolation,
  type ProductionIsolationDeps,
} from './attempt-isolation.ts'
/** The production evidence door of the review path (§19, §32, T05-A). */
export {
  REVIEW_DIFF_CONTENT_TYPE,
  createProductionReviewEvidence,
  reviewDiffArtifactId,
  type ProductionReviewEvidenceDeps,
} from './review-evidence.ts'
/** The production attempt runtime: one `AttemptRunPort` over the platform's agent runtime. */
export {
  ATTEMPT_RUN_POLL_MS,
  createAttemptRunPort,
  createAttemptRunCheckpointStore,
  type AttemptRunCheckpoint,
  type AttemptRunCheckpointStore,
  type AttemptRunPortOptions,
  type AttemptRunSessionBook,
} from './attempt-run.ts'
/** The per-request §30 guard of MyWork sessions (T05-C). */
export {
  MODEL_REQUEST_ALLOCATION_KEY,
  MODEL_REQUEST_EVENTS_ALLOCATION_KEY,
  MODEL_REQUEST_EVENTS_SCHEMA_NAME,
  MODEL_REQUEST_PRICING_ALLOCATION_KEY,
  MODEL_REQUEST_PRICING_SCHEMA_NAME,
  MODEL_REQUEST_SCHEMA_NAME,
  MODEL_REQUEST_TABLE,
  MODEL_SESSION_TABLE,
  createModelRequestEventsMigration,
  createModelRequestLedger,
  createModelRequestMigration,
  createModelRequestPricingMigration,
  MODEL_REQUEST_ACCOUNTING_ALLOCATION_KEY,
  MODEL_REQUEST_ACCOUNTING_SCHEMA_NAME,
  createModelRequestAccountingMigration,
  readModelRequestBudgetProjection,
  modelRequestKey,
  mountModelRequestGuard,
  type ModelRequestEstimate,
  type ModelRequestHost,
  type ModelRequestLedger,
  type ModelRequestLedgerDeps,
  type ModelRequestMountDeps,
  type ModelRequestStep,
  type ModelRequestVerdict,
  type ModelUsageSettlement,
} from './model-request.ts'
export {
  MODEL_REQUEST_CALL_ALLOCATION_KEY, MODEL_REQUEST_CALL_SCHEMA_NAME, MODEL_REQUEST_CALL_TABLE,
  createModelRequestCallMigration, createModelRequestCalls,
  type ModelRequestCall, type ModelRequestCallIdentity, type ModelRequestCalls,
  type ModelRequestCallsDeps, type ModelRequestCallRecoveryProof, type ModelRequestCallDiagnostics,
} from './model-request-call.ts'
export { createSchedulerBudgetSource, type SchedulerBudgetSource } from './scheduler-budget.ts'
export { readCompletedModelRequests } from './model-request-recovery.ts'
export {
  ESCALATION_SWEEP_LIMIT,
  REVIEW_RUN_ALLOCATION_KEY,
  REVIEW_RUN_CAPACITY,
  REVIEW_RUN_ESCALATION_ALLOCATION_KEY,
  REVIEW_RUN_ESCALATION_SCHEMA_NAME,
  REVIEW_RUN_RETRYABLE_CODES,
  REVIEW_RUN_CORRELATION_ID,
  REVIEW_RUN_ID_PREFIX,
  REVIEW_RUN_LIVE_STATES,
  REVIEW_RUN_SCHEMA_NAME,
  REVIEW_RUN_TABLE,
  REVIEW_VERDICT_TOOL,
  createReviewRunBook,
  createReviewRunEscalationMigration,
  createReviewRunMigration,
  createReviewRunner,
  createReviewVerdictTool,
  mountReviewVerdictTool,
  parseReviewVerdict,
  renderReviewPrompt,
  reviewRunId,
  type ReviewRunBook,
  type ReviewRunEscalation,
  type ReviewRunRecord,
  type ReviewRunRow,
  type ReviewRunStats,
  type ReviewRunVerdict,
  type ReviewRunner,
  type ReviewRunnerDeps,
  type ReviewerDeclaration,
  type ReviewRunReconcileOptions,
} from './review-run.ts'
/** The schemas the composition allocates from the execution package (`T08-B/C`). */
export {
  ATTEMPT_WAIT_RECORD_SCHEMA_NAME,
  TASK_STOP_INTENT_SCHEMA_NAME,
} from '@dsh-mywork/execution'
/**
 * The production carrier of a failed or escalated review's durable attention and
 * human decision (`T05-D2b`).
 */
export {
  DEFAULT_REVIEW_ESCALATION_DEADLINE_MS,
  REVIEW_ATTENTION_SCHEMA,
  REVIEW_ESCALATION_ATTENTION_PREFIX,
  REVIEW_ESCALATION_AUDIT_PREFIX,
  REVIEW_ESCALATION_CHOICES,
  REVIEW_ESCALATION_DECISION_PREFIX,
  REVIEW_ESCALATION_OPERATION_PREFIX,
  REVIEW_ESCALATION_REASON_REQUIRED,
  createReviewEscalation,
  reviewAttentionArtifactId,
  reviewAttentionAuditId,
  reviewEscalationDecisionId,
  reviewEscalationOperationId,
  type ReviewAttentionRecord,
  type ReviewEscalationDecisionStore,
  type ReviewEscalationDeps,
  type ReviewEscalationFacts,
  type ReviewEscalationPort,
} from './review-escalation.ts'
/** The derived identities of one decision delivery (`T08-D`). */
export {
  ANSWER_DELIVERY_REQUEST_PREFIX,
  DECISION_DELIVERY_PREFIX,
  answerDeliveryRequestId,
  decisionDeliveryKey,
} from './decision-delivery-ids.ts'
/** The continuation text one answered decision owes its waiting session (`T08-D`). */
export {
  DECISION_DELIVERY_PROMPT_MAX_BYTES,
  digestOfAnswerContinuation,
  renderAnswerContinuation,
} from './decision-delivery-text.ts'
/** The decision-delivery schema (`T08-D`). */
export {
  DECISION_DELIVERY_ALLOCATION_KEY,
  DECISION_DELIVERY_SCHEMA_NAME,
  DECISION_DELIVERY_TABLE,
  createDecisionDeliveryMigration,
} from './decision-delivery-schema.ts'
/** The delivery store and the answer-transaction write (`T08-D`). */
export {
  DEFAULT_TASK_DELIVERY_LIMIT,
  createDecisionDeliveryStore,
  recordAnswerDelivery,
  type DecisionDeliveryAckInput,
  type ClaimedDecisionDelivery,
  type DecisionDeliveryClaimRequest,
  type DecisionDeliveryDeferInput,
  type DecisionDeliveryStore,
  type DecisionDeliveryTerminalInput,
  type DecisionDeliveryWriteContext,
} from './decision-delivery-store.ts'
/** Capacity reacquisition for a waiting answer's continuation (`T08-D`). */
export {
  type DecisionDeliveryCapacityPort,
  type DecisionDeliveryCapacityRequest,
  type DecisionDeliveryLease,
} from './decision-delivery-capacity.ts'
/** The decision-answer delivery pass (`T08-D`). */
export {
  DECISION_DELIVERY_ATTENTION_SCHEMA,
  DECISION_DELIVERY_CAPACITY,
  DECISION_DELIVERY_CORRELATION_ID,
  DECISION_DELIVERY_OPERATION_PREFIX,
  DEFAULT_DELIVERY_BATCH,
  DEFAULT_DELIVERY_CLAIM_LEASE_MS,
  DEFAULT_DELIVERY_PROBE_BACKOFF_MS,
  DEFAULT_DELIVERY_PROBE_BATCH,
  DEFAULT_DELIVERY_PROBE_EVENT_LIMIT,
  DEFAULT_DELIVERY_PROBE_HORIZON_MS,
  DEFAULT_DELIVERY_SCAN_LIMIT,
  createDecisionDeliveryPass,
  type DecisionDeliveryLimits,
  type DecisionDeliveryOutcome,
  type DecisionDeliveryPass,
  type DecisionDeliveryPassDeps,
  type DecisionDeliveryReads,
  type DecisionDeliveryRecord,
  type DecisionDeliveryStats,
  type DecisionDeliverySurface,
  type DecisionDeliveryWaitContinuation,
  type DecisionDeliveryWaitRequest,
} from './decision-delivery.ts'
/** The rebuild migration that makes an integration terminally `cancelled` (`T08-B`). */
export {
  INTEGRATION_CANCEL_SCHEMA_NAME,
  createIntegrationCancelledMigration,
} from './integration-cancel-schema.ts'
/**
 * The rebuild migration that admits the non-Git integration strategies and the
 * nullable Git binding (full T09, plan 28 §D1/D3).
 */
export {
  INTEGRATION_WORK_TYPES_ALLOCATION_KEY,
  INTEGRATION_WORK_TYPES_SCHEMA_NAME,
  createIntegrationWorkTypesMigration,
} from './integration-strategies-schema.ts'
/** The stop-and-cancel engine and its restart recovery pass (`T08-B`). */
export {
  ABORT_OBSERVATION_REASON,
  INTEGRATION_CANCEL_MANIFEST_PREFIX,
  NON_GIT_BARRIER_REASON,
  RECONCILIATION_DIVERGENCE_REASON,
  STOP_ESCALATION_REASON,
  TASK_STOP_CORRELATION_ID,
  TASK_STOP_TIMEOUT_MS,
  createTaskStopEngine,
  type AttemptLaunchLiveness,
  type TaskStopDeps,
  type TaskStopEngine,
  type TaskStopReconcilePass,
} from './task-stop.ts'
/** The operator command surface behind HTTP/CLI (`T08-B`). */
export {
  createOperatorCommands,
  type OperatorAvailability,
  type OperatorCommandDeps,
  type OperatorCommands,
} from './operator-commands.ts'
/** The board's durable attention facts (`T08-A2`). */
export {
  attentionFactsOf,
  createAttentionReader,
  type AttentionRead,
  type AttentionReader,
  type AttentionReaderSources,
} from './board-attention.ts'
/** The board's batched authoritative facts and on-demand evidence body read (`T10`). */
export {
  BOARD_EVIDENCE_ID_MAX_LENGTH,
  BOARD_EVIDENCE_KINDS,
  BOARD_EVIDENCE_MAX_BYTES,
  createBoardEvidenceReader,
  createBoardFactsReader,
  type BoardEvidenceBody,
  type BoardEvidenceOutcome,
  type BoardEvidenceReaderOptions,
  type BoardEvidenceReads,
  type BoardEvidenceRefusal,
  type BoardEvidenceRequest,
  type BoardFactsReader,
  type BoardFactsSources,
} from './board-facts.ts'
/** The operator's resolve-attention command surface (`T08-A1`). */
export {
  ATTENTION_RESOLUTION_SCHEMA,
  createAttentionCommands,
  type AttentionCommands,
  type AttentionCommandsOptions,
} from './attention-commands.ts'
/** The HTTP adapter of the resolve-attention command (`T08-F`). */
export {
  BOARD_ATTENTION_RESOLVE_PATH,
  createAttentionRoutes,
  type AttentionRoutesOptions,
} from './attention-routes.ts'
/** The HTTP read of one decision's delivery row (`T08-D`). */
export {
  DECISION_DELIVERY_PATH,
  createDecisionDeliveryRoutes,
  type DecisionDeliveryRoutesOptions,
} from './decision-delivery-routes.ts'
/** The evidence-bound recovery of an integration from `needs-attention` (`T08-E`). */
export {
  INTEGRATION_RESUME_CAPACITY,
  INTEGRATION_RESUME_SCHEMA,
  createIntegrationResume,
  type IntegrationReconciliation,
  type IntegrationResumeCommand,
  type IntegrationResumeDeps,
  type IntegrationResumeOutcome,
  type IntegrationResumePort,
  type IntegrationResumeRecord,
  type IntegrationResumeRunOutcome,
  type IntegrationResumeStats,
  type IntegrationResumeSurface,
} from './integration-resume.ts'
/** The production frozen-context port of one attempt (§21.7). */
export {
  CONTEXT_DECISION_PIN_LIMIT,
  createAttemptContextPort,
  type AttemptContextOptions,
} from './attempt-context.ts'
/**
 * The attempt-worktree schema, re-exported because this root is what allocates
 * its number: the migration belongs to `@dsh-mywork/execution` (§19), and a
 * consumer that needs its name — a test proving an already-deployed database
 * gains the table by migration, for one — must not spell the literal itself.
 */
export { ATTEMPT_WORKTREE_SCHEMA_NAME } from '@dsh-mywork/execution'

/**
 * The integration ledger's schema, re-exported for the same reason as
 * {@link ATTEMPT_WORKTREE_SCHEMA_NAME}: this root allocates its number, the
 * migration belongs to `@dsh-mywork/execution` (§19, `E-28`), and a consumer
 * that needs the name must not spell the literal itself.
 */
export { INTEGRATION_SCHEMA_NAME } from '@dsh-mywork/execution'

/** The §22/§39 session and agent-runtime binding, re-exported as its public surface. */
export {
  DSH_AGENT_RUNTIME_ADAPTER_ID,
  DSH_AGENT_RUNTIME_CAPABILITIES,
  DSH_AGENT_RUNTIME_KIND,
  DSH_AGENTS_SERVICE,
  DSH_COMMANDS_SERVICE,
  DSH_REQUEST_ID_PREFIX,
  DSH_SESSION_ADAPTER_ID,
  DSH_SESSION_CAPABILITIES,
  DSH_SESSION_KIND,
  DSH_SESSION_QUERY_SERVICE,
  DSH_SESSION_SERVICE,
  DSH_TURN_STATE_UNKNOWN,
  DshAgentRuntime,
  DshSessionAdapter,
  DshSessionRefusal,
  SESSION_QUERY_DIAGNOSTICS_CODES,
  collectSessionQueryDiagnostics,
  lastTurnEndOf,
  readDshSession,
  runTurnEndOf,
  sessionQueryDiagnosticsDisabled,
  type RunTurnEnd,
  mountDshRuntime,
  resolveDshAgentLiveness,
  sessionTurnFloor,
  type DshAgent,
  type DshAgentRegistry,
  type DshCommandExecution,
  type DshCommandRuntime,
  type DshFollowFrame,
  type DshFollowSnapshot,
  type DshInspectedEvent,
  type DshLiveAgent,
  type DshModelSelection,
  type DshRuntimeMount,
  type DshRuntimeRefusal,
  type DshSessionAddress,
  type DshSessionApi,
  type DshSessionController,
  type DshSessionInspection,
  type DshSessionObservation,
  type DshSessionQuery,
  type DshSessionSummary,
  type DshWireEvent,
  type DshWireHeader,
  type SessionQueryDiagnosticsCapabilities,
  type SessionQueryDiagnosticsCode,
  type SessionQueryDiagnosticsReport,
} from './dsh-session.ts'

/**
 * The F-54/F-55 product-telemetry export, re-exported as this package's public
 * surface: the record builder, the attribute allowlist and value shapes that
 * bound what it may disclose, and the fail-open `emit` wrapper (D16).
 */
export {
  PRODUCT_ATTRIBUTE_ALLOWLIST,
  PRODUCT_ATTRIBUTE_SHAPES,
  PRODUCT_EVENT_BODIES,
  PRODUCT_EVENT_INPUT_FIELDS,
  PRODUCT_EVENT_NAMES,
  PRODUCT_EVENT_NAME_BY_OUTCOME,
  PRODUCT_EVENT_OUTCOMES,
  PRODUCT_TELEMETRY_SERVICE,
  emitProductEvent,
  resolveProductTelemetry,
  toProductEvent,
  type ProductAttributeShape,
  type ProductEmitResult,
  type ProductEventInput,
  type ProductEventOutcome,
  type ProductTelemetryContext,
  type ProductTelemetryPort,
  type ProductTelemetryRecord,
  type ProductTelemetryResolution,
  type ProductTelemetryScalar,
  type ProductTelemetryUnavailableReason,
} from './telemetry.ts'

/**
 * The §30 charge bridge over the platform token meter (F-51, D05):
 * `measure()` in, a `BudgetCharge` out, and no counter of its own.
 */
export {
  bridgeMeasurement,
  createBudgetMeter,
  resolvedTokenMeter,
  type BudgetMeter,
  type BudgetMeterPricing,
  type MeasuredCharge,
  type MeasurementBaseline,
  type MeasurementBridgeInput,
  type MeasurementSource,
  type TokenMeasurement,
  type TokenMeterPort,
} from './budget-meter.ts'

export {
  BOARD_FRESH_MS,
  BOARD_MAX_DETACHED_READS,
  BOARD_POLL_INTERVAL_MS,
  BOARD_READ_TIMEOUT_MS,
  BOARD_TIMER_MAX_MS,
  DEFAULT_BOARD_VIEW_ID,
  createBoardReadService,
  type BoardReadOptions,
  type BoardReadService,
  type BoardTimers,
} from './board-read.ts'
export {
  BOARD_PROJECTION_ALLOCATION_KEY,
  BOARD_PROJECTION_SCHEMA_NAME,
  BOARD_TABLES,
  createBoardProjectionMigration,
} from './board-schema.ts'
export {
  createBoardPersistence,
  type BoardOperationRecord,
  type BoardPersistence,
  type BoardColumnChange,
  type BoardPendingMove,
  type BoardStaleRow,
  type BoardPlacementRow,
  type BoardStoreBackend,
  type BoardTransaction,
  type BoardUnresolvedOperation,
  type BoardUnresolvedPage,
  type BoardViewRecord,
} from './board-store.ts'
export {
  HUMAN_DECISION_ALLOCATION_KEY,
  HUMAN_DECISION_SCHEMA_NAME,
  HUMAN_DECISION_STATE_CHECK,
  HUMAN_DECISION_TABLE,
  HUMAN_GATE_CHECK,
  createHumanDecisionMigration,
} from './human-decision-schema.ts'
export {
  ATTEMPT_WAIT_SCHEMA_NAME,
  RUNTIME_BINDING_WAIT_SCHEMA_NAME,
  createAttemptWaitMigration,
  createRuntimeBindingWaitMigration,
} from './human-wait-schema.ts'
export {
  TEAM_DECLARATION_ALLOCATION_KEY,
  TEAM_DECLARATION_SCHEMA_NAME,
  TEAM_DECLARATION_TABLE,
  createTeamDeclarationMigration,
} from './team-declaration-schema.ts'
export {
  TEAM_ROSTER_AUDIT_SCOPE,
  createTeamDeclarationWriter,
  type TeamDeclarationWriter,
  type TeamDeclarationWriterOptions,
} from './team-declarations.ts'
export {
  CONFIG_LAYER_ALLOCATION_KEY,
  CONFIG_LAYER_SCHEMA_NAME,
  CONFIG_LAYER_TABLE,
  createConfigLayerMigration,
} from './config-layer-schema.ts'
export {
  CONFIG_LAYER_AUDIT_SCOPE,
  createConfigLayerWriter,
  createWorkspaceConfigSource,
  type ConfigLayerWriter,
  type ConfigLayerWriterOptions,
  type WorkspaceConfigSource,
} from './config-layers.ts'
export {
  createAttemptContextResolver,
  type AttemptContextResolution,
  type AttemptContextResolver,
  type AttemptContextResolverDeps,
} from './attempt-context-resolver.ts'
export {
  createHumanDecisionStore,
  type HumanDecisionAnswerSite,
  type HumanDecisionStore,
  type HumanDecisionStoreOptions,
} from './human-decision-store.ts'
export {
  createHumanDecisionCommands,
  type HumanDecisionCommands,
  type HumanDecisionCommandsOptions,
  type HumanDecisionInbox,
} from './human-decision-commands.ts'
/**
 * The rebuild migration that admits the `work-acceptance` gate (full T09, plan
 * 28 §C1).
 */
export {
  HUMAN_GATE_ACCEPTANCE_CHECK,
  WORK_ACCEPTANCE_GATE_ALLOCATION_KEY,
  WORK_ACCEPTANCE_GATE_SCHEMA_NAME,
  createWorkAcceptanceGateMigration,
} from './work-acceptance-gate-schema.ts'
/**
 * The production carrier of a non-Git work type's separate human acceptance
 * (full T09, plan 28 §C2).
 */
export {
  DEFAULT_WORK_ACCEPTANCE_DEADLINE_MS,
  WORK_ACCEPTANCE_CHOICES,
  WORK_ACCEPTANCE_DECISION_PREFIX,
  WORK_ACCEPTANCE_GATE,
  WORK_ACCEPTANCE_OPERATION_PREFIX,
  WORK_ACCEPTANCE_REREQUEST_DECISION_PREFIX,
  WORK_ACCEPTANCE_REREQUEST_OPERATION_PREFIX,
  createWorkAcceptance,
  workAcceptanceDecisionId,
  workAcceptanceOperationId,
  workAcceptanceRerequestDecisionId,
  workAcceptanceRerequestOperationId,
  type WorkAcceptanceDecisionStore,
  type WorkAcceptanceDeps,
} from './work-acceptance.ts'
/**
 * The additive `artifact_publish` ledger and the publish runtime: operator-attested
 * evidence publishes and the non-Git integrator's deliverable publication (full
 * T09, plan 28 §A2/§C3).
 */
export {
  ARTIFACT_PUBLISH_ACTOR_CHECK,
  ARTIFACT_PUBLISH_ACTOR_KINDS,
  ARTIFACT_PUBLISH_ALLOCATION_KEY,
  ARTIFACT_PUBLISH_KINDS,
  ARTIFACT_PUBLISH_KIND_CHECK,
  ARTIFACT_PUBLISH_SCHEMA_NAME,
  ARTIFACT_PUBLISH_TABLE,
  createArtifactPublishMigration,
} from './artifact-publish-schema.ts'
export {
  ARTIFACT_PUBLISHED_AUDIT_TYPE,
  ARTIFACT_PUBLISH_ID_MAX_LENGTH,
  ARTIFACT_PUBLISH_ID_PREFIX,
  artifactPublishId,
  createArtifactPublication,
  createEvidencePublisher,
  publicationAuditId,
  publishArtifactId,
  type ArtifactPublicationDeps,
  type EvidencePublisher,
  type EvidencePublisherDeps,
  type PublicationRuntimeDeps,
} from './publish.ts'
/** The waiting-human lifecycle the safety tick drives (`T08-C`). */
export {
  HUMAN_GATE_DEADLINE_REASON,
  HUMAN_WAIT_CORRELATION_ID,
  createAttemptRunYieldProbe,
  createHumanWait,
  createWaitContinuation,
  type AttemptRunYieldProbeDeps,
  type HumanDecisionReader,
  type HumanWaitDeps,
  type HumanWaitExpiryRecord,
  type HumanWaitPass,
  type HumanWaitSurface,
  type WaitContinuationDeps,
} from './human-wait.ts'
export {
  INVARIANT_SAMPLE_LIMIT,
  MYWORK_INVARIANTS,
  assertInvariants,
  checkInvariants,
  invariantError,
  type InvariantFinding,
  type InvariantReport,
  type InvariantViolation,
  type MyWorkInvariant,
} from './invariant.ts'
export {
  NULL_TASK_BOARD_ADAPTER_ID,
  NULL_TASK_BOARD_CAPABILITIES,
  nullTaskBoardRegistration,
} from './board-adapters.ts'
export {
  BOARD_COMMAND_TIMEOUT_MS,
  BOARD_GRAPH_TIMEOUT_MS,
  type BoardCommandTimers,
  type BoardResolveDecision,
  type BoardResolveOutcome,
  BOARD_OPERATION_RETENTION_MS,
  BOARD_ORDER_KEY_MAX_LENGTH,
  createBoardCommandService,
  parseDropIntent,
  type BoardCommandBoard,
  type BoardCommandOptions,
  type BoardCommandService,
  type BoardMoveOutcome,
  type BoardMoveRefusal,
} from './board-commands.ts'
export {
  BOARD_EVENTS_PATH,
  BOARD_EVIDENCE_PATH,
  BOARD_HEARTBEAT_MS,
  BOARD_MAX_STREAMS,
  BOARD_MOVES_PATH,
  BOARD_SNAPSHOT_PATH,
  BOARD_TASK_PATH,
  BOARD_SSE_RETRY_MS,
  BOARD_SSE_MAX_STALL_MS,
  DOCTOR_PATH,
  EVIDENCE_PUBLISH_PATH,
  HUMAN_DECISIONS_PENDING_PATH,
  HUMAN_DECISIONS_ANSWER_PATH,
  WORK_ACCEPTANCE_REREQUEST_PATH,
  createBoardRouteSet,
  createBoardRoutes,
  type BoardRouteCommands,
  type BoardRouteConnection,
  type BoardRouteSet,
  type BoardRouteService,
  type BoardRoutesOptions,
  type BoardWebRoute,
  type EvidencePublishCommandHandler,
  type WorkAcceptanceRerequestHandler,
} from './web-routes.ts'

export {
  repairDerivedProjections,
  type ProjectionRepairOptions,
  type ProjectionRepairReport,
} from './repair.ts'

export {
  DEFAULT_INBOX_RETENTION_MS,
  DEFAULT_OUTBOX_RETENTION_MS,
  DEFAULT_ARTIFACT_RETENTION_MS,
  DEFAULT_AUDIT_RETENTION_MS,
  DEFAULT_RETENTION_WINDOWS,
  MIN_RETENTION_MS,
  MIN_DESTRUCTIVE_RETENTION_MS,
  applyRetention,
  planRetention,
  type DestructiveRetentionOptions,
  type RetentionCommitOptions,
  type RetentionOptions,
  type RetentionPlanOptions,
  type RetentionReport,
  type RetentionWindows,
} from './retention.ts'

export {
  LEGAL_HOLD_SCHEMA_NAME,
  LEGAL_HOLD_ALLOCATION_KEY,
  LEGAL_HOLD_TABLE,
  LEGAL_HOLD_TARGET_KINDS,
  type LegalHoldTargetKind,
} from './legal-hold-schema.ts'
export {
  ARTIFACT_IMPORT_ALLOCATION_KEY,
  ARTIFACT_IMPORT_SCHEMA_NAME,
  ARTIFACT_IMPORT_TABLE,
  createArtifactImportMigration,
} from '@dsh-mywork/evidence'
export {
  addLegalHold,
  releaseLegalHold,
  listLegalHolds,
  type AddLegalHoldInput,
  type LegalHold,
} from './legal-hold.ts'

export {
  PROFILE_FINGERPRINT_SCHEMA,
  PROFILE_FINGERPRINT_FILES,
  profileFingerprintDrift,
  profileFingerprintSummary,
  readProfileFingerprint,
  type ProfileFingerprint,
  type ProfileFingerprintDrift,
  type ProfileFingerprintFile,
} from './profile-fingerprint.ts'

export {
  OperatorStoreError,
  backupOperatorState,
  openOperatorStores,
  readLiveLease,
  stateDatabaseSize,
  type LiveLease,
  type OpenOperatorStoresOptions,
  type OperatorBackup,
  type OperatorStoreMode,
  type OperatorStores,
} from './operator-store.ts'

/** Plugin display name used by the Cordis loader in diagnostics. */
export const name = '@dsh-mywork/controller'

/** Controller package version reported through the service. */
export const CONTROLLER_VERSION = '0.2.0'

/**
 * Bounded contexts the controller owns today. Architecture §46 lists the full
 * set; later MW tasks add a context here only when they take its ownership.
 */
export const BOUNDED_CONTEXTS: readonly string[] = Object.freeze(['control'])

/** Row configuration accepted by the controller. */
export interface Config {
  /** Write one lifecycle line per mount and stop to stderr. Default false. */
  diagnostics?: boolean
  /**
   * Opt into the read-only `sessionQuery` diagnostic at mount (P-27, Tier2).
   *
   * Default false: an unconfigured deployment performs no service lookup and the
   * doctor report says `disabled` — the check is never silently omitted. When
   * true, the probe calls only the `sessionQuery` read-only listing and records a
   * typed refusal when the capability is absent (never a writer, never a guess).
   */
  sessionQueryDiagnostics?: boolean
  /**
   * Verification-name enforcement for every composed work type (D-31-5).
   *
   * Default `true`: `done` is refused while a work type's declared verification
   * names are not proven by stored evidence. `false` is the explicit historical
   * opt-out for a deployment whose evidence producers have not caught up. The
   * doctor reports the effective mode. This flag is global by design — a
   * per-type allowlist is a future API, not a guess made here.
   */
  enforceVerification?: boolean
  /**
   * Whether this deployment runs the live attempt runtime (step 6).
   *
   * `'off'` — the default — composes no runtime, so a decision still stops at the
   * §9 claim and no session can be created: a deployment cannot start paying for
   * attempts by accident, and the reviewed risk of a live worker without a budget
   * producer is closed by the switch rather than by a convention.
   *
   * `'live'` builds the attempt runtime over the platform's `agent-runtime` port,
   * and the context port that resolves each attempt's route and configuration on
   * the call (T05-A C2). It is deliberately **not enough to run an attempt**: the
   * isolation is the deployment's own seam ({@link Config.isolation}), and
   * `MyWorkApplication.attempts.missing` names it when it was not provided.
   */
  attemptRuntime?: 'off' | 'live'
  /**
   * The worktree isolation of every attempt (§19, plan 24 T05-A):
   * `{ repository, worktreeRoot?, retentionMs? }`.
   *
   * `repository` is the absolute path of the shared checkout each attempt's
   * worktree is cut from; a workspace is claimed for only when its declared root
   * is that checkout or lies inside it. The worktrees live under `worktreeRoot`,
   * by default `<MyWork root>/worktrees`. Absent means no isolation is composed,
   * and with the live runtime the scheduler then stays unarmed (`missing-seams`).
   * A malformed declaration fails the mount.
   */
  isolation?: unknown
  /**
   * The gate sets of every workspace, as the deployment declares them (`R-68`).
   *
   * Step 6 made the attempt's gate port injectable and nothing built it, so a
   * deployment had no way to make gates run: with no `gate-result` records the
   * review queue refuses admission, and every attempt reads as "verification was
   * not run". This key is that missing configuration surface — a plain
   * declaration (`[{ workspaceId, gates: [{ id, command, args, … }] }]`) which
   * this row validates and hands to the root, and **absent means no gate port is
   * mounted at all**, never a default set.
   *
   * The declaration is refused loudly rather than ignored: a typo in a profile
   * that silently disabled verification would be worse than a mount that fails.
   * `@dsh-mywork/gate-runner` carries the reader, so the vocabulary of a refusal
   * is defined once, beside the runner that executes the gates.
   */
  gatePolicies?: unknown
  /**
   * Budget of one board read cycle, in milliseconds (S5-02): a read of the task
   * graph that has not finished by then is shown as `degraded` and its late
   * answer is dropped. Default {@link BOARD_READ_TIMEOUT_MS}; a positive integer
   * of at most {@link BOARD_TIMER_MAX_MS}.
   */
  boardReadTimeoutMs?: number
  /**
   * Price of every model route the deployment runs on (T05-C tails), keyed
   * `provider/model`, with input/output rates and optional cacheReadPerToken /
   * cacheWritePerToken rates in the unit the §30 cost limits are stated in.
   *
   * A request is priced from the four token buckets its provider reported and
   * the rate of the route it ran on, and the price is persisted with the request,
   * so a later change of this table never rewrites what work already cost. A
   * route with no entry here has an **unknown** cost — never a free one — and a
   * declared money limit then refuses the step as `limit-unverifiable`. Absent
   * means this deployment prices nothing. Malformed values fail the mount.
   */
  modelRates?: ModelRateTable
  /**
   * Provider calls one model step may retry beyond the first (T05-C tails), from
   * the adapter's retry policy. An integer of at least `0`; absent means the
   * historical one call.
   *
   * DSH can retry one provider call without telling a plugin in advance, so a
   * declared envelope makes the pre-step reserve `(1 + envelope) × estimate`
   * before the first call; the reported usage replaces that reservation at
   * settle and the unused rest is released. A malformed value fails the mount
   * rather than silently reading as "no retries".
   */
  providerRetryEnvelope?: number
  /** Shared across MyWork workspaces in this controller; an absent provider is unlimited. */
  providerConcurrency?: Readonly<Record<string, number>>
}

export function providerConcurrencyOf(config?: Config): Readonly<Record<string, number>> | undefined {
  const value: unknown = config?.providerConcurrency
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new TypeError('dsh-mywork: providerConcurrency must be a record of actual provider IDs and positive safe integer caps')
  }
  const caps: Record<string, number> = Object.create(null) as Record<string, number>
  for (const [provider, cap] of Object.entries(value)) {
    if (!provider.trim() || typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap < 1) throw new TypeError('dsh-mywork: providerConcurrency requires positive safe integer caps')
    caps[provider] = cap
  }
  return Object.freeze(caps)
}

/**
 * The board read budget the row asked for.
 * @param config - the row configuration.
 * @returns the budget in milliseconds.
 * @throws {TypeError} when the value is not a positive integer a timer honours —
 *   a typo must not read as "no deadline", nor an oversized value as "1 ms".
 */
export function boardReadTimeoutOf(config?: Config): number {
  const value = config?.boardReadTimeoutMs ?? BOARD_READ_TIMEOUT_MS
  if (!isTimerBudget(value)) {
    throw new TypeError(
      `dsh-mywork: boardReadTimeoutMs must be a positive integer of at most ${String(BOARD_TIMER_MAX_MS)} ms, received ${JSON.stringify(config?.boardReadTimeoutMs)}`,
    )
  }
  return value
}

/**
 * The route-price table the row declared (`modelRates`, T05-C tails).
 *
 * Validated here, before the ledger exists, so a profile typo fails the mount
 * instead of silently leaving some routes unpriced: a key that disagrees with the
 * route it describes, an unknown field, a negative or non-numeric rate are all
 * refused. Absent means no route is priced; an empty object means the same thing,
 * stated explicitly. The table's own validator lives beside the ledger that
 * prices with it (`readModelRates`), so the config door and the ledger cannot
 * disagree about what a rate is.
 * @param config - the row configuration.
 * @returns the validated table, or `undefined` when the row declared none.
 * @throws {TypeError} when the declaration is malformed.
 */
export function modelRatesOf(config?: Config): ModelRateTable | undefined {
  const value: unknown = config?.modelRates
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`dsh-mywork: modelRates must be an object keyed by "provider/model", received ${JSON.stringify(value)}`)
  }
  return readModelRates(value as ModelRateTable)
}

/**
 * The provider-retry envelope the row declared (`providerRetryEnvelope`, T05-C
 * tails): provider calls one step may retry beyond the first.
 * @param config - the row configuration.
 * @returns the envelope in calls; `0` when the row declared none.
 * @throws {TypeError} when the value is not a non-negative integer — a typo must
 *   not read as "no retries".
 */
export function providerRetryEnvelopeOf(config?: Config): number {
  const value: unknown = config?.providerRetryEnvelope
  if (value === undefined) return 0
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`dsh-mywork: providerRetryEnvelope must be a non-negative integer, received ${JSON.stringify(value)}`)
  }
  return value
}

/**
 * Whether the row asked for the live attempt runtime.
 *
 * Separate from `apply`, and exported, so the decision is testable on its own: a
 * switch no test can turn on is a switch nobody knows works.
 * @param config - the row configuration.
 * @returns true when the deployment asked for `'live'`.
 * @throws {TypeError} when the value is neither `'off'` nor `'live'` — a typo in a
 *   profile must not silently read as "off".
 */
export function attemptRuntimeEnabled(config?: Config): boolean {
  const mode = config?.attemptRuntime ?? 'off'
  if (mode !== 'off' && mode !== 'live') {
    throw new TypeError(
      `dsh-mywork: attemptRuntime must be "off" or "live", received ${JSON.stringify(config?.attemptRuntime)}`,
    )
  }
  return mode === 'live'
}

/**
 * The live attempt runtime, resolved from the adapter registry on every call.
 *
 * A proxy rather than a captured instance, for the same reason the composition
 * root resolves its task graph through one: this row mounts the DSH runtime
 * *after* `app.start()` (the catalog is observed first, §16.1), so a port captured
 * at composition time would observe no runtime at all. A deployment that never
 * mounts the runtime refuses per call, with the registry's own error, which the
 * launch records rather than throwing at a tick.
 * @param adapters - the adapter registry of this mount.
 * @param clock - the time source of this mount.
 * @returns the attempt runtime port.
 */
export function liveAttemptRuntime(
  adapters: MyWorkAdapters<undefined>,
  clock: ClockPort,
  checkpoints?: AttemptRunCheckpointStore,
  sessions?: AttemptRunSessionBook,
  yields?: AttemptRunYieldProbe,
): AttemptRunPort {
  const runtime = new Proxy({} as AgentRuntimePort, {
    get(_target, property) {
      return async (...args: unknown[]): Promise<unknown> => {
        const adapter = adapters.require<AgentRuntimePort>(DSH_AGENT_RUNTIME_KIND)
        const member = (adapter as unknown as Record<string, unknown>)[String(property)]
        if (typeof member !== 'function') {
          throw new TypeError(
            `dsh-mywork: the registered agent runtime does not implement "${String(property)}"`,
          )
        }
        return await (member as (...inner: unknown[]) => unknown).apply(adapter, args)
      }
    },
  })
  return createAttemptRunPort({
    runtime,
    clock,
    ...(checkpoints === undefined ? {} : { checkpoints }),
    ...(sessions === undefined ? {} : { sessions }),
    // T08-C: only the worker's own port is told how to recognise a yield; a
    // reviewer session must never be mistaken for one that asked a human.
    ...(yields === undefined ? {} : { yields }),
  })
}

/**
 * Mount the controller for one composition row.
 *
 * The row owns exactly one lifecycle: the application service created here opens
 * the state databases, brings the subsystems up, and publishes the ports it
 * owns into `myworkAdapters`. `apply` awaits that startup, so a caller that
 * awaited the plugin can rely on the store existing — and a row whose home is not
 * writable fails the mount instead of half-mounting.
 * @param ctx - the plugin's host context.
 * @param config - optional row configuration.
 * @throws {TypeError} when the row configuration is malformed.
 */
export async function apply(ctx: Context, config?: Config): Promise<void> {
  const resolved = resolveControllerConfig(config)
  const boardReadTimeoutMs = boardReadTimeoutOf(config)
  // T05-C tails: the deployment's route prices and retry envelope are validated
  // before anything is composed, so a profile typo fails the mount.
  const modelRates = modelRatesOf(config)
  const providerRetryEnvelope = providerRetryEnvelopeOf(config)
  const providerConcurrency = providerConcurrencyOf(config)
  const clock = resolveClock(ctx)
  const service = new MyWorkControllerService(ctx, resolved, clock)
  const adapters = new MyWorkAdaptersService(ctx)
  // The platform registry is resolved before the application is built, because
  // the `instances` source decides at composition time whether this deployment
  // can answer the liveness question at all. An absent registry leaves the
  // source uncomposed — `missingSources()` then names it — instead of composing
  // one that would observe every bound session as dead.
  const agentLiveness = resolveDshAgentLiveness(ctx)
  // Step 6: the one seam this row owns is the runtime of an attempt. The switch is
  // read here, before the application exists, and its default is off — a profile
  // that says nothing gets no session and no model call.
  // The layout is resolved here rather than inside the application, so the
  // default worktree directory and the state databases stand under one root.
  const layout = resolveMyWorkLayout()
  // §19: the isolation is this row's to compose, from the checkout the profile
  // names. Its registry reads the durable bindings through the store the
  // application opens later, so a restart keeps the checkouts it created.
  const declaredIsolation = readAttemptIsolationConfig(config?.isolation)
  const isolation = declaredIsolation === undefined
    ? undefined
    : createProductionIsolation({ config: declaredIsolation, myworkRoot: layout.root, store: () => app.store })
  // T05-C: every model step of a MyWork session passes the §30 limits of its
  // workspace before the provider sees it. The book lives in the controller
  // store; the limits are the declared ones, read on each step.
  const modelRequests = createModelRequestLedger({
    store: () => app.store,
    clock,
    // T05-C tails: a request is priced from the declared route rates, and a
    // declared retry envelope reserves every provider call before the first one.
    ...(modelRates === undefined ? {} : { rates: modelRates }),
    retryEnvelope: providerRetryEnvelope,
    canDispatch: () => app.lease?.holdsLease() === true,
    callCompletion: steps => readCompletedModelRequests(ctx.get('sessionController'), steps),
    ...(providerConcurrency === undefined ? {} : { providerConcurrency }),
    // The doctor reports the meter's real availability: the service is resolved on
    // every probe, so a reloaded or absent `tokenMeter` plugin is reported honestly.
    meterAvailable: () => tokenMeterAvailable(ctx),
    // One workspace's row, read inside the reservation: an unrelated malformed
    // declaration does not stop every workspace, and a limit changed meanwhile
    // is not decided on a stale copy.
    limits: (workspaceId, reader) => {
      const row = reader.get(
        `SELECT ${TEAM_WORKSPACE_FIELDS.join(', ')} FROM ${TEAM_WORKSPACE_TABLE} WHERE workspace_id = ?`, workspaceId,
      )
      return row === undefined ? undefined : workspaceFromRow(row).budget
    },
  })
  // T05-C tails: the book's doctor is reachable from the published control-plane
  // service (`myworkController`) — the embeds/resident entry gets the service, not
  // this closure, so the read is attached to it rather than kept local.
  service.attachModelRequestDiagnostics(() => modelRequests.diagnostics())
  const runCheckpoints = createAttemptRunCheckpointStore(() => app.store, clock)
  const liveRun = attemptRuntimeEnabled(config)
    ? liveAttemptRuntime(
        adapters,
        clock,
        runCheckpoints,
        modelRequests,
        // T08-C: the yield probe reads the pending decision of the attempt being
        // run, so a completed turn that asked a human is a yield, not a success.
        createAttemptRunYieldProbe({ store: () => app.store }),
      )
    : undefined
  /**
   * T08-D: the raw agent runtime the delivery pass drives, resolved per call over
   * the adapter registry — the same lazy resolution the attempt port uses, so a
   * reloaded runtime row is the one that delivers.
   */
  const liveAgentRuntime = () => {
    const resolvedRuntime = adapters.resolve<AgentRuntimePort>(DSH_AGENT_RUNTIME_KIND)
    return resolvedRuntime?.ok === true ? resolvedRuntime.adapter : undefined
  }
  // T05-D1: the autonomous reviewer runs where attempts do. Each review gets a run
  // port of its own whose session book binds the session to that review, over the
  // same runtime and checkpoint store the attempts use; the verdict tool records
  // into the same book.
  const reviewRuns = createReviewRunBook(() => app.store, clock)
  // §21.7 (T05-A C2): the context of a live attempt is measured against its own
  // workspace's declared layers and the route of the blueprint it froze, both
  // resolved on the call through the application this row builds below.
  const liveContext = liveRun === undefined
    ? undefined
    : createAttemptContextPort({ clock, resolve: (request, meta) => app.attemptContextResolver.resolve(request, meta) })
  // Step 7 / `R-68`: the gate sets this deployment declared. The reader is the
  // runner's own, so a malformed declaration is refused with the same vocabulary
  // the port refuses a malformed request with — and a profile typo fails the
  // mount rather than silently leaving verification unrun.
  const declaredGates = config?.gatePolicies === undefined ? undefined : readGatePolicies(config.gatePolicies)
  if (declaredGates !== undefined && !declaredGates.ok) {
    throw new TypeError(
      `dsh-mywork: gatePolicies is not a valid gate declaration — ${declaredGates.error.message}`,
    )
  }
  const app = createMyWorkApplication({
    clock,
    adapters,
    layout,
    diagnostics: resolved.diagnostics,
    // D-31-5: verification-name enforcement is global and on by default; the
    // doctor reports the effective mode, and an explicit `false` is the only
    // historical opt-out.
    enforceVerification: config?.enforceVerification !== false,
    ...(liveRun === undefined ? {} : { attemptRun: liveRun }),
    // T08-D: the same live runtime the attempts run on also drives the
    // decision-answer delivery pass; a deployment without a session runtime has
    // nothing to deliver to.
    ...(liveRun === undefined ? {} : { agentRuntime: liveAgentRuntime }),
    ...(liveRun === undefined
      ? {}
      : {
          reviewRun: {
            book: reviewRuns,
            runs: sessions => liveAttemptRuntime(adapters, clock, runCheckpoints, sessions),
            requests: modelRequests,
          },
        }),
    ...(liveContext === undefined ? {} : { attemptContext: liveContext }),
    // D05: the platform's token meter, asked for on every measurement so a
    // reloaded `tokenMeter` plugin is the one that measures.
    tokenMeter: resolvedTokenMeter(() => ctx.get('tokenMeter')),
    ...(isolation === undefined ? {} : { attemptIsolation: isolation.isolation, gateHeadReader: isolation.readHead }),
    // The review path's evidence door: the run's own references, and the diff
    // read from the attempt's checkout. It exists only where the checkout does.
    ...(isolation === undefined
      ? {}
      : {
          reviewEvidence: createProductionReviewEvidence({
            isolation: isolation.isolation,
            readHead: isolation.readHead,
            artifacts: () => app.evidence?.artifacts,
            workTypeOf: attemptId => app.store?.transaction(tx => readAttempt(tx, attemptId)?.workType),
          }),
        }),
    ...(declaredGates === undefined ? {} : { gatePolicies: declaredGates.value }),
    // This row *is* the embedded deployment: it lives inside the DSH host
    // process, so unloading the row stops the controller with it. A resident
    // (headless) profile mounts the same application with `mode: 'resident'`
    // from its own entry point and owns its own stop (§5.1, MW-028 E-44).
    mode: 'embedded',
    ...(agentLiveness === undefined ? {} : { agentLiveness }),
    modelRequestCalls: modelRequests,
  })
  // The board (ADR-029, B-12/B-14). It resolves the task graph and the MyWork
  // store on every read — both arrive after this point (the store opens in
  // `app.start()`, the adapter may mount later) — so building it touches
  // neither. The resolved adapter, never `app`'s forwarding proxy: a proxy
  // answers a function for every property, which would make the optional
  // `list` probe vacuously true. A refusal (no taskgraph adapter) is
  // `undefined`, which the board reports as `unavailable`, not as no work.
  const resolveGraph = (): TaskGraphPort | undefined => {
    const resolved = adapters.resolve<TaskGraphPort>('taskgraph')
    return resolved.ok ? resolved.adapter : undefined
  }
  const persistence = boardPersistenceOf(() => app.store)
  // D-31-3: the baseline is captured at mount and compared read-only by the
  // doctor. The profile is never written; a home without profile files stays an
  // honest `unknown`, never an invented `ok`.
  const profileBaseline: ProfileFingerprint | undefined = readProfileFingerprint(layout.dshHome)
  service.attachOperationalDiagnostics(() => operationalDiagnostics(app, adapters, {
    unresolvedBoardOps: () => persistence()?.unresolvedOperations(clock.now() - BOARD_OPERATION_RETENTION_MS, { limit: 101 }) ?? [],
    verificationEnforced: config?.enforceVerification !== false,
    profileFingerprint: () => profileFingerprintDrift(profileBaseline, readProfileFingerprint(layout.dshHome)),
  }))
  // Moves are offered only while both halves of a write exist; the read service
  // asks on every projection, so a store that opens later turns them on.
  let commands: BoardCommandService | undefined
  const board = createBoardReadService({
    clock,
    epoch: clock.now().toString(36),
    freshMs: BOARD_FRESH_MS,
    readTimeoutMs: boardReadTimeoutMs,
    resolveGraph,
    persistence,
    // T11: a follower still reads the board, but only the lease holder writes
    // the projection memo/tidy rows. The predicate is asked per write, so a
    // controller that loses or acquires the lease changes behaviour live.
    writer: () => app.lease?.holdsLease() === true,
    moves: () => (commands?.available() === true ? boardMoves() : undefined),
    // T10: the one batched authoritative-facts seam. It reads every family from
    // the store that owns it, bounded like the attention batch; a failing family
    // costs its own fields, never the snapshot.
    factsOf: tasks => app.boardFacts(tasks),
    // T08-A: what operator commands this deployment accepts at all. Per-card
    // capability says what a card allows; this says whether the surface exists.
    commands: () => (app.attention.available() ? Object.freeze(['task.resolve-attention' as const]) : undefined),
  })
  commands = createBoardCommandService({
    board,
    resolveGraph,
    persistence,
    clock,
    // The durable lease row decides, not this process's memory: a controller
    // superseded during a failover is refused before it notices the loss.
    // Admission being paused does not matter here — arranging the board is
    // planning, not admitting work.
    writer: () => app.lease?.holdsLease() === true,
  })
  // One effect, one owner: the snapshot service settles first, then the
  // application takes the subsystems, the stores, and the registrations down.
  // Two separate effects would let one half of the row outlive the other.
  ctx.effect(
    () => () => {
      // The board goes first: it only reads through the registry, so it must be
      // silent before the registrations under it are taken away.
      board.stop()
      modelRequests.shutdown()
      service.stop()
      return app.stop().then(() => {
        adapters.close()
      })
    },
    'mywork controller shutdown',
  )
  mountBoardRoutes(
    ctx, board, commands, app.humanDecisions, app.attention, app.decisionDeliveries,
    // T10: one artifact body per request, read through the open store's artifact
    // store on demand; the reader refuses an absent store with a typed code.
    createBoardEvidenceReader({ artifacts: () => app.evidence?.artifacts }),
    () => service.doctor(),
    app.publishEvidence,
    app.rerequestWorkAcceptance,
  )
  const meter = resolvedTokenMeter(() => ctx.get('tokenMeter'))
  mountModelRequestGuard(ctx as unknown as ModelRequestHost, modelRequests, {
    estimate: session => knownAmount(meter.measure(session).totalTokens),
    sessionById: id => sessionById(ctx, id),
    warn: message => ctx.logger?.warn?.(message),
  })
  // The reviewer's one way to state a verdict. It refuses every session but the
  // one a review run bound, so mounting it everywhere grants nothing. The tool
  // registry is an optional service: `ctx.inject` registers the tool once the
  // registry exists, scoped to it, and a host without one never runs the body —
  // a review run there ends without a verdict and is recorded as such.
  if (liveRun !== undefined) {
    void ctx.inject(['tools'], scoped => {
      mountReviewVerdictTool(scoped as unknown as ReviewVerdictToolHost, () => reviewRuns)
    })
  }
  // §29/§36: the DSH LLM registry becomes a port the policy can negotiate, and it
  // is registered **before** the application starts: §16.1 observes the catalog
  // before arming the scheduler, so a registry mounted afterwards would leave the
  // first observation empty — a tick would then decide against a catalog that
  // looks like "no provider is registered". A profile without the LLM service
  // still mounts the controller: the binding reports the absence instead of
  // failing the row.
  const catalogMounted = mountModelCatalog(ctx, adapters)
  await app.start()
  reportInvariants(ctx, app.store)
  if (!catalogMounted) {
    mountModelCatalogWhenLlmReady(ctx, adapters, () => {
      void app.catalog.refresh().catch(error => {
        ctx.logger?.warn?.(`dsh-mywork: deferred model-catalog refresh failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    })
  }
  // §22/§39 + E-03 + F-17-1: the DSH session controller becomes the session and
  // agent-runtime ports, so one attempt runs in one real, scoped DSH session.
  // 0.2.2 moved the non-activating reader from `sessionController.inspect` to
  // `sessionQuery.observeSession`; the adapter resolves either, and a host with
  // neither is a typed refusal instead of a silent skip. On 0.2.2 the host
  // services this row drives arrive only after the launcher commits `appReady`
  // (web-startup), so the mount waits for them through `ctx.inject`; the first
  // report published here is the honest transient "services not mounted yet"
  // state, and the final report is recomputed and re-emitted once they exist.
  service.attachHostPreflight(createHostPreflight(ctx, { registered: false, refusal: TRANSIENT_HOST_SERVICES_PENDING }), { quiet: true })
  const sessionQueryDiagnosticsEnabled = config?.sessionQueryDiagnostics === true
  service.attachSessionQueryDiagnostics(sessionQueryDiagnosticsDisabled())
  mountDshRuntimeWhenHostReady(ctx, adapters, ({ preflight, scoped }) => {
    service.attachHostPreflight(preflight)
    emitHostPreflight(ctx, preflight)
    // P-27 (Tier2): opt-in, read-only sessionQuery diagnostic. It runs only when
    // the deployment asked for it; the probe can call a read-only listing and
    // nothing else, and its typed report is doctor-visible plus one structured event.
    if (!sessionQueryDiagnosticsEnabled) return
    void collectSessionQueryDiagnostics(scoped, true).then(report => {
      service.attachSessionQueryDiagnostics(report)
      const emitter = ctx as unknown as { emit?: (event: string, payload: unknown) => unknown }
      try {
        emitter.emit?.(SESSION_QUERY_DIAGNOSTICS_EVENT, report)
      } catch (error) {
        // The diagnostic itself must never fail the mount.
        ctx.logger?.warn?.(`dsh-mywork: the session-query diagnostic event could not be delivered: ${error instanceof Error ? error.message : String(error)}`)
      }
    }).catch(error => {
      ctx.logger?.warn?.(`dsh-mywork: the session-query diagnostic could not be collected: ${error instanceof Error ? error.message : String(error)}`)
    })
  })
  // No catalog refresh happens here: `app.start()` already completed one before
  // arming the scheduler, and `listModels()` may touch a provider, so controller
  // availability must not depend on provider latency beyond that one observation.
  // A later catalog/config change re-observes at the next activation; the signal
  // that exists today is a row reload, not an event the row subscribes to.
}

/**
 * Check MyWork's own invariants (MW-074) over the store the application just
 * opened, and log what they found. A violation is reported, never repaired, and
 * does not fail the mount: the rows it names are the evidence an operator needs,
 * and a controller that refused to start could not be asked about them.
 * @param ctx - the plugin's host context, for its logger.
 * @param store - the opened store; absent when the application has none.
 */
function reportInvariants(ctx: Context, store: MyWorkStore | undefined): void {
  if (store === undefined) return
  let report: InvariantReport
  try {
    report = store.read(reader => checkInvariants(reader))
  } catch (error) {
    ctx.logger?.warn?.(`dsh-mywork: the invariants could not be checked: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  for (const finding of report.findings) {
    if (finding.status === 'violated') ctx.logger?.error?.(invariantError(finding).message)
    if (finding.status === 'unchecked') ctx.logger?.warn?.(`dsh-mywork: invariant "${finding.id}" could not be checked: ${finding.reason ?? 'no reason given'}`)
  }
}

/**
 * Register the board's HTTP routes when — and only when — the platform provides
 * a web server and a connection (ADR-029).
 *
 * `ctx.inject` runs the body once both services exist and unloads it, routes
 * included, when either goes away; a bare Cordis context (the smoke, most
 * tests, a headless profile) never runs it, so the controller does not depend on
 * the web stack. The registration lives in an effect of the injected fiber, so
 * the disposers run on unload and a duplicate `(kind, path)` — which the web
 * server refuses by throwing — rolls back the routes already added instead of
 * leaving half the surface mounted.
 * @param ctx - the plugin's host context.
 * @param board - the board the routes serve.
 * @param commands - the moves the write route applies.
 */
function mountBoardRoutes(
  ctx: Context,
  board: ReturnType<typeof createBoardReadService>,
  commands: BoardCommandService,
  decisions: HumanDecisionCommands,
  attention: AttentionCommands,
  deliveries: DecisionDeliveryReads,
  evidence: BoardEvidenceReads,
  doctor: () => readonly DiagnosticReport[],
  publish: EvidencePublishCommandHandler,
  rerequest: WorkAcceptanceRerequestHandler,
): void {
  void ctx.inject(['webServer', 'connection'], web => {
    const platform = web as unknown as {
      readonly webServer: { register(route: BoardWebRoute): () => void }
      readonly connection: BoardRouteConnection
    }
    web.effect(() => {
      const set = createBoardRouteSet({
        board, connection: platform.connection, commands, decisions, attention, delivery: deliveries, evidence, doctor, publish, rerequest,
      })
      const disposers: Array<() => void> = []
      try {
        for (const route of set.routes) {
          disposers.push(platform.webServer.register(route))
        }
      } catch (error) {
        for (const dispose of disposers.reverse()) dispose()
        throw error
      }
      return () => {
        for (const dispose of disposers.reverse()) dispose()
        // Unregistering only removes the paths; a stream already held open would
        // keep pinging for a board that no longer publishes. End them so the
        // browser reconnects to whatever serves the path next.
        set.closeAll()
      }
    }, 'mywork: board routes')
  })
}

/**
 * The board's persistence over whichever store is open now.
 *
 * One persistence per store instance, so the read service's "epoch read once
 * per persistence" holds across reads; `undefined` while no store is open (before
 * `app.start()`, after `app.stop()`), which reads as "no tables".
 * @param current - the open store, if any.
 */
function boardPersistenceOf(current: () => BoardStoreBackend | undefined): () => BoardPersistence | undefined {
  let cached: { readonly store: BoardStoreBackend; readonly persistence: BoardPersistence } | undefined
  return () => {
    const store = current()
    if (store === undefined) return undefined
    if (cached === undefined || cached.store !== store) cached = { store, persistence: createBoardPersistence(store) }
    return cached.persistence
  }
}

/**
 * Resolve the time source: an optional `myworkClock` service provided by the
 * deployment, otherwise the system clock. The port is optional so the
 * controller mounts in any profile.
 * @param ctx - the plugin's host context.
 */
function resolveClock(ctx: Context): ClockPort {
  const provided = ctx.get(MYWORK_CLOCK_SERVICE) as ClockPort | undefined
  return provided ?? systemClock
}

/**
 * Whether the platform currently provides a token meter (T05-C tails).
 *
 * Asked on every doctor reading, not captured at mount: `tokenMeter` is a plugin
 * of its own and may load, unload or reload after this row mounted, so a captured
 * answer would report a state of the world that may no longer hold. A probe that
 * throws reads as "not available" — never as "available but zero".
 * @param ctx - the plugin's host context.
 * @returns whether a usable meter is provided right now.
 */
function tokenMeterAvailable(ctx: Context): boolean {
  try {
    const meter = ctx.get('tokenMeter') as { readonly measure?: unknown } | null | undefined
    return meter !== null && typeof meter === 'object' && typeof meter.measure === 'function'
  } catch {
    return false
  }
}

/**
 * SQLite part of the mount diagnostic (S5-03): the linked library version and
 * whether it carries the WAL-reset fix. Reporting only — an unsafe runtime
 * still mounts; refusing it is the release/doctor policy's call, not this
 * line's. A failure to read the library is reported, never thrown.
 */
function sqliteDiagnostic(): string {
  try {
    const runtime = readSqliteRuntime()
    return `sqlite=${runtime.sqliteVersion} sqliteWalResetSafe=${String(runtime.walReset.safe)}`
  } catch {
    return 'sqlite=unknown sqliteWalResetSafe=false'
  }
}

/**
 * This package's own manifest, read once at module init.
 *
 * The controller is an infrastructure package: its imports are restricted to
 * `./`, `@dsh-mywork/*`, `node:*` and `@deepseek-ai/cordis` (`tests/boundaries.test.mjs`),
 * so it must not reach into repository scripts. The delivered manifest always
 * ships beside the bundle (`src/` and `lib/` are both one level under the
 * package root), which is why the target facts can be derived here without
 * copying a version literal: `engines.dsh` is the supported range, and the exact
 * target is that range without its operator. The single-source chain stays
 * intact — `scripts/dsh-target.mjs` → manifests (held by
 * `tests/dsh-target.test.mjs`) → this derivation (held by
 * `tests/preflight.test.mjs`).
 */
interface ControllerManifest {
  readonly engines?: { readonly dsh?: unknown }
}

const CONTROLLER_MANIFEST: ControllerManifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as ControllerManifest

const MANIFEST_SUPPORTED_RANGE: unknown = CONTROLLER_MANIFEST.engines?.dsh
if (typeof MANIFEST_SUPPORTED_RANGE !== 'string' || MANIFEST_SUPPORTED_RANGE.trim() === '') {
  throw new Error('dsh-mywork: packages/controller/package.json must declare engines.dsh (the supported DSH range)')
}

/** The target release this build is expected to run on, derived from `engines.dsh`. */
export const HOST_TARGET_VERSION: string = MANIFEST_SUPPORTED_RANGE.replace(/^(?:>=|>|~|\^|=)\s*/, '').trim()

/** Versions this repository holds runtime evidence for: the declared target itself. */
export const HOST_TESTED_VERSIONS: readonly string[] = Object.freeze([HOST_TARGET_VERSION])

/** Admission range both manifests declare (E-01: `engines.dsh`). */
export const HOST_SUPPORTED_RANGE: string = MANIFEST_SUPPORTED_RANGE

/**
 * Services this deployment cannot serve its ports without (E-03 required set).
 *
 * `sessionController` owns sessions, `agents`/`commands` are the live-agent and
 * command seams the runtime drives, and `webServer`/`connection` are the board's
 * HTTP and fence. Absence of any of them is a typed fail-closed refusal, not a
 * silent skip.
 */
export const HOST_REQUIRED_SERVICES: readonly string[] = Object.freeze([
  'sessionController', 'agents', 'commands', 'webServer', 'connection',
])

/**
 * Services whose absence degrades one facility and is reported, without
 * refusing the mount (the existing bindings already report the absence).
 */
export const HOST_OPTIONAL_SERVICES: readonly string[] = Object.freeze([
  'tokenMeter', 'llm', 'tools', 'sessionQuery', 'productTelemetry',
])

/** How the running host's version relates to the repository's target evidence. */
export type HostVersionClass = 'tested' | 'untested-in-range' | 'unsupported' | 'unknown'

/** One required/optional host service as the preflight observed it. */
export interface HostServiceState {
  readonly service: string
  readonly status: 'present' | 'missing'
  readonly required: boolean
}

/** One structured preflight diagnostic (the machine-readable form of a warning). */
export interface HostPreflightDiagnostic {
  readonly code: string
  readonly severity: 'info' | 'warning' | 'critical'
  readonly message: string
}

/** The structured E-03 preflight report published through the controller service and event. */
export interface HostPreflightReport {
  readonly targetVersion: string
  readonly supportedRange: string
  readonly testedVersions: readonly string[]
  readonly hostVersion?: string
  readonly versionClass: HostVersionClass
  readonly services: readonly HostServiceState[]
  readonly missingRequired: readonly string[]
  /** Which non-activating reader the mounted host answers (0.2.2 moved `inspect` to sessionQuery). */
  readonly sessionReader: 'inspect' | 'observeSession' | 'missing'
  readonly runtime: { readonly registered: true } | { readonly registered: false; readonly refusal: DshRuntimeRefusal }
  readonly refused: boolean
  readonly refusalCode?: string
  /**
   * Stable class codes for the doctor/attention surface (P-25, Tier2): the
   * version class (`host-version-tested|untested|unsupported|unknown`), missing
   * required services (`host-service-missing:<names>`), a missing session reader,
   * a refused runtime mount and every optional-service diagnostic. An operator
   * reads these instead of parsing `detail` strings.
   */
  readonly classCodes: readonly string[]
  readonly diagnostics: readonly HostPreflightDiagnostic[]
}

interface ParsedVersion {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

/** Parse one semver version (`1.2.3`, `1.2.3-rc.4`); anything else is undefined. */
function parseVersion (value: string): ParsedVersion | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value.trim())
  if (match === null) return undefined
  const [, major, minor, patch, prerelease] = match
  return {
    major: Number(major), minor: Number(minor), patch: Number(patch),
    prerelease: prerelease === undefined ? [] : prerelease.split('.'),
  }
}

/** Compare two parsed versions field by field, semver precedence for the subset MyWork meets. */
function compareVersions (left: ParsedVersion, right: ParsedVersion): number {
  for (const field of ['major', 'minor', 'patch'] as const) {
    if (left[field] !== right[field]) return left[field] < right[field] ? -1 : 1
  }
  // A release outranks its prereleases; prerelease identifiers compare numerically when both are numbers.
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
  if (left.prerelease.length === 0) return 1
  if (right.prerelease.length === 0) return -1
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index += 1) {
    const leftPart = left.prerelease[index]
    const rightPart = right.prerelease[index]
    if (leftPart === undefined) return -1
    if (rightPart === undefined) return 1
    if (leftPart === rightPart) continue
    const leftNumber = /^\d+$/.test(leftPart) ? Number(leftPart) : undefined
    const rightNumber = /^\d+$/.test(rightPart) ? Number(rightPart) : undefined
    if (leftNumber !== undefined && rightNumber !== undefined) return leftNumber < rightNumber ? -1 : 1
    return leftPart < rightPart ? -1 : 1
  }
  return 0
}

/** The exclusive upper bound of one caret range, for the target forms MyWork uses. */
function caretUpperBound (lower: ParsedVersion): ParsedVersion {
  if (lower.major > 0) return { major: lower.major + 1, minor: 0, patch: 0, prerelease: [] }
  if (lower.minor > 0) return { major: 0, minor: lower.minor + 1, patch: 0, prerelease: [] }
  return { major: 0, minor: 0, patch: lower.patch + 1, prerelease: [] }
}

/**
 * Classify the running host's version against the repository's tested set and
 * supported range (E-03; D-02=A policy).
 *
 * `tested` — this exact version has repository runtime evidence;
 * `untested-in-range` — the range admits it but no run has proven it (a
 * mandatory structured diagnostic, and the compat gate is unproven for it until
 * P-10 is re-run); `unsupported` — outside the range (typed fail-closed);
 * `unknown` — the host did not expose a readable version (loud, not silent).
 * @param hostVersion - the running host's package version, when known.
 * @returns the class of the version against the target evidence.
 */
export function classifyHostVersion (hostVersion: string | undefined): HostVersionClass {
  if (hostVersion === undefined) return 'unknown'
  const parsedHost = parseVersion(hostVersion)
  if (parsedHost === undefined) return 'unknown'
  if (HOST_TESTED_VERSIONS.includes(hostVersion.trim())) return 'tested'
  const lower = parseVersion(HOST_SUPPORTED_RANGE.replace(/^[~^]/, ''))
  if (lower === undefined) return 'unknown'
  return compareVersions(parsedHost, lower) >= 0 && compareVersions(parsedHost, caretUpperBound(lower)) < 0
    ? 'untested-in-range'
    : 'unsupported'
}

/** Probe one optional/required Cordis service without letting a throwing getter mask the others. */
function probeService (ctx: Context, service: string): 'present' | 'missing' {
  try {
    return ctx.get(service) === undefined ? 'missing' : 'present'
  } catch {
    return 'missing'
  }
}

/** The deployment's own version, read from the launcher-provided installation anchor when present. */
function hostVersionOf (ctx: Context): string | undefined {
  try {
    const profileContext = ctx.get('profileContext') as { readonly installAnchor?: unknown } | undefined
    const anchor = profileContext?.installAnchor
    if (typeof anchor !== 'string') return undefined
    const manifest = JSON.parse(readFileSync(anchor, 'utf8')) as { readonly version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}

/** Which non-activating session reader the mounted host answers. */
function sessionReaderOf (ctx: Context): HostPreflightReport['sessionReader'] {
  try {
    const controller = ctx.get('sessionController') as { readonly inspect?: unknown } | undefined
    if (typeof controller?.inspect === 'function') return 'inspect'
    const sessionQuery = ctx.get('sessionQuery') as { readonly observeSession?: unknown } | undefined
    if (typeof sessionQuery?.observeSession === 'function') return 'observeSession'
    return 'missing'
  } catch {
    return 'missing'
  }
}

/**
 * Build the E-03 mount preflight: actual host version, required/optional
 * services, the session-reader capability and the runtime-mount outcome.
 *
 * Read-only and non-throwing: an unreadable host version is `unknown` (loud),
 * never "assume compatible".
 * @param ctx - the plugin's host context.
 * @param runtime - the result {@link mountDshRuntime} returned.
 * @returns the report attached to `myworkController` and emitted as one structured event.
 */
export function createHostPreflight (
  ctx: Context,
  runtime: { readonly registered: true } | { readonly registered: false; readonly refusal: DshRuntimeRefusal },
): HostPreflightReport {
  const hostVersion = hostVersionOf(ctx)
  const versionClass = classifyHostVersion(hostVersion)
  const services: HostServiceState[] = []
  const missingRequired: string[] = []
  for (const service of HOST_REQUIRED_SERVICES) {
    const status = probeService(ctx, service)
    services.push({ service, status, required: true })
    if (status === 'missing') missingRequired.push(service)
  }
  for (const service of HOST_OPTIONAL_SERVICES) {
    services.push({ service, status: probeService(ctx, service), required: false })
  }
  const sessionReader = sessionReaderOf(ctx)
  const diagnostics: HostPreflightDiagnostic[] = []
  if (versionClass === 'unknown') {
    diagnostics.push({ code: 'host-version-unknown', severity: 'warning', message: `the running DSH host version could not be read; the target is ${HOST_TARGET_VERSION} (${HOST_SUPPORTED_RANGE}) and no runtime evidence applies` })
  } else if (versionClass === 'untested-in-range') {
    diagnostics.push({ code: 'host-version-untested', severity: 'warning', message: `running DSH ${String(hostVersion)} is admitted by ${HOST_SUPPORTED_RANGE} but not in TESTED_VERSIONS (${HOST_TESTED_VERSIONS.join(', ')}); the compatibility gate is unproven for it until P-10 is re-run on this version` })
  } else if (versionClass === 'unsupported') {
    diagnostics.push({ code: 'host-version-unsupported', severity: 'critical', message: `running DSH ${String(hostVersion)} is outside ${HOST_SUPPORTED_RANGE}; this deployment is refused` })
  }
  for (const service of HOST_OPTIONAL_SERVICES) {
    if (services.find(candidate => candidate.service === service)?.status === 'missing') {
      diagnostics.push({ code: `host-service-optional-missing:${service}`, severity: 'warning', message: `optional host service "${service}" is not mounted; the facility that depends on it is degraded` })
    }
  }
  if (sessionReader === 'missing') {
    diagnostics.push({ code: 'session-reader-missing', severity: 'critical', message: 'the host answers neither sessionController.inspect (removed in DSH 0.2.2) nor sessionQuery.observeSession; session adoption cannot be served' })
  }
  if (!runtime.registered) {
    diagnostics.push({ code: `runtime-refusal:${runtime.refusal.code}`, severity: 'critical', message: runtime.refusal.reason })
  }
  const refused = versionClass === 'unsupported'
    || missingRequired.length > 0
    || sessionReader === 'missing'
    || !runtime.registered
  const classCodes: readonly string[] = Object.freeze([
    `host-version-${versionClass}`,
    ...(missingRequired.length === 0 ? [] : [`host-service-missing:${missingRequired.join(',')}`]),
    ...(sessionReader === 'missing' ? ['host-session-reader-missing'] : []),
    ...(runtime.registered ? [] : [`host-runtime-refused:${runtime.refusal.code}`]),
    // Optional-service absence has one code per service; it never refuses the row.
    ...diagnostics
      .map(diagnostic => diagnostic.code)
      .filter(code => code.startsWith('host-service-optional-missing:')),
  ])
  const refusalCode = versionClass === 'unsupported'
    ? 'host-version-unsupported'
    : missingRequired.length > 0
      ? `missing-required-service:${missingRequired.join(',')}`
      : sessionReader === 'missing'
        ? 'session-reader-missing'
        : runtime.registered ? undefined : `runtime-refusal:${runtime.refusal.code}`
  return {
    targetVersion: HOST_TARGET_VERSION,
    supportedRange: HOST_SUPPORTED_RANGE,
    testedVersions: HOST_TESTED_VERSIONS,
    ...(hostVersion === undefined ? {} : { hostVersion }),
    versionClass,
    services,
    missingRequired,
    sessionReader,
    runtime,
    refused,
    ...(refusalCode === undefined ? {} : { refusalCode }),
    classCodes,
    diagnostics,
  }
}

/** Event name of the structured preflight diagnostic (doctor/attention subscribers read it). */
export const HOST_PREFLIGHT_EVENT = 'mywork/host-preflight'

/**
 * Publish one preflight report: always as a structured Cordis event, and as a
 * loud error line when it refuses. This is the E-03 "not only console.warn"
 * surface; the controller service also exposes the report to the doctor/CLI.
 * @param ctx - the plugin's host context.
 * @param report - the report to publish.
 */
export function emitHostPreflight (ctx: Context, report: HostPreflightReport): void {
  const emitter = ctx as unknown as { emit?: (event: string, payload: unknown) => unknown }
  try {
    emitter.emit?.(HOST_PREFLIGHT_EVENT, report)
  } catch (error) {
    ctx.logger?.warn?.(`dsh-mywork: the host-preflight event could not be delivered: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (report.refused) {
    ctx.logger?.error?.(`dsh-mywork: host preflight REFUSED (${String(report.refusalCode)}); session/agent-runtime capabilities are fail-closed. Diagnostics: ${report.diagnostics.map(diagnostic => diagnostic.code).join(', ')}`)
  } else {
    ctx.logger?.info?.(`dsh-mywork: host preflight ${report.versionClass} (host=${String(report.hostVersion)}, reader=${report.sessionReader})`)
  }
}

/**
 * Map one E-03 preflight report into the canonical `DiagnosticReport` entries the
 * doctor/CLI (T17, P-25 Tier2) consumes.
 *
 * Every finding is derived from the report's stable class codes, so an operator
 * sees host versionClass, missing required services, a missing session reader, a
 * refused runtime mount and optional-service gaps in the doctor surface without
 * reading stderr. `severity` uses the contract vocabulary `ok|warning|error`:
 * an admitted-but-untested host is a warning (mandatory structured diagnostic),
 * a refusal is an error, a tested host is `ok`.
 * @param report - the preflight report attached at mount.
 * @returns frozen doctor entries; never reads or mutates the host.
 */
export function hostPreflightDiagnostics (report: HostPreflightReport): readonly DiagnosticReport[] {
  const severityOf = (code: string): DiagnosticReport['severity'] => {
    if (code === 'host-version-tested') return 'ok'
    if (code === 'host-version-untested') return 'warning'
    if (code === 'host-version-unknown') return 'warning'
    if (code.startsWith('host-service-optional-missing:')) return 'warning'
    return 'error'
  }
  const entries: DiagnosticReport[] = [
    Object.freeze({
      check: 'host.preflight',
      severity: report.refused ? 'error' as const : report.versionClass === 'tested' ? 'ok' as const : 'warning' as const,
      detail: `${report.versionClass}: host=${report.hostVersion ?? 'unknown'} target=${report.targetVersion} range=${report.supportedRange} refused=${String(report.refused)}${report.refusalCode === undefined ? '' : ` (${report.refusalCode})`}`,
    }),
    ...report.classCodes.map(code => Object.freeze({
      check: `host.preflight.class:${code}`,
      severity: severityOf(code),
      detail: code,
    })),
  ]
  return Object.freeze(entries)
}

/** Event name of the opt-in read-only `sessionQuery` diagnostic (P-27, Tier2). */
export const SESSION_QUERY_DIAGNOSTICS_EVENT = 'mywork/session-query-diagnostics'

/**
 * Honest mount-time refusal used before the required host services exist.
 *
 * 0.2.2's web-app provides `sessionController`/`webserver`/`web-runtime`/
 * `connection` from `web-startup` only after the launcher commits `appReady`,
 * while profile rows mount before that commit. At apply time those services are
 * therefore genuinely absent; reporting that is the truth, not a failure of the
 * row (P-17 staging finding F-17-1).
 */
export const TRANSIENT_HOST_SERVICES_PENDING: DshRuntimeRefusal = Object.freeze({
  code: 'session-service-missing',
  reason: 'the required host services are not mounted yet at profile mount time (DSH 0.2.2 web-startup provides them after appReady); the runtime mount is deferred until they exist and the preflight is recomputed then',
  contractChange: false,
})

/**
 * Mount the DSH runtime once the host services this row consumes actually exist.
 *
 * The board routes have always waited through `ctx.inject(['webServer','connection'])`;
 * the session/agent-runtime adapters used a one-shot resolve at apply time, which
 * assumes the host is present before the row mounts. That held on 0.2.0/0.2.1 but
 * not on 0.2.2, where the launcher-committed `appReady` gates the host services
 * (P-17 staging: both adapters were never registered on the target). Waiting
 * through Cordis's own `inject` restores the ordering-independent contract without
 * polling and without a timeout: the callback runs exactly when every required
 * service exists, and the caller recomputes the preflight against that live host.
 * A host that never provides them keeps the honest transient refusal.
 * @param ctx - the controller's plugin context.
 * @param adapters - the adapter registry the controller published.
 * @param onMount - receives the mount outcome and the report computed against the ready host.
 * @returns nothing; the registration belongs to the caller's fiber.
 */
export function mountDshRuntimeWhenHostReady(
  ctx: Context,
  adapters: MyWorkAdapters<undefined>,
  onMount: (mount: {
    readonly runtime: DshRuntimeMount
    readonly preflight: HostPreflightReport
    /** The injected, service-ready host context (services exist here, not at apply time). */
    readonly scoped: Context
  }) => void,
): void {
  void ctx.inject([...HOST_REQUIRED_SERVICES], scoped => {
    const runtime = mountDshRuntime(scoped, adapters)
    onMount({ runtime, preflight: createHostPreflight(scoped, runtime), scoped })
  })
}

/**
 * Resolve one live Session by id through the public `ctx.get` accessor.
 *
 * The model-request guard needs the session header lineage for the budget book.
 * Reading `ctx.sessions` directly requires the plugin fiber to declare an
 * `inject` on that service; the controller intentionally declares none, and on
 * Cordis 4.1.0 a raw read throws `cannot get property "sessions" without inject`
 * even with optional chaining — every model request then failed at its first
 * stream (P-20 rehearsal F-20-1). `ctx.get` is the supported, inject-free
 * accessor and the same pattern the rest of this module already uses.
 * @param ctx - the controller's plugin context.
 * @param sessionId - session identity to resolve.
 * @returns the live Session when one is attached, otherwise `undefined`.
 */
export function sessionById(ctx: Context, sessionId: string): unknown {
  const sessions = ctx.get('sessions') as { get?(id: string): unknown } | undefined
  return sessions?.get?.(sessionId)
}

/** The control-plane service published as `myworkController`. */
export class MyWorkControllerService extends Service implements MyWorkController {
  // TypeScript-private, not `#`-private: Cordis hands services to callers
  // through a proxy, and an ECMAScript private field is unreachable through it.
  private state: ControllerState
  private readonly config: ControllerConfig
  private readonly clock: ClockPort
  /** The attached model-request doctor; absent until `apply` composes the book. */
  private modelRequestDoctor: (() => readonly DiagnosticReport[]) | undefined
  private operationalDoctor: (() => readonly DiagnosticReport[]) | undefined
  /** The E-03 mount preflight; attached by `apply` after the runtime mount attempt. */
  private hostPreflightReport: HostPreflightReport | undefined
  /** The opt-in read-only `sessionQuery` diagnostic (P-27); attached by `apply`. */
  private sessionQueryDiagnosticsReport: SessionQueryDiagnosticsReport | undefined

  /**
   * @param ctx - the context the service is registered in; the owning fiber
   *   unregisters it on unload.
   * @param config - resolved row configuration.
   * @param clock - time source used for lifecycle timestamps.
   */
  constructor(ctx: Context, config: ControllerConfig, clock: ClockPort) {
    super(ctx, MYWORK_CONTROLLER_SERVICE)
    this.config = config
    this.clock = clock
    this.state = mountController(initialControllerState(), clock.now())
    if (this.config.diagnostics) this.write(`${mountDiagnostic(this.info())} ${sqliteDiagnostic()}`)
  }

  /** Snapshot of the controller's current lifecycle state. */
  info(): ControllerInfo {
    return controllerInfo(this.state, {
      service: MYWORK_CONTROLLER_SERVICE,
      version: CONTROLLER_VERSION,
      boundedContexts: BOUNDED_CONTEXTS,
    })
  }

  /**
   * Attach the read-only model-request doctor to the published service (T05-C
   * tails).
   *
   * `apply` owns the `ModelRequestLedger`, but the embeds and the resident entry
   * get the *service*, so the doctor is reached through it rather than through a
   * closure only the row can see. Creating the ledger happens after the service
   * is constructed, which is why this is an attachment and not a constructor
   * argument.
   * @param read - the doctor reading, called on each request.
   */
  attachModelRequestDiagnostics(read: () => readonly DiagnosticReport[]): void {
    this.modelRequestDoctor = read
  }

  /**
   * Attach the E-03 mount preflight to the published service.
   *
   * The doctor/CLI reaches the controller through the service, so a preflight
   * refusal or an admitted-but-untested host version is readable there rather
   * than only in a stderr line. The same report is emitted as one structured
   * `mywork/host-preflight` event by {@link emitHostPreflight}.
   * @param report - the preflight report built at mount.
   */
  attachHostPreflight(report: HostPreflightReport, options?: { readonly quiet?: boolean }): void {
    this.hostPreflightReport = report
    if (report.refused && options?.quiet !== true) this.write(`dsh-mywork: host preflight REFUSED (${String(report.refusalCode)})`)
  }

  /**
   * The E-03 mount preflight: host version class, required/optional services,
   * session-reader capability and the runtime-mount outcome.
   *
   * Read-only door for the doctor/CLI (T17); `undefined` before `apply` reaches
   * the mount, which is an honest "not measured yet", not an empty success.
   * @returns the attached report, or `undefined` when the mount has not run.
   */
  hostPreflight(): HostPreflightReport | undefined {
    return this.hostPreflightReport
  }

  /**
   * The P-25 doctor view of the E-03 preflight (Tier2).
   *
   * One summary entry plus one entry per stable class code
   * (`host.preflight.class:<code>`) in the canonical `DiagnosticReport`
   * vocabulary, so the operator sees versionClass / missing required services /
   * refusal without reading stderr. Absent before the mount is an `unknown`
   * warning, never an empty "all good" list.
   * @returns parallel doctor findings for `myworkController.hostPreflight()`.
   */
  hostPreflightDiagnostics(): readonly DiagnosticReport[] {
    const report = this.hostPreflightReport
    if (report === undefined) {
      return Object.freeze([
        Object.freeze({
          check: 'host.preflight',
          severity: 'warning' as const,
          detail: 'unknown: the mount preflight has not run yet',
        }),
      ])
    }
    return hostPreflightDiagnostics(report)
  }

  /**
   * Attach the opt-in read-only `sessionQuery` diagnostic (P-27).
   *
   * `apply` attaches the `disabled` report at mount and replaces it with the
   * probe result when `Config.sessionQueryDiagnostics` is set.
   * @param report - the read-only diagnostic report.
   */
  attachSessionQueryDiagnostics(report: SessionQueryDiagnosticsReport): void {
    this.sessionQueryDiagnosticsReport = report
  }

  /**
   * The read-only `sessionQuery` diagnostic for the doctor/CLI (P-27): stable
   * code, capability flags, and a session count from a read-only listing.
   * @returns the attached report, or `undefined` before `apply` runs.
   */
  sessionQueryDiagnostics(): SessionQueryDiagnosticsReport | undefined {
    return this.sessionQueryDiagnosticsReport
  }

  /**
   * The T05-C doctor of the model-request book: its state, the token meter's
   * availability, unknown usage, retry charges, tracked sessions and rate
   * coverage, in the canonical `DiagnosticReport` shape.
   *
   * A composition that never attached a book says so (an `unknown`, not an empty
   * "all good" report), and this method never writes: it is the read-only door
   * the full doctor/CLI (T17) will consume.
   */
  modelRequestDiagnostics(): readonly DiagnosticReport[] {
    const read = this.modelRequestDoctor
    if (read === undefined) {
      return Object.freeze([
        Object.freeze({
          check: 'model-request.book',
          severity: 'warning' as const,
          detail: 'unknown: this composition did not attach a model-request book',
        }),
      ])
    }
    return read()
  }

  attachOperationalDiagnostics(read: () => readonly DiagnosticReport[]): void {
    this.operationalDoctor = read
  }

  /** Compose the cached host probes, live storage readings and the model-request book. */
  doctor(): readonly DiagnosticReport[] {
    const session = this.sessionQueryDiagnostics()
    const sessionFinding: DiagnosticReport = Object.freeze({
      check: 'host.session-query',
      severity: session?.status === 'refused' ? 'error'
        : session === undefined || session.code === SESSION_QUERY_DIAGNOSTICS_CODES.listingUnavailable ? 'warning' : 'ok',
      detail: session === undefined ? 'the session query has not been observed'
        : `${session.code}${session.sessions === undefined ? '' : `; sessions=${session.sessions.count}`}`,
    })
    const operational = this.safeFindings('operational', () => this.operationalDoctor?.() ?? [])
    const requests = this.safeFindings('model-request', () => this.modelRequestDiagnostics().map(finding =>
      finding.check === 'model-request.book' && finding.severity === 'error'
        ? Object.freeze({ check: finding.check, severity: finding.severity, detail: 'the model-request book could not be read' })
        : finding,
    ))
    return Object.freeze([
      ...this.hostPreflightDiagnostics(),
      sessionFinding,
      ...operational,
      ...requests,
    ])
  }

  /** Read one attached source without letting its exception hide every other finding. */
  private safeFindings(source: string, read: () => readonly DiagnosticReport[]): readonly DiagnosticReport[] {
    try {
      return read()
    } catch {
      return Object.freeze([Object.freeze({
        check: `doctor.${source}`,
        severity: 'error' as const,
        detail: `the ${source} diagnostic source could not be read`,
      })])
    }
  }

  /**
   * Settle the controller: record the stop time, then emit the optional
   * diagnostic. Registered as the plugin's shutdown effect and idempotent, so
   * an explicit call followed by unload is safe.
   */
  stop(): void {
    if (this.state.phase === 'stopped') return
    const uptimeMs = controllerUptimeMs(this.state, this.clock.now())
    this.state = stopController(this.state, this.clock.now())
    if (this.config.diagnostics) this.write(stopDiagnostic(this.info(), uptimeMs))
  }

  /** Write one lifecycle diagnostic line; stderr keeps stdout protocol-clean. */
  private write(line: string): void {
    process.stderr.write(`${line}\n`)
  }
}

/**
 * The adapter registry published as `myworkAdapters` (architecture §44).
 *
 * An adapter row registers its declaration here from its own `apply` and keeps
 * the returned handle; when the controller unloads, every registration that is
 * still open is removed with it, so a stopped plugin leaves no adapter behind.
 */
export class MyWorkAdaptersService extends Service implements MyWorkAdapters<undefined> {
  // TypeScript-private, not `#`-private: Cordis hands services to callers
  // through a proxy, and an ECMAScript private field is unreachable through it.
  private readonly registry: AdapterRegistry<undefined>

  /**
   * @param ctx - the context the service is registered in; the owning fiber
   *   unregisters it on unload.
   * @param observer - optional observability hooks for the registry (§38).
   */
  constructor(ctx: Context, observer?: AdapterRegistryObserver) {
    super(ctx, MYWORK_ADAPTERS_SERVICE)
    this.registry = createAdapterRegistry<undefined>(observer === undefined ? {} : { observer })
  }

  /** Number of adapters registered right now. */
  get size(): number {
    return this.registry.size
  }

  /**
   * Accept an adapter declaration.
   * @param registration - declaration plus the factory that builds the instance.
   * @param context - passed to the registration's factory.
   * @throws {TypeError} when the declaration is malformed.
   * @throws {AdapterRefusal} `CONTRACT_MISMATCH` for an incompatible contract revision, `TASK_CONFLICT` for a duplicate id.
   */
  register<TPort>(
    registration: AdapterRegistration<TPort, undefined>,
    context?: undefined,
  ): AdapterRegistrationHandle<TPort> {
    return this.registry.register(registration, context)
  }

  /**
   * Remove one adapter.
   * @param adapter - kind and id of the adapter.
   */
  unregister(adapter: AdapterKey): boolean {
    return this.registry.unregister(adapter)
  }

  /**
   * Negotiate a port: first adapter of the kind that implements a compatible
   * revision and declares every required capability.
   * @param kind - port family the caller needs.
   * @param requirement - revision and capabilities the caller needs.
   */
  resolve<TPort = unknown>(kind: AdapterKind, requirement?: AdapterRequirement): AdapterResolution<TPort> {
    return this.registry.resolve<TPort>(kind, requirement)
  }

  /**
   * Like {@link MyWorkAdaptersService.resolve}, but throws the refusal.
   * @param kind - port family the caller needs.
   * @param requirement - revision and capabilities the caller needs.
   * @throws {AdapterRefusal} the refusal `resolve` would have returned.
   */
  require<TPort = unknown>(kind: AdapterKind, requirement?: AdapterRequirement): TPort {
    return this.registry.require<TPort>(kind, requirement)
  }

  /**
   * Declarations of the registered adapters, in registration order.
   * @param kind - optional port family filter.
   */
  list(kind?: AdapterKind): readonly AdapterCapabilityManifest[] {
    return this.registry.list(kind)
  }

  /**
   * Remove every registration; registered as the plugin's shutdown effect.
   * @returns how many adapters were removed.
   */
  close(): number {
    return this.registry.clear()
  }
}
