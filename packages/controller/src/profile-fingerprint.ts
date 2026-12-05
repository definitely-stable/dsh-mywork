/**
 * Read-only profile fingerprint for the doctor (D-31-3).
 *
 * The controller never writes the DSH profile. This module reads the profile
 * files the deployment composes — `settings.yaml`, each profile's `package.json`
 * and `cordis.patch.yml` — and hashes their bytes. The mount captures one
 * baseline; the doctor compares the current bytes with it and reports drift
 * instead of an invented "profile is fine" answer.
 *
 * A home without these files is `absent`, not an error and not `ok`. A file that
 * cannot be read is `unreadable`; the doctor reports a warning and never turns a
 * missing observation into success.
 * @module
 */

import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'

/** Schema identifier of one fingerprint. */
export const PROFILE_FINGERPRINT_SCHEMA = 'mywork.profile-fingerprint.v1' as const

/** Largest profile file the reader accepts; a profile is configuration, not a database. */
const MAX_PROFILE_FILE_BYTES = 8 * 1024 * 1024

/** Files directly under a profile directory that participate in composition. */
const PROFILE_FILES = Object.freeze(['package.json', 'cordis.patch.yml'])

/** Root-level files under the DSH home that participate in composition. */
const HOME_FILES = Object.freeze(['settings.yaml'])

/** One file that contributed to a fingerprint. */
export interface ProfileFingerprintFile {
  /** Path relative to the DSH home, with forward slashes. */
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

/** One read-only observation of the profile. */
export interface ProfileFingerprint {
  readonly state: 'present' | 'absent' | 'unreadable'
  /** Canonical fingerprint; absent unless `state === 'present'`. */
  readonly fingerprint?: string
  readonly files: readonly ProfileFingerprintFile[]
  /** Why the observation is absent or unreadable; never a path or stack. */
  readonly reason?: string
}

/** Comparison of a captured baseline with the current bytes. */
export interface ProfileFingerprintDrift {
  readonly state: 'same' | 'changed' | 'unknown'
  readonly baselineFingerprint?: string
  readonly currentFingerprint?: string
  /** Relative paths that changed, appeared or disappeared. */
  readonly changedFiles: readonly string[]
  readonly reason?: string
}

function hashFile(path: string, home: string): ProfileFingerprintFile {
  const link = lstatSync(path)
  if (!link.isFile() || link.isSymbolicLink()) throw new TypeError('not a regular non-symlink file')
  const real = realpathSync(path)
  const inside = relative(realpathSync(home), real)
  if (inside.length === 0 || inside.startsWith('..') || isAbsolute(inside)) throw new TypeError('file escapes the DSH home')
  if (link.size > MAX_PROFILE_FILE_BYTES) throw new TypeError('profile file exceeds the read bound')
  const descriptor = openSync(path, 'r')
  try {
    const info = fstatSync(descriptor)
    if (info.size > MAX_PROFILE_FILE_BYTES) throw new TypeError('profile file exceeds the read bound')
    const buffer = Buffer.alloc(info.size)
    let offset = 0
    while (offset < info.size) {
      const read = readSync(descriptor, buffer, offset, info.size - offset, offset)
      if (read === 0) break
      offset += read
    }
    if (offset !== info.size) throw new TypeError('profile file changed while it was being read')
    return Object.freeze({
      path: '',
      bytes: buffer.byteLength,
      sha256: createHash('sha256').update(buffer).digest('hex'),
    })
  } finally {
    closeSync(descriptor)
  }
}

function fingerprintOf(files: readonly ProfileFingerprintFile[]): string {
  const canonical = JSON.stringify({
    schema: PROFILE_FINGERPRINT_SCHEMA,
    files: files.map(file => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 })),
  })
  return createHash('sha256').update(canonical).digest('hex')
}

/**
 * Read the profile files under one DSH home. Read-only: no directory is
 * created, no file is touched.
 * @param dshHome - resolved DSH home.
 */
export function readProfileFingerprint(dshHome: string): ProfileFingerprint {
  try {
    if (!existsSync(dshHome)) return Object.freeze({ state: 'absent', files: Object.freeze([]), reason: 'the DSH home does not exist' })
    const files: ProfileFingerprintFile[] = []
    for (const name of HOME_FILES) {
      const path = join(dshHome, name)
      if (!existsSync(path)) continue
      const hashed = hashFile(path, dshHome)
      files.push(Object.freeze({ ...hashed, path: name.replaceAll('\\', '/') }))
    }
    const profilesDir = join(dshHome, 'profiles')
    if (existsSync(profilesDir)) {
      for (const entry of readdirSync(profilesDir, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
        if (!entry.isDirectory()) continue
        for (const name of PROFILE_FILES) {
          const path = join(profilesDir, entry.name, name)
          if (!existsSync(path)) continue
          const hashed = hashFile(path, dshHome)
          files.push(Object.freeze({ ...hashed, path: `profiles/${entry.name}/${name}`.replaceAll('\\', '/') }))
        }
      }
    }
    if (files.length === 0) return Object.freeze({ state: 'absent', files: Object.freeze([]), reason: 'no profile composition files were found' })
    return Object.freeze({ state: 'present', fingerprint: fingerprintOf(files), files: Object.freeze(files) })
  } catch {
    return Object.freeze({ state: 'unreadable', files: Object.freeze([]), reason: 'the profile could not be read' })
  }
}

/**
 * Compare a captured baseline with a current observation. An absent/unreadable
 * side is `unknown`, never "unchanged".
 * @param baseline - fingerprint captured at mount.
 * @param current - fingerprint read now.
 */
export function profileFingerprintDrift(
  baseline: ProfileFingerprint | undefined,
  current: ProfileFingerprint | undefined,
): ProfileFingerprintDrift {
  if (baseline === undefined || baseline.state !== 'present' || baseline.fingerprint === undefined) {
    return Object.freeze({
      state: 'unknown',
      ...(current?.fingerprint === undefined ? {} : { currentFingerprint: current.fingerprint }),
      changedFiles: Object.freeze([]),
      reason: baseline?.state === 'absent'
        ? 'no profile baseline was captured: no composition files were found'
        : baseline?.state === 'unreadable'
          ? 'no profile baseline was captured: the profile was unreadable'
          : 'no profile baseline was captured',
    })
  }
  if (current === undefined || current.state !== 'present' || current.fingerprint === undefined) {
    return Object.freeze({
      state: 'unknown',
      baselineFingerprint: baseline.fingerprint,
      changedFiles: Object.freeze([]),
      reason: current?.state === 'absent'
        ? 'the profile files are no longer present'
        : 'the profile could not be read now',
    })
  }
  const before = new Map(baseline.files.map(file => [file.path, file.sha256]))
  const after = new Map(current.files.map(file => [file.path, file.sha256]))
  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .filter(path => before.get(path) !== after.get(path))
    .sort()
  return Object.freeze({
    state: baseline.fingerprint === current.fingerprint && changed.length === 0 ? 'same' : 'changed',
    baselineFingerprint: baseline.fingerprint,
    currentFingerprint: current.fingerprint,
    changedFiles: Object.freeze(changed),
  })
}

/**
 * A short, path-free summary of one fingerprint observation.
 * @param fingerprint - the observation.
 */
export function profileFingerprintSummary(fingerprint: ProfileFingerprint): string {
  if (fingerprint.fingerprint === undefined) return fingerprint.state
  return `${fingerprint.fingerprint.slice(0, 12)} (${fingerprint.files.length} file${fingerprint.files.length === 1 ? '' : 's'})`
}

/** Export the file-name constants for tests that build a synthetic profile. */
export const PROFILE_FINGERPRINT_FILES = Object.freeze({
  home: HOME_FILES,
  profile: PROFILE_FILES,
  maxBytes: MAX_PROFILE_FILE_BYTES,
})
