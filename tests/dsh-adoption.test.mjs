import assert from 'node:assert/strict'
import test from 'node:test'
import { scratchDshHome } from './lib/tmp-home.mjs'

scratchDshHome('dsh-adoption')
const { DshAgentRuntime } = await import('../packages/controller/lib/index.js')

test('resume adopts a nonblank DSH session without calling session.create', async () => {
  let creates = 0
  let resolves = 0
  const runtime = new DshAgentRuntime({ controller: {
    async create() { creates++; return { sessionId: 'unexpected-new-session' } },
    async inspect(id) { return { meta: { id, cwd: 'C:/worktree' }, events: [] } },
    async resolveAgent(id) { resolves++; return { agent: { session: { id } } } },
  } })
  const result = await runtime.resume({ runId: 'run-1', sessionId: 'session-old', workspacePath: 'C:/worktree' })
  assert.equal(result.sessionId, 'session-old')
  assert.equal(creates, 0)
  assert.equal(resolves, 1)
})

test('adoption retains the initial preset from the immutable DSH header', async () => {
  const runtime = new DshAgentRuntime({ controller: {
    async inspect(id) { return { meta: { id, cwd: 'C:/worktree', agentPreset: 'worker' }, events: [] } },
    async resolveAgent(id) { return { agent: { session: { id } } } },
  } })
  const adopted = await runtime.sessions.create({ sessionId: 'session-old', workspacePath: 'C:/worktree', agentPreset: 'worker' })
  assert.equal(adopted.sessionId, 'session-old')
  assert.equal(adopted.agentPreset, 'worker')
})

for (const scenario of ['workspace', 'preset', 'directory', 'identity', 'missing']) {
  test(`adoption refuses ${scenario} without creating or prompting`, async () => {
    let creates = 0
    let activates = 0
    const runtime = new DshAgentRuntime({ controller: {
      async create() { creates++; throw new Error('creation is forbidden') },
      async inspect(id) {
        if (scenario === 'missing') throw { code: 'session/not-found', message: 'missing' }
        return {
          meta: { id, cwd: scenario === 'workspace' ? 'C:/foreign' : 'C:/worktree' },
          events: [
            { type: 'agent-preset/selected', data: { agentPreset: scenario === 'preset' ? 'foreign' : 'worker' } },
            ...(scenario === 'directory' ? [{ type: 'working-directory/change', data: { cwd: 'C:/foreign' } }] : []),
          ],
        }
      },
      async resolveAgent(id) {
        activates++
        return { agent: { session: { id: scenario === 'identity' ? 'foreign-session' : id } } }
      },
    } })
    await assert.rejects(() => runtime.sessions.create({
      sessionId: 'session-old', workspacePath: 'C:/worktree', agentPreset: 'worker',
    }), error => error.code === (scenario === 'missing' ? 'invalid-ref' : 'conflict'))
    assert.equal(creates, 0)
    assert.equal(activates, scenario === 'identity' ? 1 : 0)
  })
}

test('adoption rechecks scope changed during activation', async () => {
  let cwd = 'C:/worktree'
  const runtime = new DshAgentRuntime({ controller: {
    async inspect(id) { return { meta: { id, cwd }, events: [] } },
    async resolveAgent(id) { cwd = 'C:/foreign'; return { agent: { session: { id } } } },
  } })
  await assert.rejects(() => runtime.resume({ runId: 'run', sessionId: 'session', workspacePath: 'C:/worktree' }),
    error => error.code === 'conflict')
})

test('cancellation during the final inspection cannot return an adopted handle', async () => {
  const abort = new AbortController()
  let reads = 0
  const runtime = new DshAgentRuntime({ controller: {
    async inspect(id) {
      if (++reads === 2) abort.abort()
      return { meta: { id, cwd: 'C:/worktree' }, events: [] }
    },
    async resolveAgent(id) { return { agent: { session: { id } } } },
  } })
  await assert.rejects(() => runtime.resume({ runId: 'run', sessionId: 'session', workspacePath: 'C:/worktree' }, { signal: abort.signal }),
    error => error.code === 'cancelled')
})
