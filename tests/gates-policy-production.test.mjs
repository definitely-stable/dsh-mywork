/**
 * The gate policy declaration a deployment hands in (architecture §19; R-68).
 *
 * `readGatePolicies` is the entry the deployment never had: `attemptGates` was
 * only ever injectable and the config model carries no gate field, so a
 * composition root could only be wired with a policy list nothing had checked.
 * These tests state what the reader owes.
 *
 * - **A valid declaration passes, unchanged.** Not "the length is not zero" —
 *   the value handed back is the declaration that went in, frozen and in
 *   declaration order, and it is a policy the real runner then runs: the last
 *   test wires the reader's answer into the port and takes verdicts from a
 *   process. A validator that always refuses passes every negative test and is
 *   useless, so the positive control is the point.
 * - **Every refusal names the field.** `details.field` is a path
 *   (`gatePolicies[1].gates[0].command`), the reason says what is wrong with it,
 *   and the code is one §42 already closes (`CONTRACT_MISMATCH`) — never a new
 *   code, and never the word "invalid" standing in for a field name.
 * - **No command line, ever.** A gate is an executable plus an argument vector
 *   and the runner spawns it with `shell: false`, so `npm test`,
 *   `pnpm run build | tee gate.log`, and every other smuggled shell string is
 *   refused here instead of being split, quoted, or handed to a shell. An
 *   absolute executable path is the one command allowed to contain a space,
 *   because the space belongs to the path.
 *
 * The packages are loaded by path rather than through `tests/lib/fixtures.mjs`:
 * this suite needs `gate-runner`, `contracts` and a temporary worktree, and a
 * shared pre-check of every build output would make it fail for reasons that are
 * not about this reader.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** One built package of the workspace. */
const load = async name => import(pathToFileURL(join(repoRoot, 'packages', name, 'lib', 'index.js')).href)

const contracts = await load('contracts')
const gates = await load('gate-runner')

/** The head every gate of this suite is pinned to. */
const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567'

/** Temporary worktrees created by this suite. */
const tempDirs = []

after(() => {
  for (const dir of tempDirs) {
    assert.ok(dir.startsWith(join(tmpdir(), 'dsh-mywork-gate-policies-')), `refusing to remove ${dir}`)
    rmSync(dir, { recursive: true, force: true })
  }
})

/** A fresh temporary worktree. */
function worktree() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-gate-policies-'))
  tempDirs.push(dir)
  return dir
}

/** A sink that keeps every stored log, so a test can count what ran. */
function memorySink() {
  const stored = []
  return {
    stored,
    async store(input) {
      const ref = { artifactId: `gate-log-${stored.length + 1}`, hash: input.sha256 }
      stored.push({ input, ref })
      return ref
    },
  }
}

/** The injected time source; the runner reads the clock and never sleeps. */
const clock = { now: () => 1_000, sleep: async () => {} }

/** A gate the runner can really run: the Node binary and one script. */
function nodeGate(overrides = {}) {
  return { id: 'tests', command: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 30_000, ...overrides }
}

/** A policy that declares one runnable gate. */
function policy(overrides = {}) {
  return { workspaceId: 'W-1', gates: [nodeGate()], ...overrides }
}

/**
 * The refusal a declaration earns, addressed to one field.
 * @param value - the declaration to read.
 * @param field - the path the refusal must name.
 * @param reason - the reason the refusal must give, when the test pins it.
 */
function refusedField(value, field, reason) {
  const result = gates.readGatePolicies(value)
  assert.equal(result.ok, false, `expected a refusal naming ${field}`)
  const error = result.error
  assert.equal(error.code, 'CONTRACT_MISMATCH', 'a declaration refusal travels in an existing §42 code')
  assert.ok(contracts.MYWORK_ERROR_CODES.includes(error.code), 'the code is one the contract closes')
  assert.equal(error.details.field, field, 'the refusal names the field, not the document')
  if (reason !== undefined) assert.equal(error.details.reason, reason)
  assert.ok(error.message.includes(field), `the message names the field: ${error.message}`)
  assert.ok(typeof result.meta?.operationId === 'string' && result.meta.operationId !== '', 'the failure carries its operation identity')
  return error
}

test('the reader is part of the package surface', () => {
  assert.equal(typeof gates.readGatePolicies, 'function', 'the barrel exports the declaration reader')
  assert.equal(gates.readGatePolicies.length, 1, 'it takes the declaration and nothing else')
})

test('a valid declaration passes and comes back exactly as declared', () => {
  const declared = [
    {
      workspaceId: 'W-1',
      gates: [
        nodeGate(),
        nodeGate({ id: 'lint', args: ['-e', "process.stdout.write('lint')"], required: false, cwd: 'sub' }),
      ],
    },
    { workspaceId: 'W-2', strict: true, gates: [nodeGate({ id: 'unit', timeoutMs: 5_000 })] },
  ]
  const before = structuredClone(declared)
  const result = gates.readGatePolicies(declared)

  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.error))
  assert.deepEqual(result.value, declared, 'the reader returns the declaration, not a rewrite of it')
  assert.deepEqual(declared, before, 'and reading it changes nothing the caller handed in')
  assert.notEqual(result.value.length, 0, 'and the positive control is not an empty list')
  assert.ok(Object.isFrozen(result.value), 'a declaration handed to the runtime cannot be widened later')
  assert.ok(Object.isFrozen(result.value[0]), 'nor can one of its policies')
  assert.ok(Object.isFrozen(result.value[0].gates), 'nor its gate list')
  assert.ok(Object.isFrozen(result.value[0].gates[0]), 'nor one of its gates')
  assert.equal(result.value[1].strict, true, 'an optional field that was declared survives the read')
  assert.equal(result.value[0].gates[1].required, false)
  assert.equal(result.value[0].gates[1].cwd, 'sub')
  assert.ok(typeof result.meta?.operationId === 'string' && result.meta.operationId !== '', 'a read carries its identity')
})

test('a reserved comparison gate is a gate like any other to the reader', () => {
  // `base` and `head` are resolved by the runner rather than spawned, and the
  // declaration says nothing about that: a reader that refused them would invent
  // a rule the runner does not have.
  const reserved = [policy({ gates: [nodeGate({ id: 'base' }), nodeGate({ id: 'head' })] })]
  const result = gates.readGatePolicies(reserved)
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.error))
  assert.deepEqual(result.value, reserved)
})

test('an empty declaration is an empty policy set, not a refusal', () => {
  const result = gates.readGatePolicies([])
  assert.equal(result.ok, true, 'declaring no workspace at all is not a defect of the document')
  assert.deepEqual(result.value, [])

  // The empty set still cannot pass anything: the runner's own answer to a
  // workspace with no policy is the refusal, which this reader does not replace.
  assert.throws(
    () => gates.resolveGatePolicy(gates.defineGatePolicySource(result.value), 'W-1'),
    error => gates.isGateError(error) && error.code === 'gate-unconfigured',
  )
})

test('a declaration that is not a list of policies is refused by field name', () => {
  for (const value of [{}, 'a policy', null, undefined, 42, new Map()]) {
    refusedField(value, 'gatePolicies', 'not-an-array')
  }
})

test('an undeclared field is refused by its full path instead of being ignored', () => {
  refusedField([policy({ sudo: true })], 'gatePolicies[0].sudo', 'undeclared-field')
  refusedField([policy(), policy({ workspaceId: 'W-2', hidden: 1 })], 'gatePolicies[1].hidden', 'undeclared-field')
  refusedField([policy({ gates: [nodeGate({ shell: true })] })], 'gatePolicies[0].gates[0].shell', 'undeclared-field')
  refusedField([policy({ gates: [nodeGate({ timeout: 5 })] })], 'gatePolicies[0].gates[0].timeout', 'undeclared-field')
})

test('a policy needs a non-blank workspace id', () => {
  refusedField([{ gates: [nodeGate()] }], 'gatePolicies[0].workspaceId', 'missing')
  refusedField([policy({ workspaceId: '' })], 'gatePolicies[0].workspaceId', 'blank')
  refusedField([policy({ workspaceId: '   ' })], 'gatePolicies[0].workspaceId', 'blank')
  refusedField([policy({ workspaceId: 42 })], 'gatePolicies[0].workspaceId', 'not-a-string')
  refusedField([policy({ strict: 'yes' })], 'gatePolicies[0].strict', 'not-a-boolean')
})

test('a policy that names no gate is refused, and gates has to be a list', () => {
  refusedField([{ workspaceId: 'W-1' }], 'gatePolicies[0].gates', 'missing')
  refusedField([policy({ gates: [] })], 'gatePolicies[0].gates', 'empty')
  refusedField([policy({ gates: 'node -e ok' })], 'gatePolicies[0].gates', 'not-an-array')
  refusedField([policy({ gates: [null] })], 'gatePolicies[0].gates[0]', 'not-an-object')
})

test('two gates of one policy may not share an id', () => {
  refusedField([policy({ gates: [nodeGate(), nodeGate()] })], 'gatePolicies[0].gates[1].id', 'duplicate-id')
  refusedField(
    [policy({ gates: [nodeGate({ id: '  ' })] })],
    'gatePolicies[0].gates[0].id',
    'blank',
  )
})

test('two policies may not configure the same workspace', () => {
  refusedField([policy(), policy()], 'gatePolicies[1].workspaceId', 'duplicate-workspace')
})

test('a command line is refused instead of being split or run through a shell', () => {
  const command = 'gatePolicies[0].gates[0].command'
  refusedField([policy({ gates: [nodeGate({ command: 'npm test' })] })], command, 'not-one-token')
  refusedField(
    [policy({ gates: [nodeGate({ command: 'pnpm run build | tee gate.log' })] })],
    command,
    'shell-string',
  )
  refusedField([policy({ gates: [nodeGate({ command: 'node -e "process.exit(0)"' })] })], command, 'not-one-token')
  refusedField([policy({ gates: [nodeGate({ command: 'eslint . && echo ok' })] })], command, 'shell-string')
  refusedField([policy({ gates: [nodeGate({ command: 'rm -rf $HOME' })] })], command, 'shell-string')
  refusedField([policy({ gates: [nodeGate({ command: 'scripts/*.sh' })] })], command, 'shell-string')
  refusedField([policy({ gates: [nodeGate({ command: 'my tools/node' })] })], command, 'not-one-token')
  refusedField([policy({ gates: [nodeGate({ command: '' })] })], command, 'blank')
  refusedField([policy({ gates: [nodeGate({ command: 42 })] })], command, 'not-a-string')
  refusedField(
    [{ workspaceId: 'W-1', gates: [{ id: 'tests', args: [], timeoutMs: 5 }] }],
    command,
    'missing',
  )

  // A refusal names the field and quotes the value up to a bound, so a
  // declaration cannot grow an audit log without limit.
  const long = refusedField(
    [policy({ gates: [nodeGate({ command: `npm ${'x'.repeat(5_000)}` })] })],
    command,
    'not-one-token',
  )
  assert.ok(long.message.length < 400, `the refusal stays bounded, saw ${long.message.length} characters`)
  assert.ok(long.details.received.endsWith('…'), 'the quoted value is the part that is cut')
})

test('an absolute executable path is one token even when it contains a space', () => {
  for (const command of ['node', 'pnpm', process.execPath, 'C:\\Program Files\\nodejs\\node.exe', '/opt/my tools/node', '\\\\srv\\tools\\node.exe']) {
    const result = gates.readGatePolicies([policy({ gates: [nodeGate({ command })] })])
    assert.equal(result.ok, true, `${command} must be readable: ${result.ok ? '' : JSON.stringify(result.error)}`)
    assert.equal(result.value[0].gates[0].command, command)
  }
})

test('shell punctuation in an absolute executable path stays literal', () => {
  for (const command of ['C:\\Build & Test\\node.exe', 'C:\\Users\\build$\\node.exe', '/opt/build;test/node', '/opt/~tools/node']) {
    const result = gates.readGatePolicies([policy({ gates: [nodeGate({ command })] })])
    assert.equal(result.ok, true, `${command} must be readable: ${result.ok ? '' : JSON.stringify(result.error)}`)
    assert.equal(result.value[0].gates[0].command, command)
  }
  for (const command of ['C:\\tools\\node\u0000.exe', '/opt/tools/\nnode', '/opt/tools/\tnode']) {
    refusedField([policy({ gates: [nodeGate({ command })] })], 'gatePolicies[0].gates[0].command', 'shell-string')
  }
})

test('args is a vector of strings, and its words are data rather than a command line', () => {
  const args = 'gatePolicies[0].gates[0].args'
  refusedField([policy({ gates: [nodeGate({ args: undefined })] })], args, 'missing')
  refusedField([policy({ gates: [nodeGate({ args: '--check' })] })], args, 'not-an-array')
  refusedField([policy({ gates: [nodeGate({ args: ['-e', 5] })] })], `${args}[1]`, 'not-a-string')
  refusedField([policy({ gates: [nodeGate({ args: [null] })] })], `${args}[0]`, 'not-a-string')

  // A metacharacter inside an argument is passed verbatim: only the executable
  // is a command, the vector is what the process receives.
  const verbatim = gates.readGatePolicies([
    policy({ gates: [nodeGate({ args: ['-e', "process.stdout.write('a | b && c')"] })] }),
  ])
  assert.equal(verbatim.ok, true, verbatim.ok ? '' : JSON.stringify(verbatim.error))
  assert.deepEqual(verbatim.value[0].gates[0].args, ['-e', "process.stdout.write('a | b && c')"])
})

test('timeoutMs is a positive, finite number of milliseconds', () => {
  const timeout = 'gatePolicies[0].gates[0].timeoutMs'
  const gate = overrides => [policy({ gates: [{ id: 'tests', command: 'node', args: [], ...overrides }] })]
  refusedField(gate({}), timeout, 'missing')
  refusedField(gate({ timeoutMs: '5000' }), timeout, 'not-a-number')
  refusedField(gate({ timeoutMs: -1 }), timeout, 'not-positive')
  refusedField(gate({ timeoutMs: 0 }), timeout, 'not-positive')
  refusedField(gate({ timeoutMs: Number.NaN }), timeout, 'not-finite')
  refusedField(gate({ timeoutMs: Number.POSITIVE_INFINITY }), timeout, 'not-finite')
})

test('a gate cwd stays inside the worktree, and required stays a flag', () => {
  const cwd = 'gatePolicies[0].gates[0].cwd'
  refusedField([policy({ gates: [nodeGate({ cwd: '../outside' })] })], cwd, 'escapes-worktree')
  refusedField([policy({ gates: [nodeGate({ cwd: 'sub/../../outside' })] })], cwd, 'escapes-worktree')
  refusedField([policy({ gates: [nodeGate({ cwd: '/etc' })] })], cwd, 'not-relative')
  refusedField([policy({ gates: [nodeGate({ cwd: 'C:\\work' })] })], cwd, 'not-relative')
  refusedField([policy({ gates: [nodeGate({ cwd: 7 })] })], cwd, 'not-a-string')
  refusedField(
    [policy({ gates: [nodeGate({ required: 'yes' })] })],
    'gatePolicies[0].gates[0].required',
    'not-a-boolean',
  )

  const relative = gates.readGatePolicies([policy({ gates: [nodeGate({ cwd: 'sub/dir' })] })])
  assert.equal(relative.ok, true, relative.ok ? '' : JSON.stringify(relative.error))
  assert.equal(relative.value[0].gates[0].cwd, 'sub/dir')
})

test('a declaration read here is a policy the runner really runs', async () => {
  const cwd = worktree()
  const declared = [
    {
      workspaceId: 'W-run',
      gates: [
        { id: 'tests', command: process.execPath, args: ['-e', "process.stdout.write('ok')"], timeoutMs: 30_000 },
        {
          id: 'informational',
          command: process.execPath,
          args: ['-e', 'process.exit(7)'],
          timeoutMs: 30_000,
          required: false,
        },
      ],
    },
  ]
  const read = gates.readGatePolicies(declared)
  assert.equal(read.ok, true, read.ok ? '' : JSON.stringify(read.error))

  const artifacts = memorySink()
  const port = gates.createAttemptGatePort({
    policies: gates.defineGatePolicySource(read.value),
    clock,
    artifacts,
  })
  const run = await port.run(
    { attemptId: 'A-1', taskId: 'T-1', workspaceId: 'W-run', cwd, headSha: HEAD_SHA },
    { operationId: 'gate-policies-production', correlationId: 'corr-1' },
  )

  assert.equal(run.ok, true)
  assert.equal(run.value.headSha, HEAD_SHA)
  assert.equal(run.value.refusal, undefined)
  assert.deepEqual(
    run.value.results.map(result => [result.id, result.verdict]),
    [['tests', 'pass'], ['informational', 'fail']],
  )
  assert.equal(artifacts.stored.length, 2, 'every gate of the declaration left its log behind')
  assert.equal(
    gates.gatesSatisfied(read.value[0], run.value.results),
    true,
    'the red gate declared itself informational, and the declaration says so',
  )
})
