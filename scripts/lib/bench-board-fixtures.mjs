/**
 * Deterministic fixtures and statistics for `scripts/bench-board.mjs`.
 *
 * Kept apart from the runner so the distribution, the deterministic PRNG and the
 * percentile arithmetic are testable without spawning Chrome, `bd` or SQLite.
 * The generator is a pure function of `(count, seed)`; the same pair always
 * produces the same task ids, bodies, metadata and stored placements.
 */

/** Mulberry32: a small deterministic PRNG; the same seed gives the same board. */
export function prng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A body size from the documented distribution: p50 120 B, p95 2 KiB, max 8 KiB. */
export function bodySize(random) {
  const draw = random()
  if (draw < 0.7) return 120
  if (draw < 0.98) return 2048
  return 8192
}

/** A metadata size from the documented distribution: p50 0 B, p95 512 B, max 4 KiB. */
export function metadataSize(random) {
  const draw = random()
  if (draw < 0.7) return 0
  if (draw < 0.98) return 512
  return 4096
}

/** A deterministic text of exactly `length` characters. */
export function textOf(length, seedText) {
  if (length <= 0) return ''
  return `${seedText} `.repeat(Math.ceil(length / (seedText.length + 1))).slice(0, length)
}

export const ZONE_STATES = Object.freeze([
  'ready', 'ready', 'ready', 'blocked', 'blocked', 'assigned', 'executing', 'executing',
  'awaiting-review', 'reviewing', 'approved', 'integrating', 'needs-attention', 'done', 'done',
  'changes-requested', 'failed', 'cancelled', 'draft', 'planned',
])

const ZONE_BY_STATE = Object.freeze({
  draft: 'backlog', planned: 'backlog', ready: 'ready', assigned: 'in-progress',
  executing: 'in-progress', 'awaiting-review': 'review', reviewing: 'review',
  approved: 'review', integrating: 'review', done: 'done', blocked: 'blocked',
  'changes-requested': 'error', failed: 'error', cancelled: 'cancelled',
  superseded: 'cancelled', 'needs-attention': 'blocked',
})

/** The board zone of one task state, mirroring the product projector. */
export function zoneOfState(state) {
  return ZONE_BY_STATE[state] ?? 'ready'
}

/**
 * Build the deterministic tasks and placements of one board size.
 * @param {number} count - cards.
 * @param {number} seed - fixture seed.
 */
export function fixture(count, seed) {
  const random = prng(seed)
  const tasks = []
  const sizes = []
  for (let index = 0; index < count; index += 1) {
    const id = `T-${String(index + 1).padStart(4, '0')}`
    const state = ZONE_STATES[index % ZONE_STATES.length]
    const dependencyCount = index === 0 ? 0 : Math.min(2, index)
    const dependsOn = []
    for (let edge = 0; edge < dependencyCount; edge += 1) {
      const target = Math.max(1, index - 1 - Math.floor(random() * Math.min(index, 32)))
      dependsOn.push(`T-${String(target).padStart(4, '0')}`)
    }
    const bodyLength = bodySize(random)
    const metadata = metadataSize(random)
    const body = textOf(bodyLength, `body-${id}`)
    sizes.push(Object.freeze({ body: bodyLength, metadata }))
    tasks.push(Object.freeze({
      id,
      workspaceId: 'ws-bench',
      title: `Task ${id} ${textOf(24, 'title')}`.trim(),
      description: metadata === 0 ? body : `${body} ${textOf(metadata, 'meta')}`,
      state,
      revision: 1 + (index % 7),
      dependsOn: Object.freeze(dependsOn),
      ...(index % 11 === 0 ? { priority: 4 - (index % 5) } : {}),
      ...(index % 13 === 0 ? { roleId: 'worker' } : {}),
      ...(index % 17 === 0 ? { assignee: 'agent-bench' } : {}),
      ...(state === 'done' ? { completedAt: 1_700_000_000_000 + index } : {}),
    }))
  }
  const placements = new Map()
  for (const [index, task] of tasks.entries()) {
    if (index % 3 !== 0) continue
    placements.set(task.id, Object.freeze({
      zone: zoneOfState(task.state),
      exactState: task.state,
      order: `a${String(index).padStart(5, '0')}`,
      ...(index % 10 === 0 ? { pinned: true } : {}),
    }))
  }
  return { tasks: Object.freeze(tasks), placements, sizes: Object.freeze(sizes) }
}

/** Linear-interpolated percentile over a sorted ascending array. */
export function percentile(sorted, fraction) {
  if (sorted.length === 0) return undefined
  const position = (sorted.length - 1) * fraction
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower)
}

/** p50/p95/max/mean of finite numbers; `{ n: 0 }` when the sample is empty. */
export function stats(values) {
  const clean = values.filter(value => typeof value === 'number' && Number.isFinite(value)).sort((left, right) => left - right)
  if (clean.length === 0) return { n: 0 }
  const total = clean.reduce((sum, value) => sum + value, 0)
  return {
    n: clean.length,
    min: clean[0],
    p50: percentile(clean, 0.5),
    p95: percentile(clean, 0.95),
    max: clean[clean.length - 1],
    mean: total / clean.length,
  }
}
