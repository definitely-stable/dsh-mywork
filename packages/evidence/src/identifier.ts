import { createHash } from 'node:crypto'

import { EvidenceError } from './errors.ts'
import { EVIDENCE_ID_SHAPE, MAX_ID_LENGTH } from './metadata.ts'

/**
 * Preserve existing usable keys; fold longer compositions using their full value
 * so distinct facts remain distinct. References to domain identities are not keys
 * and must not be folded.
 */
export function evidenceIdentifier(composed: string): string {
  if (composed.length <= MAX_ID_LENGTH && EVIDENCE_ID_SHAPE.test(composed)) return composed
  const replaced = [...composed.slice(0, 12)]
    .map(character => (/[A-Za-z0-9._:-]/.test(character) ? character : '-'))
    .join('')
  const head = replaced === '' || !/^[A-Za-z0-9]/.test(replaced) ? 'evidence' : replaced
  const digest = createHash('sha256').update(composed).digest('hex').slice(0, 32)
  const folded = `${head}-${digest}`
  if (folded.length > MAX_ID_LENGTH || !EVIDENCE_ID_SHAPE.test(folded)) {
    throw new EvidenceError('invalid-input', 'dsh-mywork: composed evidence key cannot be folded', {
      details: { composed: composed.length, folded: folded.length },
    })
  }
  return folded
}
