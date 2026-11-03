/**
 * Configuration layer declarations (§6.3; plan 24 T05-A): the documents the
 * resolver overlays, as one validated writer records them.
 *
 * {@link ConfigLayerDocument} had a resolver and no source: nothing stored a
 * layer, so a deployment resolved no `workflow` layer and every attempt's
 * context was refused with `missing:['workflow']`. A declaration names the
 * layer and the scope it applies to — nothing for the platform defaults and the
 * global layer, the team, workflow or workspace id otherwise — and the values the
 * layer contributes. Each write is a new revision of that (layer, scope)
 * document; the revisions are kept, the highest is the one that applies.
 *
 * The `task` layer is not declared here: a task's overrides belong to the task,
 * and this build has no task-scoped writer.
 * @module
 */

import type { ConfigLayer, ConfigLayerValues } from './config.ts'
import type { ControllerEpoch, Revision } from './ids.ts'
import type { TeamDeclarationActor } from './team-declaration.ts'

/** A layer a deployment declares through the writer. */
export type DeclaredConfigLayer = Exclude<ConfigLayer, 'task'>

/** Every declared layer, in §6.3 order. */
export const DECLARED_CONFIG_LAYERS: readonly DeclaredConfigLayer[] = Object.freeze([
  'platform-default',
  'global',
  'team',
  'workflow',
  'workspace',
])

/** Layers that apply everywhere and therefore name no scope. */
export const UNSCOPED_CONFIG_LAYERS: readonly DeclaredConfigLayer[] = Object.freeze(['platform-default', 'global'])

/** One layer document as a deployment declares it. */
export interface ConfigLayerDeclaration {
  /** The layer the document belongs to. */
  readonly layer: DeclaredConfigLayer
  /** The team, workflow or workspace id; absent for an unscoped layer. */
  readonly scopeId?: string
  /** The values the layer contributes. */
  readonly values: ConfigLayerValues
}

/** Fields a {@link ConfigLayerDeclaration} may carry; anything else is refused. */
export const CONFIG_LAYER_DECLARATION_FIELDS: readonly string[] = Object.freeze(['layer', 'scopeId', 'values'])

/** One write of a configuration layer. */
export interface ConfigLayerDeclarationCommand {
  /** The document as it should stand. */
  readonly declaration: ConfigLayerDeclaration
  /** Revision the caller observed; `0` declares the document for the first time. */
  readonly expectedRevision: Revision
  /** Epoch of the controller the caller believes leads. */
  readonly controllerEpoch: ControllerEpoch
}

/** What a recorded layer write answers: which document now stands at which revision. */
export interface ConfigLayerRecord {
  /** The layer written. */
  readonly layer: DeclaredConfigLayer
  /** The scope written; `''` for an unscoped layer. */
  readonly scopeId: string
  /** The revision this write produced; the first is revision 1. */
  readonly revision: Revision
  /** Operation that wrote it. */
  readonly operationId: string
  /** Who declared it. */
  readonly declaredBy: TeamDeclarationActor
  /** Clock reading of the write. */
  readonly declaredAt: number
}
