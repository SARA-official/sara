import {
  composeTrustedStorageAuthority,
  type TrustedStorageAuthority,
} from '../../brokers/storage-policy'
import type {
  BrokerVerifiedSubject,
  StorageExecutionPort,
  StorageScope,
  StorageScopeEligibilityPort,
} from '../../brokers/types'

/**
 * TD-046 S2: the runner's storage authority when Core is across the RPC.
 *
 * The two ports forward to Core's `brokers/storage/{scope,query,transaction}`; Core's minted
 * authority (`apps/core/src/plugins/storage/composition.ts`) does the work and re-derives the scope
 * inside its own transaction, so the scope the runner holds is a handle, never authority. They are
 * minted HERE, inside the runner package, through the one mint (`composeTrustedStorageAuthority`),
 * because the runner's storage policy trusts nothing else -- the STORAGE_AUTHORITY_MINT rule in
 * `scripts/plugin-platform/boundary.mjs` names this file as the second (and only other) caller.
 * What it mints is exactly two forwarding ports; it cannot mint for anyone else.
 */
export interface RpcStorageCalls {
  resolveScope(input: {
    readonly subject: BrokerVerifiedSubject
    readonly signal: AbortSignal
  }): Promise<{ readonly scopeId: string; readonly authorityRevision: string } | null>
  query: StorageExecutionPort['query']
  transaction: StorageExecutionPort['transaction']
}

export const composeRpcStorageAuthority = (calls: RpcStorageCalls): TrustedStorageAuthority => {
  const eligibility: StorageScopeEligibilityPort = {
    resolveEligibleScope: async (input) => {
      const scope = await calls.resolveScope(input)
      if (scope === null) return null
      return Object.freeze({
        scopeId: scope.scopeId,
        authorityRevision: scope.authorityRevision,
      }) as unknown as StorageScope
    },
  }
  const execution: StorageExecutionPort = {
    query: (input) => calls.query(input),
    transaction: (input) => calls.transaction(input),
  }
  return composeTrustedStorageAuthority({ eligibility, execution })
}
