/**
 * T11 benchmark harness: deterministic fixtures, honest statistics and the
 * `--assert` decision.
 *
 * The heavy modes (Beads, Chrome) are exercised by the campaign evidence, not by
 * the canonical test suite: they need a disposable workspace and a browser. This
 * suite proves the parts every measurement depends on — the same seed produces
 * the same board, the percentiles are the arithmetic the report claims, and the
 * assertion fails on a missing sample instead of passing vacuously.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

import { fixture, percentile, stats, zoneOfState } from '../scripts/lib/bench-board-fixtures.mjs'
import { contracts, repoRoot } from './lib/fixtures.mjs'

const script = join(repoRoot, 'scripts', 'bench-board.mjs')

function run(args) {
  const dir = mkdtempSync(join(tmpdir(), 'mywork-bench-test-'))
  const out = join(dir, 'report.json')
  const result = spawnSync(process.execPath, [script, ...args, `--out=${out}`], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, TEMP: dir, TMP: dir },
  })
  const text = result.status === 0 ? readFileSync(out, 'utf8') : undefined
  return { result, report: text === undefined ? undefined : JSON.parse(text), dir }
}

test('the fixture is a pure function of count and seed', () => {
  const first = fixture(100, 7)
  const second = fixture(100, 7)
  assert.deepEqual(first.tasks, second.tasks)
  assert.equal(first.tasks.length, 100)
  assert.equal(first.placements.size, 34)
  assert.equal(first.tasks[0].id, 'T-0001')
  assert.equal(first.tasks.at(-1).id, 'T-0100')
  const other = fixture(100, 8)
  assert.notDeepEqual(first.tasks, other.tasks)
})

test('the fixture zone map matches the contract for every state', () => {
  for (const [state, zone] of Object.entries(contracts.ZONE_BY_STATE)) {
    assert.equal(zoneOfState(state), zone, `fixture zone for ${state}`)
  }
})

test('the body and metadata sizes follow the documented distribution', () => {
  const { sizes } = fixture(10_000, 7)
  const bodies = sizes.map(entry => entry.body)
  const metadata = sizes.map(entry => entry.metadata)
  assert.equal(stats(bodies).p50, 120)
  assert.equal(stats(bodies).p95, 2048)
  assert.equal(stats(bodies).max, 8192)
  assert.equal(stats(metadata).p50, 0)
  assert.equal(stats(metadata).p95, 512)
  assert.equal(stats(metadata).max, 4096)
})

test('percentiles interpolate and an empty sample is not a zero', () => {
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2.5)
  assert.ok(Math.abs(percentile([1, 2, 3, 4], 0.95) - 3.85) < 1e-9)
  assert.deepEqual(stats([]), { n: 0 })
  const summary = stats([4, 1, 3, 2])
  assert.equal(summary.n, 4)
  assert.equal(summary.min, 1)
  assert.equal(summary.p50, 2.5)
  assert.equal(summary.max, 4)
})

test('the projector CLI emits raw samples and deterministic bytes', () => {
  const first = run(['--mode=projector', '--count=100', '--quick'])
  try {
    assert.equal(first.result.status, 0, first.result.stderr)
    assert.equal(first.report.schema, 'mywork.bench-board/v1')
    assert.equal(first.report.quick, true)
    assert.equal(first.report.cold, 1)
    assert.equal(first.report.warm, 5)
    const configuration = first.report.results.projector[0]
    assert.equal(configuration.count, 100)
    assert.equal(configuration.samples.cold.length, 1)
    assert.equal(configuration.samples.warm.length, 5)
    assert.equal(configuration.samples.cold[0].bytes, configuration.samples.warm[0].bytes)
    assert.ok(configuration.stats.projection.warm.p95 >= 0)

    const second = run(['--mode=projector', '--count=100', '--quick'])
    try {
      assert.equal(
        second.report.results.projector[0].samples.warm[0].bytes,
        first.report.results.projector[0].samples.warm[0].bytes,
        'the same seed produces the same board bytes',
      )
    } finally {
      rmSync(second.dir, { recursive: true, force: true })
    }
  } finally {
    rmSync(first.dir, { recursive: true, force: true })
  }
})

test('--assert fails when the requested scale was not measured', () => {
  const small = run(['--mode=projector', '--count=100', '--quick', '--assert'])
  try {
    assert.equal(small.result.status, 1, 'a missing 2000-card sample is a failure, not a pass')
    assert.match(small.result.stderr, /ASSERT FAIL/)
  } finally {
    rmSync(small.dir, { recursive: true, force: true })
  }

  const measured = run(['--mode=projector', '--count=2000', '--assert'])
  try {
    assert.equal(measured.result.status, 0, measured.result.stderr)
    assert.match(measured.result.stderr, /ASSERT PASS/)
  } finally {
    rmSync(measured.dir, { recursive: true, force: true })
  }

  const quick = run(['--mode=projector', '--count=2000', '--quick', '--assert'])
  try {
    assert.equal(quick.result.status, 1, '--quick must not produce a production PASS')
    assert.match(quick.result.stderr, /--quick is a developer run/)
  } finally {
    rmSync(quick.dir, { recursive: true, force: true })
  }
})
