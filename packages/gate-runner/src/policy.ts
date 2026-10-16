/**
 * The gate set one workspace runs (architecture §19; MW-023, E-16, E-15).
 *
 * The set belongs to the workspace, never to the task: a task cannot widen its
 * own verification, and a workspace without a policy is refused with
 * `GATE_UNCONFIGURED` instead of passing by default. `ResolvedWorkspaceConfig`
 * (`packages/contracts/src/config.ts`) is the configuration root a caller
 * resolves first; the source below is keyed by its `workspaceId`, so no second
 * source of truth is introduced and the `Task` entity is not extended.
 *
 * The policy runner also enforces the exact-head rule: it reads the head before
 * the first gate, between the gates, and after the last one, and a head that
 * moved discards every verdict of the run — the logs stay behind, because they
 * are the evidence of *why* the run was refused.
 *
 * A deployment hands its gate set in as data — raw JSON or YAML — and nothing
 * checked it on the way in: the config model carries no gate field and the port
 * was only ever injectable (R-68). {@link readGatePolicies} is that entry: it
 * turns a declaration into policies and refuses one the runner could not act
 * on, naming the field that broke rather than calling the document "invalid".
 * @module
 */

import {
  GATE_POLICY_FIELDS,
  GATE_SPEC_FIELDS,
  isGatePassing,
  type GatePolicy,
  type GateResult,
  type GateRunResult,
  type GateSpec,
  type MyWorkErrorShape,
  type OperationMeta,
  type Result,
  type WorkspaceId,
} from '@dsh-mywork/contracts'

import { GateError, isGateError } from './errors.ts'
import {
  GATE_BASE_ID,
  GATE_HEAD_ID,
  assertHeadSha,
  assertUniqueGateIds,
  isLocalGateId,
  resolveGateCwd,
  runGate,
  settleLocalGate,
  type GateArtifactSink,
  type GateRunOptions,
  type HeadReader,
  type LocalGateOutcome,
} from './runner.ts'

/**
 * Where the gate set of a workspace comes from.
 *
 * A source is a lookup and nothing else: it has no default set, because a
 * default would be a workspace whose verification nobody configured.
 */
export interface GatePolicySource {
  /**
   * Policy configured for one workspace.
   * @param workspaceId - the workspace asking.
   * @returns the policy, or `undefined` when the workspace has none.
   */
  policyFor(workspaceId: WorkspaceId): GatePolicy | undefined
}

/** What a policy run needs beyond the gates themselves. */
export interface GatePolicyRunOptions {
  /** Workspace the run belongs to; carried onto every stored log. */
  readonly workspaceId: WorkspaceId
  /** Worktree root every gate runs in. */
  readonly cwd: string
  /**
   * Reads the worktree's head. The runner never reads git itself, so the head a
   * verdict is pinned to is always the injected one.
   */
  readonly readHead: HeadReader
  /** Injected time source for the artifacts' readings. */
  readonly clock: GateRunOptions['clock']
  /** Sink every gate log is stored in before its verdict is returned. */
  readonly artifacts: GateArtifactSink
  /**
   * Base commit of the attempt, compared by the reserved gate id {@link GATE_BASE_ID}.
   * A policy that configures that gate without supplying the base gets `error`
   * with `GATE_MISSING` — an unrun comparison is never a pass.
   */
  readonly attemptBaseSha?: string
  /** Head the attempt is expected to verify, compared by {@link GATE_HEAD_ID}. */
  readonly expectedHeadSha?: string
  /** Caller cancellation; forwarded to every gate. */
  readonly signal?: AbortSignal
  /** Bound on one gate's captured output; defaults to the runner's bound. */
  readonly maxBufferBytes?: number
}

/**
 * Build a frozen source over a list of policies.
 * @param policies - one policy per workspace; a workspace configured twice is refused.
 * @returns a source whose `policyFor` returns the configured policy itself.
 * @throws {GateError} `invalid-policy` when a policy is malformed or a workspace appears twice.
 */
export function defineGatePolicySource(policies: readonly GatePolicy[]): GatePolicySource {
  const byWorkspace: Record<string, GatePolicy> = {}
  for (const policy of policies) {
    assertPolicy(policy)
    if (Object.hasOwn(byWorkspace, policy.workspaceId)) {
      throw new GateError('invalid-policy', `dsh-mywork: workspace "${policy.workspaceId}" is configured twice`, {
        details: { workspaceId: policy.workspaceId },
      })
    }
    byWorkspace[policy.workspaceId] = policy
  }
  const configured = Object.freeze({ ...byWorkspace })
  return Object.freeze({
    policyFor: (workspaceId: WorkspaceId): GatePolicy | undefined => configured[workspaceId],
  })
}

/**
 * Resolve the policy of one workspace, or refuse.
 * @param source - the configured policies.
 * @param workspaceId - the workspace asking.
 * @returns the configured policy.
 * @throws {GateError} `gate-unconfigured` when the workspace has no policy; the
 *   caller maps it onto `GATE_UNCONFIGURED`, never onto a default set.
 */
export function resolveGatePolicy(source: GatePolicySource, workspaceId: WorkspaceId): GatePolicy {
  const policy = source.policyFor(workspaceId)
  if (policy === undefined) {
    throw new GateError('gate-unconfigured', `dsh-mywork: workspace "${workspaceId}" has no gate policy`, {
      details: { workspaceId },
    })
  }
  return policy
}

/**
 * Failure code a declaration that is not a gate set earns.
 *
 * It is an existing §42 code rather than a new one: a declaration the contract
 * cannot read is the same disagreement between a caller and the contract that
 * `createAttemptGatePort` reports for a malformed request, and §42 closes the
 * vocabulary a caller may branch on. The code belongs to the *shape* of the
 * declaration; what a configured policy then decides travels as a gate refusal
 * reason instead.
 */
const DECLARATION_REFUSAL_CODE = 'CONTRACT_MISMATCH'

/**
 * Operation identity of a declaration read.
 *
 * Reading a declaration is not a mutation of the board, so there is no
 * caller-issued operation to carry: the identity names the read itself. It is
 * the same for every call, which is what makes two reads of one declaration
 * recognisably one answer.
 */
const DECLARATION_META: OperationMeta = Object.freeze({
  operationId: 'gate-policy-declaration-read',
  correlationId: 'gate-policy-declaration-read',
})

/**
 * Characters a shell acts on. They are refused in a bare `command` because the
 * runner spawns an executable and an argument vector with `shell: false`
 * (`./runner.ts`): a declaration that asks for a pipe, a redirect, a glob, an
 * expansion, or a substitution is asking for something that will never happen.
 * In an absolute executable path punctuation is literal; control characters
 * are refused in every command.
 */
const SHELL_METACHARACTERS = /[|&;<>$`*?~\u0000-\u001f\u007f]/

/** Whitespace, which separates the words of a command line. */
const WHITESPACE = /\s/

/**
 * Bound on the declaration value a refusal quotes.
 *
 * A refusal names the field; the value is there to make the defect visible, not
 * to copy a document into an audit log.
 */
const DECLARATION_VALUE_MAX_CHARS = 120

/** A validated piece of a declaration, or the refusal that stopped the read. */
type Checked<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: MyWorkErrorShape }

/**
 * Read the gate policies a deployment declared.
 *
 * The argument is the declaration as configuration parsed it — raw JSON or
 * YAML, or an object a loader built — and not a `GatePolicy[]` a caller
 * promises to have checked, because until this function answers nothing has.
 * This is the entry `attemptGates` never had: the port was injectable and the
 * config model carries no gate field (R-68), so a deployment could only be
 * wired by handing the composition root a list nothing had validated.
 *
 * Two families of rule are enforced, and every refusal names the *field* that
 * broke — `details.field` is a path such as `gatePolicies[1].gates[0].command`,
 * so a loader can point at the line it read:
 *
 * - **The shape is closed.** A field the contract does not declare
 *   ({@link GATE_POLICY_FIELDS}, {@link GATE_SPEC_FIELDS}) is refused instead of
 *   ignored, so a declaration cannot believe it configured a bound the runner
 *   never reads. Duplicate gate ids inside a policy and duplicate workspace ids
 *   between policies are refused too: both leave "which gate is this" or "which
 *   policy applies" without one answer.
 * - **A gate is an executable, never a command line.** A `command` that is
 *   really a command line (`npm test`) or that asks a shell to do something
 *   (`pnpm run build | tee gate.log`) is refused here rather than split,
 *   quoted, or handed to a shell by this reader. The single exception is an
 *   absolute executable path, where a space belongs to the path rather than to
 *   an argument list (`C:\Program Files\nodejs\node.exe`): the reader never
 *   resolves a path, so it decides "one token or a command line" by shape, and
 *   an absolute path in either dialect is one token.
 *
 * An empty declaration reads as an empty policy set rather than as a defect: no
 * workspace is configured, and a run against one then refuses
 * `GATE_UNCONFIGURED` — the runner's existing answer, which this reader does not
 * duplicate.
 * @param value - the declaration, as configuration parsed it; any shape.
 * @returns the declared policies in declaration order, frozen, or the refusal
 *   that names the field which broke.
 */
export function readGatePolicies(value: unknown): Result<readonly GatePolicy[]> {
  const checked = checkDeclaration(value)
  return checked.ok
    ? Object.freeze({ ok: true as const, value: checked.value, meta: DECLARATION_META })
    : Object.freeze({ ok: false as const, error: checked.error, meta: DECLARATION_META })
}

/**
 * Read a declaration into policies, or the first refusal it earns.
 *
 * Checks run in declaration order and stop at the first defect: a reader that
 * collected every defect would still answer with one failure, and an operator
 * repairs one field at a time.
 * @param value - the declaration.
 */
function checkDeclaration(value: unknown): Checked<readonly GatePolicy[]> {
  if (!Array.isArray(value)) {
    return refuse('gatePolicies', 'not-an-array', 'must be the list of gate policies one deployment declares', value)
  }
  const policies: GatePolicy[] = []
  const configured = new Set<string>()
  for (const [index, entry] of value.entries()) {
    const policy = checkPolicy(entry, `gatePolicies[${index}]`)
    if (!policy.ok) return policy
    const workspaceId = policy.value.workspaceId
    if (configured.has(workspaceId)) {
      return refuse(
        `gatePolicies[${index}].workspaceId`,
        'duplicate-workspace',
        `names workspace "${workspaceId}", which an earlier policy of this declaration already configures`,
        workspaceId,
      )
    }
    configured.add(workspaceId)
    policies.push(policy.value)
  }
  return { ok: true, value: Object.freeze(policies) }
}

/** Read one policy of a declaration: the workspace it names, its gates, and its strictness. */
function checkPolicy(value: unknown, at: string): Checked<GatePolicy> {
  if (!isRecord(value)) {
    return refuse(at, 'not-an-object', 'must be one gate policy object', value)
  }
  for (const key of Object.keys(value)) {
    if (!GATE_POLICY_FIELDS.includes(key)) {
      return refuse(`${at}.${key}`, 'undeclared-field', 'is not a field of a gate policy', value[key])
    }
  }
  const workspaceId = checkNonBlankString(value['workspaceId'], `${at}.workspaceId`, 'a non-blank workspace id')
  if (!workspaceId.ok) return workspaceId
  const gates = value['gates']
  if (!Array.isArray(gates)) {
    return refuse(
      `${at}.gates`,
      gates === undefined ? 'missing' : 'not-an-array',
      'must be the list of gates this workspace runs',
      gates,
    )
  }
  if (gates.length === 0) {
    return refuse(
      `${at}.gates`,
      'empty',
      'names no gate, and a policy that verifies nothing is refused rather than passing by default',
      gates,
    )
  }
  const specs: GateSpec[] = []
  const ids = new Set<string>()
  for (const [index, gate] of gates.entries()) {
    const spec = checkGate(gate, `${at}.gates[${index}]`, ids)
    if (!spec.ok) return spec
    specs.push(spec.value)
  }
  const policy: { workspaceId: WorkspaceId; gates: readonly GateSpec[]; strict?: boolean } = {
    workspaceId: workspaceId.value,
    gates: Object.freeze(specs),
  }
  const strict = value['strict']
  if (strict !== undefined) {
    if (typeof strict !== 'boolean') {
      return refuse(`${at}.strict`, 'not-a-boolean', 'must be true or false', strict)
    }
    policy.strict = strict
  }
  return { ok: true, value: Object.freeze(policy) }
}

/**
 * Read one gate: the identifier that makes it addressable, then the command the
 * runner spawns, its argument vector, and its bound.
 *
 * The id is checked for uniqueness as soon as it is read, because a repeated id
 * makes the policy ambiguous no matter what the rest of the gate says.
 * @param value - the gate as declared.
 * @param at - path of the gate inside the declaration, used by every refusal.
 * @param ids - identifiers already read inside this policy.
 */
function checkGate(value: unknown, at: string, ids: Set<string>): Checked<GateSpec> {
  if (!isRecord(value)) {
    return refuse(at, 'not-an-object', 'must be one gate object', value)
  }
  for (const key of Object.keys(value)) {
    if (!GATE_SPEC_FIELDS.includes(key)) {
      return refuse(`${at}.${key}`, 'undeclared-field', 'is not a field of a gate', value[key])
    }
  }
  const id = checkNonBlankString(value['id'], `${at}.id`, 'a non-blank gate id')
  if (!id.ok) return id
  if (ids.has(id.value)) {
    return refuse(
      `${at}.id`,
      'duplicate-id',
      `names gate "${id.value}", which this policy already configures: gate ids are unique inside one policy`,
      id.value,
    )
  }
  const command = checkCommand(value['command'], `${at}.command`)
  if (!command.ok) return command
  const args = checkStringVector(value['args'], `${at}.args`, 'an argument vector of strings')
  if (!args.ok) return args
  const timeoutMs = checkTimeoutMs(value['timeoutMs'], `${at}.timeoutMs`)
  if (!timeoutMs.ok) return timeoutMs
  const spec: {
    id: string
    command: string
    args: readonly string[]
    timeoutMs: number
    required?: boolean
    cwd?: string
  } = { id: id.value, command: command.value, args: args.value, timeoutMs: timeoutMs.value }
  const required = value['required']
  if (required !== undefined) {
    if (typeof required !== 'boolean') {
      return refuse(`${at}.required`, 'not-a-boolean', 'must be true or false', required)
    }
    spec.required = required
  }
  const cwd = value['cwd']
  if (cwd !== undefined) {
    const relative = checkCwd(cwd, `${at}.cwd`)
    if (!relative.ok) return relative
    spec.cwd = relative.value
  }
  ids.add(id.value)
  return { ok: true, value: Object.freeze(spec) }
}

/**
 * Read the executable of one gate.
 *
 * The command reaches the runner as the file `execFile` is asked to start, so
 * it has to be one token: no shell metacharacter or whitespace unless the whole
 * string is an absolute path, and no control characters in either form.
 * @param value - the declared command.
 * @param at - path of the field inside the declaration.
 */
function checkCommand(value: unknown, at: string): Checked<string> {
  const text = checkNonBlankString(value, at, 'one executable to run')
  if (!text.ok) return text
  const command = text.value
  if (/[\u0000-\u001f\u007f]/.test(command) || (!isPathLike(command) && SHELL_METACHARACTERS.test(command))) {
    return refuse(
      at,
      'shell-string',
      'must name one executable: gates run with shell: false, so a pipe, a redirect, a glob, an expansion, or a '
      + 'substitution is never interpreted — declare those words in "args" instead',
      command,
    )
  }
  if (WHITESPACE.test(command) && !isPathLike(command)) {
    return refuse(
      at,
      'not-one-token',
      'must name one executable, not a command line: the words after the executable belong in "args", and only an '
      + 'absolute path may contain a space',
      command,
    )
  }
  return { ok: true, value: command }
}

/** Read the argument vector of one gate: every element is passed to the process verbatim. */
function checkStringVector(value: unknown, at: string, what: string): Checked<readonly string[]> {
  if (value === undefined) return refuse(at, 'missing', `must be ${what}`, value)
  if (!Array.isArray(value)) return refuse(at, 'not-an-array', `must be ${what}`, value)
  const args: string[] = []
  for (const [index, argument] of value.entries()) {
    if (typeof argument !== 'string') {
      return refuse(`${at}[${index}]`, 'not-a-string', 'must be a string', argument)
    }
    args.push(argument)
  }
  return { ok: true, value: Object.freeze(args) }
}

/** Read the bound of one gate: a positive, finite number of milliseconds, as the runner requires. */
function checkTimeoutMs(value: unknown, at: string): Checked<number> {
  if (value === undefined) return refuse(at, 'missing', 'must be a positive timeout in milliseconds', value)
  if (typeof value !== 'number') return refuse(at, 'not-a-number', 'must be a timeout in milliseconds', value)
  if (!Number.isFinite(value)) return refuse(at, 'not-finite', 'must be a finite timeout in milliseconds', value)
  if (value <= 0) {
    return refuse(at, 'not-positive', 'must be a positive timeout in milliseconds: an unbounded gate is never run', value)
  }
  return { ok: true, value }
}

/**
 * Read the working directory of one gate.
 *
 * "Absolute" is decided by the shape of the value rather than by the host's
 * dialect, because a declaration that means an absolute path means it on every
 * host — and the runner refuses one anyway, so a reader that accepted it here
 * would only move the refusal later.
 */
function checkCwd(value: unknown, at: string): Checked<string> {
  const text = checkNonBlankString(value, at, 'a non-blank directory relative to the worktree root')
  if (!text.ok) return text
  if (isPathLike(text.value)) {
    return refuse(at, 'not-relative', 'must stay inside the worktree, and an absolute path does not', text.value)
  }
  if (text.value.split(/[\\/]/).includes('..')) {
    return refuse(at, 'escapes-worktree', 'must not climb out of the worktree', text.value)
  }
  return text
}

/** Read a field that has to be a string with something in it. */
function checkNonBlankString(value: unknown, at: string, what: string): Checked<string> {
  if (value === undefined) return refuse(at, 'missing', `must be ${what}`, value)
  if (typeof value !== 'string') return refuse(at, 'not-a-string', `must be ${what}`, value)
  if (value.trim() === '') return refuse(at, 'blank', `must be ${what}`, value)
  return { ok: true, value }
}

/** One declaration refusal, addressed to the field that caused it. */
function refuse(at: string, reason: string, complaint: string, received: unknown): Checked<never> {
  const shown = show(received)
  return {
    ok: false,
    error: Object.freeze({
      code: DECLARATION_REFUSAL_CODE,
      message: `dsh-mywork: ${at} ${complaint}, received ${shown}`,
      details: Object.freeze({ field: at, reason, received: shown }),
    }),
  }
}

/** Render a declaration value for a refusal without trusting its shape. */
function show(value: unknown): string {
  if (typeof value === 'string') return bounded(JSON.stringify(value))
  if (Array.isArray(value)) return 'an array'
  if (value !== null && typeof value === 'object') return 'an object'
  if (typeof value === 'function') return 'a function'
  return bounded(typeof value === 'symbol' ? 'a symbol' : String(value))
}

/** Bound one rendered value, so a declaration cannot grow a refusal without limit. */
function bounded(rendered: string): string {
  return rendered.length <= DECLARATION_VALUE_MAX_CHARS
    ? rendered
    : `${rendered.slice(0, DECLARATION_VALUE_MAX_CHARS)}…`
}

/** Whether a value is an object a declaration can be read from. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether a value names a file by path rather than by name on `PATH`: a POSIX
 * absolute path, a drive-absolute path, or a UNC/device path.
 */
function isPathLike(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

/**
 * Whether a gate's result blocks admission.
 * @param gate - the gate to test.
 * @param policy - the policy it belongs to.
 * @returns true when the policy is `strict`, or when the gate did not exempt
 *   itself with `required: false`.
 */
export function isBlockingGate(gate: GateSpec, policy: GatePolicy): boolean {
  return policy.strict === true || gate.required !== false
}

/**
 * Identifiers of the gates whose result blocks admission: a blocking gate that
 * did not pass, or that produced no result at all.
 * @param policy - the policy whose gates were run.
 * @param results - verdicts to check; by construction the results of one head.
 * @param headSha - when given, only verdicts pinned to this head count.
 * @returns blocking gate identifiers, in policy order.
 */
export function blockingGateIds(
  policy: GatePolicy,
  results: readonly GateResult[],
  headSha?: string,
): readonly string[] {
  return policy.gates
    .filter(gate => isBlockingGate(gate, policy) && !hasPassingResult(gate, results, headSha))
    .map(gate => gate.id)
}

/**
 * Whether every blocking gate of the policy passed for the head in question.
 * @param policy - the policy whose gates were run.
 * @param results - verdicts to check.
 * @param headSha - when given, only verdicts pinned to this head count.
 * @returns true only when the run admits the work.
 */
export function gatesSatisfied(policy: GatePolicy, results: readonly GateResult[], headSha?: string): boolean {
  return blockingGateIds(policy, results, headSha).length === 0
}

/**
 * Run one policy against the exact head of a worktree.
 *
 * The gates run in policy order in the worktree root, or in the directory a
 * spec names relative to it. The head is read before the first gate, between the
 * gates, and after the last one; a head that moved returns `GATE_HEAD_MOVED`
 * with an empty result list, and the stored logs remain as evidence.
 * @param policy - the workspace's gates.
 * @param options - worktree, head reader, clock, sink, and optional bounds.
 * @returns the head the run was pinned to, the verdicts, and any refusal.
 * @throws {GateError} `invalid-policy` for a malformed policy, `invalid-spec` for
 *   a gate that cannot be run, and the head reader's own failure when no head can
 *   be pinned — a run without a head cannot produce an attested verdict.
 */
export async function runGatePolicy(
  policy: GatePolicy,
  options: GatePolicyRunOptions,
): Promise<GateRunResult> {
  assertPolicy(policy)
  const worktreeRoot = resolveGateCwd(options.cwd)
  const headSha = await readHead(options, worktreeRoot)

  try {
    assertUniqueGateIds(policy.gates)
  } catch (error) {
    if (isGateError(error) && error.code === 'duplicate-gate-id') {
      return { headSha, results: [], refusal: 'GATE_DUPLICATE_ID' }
    }
    throw error
  }
  if (policy.gates.length === 0) {
    return { headSha, results: [], refusal: 'GATE_UNCONFIGURED' }
  }

  const results: GateResult[] = []
  for (const [index, gate] of policy.gates.entries()) {
    if (index > 0 && !(await headIsPinned(options, worktreeRoot, headSha))) {
      return { headSha, results: [], refusal: 'GATE_HEAD_MOVED' }
    }
    results.push(await runOneGate(gate, options, worktreeRoot, headSha))
  }
  if (!(await headIsPinned(options, worktreeRoot, headSha))) {
    return { headSha, results: [], refusal: 'GATE_HEAD_MOVED' }
  }
  return { headSha, results }
}

/**
 * Refuse a policy that is not a gate set.
 * @param policy - the policy to check.
 * @throws {GateError} `invalid-policy` when the workspace id is blank or the gate list is absent.
 */
export function assertPolicy(policy: GatePolicy): void {
  if (typeof policy?.workspaceId !== 'string' || policy.workspaceId.trim() === '') {
    throw new GateError('invalid-policy', 'dsh-mywork: a gate policy needs a non-blank workspaceId')
  }
  if (!Array.isArray(policy.gates)) {
    throw new GateError('invalid-policy', `dsh-mywork: the policy of "${policy.workspaceId}" needs a gate list`, {
      details: { workspaceId: policy.workspaceId },
    })
  }
  if (policy.strict !== undefined && typeof policy.strict !== 'boolean') {
    throw new GateError('invalid-policy', `dsh-mywork: the policy of "${policy.workspaceId}" has a non-boolean strict flag`, {
      details: { workspaceId: policy.workspaceId },
    })
  }
}

/** Whether a gate produced a passing verdict, optionally for one exact head. */
function hasPassingResult(gate: GateSpec, results: readonly GateResult[], headSha?: string): boolean {
  return results.some(
    result =>
      result.id === gate.id
      && isGatePassing(result.verdict)
      && (headSha === undefined || result.headSha === headSha),
  )
}

/** Read the head and refuse anything that is not a git object name. */
async function readHead(options: GatePolicyRunOptions, worktreeRoot: string): Promise<string> {
  if (typeof options.readHead !== 'function') {
    throw new GateError('head-unavailable', 'dsh-mywork: a policy run needs a head reader', {
      details: { cwd: worktreeRoot },
    })
  }
  const head = await options.readHead(worktreeRoot)
  assertHeadSha(head)
  return head
}

/** Whether the worktree still stands on the head the run was pinned to. */
async function headIsPinned(
  options: GatePolicyRunOptions,
  worktreeRoot: string,
  headSha: string,
): Promise<boolean> {
  const now = await readHead(options, worktreeRoot)
  return now === headSha
}

/** Run one gate: a command, or a comparison the policy reserved an id for. */
function runOneGate(
  gate: GateSpec,
  options: GatePolicyRunOptions,
  worktreeRoot: string,
  headSha: string,
): Promise<GateResult> {
  const gateOptions: GateRunOptions = {
    workspaceId: options.workspaceId,
    cwd: worktreeRoot,
    headSha,
    clock: options.clock,
    artifacts: options.artifacts,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.maxBufferBytes === undefined ? {} : { maxBufferBytes: options.maxBufferBytes }),
  }
  if (!isLocalGateId(gate.id)) return runGate(gate, gateOptions)
  return settleLocalGate(gate, gateOptions, compareGate(gate, options, headSha))
}

/**
 * Decide a reserved comparison gate.
 *
 * `base` compares the attempt's base commit with the head the gates ran against;
 * `head` compares the head the attempt is expected to verify with the same head.
 * A comparison whose value the caller did not supply is `error` with
 * `GATE_MISSING`: the gate was configured, so its result matters.
 */
function compareGate(gate: GateSpec, options: GatePolicyRunOptions, headSha: string): LocalGateOutcome {
  const isBase = gate.id === GATE_BASE_ID
  const expected = isBase ? options.attemptBaseSha : options.expectedHeadSha
  const label = isBase ? 'base commit of the attempt' : 'expected head'
  if (expected === undefined) {
    return {
      verdict: 'error',
      exitCode: null,
      reason: 'GATE_MISSING',
      explanation: `gate ${gate.id}: the policy configured a comparison against the ${label}, and this run supplied none.`,
    }
  }
  if (expected !== headSha) {
    return {
      verdict: 'fail',
      exitCode: null,
      explanation: `gate ${gate.id}: ${label} ${expected} does not match the verified head ${headSha}.`,
    }
  }
  return {
    verdict: 'pass',
    exitCode: null,
    explanation: `gate ${gate.id}: ${label} ${expected} matches the verified head ${headSha}.`,
  }
}
