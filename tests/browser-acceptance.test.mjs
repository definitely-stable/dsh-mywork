/**
 * D-31-4: the live browser acceptance script is part of the gate when this
 * machine has Chrome and the DSH checkout with React. It drives the BUILT web
 * bundle in headless Chrome; where a prerequisite is missing the test is
 * skipped (and the script says `SKIP`), never reported as PASS.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { spawnSync } from 'node:child_process'

import { repoRoot } from './lib/fixtures.mjs'

const chrome = process.env.CHROME_PATH ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(path => existsSync(path))

const platform = (() => {
  const requested = process.env.MYWORK_DSH_CHECKOUT
  if (requested !== undefined) return existsSync(requested) ? requested : undefined
  return [
    'C:/Reposit/deepseek-harness/dsh-0.2.2-rc.5',
    'C:/Reposit/deepseek-harness/deepseek-harness',
    'C:/Reposit/deepseek-harness/dsh-0.2.1-rc.5',
  ].find(path => existsSync(path))
})()

const react = platform === undefined ? undefined : [
  join(platform, 'node_modules/.pnpm/react@18.3.1/node_modules/react/umd/react.production.min.js'),
  join(platform, 'node_modules/react/umd/react.production.min.js'),
].find(path => existsSync(path))
const reactDom = platform === undefined ? undefined : [
  join(platform, 'node_modules/.pnpm/react-dom@18.3.1_react@18.3.1/node_modules/react-dom/umd/react-dom.production.min.js'),
  join(platform, 'node_modules/react-dom/umd/react-dom.production.min.js'),
].find(path => existsSync(path))

const missing = chrome === undefined
  ? 'no Chrome/Edge binary'
  : platform === undefined
    ? 'no DSH checkout with React'
    : react === undefined || reactDom === undefined
      ? 'no React UMD build in the DSH checkout'
      : !existsSync(join(repoRoot, 'packages', 'web', 'lib', 'client.js'))
        ? 'no built web client'
        : undefined

test('D-31-4: headless Chrome renders archived, absent, and present deep links', { skip: missing }, () => {
  const result = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'browser-acceptance.mjs')], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000,
    shell: false,
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  assert.equal(result.status, 0, output)
  assert.match(output, /browser-acceptance: PASS/)
  assert.match(output, /"state":"archived"/)
  assert.match(output, /"state":"absent"/)
  assert.match(output, /"state":"present"/)
})
