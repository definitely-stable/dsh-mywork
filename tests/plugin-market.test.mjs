/**
 * P-26: the MyWork plugin-market index is a valid format-1 DSH index.
 *
 * DSH ships no official market; an index is a JSON document a static host serves
 * (`.agents/notes/implemented/feature/2026-10-02-plugin-market-index-format.md`
 * in the platform checkout; user guide `docs/user/guide/plugin-market.md`).
 * MyWork's index is a **dry-run draft**: it is validated here and never served
 * or published — publication is a separate owner decision (D-08), so this file
 * must not require registry credentials, a publishConfig, or a live registry.
 *
 * The checks are deliberately the reader's structural rules, not a full official
 * validator: root/plugin/version fields, `source` shapes, npm-name and SemVer
 * shapes, uniqueness, the icon file on disk, and the single-source cross-checks
 * the repository already owns (`scripts/dsh-target.mjs` and the two manifests).
 * A negative-control case proves the validator bites on a broken document.
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { SUPPORTED_RANGE, TARGET_VERSION } from '../scripts/dsh-target.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const marketDir = join(repoRoot, 'docs', 'plugin-market')
const indexPath = join(marketDir, 'index.json')

/** npm package-name shape accepted for new packages (conservative subset). */
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

/** A conservative SemVer shape (exact versions in the index, no `v` prefix). */
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/** A conservative SemVer range shape: no `latest`, no URLs, only version/range characters. */
const SEMVER_RANGE = /^(?:[\^~<>=*]|\d)[0-9A-Za-z.*+<>=~^ |.-]*$/

/** HTTP(S) URL without credentials, query or fragment. */
function isPlainHttpUrl (value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && url.username === '' && url.password === '' && url.search === '' && url.hash === ''
  } catch {
    return false
  }
}

/** `LocalizedText`: a non-blank string, or an object of non-blank strings that contains `en`. */
function isLocalizedText (value) {
  if (typeof value === 'string') return value.trim() !== ''
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  if (entries.length === 0) return false
  if (typeof value.en !== 'string' || value.en.trim() === '') return false
  for (const [language, text] of entries) {
    if (!/^[a-z]{2,8}(-[a-z0-9]{1,8})*$/.test(language)) return false
    if (typeof text !== 'string' || text.trim() === '') return false
  }
  return true
}

/** The `source` union of format 1. */
function assertSource (source, where) {
  assert.ok(source !== null && typeof source === 'object' && !Array.isArray(source), `${where}: source must be an object`)
  if (source.type === 'npm') {
    if (source.registry !== undefined) assert.ok(isPlainHttpUrl(source.registry), `${where}: npm registry must be a plain http(s) URL`)
  } else if (source.type === 'git') {
    assert.ok(isPlainHttpUrl(source.url), `${where}: git url must be a plain http(s) URL`)
    assert.ok(/^[0-9a-f]{40}$/.test(source.commit), `${where}: git commit must be a lowercase 40-hex SHA`)
    if (source.path !== undefined) {
      assert.ok(typeof source.path === 'string' && source.path.split('/').every(segment =>
        segment !== '' && segment !== '.' && segment !== '..' && /^[A-Za-z0-9._@+-]+$/.test(segment)),
      `${where}: git path is not a valid relative directory`)
    }
  } else {
    assert.fail(`${where}: unknown source.type ${JSON.stringify(source.type)}`)
  }
}

/** Validate one index document; every failure names its JSON path. */
function validateIndex (document, options = {}) {
  const directory = options.directory ?? marketDir
  assert.ok(document !== null && typeof document === 'object' && !Array.isArray(document), 'index must be an object')
  assert.equal(document.format, 1, 'format must be 1')
  assert.ok(isLocalizedText(document.title), 'title must be LocalizedText')
  if (document.description !== undefined) assert.ok(isLocalizedText(document.description), 'description must be LocalizedText')
  assert.ok(Array.isArray(document.plugins) && document.plugins.length > 0, 'plugins must be a non-empty array')

  const names = new Set()
  for (const [index, plugin] of document.plugins.entries()) {
    const where = `plugins[${index}]`
    assert.ok(plugin !== null && typeof plugin === 'object', `${where} must be an object`)
    assert.ok(typeof plugin.name === 'string' && PACKAGE_NAME.test(plugin.name), `${where}: name is not an npm package name`)
    assert.ok(!names.has(plugin.name), `${where}: duplicate plugin name ${plugin.name}`)
    names.add(plugin.name)
    for (const field of ['title', 'description']) {
      assert.equal(isLocalizedText(plugin[field]), true, `${where}.${field} must be LocalizedText when present`)
    }
    if (plugin.icon !== undefined) {
      assert.ok(typeof plugin.icon === 'string' && plugin.icon.trim() !== '', `${where}: icon must be a non-empty string`)
      assert.equal(plugin.icon.startsWith('data:'), false, `${where}: the draft uses a relative icon file, not inline data`)
      assert.ok(existsSync(join(directory, plugin.icon)), `${where}: icon ${plugin.icon} must exist next to the index`)
      assert.ok(statSync(join(directory, plugin.icon)).size <= 32 * 1024, `${where}: icon must be at most 32 KiB`)
    }
    if (plugin.homepage !== undefined) assert.ok(isPlainHttpUrl(plugin.homepage), `${where}: homepage must be a plain http(s) URL`)
    if (plugin.repository !== undefined) {
      assert.ok(isPlainHttpUrl(plugin.repository.url), `${where}: repository.url must be a plain http(s) URL`)
    }
    assert.ok(Array.isArray(plugin.versions) && plugin.versions.length > 0, `${where}: versions must be a non-empty array`)
    const versions = new Set()
    for (const [versionIndex, version] of plugin.versions.entries()) {
      const versionWhere = `${where}.versions[${versionIndex}]`
      assert.ok(typeof version.version === 'string' && SEMVER.test(version.version), `${versionWhere}: version must be exact SemVer`)
      assert.ok(!versions.has(version.version), `${versionWhere}: duplicate version ${version.version}`)
      versions.add(version.version)
      assert.ok(Number.isInteger(version.publishTimestamp) && version.publishTimestamp >= 0 && version.publishTimestamp < 1e11,
        `${versionWhere}: publishTimestamp must be an integer Unix timestamp in seconds`)
      assertSource(version.source, versionWhere)
      assert.ok(version.engines !== null && typeof version.engines === 'object', `${versionWhere}: engines is required by the format`)
      assert.ok(typeof version.engines.dsh === 'string' && SEMVER_RANGE.test(version.engines.dsh), `${versionWhere}: engines.dsh must be a SemVer range`)
    }
  }
  return document
}

/** One index plugin per delivered bundle, in the index's own order. */
const BUNDLES = ['controller', 'web']

test('the MyWork index is a format-1 document a reader accepts (dry run)', () => {
  assert.ok(existsSync(indexPath), `missing ${indexPath} — the plugin-market draft was not written`)
  const document = JSON.parse(readFileSync(indexPath, 'utf8'))
  const validated = validateIndex(document)
  assert.equal(validated.plugins.length, BUNDLES.length, 'the index lists both delivered bundles')
})

test('each listed bundle names the manifest version and the single-source engines range', () => {
  const document = JSON.parse(readFileSync(indexPath, 'utf8'))
  for (const bundle of BUNDLES) {
    const manifest = JSON.parse(readFileSync(join(repoRoot, 'packages', bundle, 'package.json'), 'utf8'))
    const plugin = document.plugins.find(entry => entry.name === manifest.name)
    assert.ok(plugin !== undefined, `${manifest.name} is not listed in the index`)
    assert.equal(plugin.versions[0].version, manifest.version, `${manifest.name}: index version must equal the manifest version`)
    for (const version of plugin.versions) {
      assert.equal(version.engines.dsh, SUPPORTED_RANGE,
        `${manifest.name}: engines.dsh must be the single-source SUPPORTED_RANGE (${SUPPORTED_RANGE})`)
    }
  }
  // The index targets the current campaign target, not the retired baseline.
  assert.ok(SUPPORTED_RANGE.includes(TARGET_VERSION), 'SUPPORTED_RANGE stays derived from the target version')
})

test('the draft carries no registry credentials, publishConfig or secret material (D-08: no publication)', () => {
  const text = readFileSync(indexPath, 'utf8')
  for (const pattern of [/_authToken|_auth\b|npmToken|password|secret|api[_-]?key|BEGIN [A-Z ]*PRIVATE KEY/i]) {
    assert.equal(pattern.test(text), false, `the index must not carry secret-like material (${pattern})`)
  }
  assert.equal(/publishConfig/.test(text), false, 'the index must not pre-configure a registry publication')
  assert.equal(text.includes('registry'), false, 'the draft uses git sources, not a registry claim')
})

test('a broken index is rejected (negative control for the validator itself)', () => {
  const document = JSON.parse(readFileSync(indexPath, 'utf8'))
  /** A structured clone, so the mutation cannot leak into the file under test. */
  const clone = () => JSON.parse(JSON.stringify(document))

  const badFormat = clone(); badFormat.format = 2
  assert.throws(() => validateIndex(badFormat), /format must be 1/)

  const badName = clone(); badName.plugins[0].name = 'MyWork Controller'
  assert.throws(() => validateIndex(badName), /name is not an npm package name/)

  const badVersion = clone(); badVersion.plugins[0].versions[0].version = 'v0.2.0'
  assert.throws(() => validateIndex(badVersion), /version must be exact SemVer/)

  const badEngines = clone(); badEngines.plugins[0].versions[0].engines.dsh = ''
  assert.throws(() => validateIndex(badEngines), /engines.dsh must be a SemVer range/)
})
