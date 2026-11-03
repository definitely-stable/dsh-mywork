/**
 * The production worktree isolation of one deployment (§19; plan 24 T05-A).
 *
 * Until this module the isolation seam ({@link AttemptIsolation}) was injected
 * by tests only, so a deployment that switched the attempt runtime on had no
 * way to run an attempt at all. It is composed here from the worktree adapter's
 * two ports — the real `git` and `git worktree` — over the shared checkout the
 * deployment names, and it adds the two things the adapter leaves to its caller:
 *
 * - **A registry backed by the durable binding.** The adapter keeps the
 *   attempts it prepared in a registry, and an in-memory one forgets them on a
 *   restart. The binding itself is durable — the claim saga writes it into
 *   `attempt_worktree` in the same cycle that prepared the checkout — so this
 *   registry answers from memory first and from that row second, which is what
 *   lets `resolve` and `cleanup` act on the checkout of an attempt an earlier
 *   process created.
 * - **The head reader.** The gates and the worker's pin read the head of the
 *   attempt's own checkout (`R-73`); here it is the git port's `resolveHead`,
 *   so the pin, the verdicts and the approval speak about one head read the same
 *   way.
 * @module
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { AttemptId, WorkspaceId, WorktreeRegistration } from '@dsh-mywork/contracts'
import { defineOperationMeta, isWithinRoot } from '@dsh-mywork/core'
import { ATTEMPT_WORKTREE_TABLE } from '@dsh-mywork/execution'
import type { HeadReader } from '@dsh-mywork/gate-runner'
import type { MyWorkStore } from '@dsh-mywork/storage'
import {
  createGitPort,
  createWorktreePort,
  createWorktreeRegistry,
  type WorktreeRegistry,
} from '@dsh-mywork/worktree-adapter'

import type { AttemptIsolation } from './app.ts'

/** Prefix of every branch the production isolation creates. */
export const ATTEMPT_BRANCH_PREFIX = 'mywork/'

/** How long a settled worktree is kept before cleanup may remove it: seven days. */
export const ATTEMPT_WORKTREE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/** Directory below the MyWork root that holds the attempts' worktrees. */
export const ATTEMPT_WORKTREES_DIR_NAME = 'worktrees'

/** The isolation a deployment declares, as the row configuration carries it. */
export interface AttemptIsolationConfig {
  /** Absolute path of the shared checkout every worktree is cut from. */
  readonly repository: string
  /** Absolute directory the worktrees live under; defaults to `<MyWork root>/worktrees`. */
  readonly worktreeRoot?: string
  /** How long a settled worktree is kept; defaults to {@link ATTEMPT_WORKTREE_RETENTION_MS}. */
  readonly retentionMs?: number
}

/** Fields of {@link AttemptIsolationConfig}; the shape is closed. */
const ISOLATION_CONFIG_FIELDS: readonly string[] = Object.freeze(['repository', 'worktreeRoot', 'retentionMs'])

/** What {@link createProductionIsolation} needs. */
export interface ProductionIsolationDeps {
  /** The declared isolation, already read by {@link readAttemptIsolationConfig}. */
  readonly config: AttemptIsolationConfig
  /** The MyWork root the default worktree directory is derived from. */
  readonly myworkRoot: string
  /** The open controller store, resolved per call: it exists only while this controller leads. */
  readonly store: () => MyWorkStore | undefined
}

/** The isolation seam and the head reader that belongs to it. */
export interface ProductionIsolation {
  /** The seam the composition root hands the saga, the worker and the integrator. */
  readonly isolation: AttemptIsolation
  /** Reader of a checkout's head, for the gates and the worker's pin. */
  readonly readHead: HeadReader
  /** Directory the worktrees are created under. */
  readonly worktreeRoot: string
}

/**
 * Read the isolation a row declares.
 * @param value - the `isolation` key of the row configuration.
 * @returns the declaration, or `undefined` when the row declares none.
 * @throws {TypeError} for a declaration this deployment could not honour: a
 *   relative or blank path, an unknown key, or a retention that is not a
 *   non-negative integer. A typo must fail the mount, never read as "no isolation".
 */
/**
 * Whether a declared path is fully qualified on POSIX or Windows, and one the
 * containment check can read.
 *
 * Stricter than `node:path.isAbsolute`, which on Windows accepts `\repo` (rooted
 * on whatever drive the process runs from) and an incomplete UNC prefix. The
 * second half asks the containment check itself: a path it cannot canonicalize
 * (a trailing `.` segment, a bare `\\server`) would refuse every workspace later
 * instead of failing the mount now.
 * @param path - the declared path.
 */
export function isDeclaredAbsolutePath(path: unknown): path is string {
  return typeof path === 'string'
    && (/^\//.test(path) || /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\]+\\[^\\]+/.test(path))
    && isWithinRoot(path, path)
}

export function readAttemptIsolationConfig(value: unknown): AttemptIsolationConfig | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('dsh-mywork: isolation must be an object with an absolute "repository"')
  }
  const record = value as Record<string, unknown>
  const extra = Object.keys(record).find(key => !ISOLATION_CONFIG_FIELDS.includes(key))
  if (extra !== undefined) throw new TypeError(`dsh-mywork: isolation does not take "${extra}"`)
  const absolute = (field: string): string | undefined => {
    const path = record[field]
    if (path === undefined && field !== 'repository') return undefined
    if (typeof path !== 'string' || path.trim() !== path || !isDeclaredAbsolutePath(path)) {
      throw new TypeError(`dsh-mywork: isolation.${field} must be an absolute path, received ${JSON.stringify(path)}`)
    }
    return path
  }
  const repository = absolute('repository') as string
  const worktreeRoot = absolute('worktreeRoot')
  const retentionMs = record.retentionMs
  if (retentionMs !== undefined && (!Number.isSafeInteger(retentionMs) || (retentionMs as number) < 0)) {
    throw new TypeError(`dsh-mywork: isolation.retentionMs must be a non-negative integer, received ${JSON.stringify(retentionMs)}`)
  }
  return Object.freeze({
    repository,
    ...(worktreeRoot === undefined ? {} : { worktreeRoot }),
    ...(retentionMs === undefined ? {} : { retentionMs: retentionMs as number }),
  })
}

/** One durable binding joined to the attempt that owns it. */
interface BindingRow {
  readonly attempt_id: string
  readonly workspace_id: string
  readonly task_id: string
  readonly path: string
  readonly branch: string
  readonly base_sha: string
  readonly head_sha: string | null
}

/** A durable row in the registration shape the adapter speaks. */
function registrationOf(row: BindingRow): WorktreeRegistration {
  return Object.freeze({
    attemptId: String(row.attempt_id),
    workspaceId: String(row.workspace_id),
    taskId: String(row.task_id),
    path: String(row.path),
    branch: String(row.branch),
    baseSha: String(row.base_sha),
    ...(row.head_sha === null ? {} : { headSha: String(row.head_sha) }),
  })
}

const BINDING_SELECT = `SELECT worktree.attempt_id, attempt.workspace_id, attempt.task_id, worktree.path,
       worktree.branch, worktree.base_sha, worktree.head_sha
  FROM ${ATTEMPT_WORKTREE_TABLE} AS worktree
  JOIN attempt ON attempt.attempt_id = worktree.attempt_id`

/**
 * A worktree registry that remembers what this process prepared and falls back
 * to the durable binding for the rest.
 *
 * The durable row is never written here: the saga owns it, and writing it from
 * a registry would be a second writer of one fact. A removal is remembered in
 * memory, because the row outlives the directory — it is the attempt's history —
 * and a registry that read it back right after `cleanup` would name a checkout
 * that no longer exists. Across a restart that memory is gone, so a durable row
 * is answered only while its directory exists: a checkout an earlier process
 * removed is not registered again, and the adapter answers `removed` for it.
 * @param store - the open controller store, resolved per call.
 */
export function createDurableWorktreeRegistry(store: () => MyWorkStore | undefined): WorktreeRegistry {
  const memory = createWorktreeRegistry()
  const removed = new Set<AttemptId>()

  /** The durable rows matching one clause, or none while no store is open. */
  function durable(clause: string, value: string): readonly WorktreeRegistration[] {
    const handle = store()
    if (handle === undefined) return []
    let rows: readonly unknown[]
    try {
      rows = handle.read(reader => reader.all(`${BINDING_SELECT} WHERE ${clause} ORDER BY worktree.created_at, worktree.attempt_id`, value))
    } catch {
      // A store that closed under the caller, or a schema it cannot read, has
      // nothing on file for this registry; the memory still answers.
      return []
    }
    return rows
      .map(row => registrationOf(row as BindingRow))
      .filter(registration => existsSync(registration.path))
  }

  return Object.freeze({
    put(registration: WorktreeRegistration): void {
      removed.delete(registration.attemptId)
      memory.put(registration)
    },
    get(attemptId: AttemptId): WorktreeRegistration | undefined {
      if (removed.has(attemptId)) return undefined
      return memory.get(attemptId) ?? durable('worktree.attempt_id = ?', attemptId)[0]
    },
    entries(workspaceId: WorkspaceId): readonly WorktreeRegistration[] {
      const held = memory.entries(workspaceId)
      const known = new Set(held.map(record => record.attemptId))
      const recorded = durable('attempt.workspace_id = ?', workspaceId)
        .filter(record => !known.has(record.attemptId) && !removed.has(record.attemptId))
      return Object.freeze([...held, ...recorded])
    },
    remove(attemptId: AttemptId): void {
      memory.remove(attemptId)
      removed.add(attemptId)
    },
  })
}

/**
 * Compose the production isolation over the shared checkout a deployment named.
 * @param deps - the declaration, the MyWork root, and the store resolver.
 * @returns the seam, its head reader, and the directory the worktrees live under.
 */
export function createProductionIsolation(deps: ProductionIsolationDeps): ProductionIsolation {
  const { config } = deps
  const worktreeRoot = config.worktreeRoot ?? join(deps.myworkRoot, ATTEMPT_WORKTREES_DIR_NAME)
  // §19: the shared checkout is never written. A worktree root inside it — named
  // directly, or by default when the MyWork root lies in the checkout — would cut
  // every attempt into the repository it isolates from.
  if (isWithinRoot(config.repository, worktreeRoot)) {
    throw new TypeError(
      `dsh-mywork: the worktree root "${worktreeRoot}" lies inside the repository "${config.repository}"; attempts must be cut outside the shared checkout`,
    )
  }
  const git = createGitPort()
  const worktrees = createWorktreePort({
    policy: {
      root: worktreeRoot,
      branchPrefix: ATTEMPT_BRANCH_PREFIX,
      retentionMs: config.retentionMs ?? ATTEMPT_WORKTREE_RETENTION_MS,
      keepDirty: true,
    },
    repository: config.repository,
    git,
    registry: createDurableWorktreeRegistry(deps.store),
  })
  const readHead: HeadReader = async cwd => {
    // A missing directory would reach git as a failed spawn and read as "git is
    // not installed"; the cause is the worktree, and it is named.
    if (!existsSync(cwd)) throw new Error(`dsh-mywork: the worktree "${cwd}" no longer exists, so its head cannot be read`)
    const head = await git.resolveHead(cwd, HEAD_READ_META)
    if (!head.ok) throw new Error(head.error.message)
    return head.value
  }
  return Object.freeze({
    isolation: Object.freeze({ worktrees, repository: config.repository, git }),
    readHead,
    worktreeRoot,
  })
}

/**
 * Operation identity of a head read. A read writes nothing, so the identity only
 * labels the git port's result, by the precedent of the scheduler's safety meta.
 */
const HEAD_READ_META = defineOperationMeta({ operationId: 'attempt-head-read', correlationId: 'attempt-isolation' })
