import type { Kysely } from 'kysely'

import type { Database } from '../config/database'
import { getDatabase } from '../config/database-runtime'
import { getPlatformAdminDatabase } from '../config/platform-admin-pool'

/** Repository connection boundary. The tenant comes from verified server context. */
export function resolveTenantConnection(tenantId: string): Kysely<Database> {
  if (!tenantId || tenantId !== tenantId.trim()) {
    throw new Error('A non-empty, normalized tenant ID is required')
  }
  // One database today; tenant-to-cell routing belongs at this boundary later.
  return getDatabase()
}

/** Platform tables use the existing, separately governed platform-admin pool. */
export function resolvePlatformConnection(): Kysely<Database> {
  return getPlatformAdminDatabase().db
}
