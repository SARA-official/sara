import type { Kysely } from 'kysely'

import { getDatabase } from '../config/database'
import { loadEnv } from '../config/env-loader'
import { encryptionService } from '../services/EncryptionService'

import { PluginConfigurationService } from './installation/configuration'
import { composeInstallationRunnerAuthority } from './runner-host/installation-authority'
import { InstallationInvocationService } from './runner-host/installation-invocation'
import { createPluginStoragePool } from './storage/pool'

/**
 * The default plugin service compositions on Core's sara_app pool.
 *
 * They live here, not in `routes/plugins-admin.ts`, so a service (the PLG-L04 email hook, imported
 * by `ExternalSyncService` and therefore bundled into the worker) composes an invocation service
 * without pulling the admin route module into its import graph. The routes re-export them.
 */
export function createDefaultConfigurationService(): PluginConfigurationService {
  return new PluginConfigurationService({
    db: getDatabase() as unknown as Kysely<any>,
    cipher: encryptionService,
  })
}

/**
 * D2: the invocation service on Core's sara_app pool, with its own plugin storage broker pool for
 * the store-backed runner authority (composed on first use, never at import).
 */
export function createDefaultInvocationService(
  env: NodeJS.ProcessEnv = process.env
): InstallationInvocationService {
  const root = env.SARA_PLUGIN_BUNDLE_STORE_DIR?.trim()
  let authority: ReturnType<typeof composeInstallationRunnerAuthority> | null = null
  return new InstallationInvocationService({
    db: getDatabase() as unknown as Kysely<any>,
    bundleStoreRoot: root ? root : null,
    runnerAuthority: () =>
      (authority ??= composeInstallationRunnerAuthority({
        storage: createPluginStoragePool({ connectionString: loadEnv().DATABASE_URL, max: 2 }),
      })),
    configuration: createDefaultConfigurationService(),
  })
}
