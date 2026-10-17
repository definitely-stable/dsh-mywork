/**
 * Shared fixtures of the board's write path: a real MyWork store numbered the
 * way the composition root numbers it, and an in-memory task graph whose
 * transitions follow the domain's own state machine.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { pathToFileURL } from 'node:url'

import { core, repoRoot, storage } from './fixtures.mjs'

export const controller = await import(pathToFileURL(join(repoRoot, 'packages/controller/lib/index.js')).href)

const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/** A fresh temporary directory, removed when the suite ends. */
export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mywork-board-'))
  dirs.push(dir)
  return dir
}

/**
 * Open the controller database of `dir` with the full canonical schema: the base
 * list plus every allocated migration, numbered by the book in the same
 * directory — exactly what `createMyWorkApplication` does.
 * @param dir - the state directory.
 */
export async function openState(dir) {
  const book = await storage.openStore({
    path: join(dir, 'registry.sqlite'),
    migrations: controller.MYWORK_DATABASE_MIGRATIONS,
  })
  const allocator = controller.createMigrationAllocator(book)
  const migrations = controller.myworkDatabaseMigrations(allocator)
  const store = await storage.openStore({ path: join(dir, 'controller.sqlite'), migrations })
  return {
    store,
    book,
    allocator,
    migrations,
    close() {
      store.close()
      book.close()
    },
  }
}

/** A task as the graph reports it. */
export function task(id, state = 'ready', overrides = {}) {
  return { id, workspaceId: 'ws', title: `title ${id}`, description: '', state, revision: 1, dependsOn: [], ...overrides }
}

/** A clock the test moves by hand. */
export function manualClock(start = 10_000) {
  let now = start
  return {
    now: () => now,
    advance(ms) {
      now += ms
    },
    async sleep() {},
  }
}

/**
 * An in-memory graph with `list`, `get` and a guarded `transition` that runs the
 * domain's own state machine, so an illegal edge fails here exactly as it would
 * in a real adapter.
 * @param tasks - the initial tasks.
 */
export function memoryGraph(tasks) {
  const byId = new Map(tasks.map(entry => [entry.id, { ...entry }]))
  const graph = {
    transitions: [],
    failList: undefined,
    async list() {
      if (graph.failList !== undefined) throw graph.failList
      return [...byId.values()].map(entry => ({ ...entry }))
    },
    async ready() {
      return []
    },
    async blocked() {
      return []
    },
    async get(id) {
      const found = byId.get(id)
      if (found === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task ${id}`)
      return { ...found }
    },
    async transition(command) {
      const current = byId.get(command.id)
      if (current === undefined) throw new core.MyWorkError('TASK_CONFLICT', `no task ${command.id}`)
      if (command.expectedRevision !== undefined && command.expectedRevision !== current.revision) {
        throw new core.MyWorkError('STALE_REVISION', `task ${command.id} moved on`)
      }
      const moved = core.transitionTask(current, { to: command.to, at: 1 }, command.meta)
      if (!moved.ok) throw moved.error
      graph.transitions.push({ id: command.id, to: command.to })
      byId.set(command.id, { ...moved.value.task })
      return { ...moved.value.task }
    },
    /** Change a task behind the board's back (another writer). */
    put(entry) {
      byId.set(entry.id, { ...entry })
    },
    /** Remove a task from the graph (it was deleted elsewhere). */
    remove(id) {
      byId.delete(id)
    },
  }
  return graph
}

/**
 * A read service and a command service over one store and one graph, wired the
 * way the controller wires them.
 */
export function boardOver({ store, graph, clock = manualClock(), epoch = 'mem', commandOptions = {}, wrapPersistence = inner => inner }) {
  const persistence = wrapPersistence(controller.createBoardPersistence(store))
  let commands
  const board = controller.createBoardReadService({
    clock,
    epoch,
    resolveGraph: () => graph,
    persistence: () => persistence,
    moves: () => (commands?.available() === true ? core.boardMoves() : undefined),
  })
  commands = controller.createBoardCommandService({
    board,
    resolveGraph: () => graph,
    persistence: () => persistence,
    clock,
    ...commandOptions,
  })
  return { board, commands, persistence }
}

/** An intent against the card's current place in `snapshot`. */
export function dropOf(snapshot, taskId, overrides = {}) {
  const zone = snapshot.zones.find(candidate => candidate.cards.some(card => card.taskId === taskId))
  if (zone === undefined) throw new Error(`no card ${taskId}`)
  return {
    operationId: `op-${taskId}-${Math.random().toString(36).slice(2)}`,
    viewId: snapshot.viewId,
    taskId,
    fromZone: zone.zone,
    toZone: zone.zone,
    expectedColumnRevision: zone.columnRevision,
    ...overrides,
  }
}

/** Task ids of one zone, in board order. */
export function zoneIds(snapshot, zone) {
  return snapshot.zones.find(candidate => candidate.zone === zone)?.cards.map(card => card.taskId) ?? []
}
