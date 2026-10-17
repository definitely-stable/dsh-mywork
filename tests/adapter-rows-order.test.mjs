/**
 * The Beads rows register into `myworkAdapters` whatever order a profile loads
 * them in.
 *
 * Rows load side by side, and the controller's module is far larger than an
 * adapter row's, so the registry is usually NOT mounted yet when an adapter row
 * runs. Found by the stage-5 live check: in a real DSH profile the TaskGraph row
 * read the registry once, found nothing, and the board stayed "no task graph
 * connected" for the life of the profile. Every earlier test mounted the
 * controller first.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { assertScratchHome, scratchDshHome } from './lib/tmp-home.mjs'

scratchDshHome('adapter-rows-order')
assertScratchHome()

const { contracts, repoRoot } = await import('./lib/fixtures.mjs')
const load = path => import(pathToFileURL(join(repoRoot, 'packages', ...path.split('/'))).href)

for (const [row, kind] of [['beads-adapter/lib/plugin.js', 'taskgraph'], ['beads-adapter/lib/memory-plugin.js', 'memory']]) {
  test(`the ${kind} row mounted BEFORE the controller registers once the registry appears, and leaves with it`, async () => {
    const plugin = await load(row)
    const controller = await load('controller/lib/index.js')
    const { Context } = await import('@deepseek-ai/cordis')
    const ctx = new Context()

    const rowFiber = ctx.plugin(plugin, { cwd: repoRoot, timeoutMs: 1_000 })
    let controllerFiber
    try {
      await rowFiber.await()
      assert.equal(ctx.get(contracts.MYWORK_ADAPTERS_SERVICE), undefined, 'guard: the registry is not mounted yet')

      controllerFiber = ctx.plugin(controller, { diagnostics: false })
      await controllerFiber.await()
      const adapters = ctx.get(contracts.MYWORK_ADAPTERS_SERVICE)
      assert.ok(adapters !== undefined)
      assert.deepEqual(adapters.list(kind).map(manifest => manifest.adapterId), ['beads'], 'registered after the fact')
    } finally {
      // A failed assertion must not leave the controller's timers holding the run open.
      await controllerFiber?.dispose()
      await rowFiber.dispose()
    }
    assertScratchHome()
  })
}
