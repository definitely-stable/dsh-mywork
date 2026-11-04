import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, unlinkSync, utimesSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import test from 'node:test'

const root = resolve(import.meta.dirname, '..')
const guard = join(root, 'scripts/with-build-lock.mjs')

test('workspace commands share one guard instead of racing clean builds with tests', () => {
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  for (const name of ['build', 'typecheck', 'test', 'check', 'pack:local', 'verify:profile']) {
    assert.match(scripts[name], /^node scripts\/with-build-lock\.mjs workspace node scripts\/workspace\.mjs /, name)
  }
})

test('workspace build uses the existing shell-free pnpm launcher with explicit serial concurrency', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mywork-workspace-'))
  try {
    const fake = join(dir, 'pnpm.mjs'), output = join(dir, 'args.json')
    writeFileSync(fake, "import {writeFileSync} from 'node:fs'; writeFileSync(process.env.WORKSPACE_TEST_ARGS, JSON.stringify(process.argv.slice(2)))")
    const answer = spawnSync(process.execPath, [join(root, 'scripts/workspace.mjs'), 'build'], { cwd: root, encoding: 'utf8', env: { ...process.env, npm_execpath: fake, WORKSPACE_TEST_ARGS: output } })
    assert.equal(answer.status, 0, answer.stderr)
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), ['-r', '--workspace-concurrency=1', 'run', 'build'])
  } finally { assert.ok(dir.startsWith(join(tmpdir(), 'mywork-workspace-'))); rmSync(dir, { recursive: true, force: true }) }
})

test('an old lock with a live owner is never stolen by another build', async () => {
  const name = `test-workspace-${process.pid}-${Date.now()}`
  const lock = join(root, '.tmp/locks', `${name}.lock`)
  const dir = mkdtempSync(join(tmpdir(), 'mywork-lock-'))
  const marker = join(dir, 'ran')
  mkdirSync(join(root, '.tmp/locks'), { recursive: true })
  writeFileSync(lock, String(process.pid))
  const old = new Date(Date.now() - 1_900_000)
  utimesSync(lock, old, old)
  const child = spawn(process.execPath, [guard, name, process.execPath, '-e', "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker], { cwd: root, stdio: 'ignore' })
  const exit = once(child, 'exit')
  try {
    await new Promise(resolve => setTimeout(resolve, 450))
    assert.equal(existsSync(marker), false, 'a long-running live owner must keep exclusive access')
    unlinkSync(lock)
    assert.equal((await exit)[0], 0)
    assert.equal(existsSync(marker), true)
  } finally {
    if (child.exitCode === null) child.kill()
    if (existsSync(lock)) unlinkSync(lock)
    assert.ok(dir.startsWith(join(tmpdir(), 'mywork-lock-')))
    rmSync(dir, { recursive: true, force: true })
  }
})


test('build-lock names cannot escape the lock directory', () => {
  const answer = spawnSync(process.execPath, [guard, '../escape', process.execPath, '-e', 'process.exit(0)'], { cwd: root, encoding: 'utf8' })
  assert.equal(answer.status, 2)
  assert.match(answer.stderr, /usage:/)
})


test('concurrent waiters recover one dead owner without deleting the new live lock', async () => {
  const name = `test-recovery-${process.pid}-${Date.now()}`
  const lock = join(root, '.tmp/locks', `${name}.lock`)
  const dir = mkdtempSync(join(tmpdir(), 'mywork-recovery-'))
  const preload = join(dir, 'slow-fs.cjs'), critical = join(dir, 'critical.mjs')
  const active = join(dir, 'active')
  // Model slow deletion: several processes can already have observed the dead owner.
  writeFileSync(preload, `const fs=require('node:fs'); const old=fs.unlinkSync; fs.unlinkSync=function(p){ if(p===process.env.RECOVERY_LOCK){try{if(fs.readFileSync(p,'utf8')==='2147483647')Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,150)}catch{}} return old(p)}; require('node:module').syncBuiltinESMExports()`)
  writeFileSync(critical, `import {openSync,closeSync,unlinkSync} from 'node:fs';const f=process.argv[2];const fd=openSync(f,'wx');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,80);closeSync(fd);unlinkSync(f)`)
  mkdirSync(join(root, '.tmp/locks'), { recursive: true })
  writeFileSync(lock, '2147483647')
  const children = Array.from({ length: 8 }, () => spawn(process.execPath, ['--require', preload, guard, name, process.execPath, critical, active], { cwd: root, env: { ...process.env, RECOVERY_LOCK: lock }, stdio: 'ignore' }))
  try {
    const codes = await Promise.all(children.map(child => once(child, 'exit').then(([code]) => code)))
    assert.deepEqual(codes, Array(8).fill(0), 'every critical section must retain exclusive access')
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill()
    if (existsSync(lock)) unlinkSync(lock)
    if (existsSync(`${lock}.reap`)) unlinkSync(`${lock}.reap`)
    assert.ok(resolve(dir).startsWith(resolve(tmpdir(), 'mywork-recovery-')))
    rmSync(dir, { recursive: true, force: true })
  }
})
