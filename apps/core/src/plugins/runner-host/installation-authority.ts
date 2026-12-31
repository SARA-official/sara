import type { TrustedStorageAuthority } from '@sara/plugin-runner'

import type { PermissionStoreQueryable } from '../permissions/effective-grants'
import {
  createPermissionReauthorizationPort,
  type PermissionReauthorizationDecision,
  type PermissionReauthorizationPort,
  type TenantScopedReader,
} from '../permissions/reauthorization'
import { composePluginStorageBroker } from '../storage/composition'
import { withStorageSession, type PluginStoragePool } from '../storage/pool'

/**
 * PLAT-104 S5: everything a run against a REAL installation row needs from the database, composed
 * from one broker pool (`storage/pool.ts`, `sara_app`, no tenant until a session sets one):
 *
 *   - `storage`: the minted storage authority (`storage/composition.ts`, the only mint);
 *   - `permissionReauthorization`: the PLAT-106 store-backed port the runner asks before every
 *     permission-bearing capability use (deny wins, epoch equality) -- replacing the development
 *     host's always-deny stand-in for this run only;
 *   - `permissionStoreFor(tenant)`: the claim's read of the installation's effective grants.
 *
 * Every read runs in its own read-only transaction with a transaction-local tenant context, so a
 * row of another tenant is absent under RLS and `readEffectiveGrants` re-verifies the context.
 *
 * Composed by the D2 invocation route (`routes/plugins-admin.ts`, `installation-invocation.ts`)
 * for an installation it has just resolved under tenant RLS. The development probe route keeps its
 * logged stand-ins and its fake identifiers (no installation row exists for those). The store
 * answers "no grants" for an installation that does not exist.
 */
export interface InstallationRunnerAuthority {
  readonly storage: TrustedStorageAuthority
  readonly permissionReauthorization: PermissionReauthorizationPort
  permissionStoreFor(tenantId: string): PermissionStoreQueryable
}

export interface InstallationRunnerAuthorityOptions {
  readonly storage: PluginStoragePool
  readonly readTimeoutMs?: number
  readonly onContamination?: (error: Error) => void
  readonly onReauthorization?: (decision: PermissionReauthorizationDecision) => void
}

export const composeInstallationRunnerAuthority = (
  options: InstallationRunnerAuthorityOptions
): InstallationRunnerAuthority => {
  const { storage, readTimeoutMs = 10_000, onContamination, onReauthorization } = options
  const readSession = (tenantId: string, signal?: AbortSignal) => ({
    tenantId,
    readOnly: true,
    statementTimeoutMs: readTimeoutMs,
    lockTimeoutMs: Math.min(readTimeoutMs, 5_000),
    idleInTransactionTimeoutMs: readTimeoutMs * 2,
    deadlineMs: readTimeoutMs * 2,
    ...(signal === undefined ? {} : { signal }),
  })
  const withTenant: TenantScopedReader = (tenantId, signal, body) =>
    withStorageSession(storage, readSession(tenantId, signal), body, onContamination)
  const broker = composePluginStorageBroker({
    storage,
    ...(onContamination === undefined ? {} : { onContamination }),
  })
  return Object.freeze({
    storage: broker.authority,
    permissionReauthorization: createPermissionReauthorizationPort({
      withTenant,
      ...(onReauthorization === undefined ? {} : { onDecision: onReauthorization }),
    }),
    // One transaction per statement: `readEffectiveGrants` checks the tenant context and reads
    // scopes and epoch from ONE row of ONE statement, so it needs no wider transaction.
    permissionStoreFor: (tenantId: string): PermissionStoreQueryable => ({
      query: (text, values) =>
        withStorageSession(
          storage,
          readSession(tenantId),
          (session) => session.query(text, values),
          onContamination
        ),
    }),
  })
}
