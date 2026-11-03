/**
 * What every MyWork memory provider of this package agrees on: which fields make
 * a record's content, which writes may move it, and how a request is validated.
 * One copy, so the durable provider cannot drift from the process-local one.
 * @module
 */

import {
  MEMORY_AUTHOR_FIELDS,
  MEMORY_RECORD_FIELDS,
  MEMORY_SCOPE_REF_FIELDS,
  MEMORY_SOURCE_REF_FIELDS,
  MEMORY_STATUSES,
  MEMORY_TRUST_CLASSES,
  MEMORY_VALIDITY_FIELDS,
  memoryScopeKey,
  type ClockPort,
  type MemoryId,
  type MemoryRecord,
  type MemoryScopeRef,
} from '@dsh-mywork/contracts'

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

/**
 * Validate a record read back from storage against the closed {@link MemoryRecord}
 * shape. Stricter than {@link requireRecord}, which checks what a write needs:
 * a stored document is the only evidence of the record, so every field it must
 * carry is checked, and a field the contract does not list is refused.
 * @param value - the parsed document.
 * @throws {TypeError} naming the first field that does not fit.
 */
export function requireStoredRecord(value: unknown): MemoryRecord {
  const record = requireClosed(value, MEMORY_RECORD_FIELDS, 'a memory record')
  requireRecord(record as unknown as MemoryRecord)
  requireStoredScope(record['scope'])
  if (!Array.isArray(record['sources'])) throw new TypeError('dsh-mywork: memory sources must be an array')
  for (const source of record['sources'] as unknown[]) {
    const ref = requireClosed(source, MEMORY_SOURCE_REF_FIELDS, 'a memory source')
    requireText(ref['uri'], 'a memory source uri')
    requireText(ref['type'], 'a memory source type')
    if (ref['revision'] !== undefined) requireText(ref['revision'], 'a memory source revision')
  }
  const author = requireClosed(record['createdBy'], MEMORY_AUTHOR_FIELDS, 'a memory author')
  requireText(author['component'], 'a memory author component')
  if (author['run'] !== undefined) requireText(author['run'], 'a memory author run')
  if (!(MEMORY_TRUST_CLASSES as readonly unknown[]).includes(record['trust'])) {
    throw new TypeError(`dsh-mywork: "${String(record['trust'])}" is not a memory trust class`)
  }
  const confidence = record['confidence']
  if (confidence !== undefined && (typeof confidence !== 'number' || !Number.isFinite(confidence))) {
    throw new TypeError('dsh-mywork: a memory confidence must be a finite number')
  }
  const validity = requireClosed(record['validity'], MEMORY_VALIDITY_FIELDS, 'a memory validity')
  for (const bound of ['from', 'until'] as const) {
    if (validity[bound] !== undefined && !isCounter(validity[bound])) {
      throw new TypeError(`dsh-mywork: a memory validity "${bound}" must be epoch milliseconds`)
    }
  }
  if (!Array.isArray(record['supersedes'])) throw new TypeError('dsh-mywork: memory supersedes must be an array')
  for (const id of record['supersedes'] as unknown[]) requireText(id, 'a superseded memory id')
  if (!(MEMORY_STATUSES as readonly unknown[]).includes(record['status'])) {
    throw new TypeError(`dsh-mywork: "${String(record['status'])}" is not a memory status`)
  }
  for (const field of ['retainedAt', 'statusChangedAt', 'reinforcedCount'] as const) {
    if (!isCounter(record[field])) throw new TypeError(`dsh-mywork: a memory record's ${field} must be a non-negative integer`)
  }
  return record as unknown as MemoryRecord
}

/** One object whose own keys are all in `fields`. */
function requireClosed(value: unknown, fields: readonly string[], what: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`dsh-mywork: ${what} must be an object`)
  }
  const extra = Object.keys(value).find(key => !fields.includes(key))
  if (extra !== undefined) throw new TypeError(`dsh-mywork: ${what} carries "${extra}", which its shape does not list`)
  return value as Readonly<Record<string, unknown>>
}

/** One stored scope and its parent chain, closed at every level. */
function requireStoredScope(value: unknown): void {
  const scope = requireClosed(value, MEMORY_SCOPE_REF_FIELDS, 'a memory scope')
  requireScope(scope as unknown as MemoryScopeRef)
  if (scope['parent'] !== undefined) requireStoredScope(scope['parent'])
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
