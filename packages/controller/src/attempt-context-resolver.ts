/**
 * What the context port of one attempt is measured against, resolved per request
 * (§6.3, §21.6, §29; plan 24 T05-A C2).
 *
 * `createAttemptContextPort` took its route and its workspace configuration once,
 * at construction. A deployment runs many workspaces and many identities, and the
 * documents it resolves from change while it runs, so a value captured at mount is
 * the configuration of nobody in particular. This resolver answers the two for the
 * attempt that asks:
 *
 * - **the configuration** is the workspace's own, read from the declared layers on
 *   every call (`WorkspaceConfigSource`). A refusal there — a closed store, a chain
 *   that answers twice — is the attempt's refusal;
 * - **the route** is the one the attempt's identity runs on. The attempt row names
 *   the agent; the declared identity names the blueprint, and the blueprint's model
 *   policy is walked against the live catalog (`routeModel`). The blueprint must be
 *   the revision the attempt froze at launch: a route read from a blueprint declared
 *   since would measure the snapshot against a model the attempt never chose, and an
 *   attempt that froze no blueprint revision is refused rather than routed against
 *   whatever is declared now. The frozen set carries the revision and no blueprint
 *   id, so a retargeted identity whose new blueprint happens to stand at the same
 *   revision is not told apart (§35 freezes revisions, not ids).
 *
 * Every port is resolved on the call, never captured: the catalog adapter may mount
 * after the controller, and a store that closed must refuse rather than answer from
 * the last open one.
 * @module
 */

import {
  type AgentId,
  type AttemptId,
  type ModelCatalogPort,
  type ModelRouteProvenance,
  type OperationMeta,
  type ResolvedWorkspaceConfig,
  type Result,
  type SchedulerAgent,
} from '@dsh-mywork/contracts'
import { MyWorkError, fail, isCounter, ok, routeModel } from '@dsh-mywork/core'
import type { AttemptContextRequest } from '@dsh-mywork/execution'

import type { WorkspaceConfigSource } from './config-layers.ts'

/** What one attempt's snapshot is measured against. */
export interface AttemptContextResolution {
  /** §29 provenance of the route the attempt's identity runs on. */
  readonly route: ModelRouteProvenance
  /** The workspace's configuration, resolved from the declared layers (§6.3). */
  readonly workspaceConfig: ResolvedWorkspaceConfig
}

/** Resolves the route and the configuration of one attempt. */
export interface AttemptContextResolver {
  /**
   * Resolve both for the attempt that asks.
   * @param request - the attempt, its workspace, and the revisions it froze.
   * @param meta - operation identity carried by the result.
   */
  resolve(request: AttemptContextRequest, meta: OperationMeta): Promise<Result<AttemptContextResolution>>
}

/** Dependencies of {@link createAttemptContextResolver}; every one is read on the call. */
export interface AttemptContextResolverDeps {
  /** The declared configuration layers. */
  readonly workspaceConfig: () => WorkspaceConfigSource | undefined
  /** The agent an attempt records; `undefined` when the attempt is unknown or the store is closed. */
  readonly attemptAgent: (attemptId: AttemptId) => AgentId | undefined
  /** The declared identities; `undefined` when they cannot be read. */
  readonly agents: () => Promise<readonly SchedulerAgent[] | undefined>
  /** The live model catalog; `undefined` when none is mounted. */
  readonly catalog: () => ModelCatalogPort | undefined
}

/** Answer with one typed refusal. */
function refusal<T>(code: MyWorkError['code'], message: string, details: Readonly<Record<string, unknown>>, meta: OperationMeta): Result<T> {
  return fail(new MyWorkError(code, `dsh-mywork: ${message}`, { details }), meta)
}

/** The message of a thrown value. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build the per-request resolver of an attempt's route and configuration.
 * @param deps - the configuration source, the attempt and identity readers, and the catalog.
 * @throws {TypeError} when a dependency is not a resolver.
 */
export function createAttemptContextResolver(deps: AttemptContextResolverDeps): AttemptContextResolver {
  for (const name of ['workspaceConfig', 'attemptAgent', 'agents', 'catalog'] as const) {
    if (typeof deps?.[name] !== 'function') {
      throw new TypeError(`dsh-mywork: the attempt context resolver needs ${name} as a resolver`)
    }
  }

  /** The route the identity of the attempt runs on. */
  async function routeOf(request: AttemptContextRequest, meta: OperationMeta): Promise<Result<ModelRouteProvenance>> {
    const { attemptId } = request
    let agentId: AgentId | undefined
    try {
      agentId = deps.attemptAgent(attemptId)
    } catch (error) {
      return refusal('ADAPTER_UNAVAILABLE', `the attempt "${attemptId}" could not be read: ${describe(error)}`, { attemptId, reason: 'attempt-unavailable' }, meta)
    }
    if (agentId === undefined) {
      return refusal('ADAPTER_UNAVAILABLE', `no attempt "${attemptId}" can be read, so its identity and route are unknown`, {
        attemptId,
        reason: 'attempt-unavailable',
      }, meta)
    }
    let declared: readonly SchedulerAgent[] | undefined
    try {
      declared = await deps.agents()
    } catch (error) {
      return refusal('ADAPTER_UNAVAILABLE', `the declared identities could not be read: ${describe(error)}`, { attemptId, agentId, reason: 'agents-unavailable' }, meta)
    }
    if (declared === undefined) {
      return refusal('ADAPTER_UNAVAILABLE', 'the declared identities cannot be read, so the route of an attempt is unknown', {
        attemptId,
        agentId,
        reason: 'agents-unavailable',
      }, meta)
    }
    const agent = declared.find(candidate => candidate.identity.id === agentId)
    if (agent === undefined) {
      return refusal('CONTRACT_MISMATCH', `attempt "${attemptId}" records the identity "${agentId}", which is not declared`, {
        attemptId,
        agentId,
      }, meta)
    }
    // The blueprint the attempt froze, not the one declared since: the route of a
    // snapshot is the route of the configuration the launch chose.
    const frozen = request.frozen?.['agent-blueprint']
    if (!isCounter(frozen)) {
      return refusal('CONTRACT_MISMATCH', `attempt "${attemptId}" froze no usable agent-blueprint revision, so the blueprint it runs is unknown`, {
        attemptId,
        agentId,
        missing: ['agent-blueprint'],
      }, meta)
    }
    if (agent.blueprint.revision !== frozen) {
      return refusal('STALE_REVISION', `attempt "${attemptId}" froze blueprint revision ${frozen} of "${agent.blueprint.id}", and revision ${agent.blueprint.revision} is declared now`, {
        attemptId,
        agentId,
        blueprintId: agent.blueprint.id,
        expected: frozen,
        actual: agent.blueprint.revision,
      }, meta)
    }
    let port: ModelCatalogPort | undefined
    try {
      port = deps.catalog()
    } catch (error) {
      return refusal('ADAPTER_UNAVAILABLE', `the model catalog could not be resolved: ${describe(error)}`, { attemptId, reason: 'catalog-unavailable' }, meta)
    }
    if (port === undefined) {
      return refusal('ADAPTER_UNAVAILABLE', 'no model catalog is mounted, so the route of an attempt cannot be selected', {
        attemptId,
        reason: 'catalog-unavailable',
      }, meta)
    }
    let decision: Awaited<ReturnType<typeof routeModel>>
    try {
      decision = await routeModel({ request: { policy: agent.blueprint.modelPolicy }, port })
    } catch (error) {
      return refusal('CONTRACT_MISMATCH', `the model policy of blueprint "${agent.blueprint.id}" could not be routed: ${describe(error)}`, {
        attemptId,
        blueprintId: agent.blueprint.id,
      }, meta)
    }
    if (decision.kind === 'refused') {
      return refusal('CAPABILITY_UNSUPPORTED', `the catalog serves no route of blueprint "${agent.blueprint.id}" (${decision.reason})`, {
        attemptId,
        blueprintId: agent.blueprint.id,
        reason: decision.reason,
        // The whole walk, with the provider's own words: an operator reads why every
        // candidate was unusable, not only that none was chosen (§29).
        evaluations: decision.evaluations,
      }, meta)
    }
    return ok(decision.provenance, meta)
  }

  return Object.freeze({
    async resolve(request: AttemptContextRequest, meta: OperationMeta): Promise<Result<AttemptContextResolution>> {
      let source: WorkspaceConfigSource | undefined
      try {
        source = deps.workspaceConfig()
      } catch (error) {
        return refusal('ADAPTER_UNAVAILABLE', `the configuration source could not be resolved: ${describe(error)}`, {
          workspaceId: request.workspaceId,
          reason: 'config-unavailable',
        }, meta)
      }
      if (source === undefined) {
        return refusal('ADAPTER_UNAVAILABLE', 'no configuration source is composed, so the configuration of an attempt is unknown', {
          workspaceId: request.workspaceId,
          reason: 'config-unavailable',
        }, meta)
      }
      let workspaceConfig: Result<ResolvedWorkspaceConfig>
      try {
        workspaceConfig = source.resolve(request.workspaceId, meta)
      } catch (error) {
        return refusal('ADAPTER_UNAVAILABLE', `the configuration of workspace "${request.workspaceId}" could not be resolved: ${describe(error)}`, {
          workspaceId: request.workspaceId,
          attemptId: request.attemptId,
          reason: 'config-unavailable',
        }, meta)
      }
      if (!workspaceConfig.ok) return workspaceConfig
      const route = await routeOf(request, meta)
      if (!route.ok) return route
      return ok(Object.freeze({ route: route.value, workspaceConfig: workspaceConfig.value }), meta)
    },
  })
}
