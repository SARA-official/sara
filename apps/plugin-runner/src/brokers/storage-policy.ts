import type { JsonValue } from '@sara/plugin-contracts'

import type {
  BrokerInvocationContext,
  BrokerRequestFor,
  BrokerVerifiedSubject,
  StorageExecutionPort,
  StorageScope,
  StorageScopeEligibilityPort,
} from './types'
import { brokerVerifiedSubject, canonicalInvocationIdempotencyKey } from './types'

export class BrokerStoragePolicyError extends Error {
  readonly name = 'BrokerStoragePolicyError'
}

/**
 * PLAT-104 owns the concrete storage authority. A port gains runtime nominal provenance only by
 * passing through `composeTrustedStorageAuthority`; every structurally injected eligibility or
 * execution port is rejected. Both sets are module-private, so no caller can add to them directly.
 */
const trustedStorageEligibilityPorts = new WeakSet<object>()
const trustedStorageExecutionPorts = new WeakSet<object>()
const verifiedResolvedStorageScopes = new WeakSet<object>()

export interface TrustedStorageAuthority {
  readonly storageScopes: StorageScopeEligibilityPort
  readonly storage: StorageExecutionPort
}

const assertPortObject = (value: unknown, methods: readonly string[], label: string): void => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BrokerStoragePolicyError(`${label} must be an object.`)
  }
  for (const method of methods) {
    if (typeof (value as Record<string, unknown>)[method] !== 'function') {
      throw new BrokerStoragePolicyError(`${label} must implement ${method}.`)
    }
  }
}

/**
 * The single mint of storage authority (PLAT-104 S4). It registers one eligibility port and one
 * execution port as trusted and freezes both, so a method cannot be swapped after the mint.
 *
 * Who may call it is not decided here but by the reviewed-import rule in
 * `scripts/plugin-platform/boundary.mjs` (`STORAGE_AUTHORITY_MINT`): outside this package only
 * `apps/core/src/plugins/storage/composition.ts` may name it. A caller that could name it could
 * mint any authority, so the rule is the actual guard; the runtime checks below only keep a
 * malformed port from being trusted.
 */
export const composeTrustedStorageAuthority = (input: {
  readonly eligibility: StorageScopeEligibilityPort
  readonly execution: StorageExecutionPort
}): TrustedStorageAuthority => {
  assertPortObject(input?.eligibility, ['resolveEligibleScope'], 'Storage eligibility port')
  assertPortObject(input?.execution, ['query', 'transaction'], 'Storage execution port')
  if ((input.eligibility as object) === (input.execution as object)) {
    throw new BrokerStoragePolicyError('Storage eligibility and execution must be distinct ports.')
  }
  const eligibility = Object.freeze(input.eligibility)
  const execution = Object.freeze(input.execution)
  trustedStorageEligibilityPorts.add(eligibility)
  trustedStorageExecutionPorts.add(execution)
  return Object.freeze({ storageScopes: eligibility, storage: execution })
}

const assertTrustedExecution = (port: StorageExecutionPort): void => {
  if (!trustedStorageExecutionPorts.has(port)) {
    throw new BrokerStoragePolicyError('Trusted storage authority is not composed.')
  }
}

export interface ResolvedStorageScope {
  readonly scope: StorageScope
  readonly subject: BrokerVerifiedSubject
  readonly policyAuthority: JsonValue
}

export const resolveTrustedStorageScope = async (
  context: BrokerInvocationContext,
  port: StorageScopeEligibilityPort
): Promise<ResolvedStorageScope> => {
  if (!trustedStorageEligibilityPorts.has(port)) {
    throw new BrokerStoragePolicyError('Trusted storage authority is not composed.')
  }
  const subject = brokerVerifiedSubject(context)
  const scope = await port.resolveEligibleScope({ subject, signal: context.signal })
  if (typeof scope !== 'object' || scope === null) {
    throw new BrokerStoragePolicyError('Storage scope was not server-bound to this invocation.')
  }
  if (
    typeof scope.scopeId !== 'string' ||
    typeof scope.authorityRevision !== 'string' ||
    scope.authorityRevision.length < 1
  ) {
    throw new BrokerStoragePolicyError('Storage scope was not server-bound to this invocation.')
  }
  const resolved = Object.freeze({
    scope,
    subject,
    policyAuthority: {
      kind: 'storage_scope',
      scope_id: scope.scopeId,
      authority_revision: scope.authorityRevision,
    },
  })
  verifiedResolvedStorageScopes.add(resolved)
  return resolved
}

const assertVerifiedResolution = (resolved: ResolvedStorageScope): void => {
  if (!verifiedResolvedStorageScopes.has(resolved)) {
    throw new BrokerStoragePolicyError('Storage resolution authority is invalid.')
  }
}

export const executeStorageQuery = async (
  request: BrokerRequestFor<'storage.query.v1'>,
  context: BrokerInvocationContext,
  ports: {
    readonly execution: StorageExecutionPort
  },
  assertFinalAuthorization: () => Promise<void>,
  resolved: ResolvedStorageScope
): Promise<unknown> => {
  assertVerifiedResolution(resolved)
  assertTrustedExecution(ports.execution)
  await assertFinalAuthorization()
  return ports.execution.query({
    subject: resolved.subject,
    scope: resolved.scope,
    statement: request.params,
    idempotencyKey: canonicalInvocationIdempotencyKey(context),
    ...(request.operation_sequence === undefined
      ? {}
      : { operationSequence: request.operation_sequence }),
    signal: context.signal,
  })
}

export const executeStorageTransaction = async (
  request: BrokerRequestFor<'storage.transaction.v1'>,
  context: BrokerInvocationContext,
  ports: {
    readonly execution: StorageExecutionPort
  },
  assertFinalAuthorization: () => Promise<void>,
  resolved: ResolvedStorageScope
): Promise<unknown> => {
  assertVerifiedResolution(resolved)
  assertTrustedExecution(ports.execution)
  await assertFinalAuthorization()
  return ports.execution.transaction({
    subject: resolved.subject,
    scope: resolved.scope,
    transaction: request.params,
    idempotencyKey: canonicalInvocationIdempotencyKey(context),
    ...(request.operation_sequence === undefined
      ? {}
      : { operationSequence: request.operation_sequence }),
    signal: context.signal,
  })
}
