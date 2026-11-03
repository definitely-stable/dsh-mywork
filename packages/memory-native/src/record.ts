/**
 * What every MyWork memory provider of this package agrees on: which fields make
 * a record's content, which writes may move it, and how a request is validated.
 * One copy, so the durable provider cannot drift from the process-local one.
 * @module
 */

import { memoryScopeKey, type ClockPort, type MemoryId, type MemoryRecord, type MemoryScopeRef } from '@dsh-mywork/contracts'

/**
 * Whether two records carry the same content, so one may replace the other.
 *
 * Everything a record *is* is compared — statement, scope, kind, sources,
 * author, trust, confidence, validity, the records it supersedes, its revision,
 * its identity, and when it was retained. What is deliberately left out is the
 * lifecycle state: `status`, `statusChangedAt` and `reinforcedCount` are the
 * only fields a write is allowed to move under an existing id (§23.4 Reinforce /
 * Supersede). `retainedAt` is not one of them — recall orders by it, so
 * rewriting it would silently reorder a memory nobody re-retained.
 */
export function sameContent(held: MemoryRecord, incoming: MemoryRecord): boolean {
  return (
    held.statement === incoming.statement &&
    memoryScopeKey(held.scope) === memoryScopeKey(incoming.scope) &&
    held.kind === incoming.kind &&
    held.trust === incoming.trust &&
    held.confidence === incoming.confidence &&
    held.revision === incoming.revision &&
    held.contentHash === incoming.contentHash &&
    held.fingerprint === incoming.fingerprint &&
    held.retainedAt === incoming.retainedAt &&
    held.createdBy.component === incoming.createdBy.component &&
    held.createdBy.run === incoming.createdBy.run &&
    held.validity.from === incoming.validity.from &&
    held.validity.until === incoming.validity.until &&
    [...held.supersedes].sort().join(',') === [...incoming.supersedes].sort().join(',') &&
    held.sources.length === incoming.sources.length &&
    held.sources.every((source, index) => {
      const other = incoming.sources[index]
      return (
        other !== undefined &&
        source.type === other.type &&
        source.uri === other.uri &&
        source.revision === other.revision
      )
    })
  )
}

/** Validate and freeze one record the provider is asked to store. */
export function requireRecord(record: MemoryRecord | undefined): MemoryRecord {
  if (record === null || typeof record !== 'object') {
    throw new TypeError('dsh-mywork: a memory provider needs a record')
  }
  requireText(record.id, 'a memory id')
  requireText(record.statement, 'a memory statement')
  requireText(record.kind, 'a memory kind')
  requireText(record.contentHash, 'a memory content hash')
  requireText(record.fingerprint, 'a memory fingerprint')
  requireScope(record.scope)
  if (!Number.isInteger(record.revision) || record.revision < 1) {
    throw new TypeError('dsh-mywork: a memory record needs a positive revision')
  }
  return record
}

/** Validate one scope. */
export function requireScope(scope: MemoryScopeRef | undefined): MemoryScopeRef {
  if (scope === null || typeof scope !== 'object') throw new TypeError('dsh-mywork: a memory scope must be an object')
  requireText(scope.type, 'a memory scope type')
  requireText(scope.id, 'a memory scope id')
  return scope
}

/** Validate the selectors of one retrieval. */
export function requireScopes(scopes: readonly MemoryScopeRef[] | undefined, ids: readonly MemoryId[] | undefined): readonly MemoryScopeRef[] {
  if (ids !== undefined) {
    if (!Array.isArray(ids)) throw new TypeError('dsh-mywork: memory ids must be an array')
    return Object.freeze([])
  }
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new TypeError('dsh-mywork: a memory retrieval needs scopes or ids')
  }
  return Object.freeze(scopes.map(scope => requireScope(scope)))
}

/** One value that has to be a non-empty string. */
export function requireText(value: unknown, what: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`dsh-mywork: ${what} must be a non-empty string`)
  }
}

/** Whether a value is a non-negative clock reading. */
export function isCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** The system clock, used when a provider is built without one. */
export function systemClock(): ClockPort {
  return Object.freeze({
    now: (): number => Date.now(),
    sleep: (ms: number, signal?: AbortSignal): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted === true) {
          reject(new Error('dsh-mywork: the sleep was cancelled'))
          return
        }
        const timer = setTimeout(resolve, Math.max(0, ms))
        signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new Error('dsh-mywork: the sleep was cancelled'))
        })
      }),
  })
}
