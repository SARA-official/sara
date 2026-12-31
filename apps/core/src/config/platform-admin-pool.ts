import type { Kysely } from 'kysely'

import type { Database } from './database'
import { getPlatformAdminRoleDatabase, closePlatformAdminRoleDatabase } from './database-runtime'

export { PLATFORM_ADMIN_POOL_MAX_CONNECTIONS, PlatformAdminPoolUnavailableError } from './database-runtime'

export interface PlatformAdminDatabase {
  db: Kysely<Database>
  /** Connected as sara_platform_admin; no session-setting fallback. */
  // Keep the old type until the S3 importer cleanup; this wrapper only returns role.
  mode: 'role' | 'legacy-app-pool'
}

/** Explicit admin callers share the same lazy pool as context-routed application queries. */
export function getPlatformAdminDatabase(env: NodeJS.ProcessEnv = process.env): PlatformAdminDatabase {
  return { db: getPlatformAdminRoleDatabase(env), mode: 'role' }
}

export const getPlatformAdminDatabaseStrict = getPlatformAdminDatabase
export const closePlatformAdminDatabase = closePlatformAdminRoleDatabase
