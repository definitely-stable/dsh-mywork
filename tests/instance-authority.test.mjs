/**
 * Authority of the instance binding store (§8): the durable row is written by the
 * owner of `agent.session-ids` and by nobody else.
 *
 * The binding table records which session is which agent instance, so it writes
 * the domain the matrix gives to MyWork DB alone. These tests pin the refusal on
 * the *real* matrix row rather than on an invented owner:
 *
 * - the control `assertWriteAuthority('agent.session-ids', 'mywork-db', meta)`
 *   passes and the same call for a non-owner fails with `SECURITY_DENIED`;
 * - a store composed without an authority writes under the default owner
 *   (`mywork-db`) and the row is durable;
 * - a store composed as a non-owner refuses every write path — `bind`,
 *   `transition`, `close`, and `reconcile` — and moves nothing: the row the owner
 *   wrote is still open, at the state it had, read through the denying store
 *   itself;
 * - a real `reconcile` by the owner *does* close that row, so "nothing moved" is
 *   a property of the refusal and not of a reconcile that never works.
 */

import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  contracts,
  core,
  evidence,
  execution,
  lease,
  meta,
  planner,
  repoRoot,
  storage,
} from './lib/fixtures.mjs'

const controller = await import(pathToFileURL(join(repoRoot, 'packages', 'controller', 'lib', 'index.js')).href)

/** Root every scenario below works in; never the user's home. */
const workRoot = join(repoRoot, '.tmp', 'instance-authority')

/** The base migration set the composition root assembles (F-18/F-29). */
const baseMigrations = storage.canonicalMigrations([
  storage.MYWORK_MIGRATIONS,
  evidence.EVIDENCE_MIGRATIONS,
  lease.LEASE_MIGRATIONS,
  planner.PLAN_MUTATION_MIGRATIONS,
  execution.CLAIM_SAGA_MIGRATIONS,
])

/** The domain the binding table writes: the matrix owns it to MyWork DB alone. */
const DOMAIN = 'agent.session-ids'

/**
 * Stores the matrix does *not* make owners of this domain. None of them is
 * invented: each is a real `AuthorityOwner` the matrix knows elsewhere, which is
 * exactly the shape of the mistake this refusal is for.
 */
const NON_OWNERS = Object.freeze(['task-board', 'task-graph', 'artifact-store', 'dsh-session-store'])

/** Operation identity for these fixture calls. */
const M = meta()

/** A fresh scenario directory. */
function scenario(name) {
  const dir = join(workRoot, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Run one scenario against a fresh state database and close it afterwards. */
async function withBindings(name, body) {
  const dir = scenario(name)
  const book = await storage.openStore({ path: join(dir, 'registry.sqlite'), migrations: baseMigrations })
  try {
    const version = controller.createMigrationAllocator(book)
      .allocate({ key: controller.INSTANCE_BINDING_ALLOCATION_KEY })
    const store = await storage.openStore({
      path: join(dir, 'controller.sqlite'),
      migrations: storage.canonicalMigrations([baseMigrations, [controller.createInstanceBindingMigration(version)]]),
    })
    try {
      await body(store)
    } finally {
      store.close()
    }
  } finally {
    book.close()
  }
}

/** One valid open-binding request; `sessionId` is the only thing that varies. */
function request(sessionId, overrides = {}) {
  return {
    sessionId,
    agentId: 'Neo-1',
    workspaceId: 'W-1',
    attemptId: 'A-1',
    resource: 'model-active',
    producer: 'attempt-run',
    meta: M,
    ...overrides,
  }
}

test('the row this store writes under is the real agent.session-ids row of the matrix', () => {
  const row = contracts.AUTHORITY_MATRIX[DOMAIN]
  assert.deepEqual([...row.owners], ['mywork-db'], 'the interface reads this exact matrix row')
  assert.equal(row.domain, DOMAIN)
  assert.equal(row.projection, false, 'an instance binding is a record, not a projection over one')
  assert.equal(core.primaryOwnerOf(DOMAIN), 'mywork-db')
  assert.equal(core.mayWrite(DOMAIN, 'mywork-db'), true)
  for (const owner of NON_OWNERS) {
    assert.equal(core.mayWrite(DOMAIN, owner), false, `${owner} must not write ${DOMAIN}`)
  }

  // The enforcement the store composes, checked directly: this is the control the
  // store-level refusals below are the durable half of.
  const allowed = core.assertWriteAuthority(DOMAIN, 'mywork-db', M)
  assert.equal(allowed.ok, true)
  assert.equal(allowed.value.domain, DOMAIN)
  const denied = core.assertWriteAuthority(DOMAIN, 'task-board', M)
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'SECURITY_DENIED')
  assert.equal(denied.error.details.domain, DOMAIN)
  assert.equal(denied.error.details.owner, 'task-board')
})

test('the default owner writes, and a store acting as a non-owner writes nothing', async () => {
  await withBindings('default-owner', store => {
    // No authority is passed: the production composition states none, so the
    // default has to be the matrix owner — not "no check at all".
    const owner = controller.createInstanceBindingStore(store)
    const written = owner.bind(request('S-owned'))
    assert.equal(written.ok, true, 'the default authority must be allowed to write')
    assert.equal(written.value.sessionId, 'S-owned')
    assert.equal(written.value.agentId, 'Neo-1')
    assert.equal(written.value.workspaceId, 'W-1')
    assert.equal(written.value.resource, 'model-active')
    assert.equal(written.value.producer, 'attempt-run')
    assert.equal(
      written.value.instanceId,
      controller.instanceIdOf('S-owned'),
      'the row names the instance the session resolves to',
    )
    assert.equal(owner.openBindings().length, 1)
    assert.equal(owner.allBindings().length, 1)

    // The same database, the same valid request, one different fact: the store is
    // acting as a store that does not own the domain.
    const intruder = controller.createInstanceBindingStore(store, { authority: 'task-board' })
    const denied = intruder.bind(request('S-intruder', { resource: 'sleeping', producer: 'instance-lifecycle' }))
    assert.equal(denied.ok, false, 'a non-owner write is refused, not silently accepted')
    assert.equal(denied.error.code, 'SECURITY_DENIED')
    assert.equal(denied.error.details.domain, DOMAIN)
    assert.equal(denied.error.details.owner, 'task-board')

    // Nothing was written, and the denying store is the one asked: it still reads
    // the owner's row and answers for the refused session without inventing one.
    assert.equal(intruder.bindingOf('S-intruder'), undefined)
    assert.deepEqual(intruder.openBindings().map(entry => entry.sessionId), ['S-owned'])
    assert.deepEqual(intruder.allBindings().map(entry => entry.sessionId), ['S-owned'])
    assert.deepEqual(owner.allBindings().map(entry => entry.sessionId), ['S-owned'])
    assert.equal(owner.bindingOf('S-intruder'), undefined)
    assert.equal(owner.openBindings()[0].resource, 'model-active')
  })
})

test('every write path of a non-owner store is refused, and none of them moves a row', async () => {
  await withBindings('non-owner-paths', store => {
    const owner = controller.createInstanceBindingStore(store)
    assert.equal(owner.bind(request('S-owned')).ok, true)
    const intruder = controller.createInstanceBindingStore(store, { authority: 'task-board' })

    const deniedBind = intruder.bind(request('S-intruder'))
    assert.equal(deniedBind.ok, false)
    assert.equal(deniedBind.error.code, 'SECURITY_DENIED')

    const deniedTransition = intruder.transition({
      sessionId: 'S-owned',
      resource: 'sleeping',
      producer: 'instance-lifecycle',
      meta: M,
    })
    assert.equal(deniedTransition.ok, false)
    assert.equal(deniedTransition.error.code, 'SECURITY_DENIED')

    const deniedClose = intruder.close({ sessionId: 'S-owned', meta: M })
    assert.equal(deniedClose.ok, false)
    assert.equal(deniedClose.error.code, 'SECURITY_DENIED')

    // `reconcile` with no live sessions would close every open row if it ran at
    // all, which is what makes this the strongest of the four refusals.
    const deniedReconcile = intruder.reconcile({ liveSessions: [], meta: M })
    assert.equal(deniedReconcile.ok, false)
    assert.equal(deniedReconcile.error.code, 'SECURITY_DENIED')

    const row = owner.bindingOf('S-owned')
    assert.equal(row.resource, 'model-active', 'the state the owner wrote is untouched')
    assert.equal(row.producer, 'attempt-run')
    assert.equal(row.closedAt, undefined, 'the row is still open')
    assert.equal(owner.openBindings().length, 1, 'and the owner still counts exactly one open row')
    assert.equal(owner.bindingOf('S-intruder'), undefined)

    // The positive control: the owner's own reconcile with the same empty live set
    // does close the row, so the assertions above are about the refusal and not
    // about a reconcile that never closes anything.
    const reconciled = owner.reconcile({ liveSessions: [], meta: M })
    assert.equal(reconciled.ok, true)
    assert.deepEqual([...reconciled.value], ['S-owned'])
    assert.equal(owner.openBindings().length, 0)
    assert.notEqual(
      owner.bindingOf('S-owned').closedAt,
      undefined,
      'the row is closed once the owner says so',
    )
  })
})

test('no owner the matrix does not name for this domain may write a row', async () => {
  await withBindings('non-owners', store => {
    // Every name below is a real owner somewhere in the matrix, so this refuses
    // the plausible mistake — a store that owns some other domain — and not a
    // string no part of the system would ever pass.
    const knownOwners = new Set(
      Object.values(contracts.AUTHORITY_MATRIX).flatMap(row => [...row.owners]),
    )
    const owner = controller.createInstanceBindingStore(store)

    let refused = 0
    for (const authority of NON_OWNERS) {
      assert.equal(knownOwners.has(authority), true, `${authority} is a real owner, just not of ${DOMAIN}`)
      const result = controller.createInstanceBindingStore(store, { authority }).bind(request(`S-${authority}`))
      assert.equal(result.ok, false, `${authority} must not write a binding`)
      assert.equal(result.error.code, 'SECURITY_DENIED')
      assert.equal(result.error.details.owner, authority)
      assert.equal(owner.bindingOf(`S-${authority}`), undefined)
      refused += 1
    }
    assert.equal(refused, NON_OWNERS.length, 'every non-owner was refused')
    assert.deepEqual(owner.allBindings(), [], 'no non-owner left a row behind')

    // The positive control for the empty read above: the owner's own write does
    // appear, so "no row" was a fact about the refusals.
    assert.equal(owner.bind(request('S-after')).ok, true)
    assert.deepEqual(owner.allBindings().map(entry => entry.sessionId), ['S-after'])
  })
})
