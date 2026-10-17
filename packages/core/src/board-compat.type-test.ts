/** Package-root compatibility for consumers of the legacy placement result. */
import type { PlacementChange } from './index.ts'

export const legacyFromZone: PlacementChange['fromZone'] = 'ready'
export const absentLegacyFromZone: PlacementChange['fromZone'] = undefined
