import {
  composeTrustedStorageAuthority,
  type StorageScopeEligibilityPort,
  type TrustedStorageAuthority,
} from '@sara/plugin-runner'

import {
  createStorageExecutor,
  type StorageExecutor,
  type StorageExecutorOptions,
} from './executor'
import { withStorageSession, type PluginStoragePool } from './pool'
import {
  StorageAuthorityDeniedError,
  resolveStorageAuthority,
  toStorageScope,
} from './scope-resolver'

/**
 * PLAT-104 S4: the one place storage authority is minted.
 *
 * `composeTrustedStorageAuthority` is the runner's mint: the ports it returns are the only ones
 * `brokers/storage-policy.ts` accepts. The STORAGE_AUTHORITY_MINT rule in
 * `scripts/plugin-platform/boundary.mjs` lets this file -- and no other file outside the runner --
 * name it, so every trusted storage port in the process is built here, from the scope resolver and
 * executor of this directory and nothing else.
 *
 * In-process composition, like the PLAT-106 permission store: the runner host
 * (`runner-host/index.ts`) receives the composed authority as an option and hands it to
 * `createDevelopmentBrokerPorts`. The pool is the broker's own (`pool.ts`), never Core's
 * tenant-context pool.
 *
 * Eligibility denials resolve to `null` (the runner refuses the call as a policy failure); every
 * other error propagates and fails the call closed.
 */
export interface PluginStorageBrokerOptions extends Omit<StorageExecutorOptions, 'storage'> {
  readonly storage: PluginStoragePool
  readonly resolutionTimeoutMs?: number
}

export interface PluginStorageBroker {
  readonly authority: TrustedStorageAuthority
  readonly executor: StorageExecutor
}

export const composePluginStorageBroker = (
  options: PluginStorageBrokerOptions
): PluginStorageBroker => {
  const { storage, resolutionTimeoutMs = 10_000, ...executorOptions } = options
  const executor = createStorageExecutor({ storage, ...executorOptions })

  const eligibility: StorageScopeEligibilityPort = {
    resolveEligibleScope: async ({ subject, signal }) => {
      try {
        return await withStorageSession(
          storage,
          {
            tenantId: subject.tenantId,
            readOnly: true,
            statementTimeoutMs: resolutionTimeoutMs,
            lockTimeoutMs: Math.min(resolutionTimeoutMs, 5_000),
            idleInTransactionTimeoutMs: resolutionTimeoutMs * 2,
            deadlineMs: resolutionTimeoutMs * 2,
            signal,
          },
          async (session) =>
            toStorageScope(await resolveStorageAuthority(session, subject, 'any-storage')),
          executorOptions.onContamination
        )
      } catch (error) {
        if (error instanceof StorageAuthorityDeniedError) return null
        throw error
      }
    },
  }

  const authority = composeTrustedStorageAuthority({
    eligibility,
    execution: {
      query: (input) => executor.query(input),
      transaction: (input) => executor.transaction(input),
    },
  })
  return Object.freeze({ authority, executor })
}
