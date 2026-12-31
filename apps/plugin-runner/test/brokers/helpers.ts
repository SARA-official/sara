import type {
  CapabilityMethodV1,
  PermissionSnapshot,
  PluginActorContext,
} from '@sara/plugin-contracts'

import {
  type BrokerAuditEvent,
  type BrokerHandlerResult,
  type BrokerIdempotencyPort,
  type BrokerInvocationContextInput,
  type BrokerPorts,
  type NetworkExecutionRequest,
  type PermissionReauthorizationResult,
  type StorageScope,
} from '../../src/brokers/types'

export const IDS = {
  tenant: '00000000-0000-4000-8000-000000000001',
  installation: '00000000-0000-4000-8000-000000000002',
  plugin: '00000000-0000-4000-8000-000000000003',
  actor: '00000000-0000-4000-8000-000000000004',
  dispatch: '00000000-0000-4000-8000-000000000005',
  attempt: '00000000-0000-4000-8000-000000000006',
  snapshot: '00000000-0000-4000-8000-000000000007',
  event: '00000000-0000-4000-8000-000000000008',
  scope: '00000000-0000-4000-8000-000000000009',
  secondAttempt: '00000000-0000-4000-8000-000000000010',
} as const

export const ALL_PERMISSIONS = [
  'storage.query',
  'storage.transaction',
  'secrets.get',
  'network.fetch',
  'events.emit',
  'core.tasks.read',
  'core.tasks.command',
  'core.notifications.create',
  'core.entities.open_link',
  'core.ai.generate',
] as const

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)

export interface ContextOverrides {
  readonly tenantId?: string
  readonly installationId?: string
  readonly pluginId?: string
  readonly declared?: readonly string[]
  readonly effective?: readonly string[]
  readonly epoch?: number
  readonly actor?: PluginActorContext
  readonly pluginSlug?: string
  readonly dispatchId?: string
  readonly attemptId?: string
  readonly idempotencyKey?: string | null
  readonly deadlineAt?: string
  readonly signal?: AbortSignal
}

export const contextInput = (overrides?: ContextOverrides): BrokerInvocationContextInput => {
  const actor =
    overrides?.actor ?? ({ actor_id: IDS.actor, actor_type: 'user', scopes: [] } as const)
  const permissionSnapshot: PermissionSnapshot = {
    snapshot_id: IDS.snapshot,
    permission_epoch: overrides?.epoch ?? 7,
    declared: overrides?.declared ?? ALL_PERMISSIONS,
    installation_grants_sha256: HASH_A,
    actor_scopes: [],
    platform_limits_sha256: HASH_B,
    effective_capabilities: overrides?.effective ?? ALL_PERMISSIONS,
    snapshot_sha256: HASH_C,
    created_at: '2026-08-14T10:00:00.000Z',
  }
  return {
    tenantId: overrides?.tenantId ?? IDS.tenant,
    installationId: overrides?.installationId ?? IDS.installation,
    pluginId: overrides?.pluginId ?? IDS.plugin,
    pluginSlug: overrides?.pluginSlug ?? 'hello-plugin',
    actor,
    permissionSnapshot,
    dispatchId: overrides?.dispatchId ?? IDS.dispatch,
    attemptId: overrides?.attemptId ?? IDS.attempt,
    idempotencyKey:
      overrides !== undefined && 'idempotencyKey' in overrides
        ? (overrides.idempotencyKey ?? null)
        : 'canonical-invocation-key',
    deadlineAt: overrides?.deadlineAt ?? '2026-08-14T11:00:00.000Z',
    signal: overrides?.signal ?? new AbortController().signal,
  }
}

export interface FakeBrokerState {
  authorizationCalls: number
  storageScopeCalls: number
  storageQueryCalls: number
  storageTransactionCalls: number
  secretCalls: number
  dnsCalls: string[]
  networkCalls: NetworkExecutionRequest[]
  coreCalls: Array<Parameters<BrokerPorts['core']['execute']>[0]>
  auditEvents: BrokerAuditEvent[]
  idempotencyCalls: number
  idempotencyInputs: Array<Parameters<BrokerIdempotencyPort['executeAndCommit']>[0]>
  sensitiveChecks: number
  registeredSensitiveValues: string[]
}

interface AtomicEntry {
  readonly digest: string
  readonly result: BrokerHandlerResult
  readonly terminalAudit: BrokerAuditEvent & { readonly type: 'capability.completed' }
}

const containsSensitiveValue = (value: unknown, secrets: readonly string[]): boolean => {
  if (typeof value === 'string')
    return secrets.some((secret) => secret !== '' && value.includes(secret))
  if (Array.isArray(value)) return value.some((child) => containsSensitiveValue(child, secrets))
  if (typeof value !== 'object' || value === null) return false
  return Object.entries(value).some(
    ([key, child]) =>
      secrets.some((secret) => secret !== '' && key.includes(secret)) ||
      containsSensitiveValue(child, secrets)
  )
}

export const createPorts = (
  context: BrokerInvocationContextInput,
  overrides: Partial<BrokerPorts> = {}
): { readonly ports: BrokerPorts; readonly state: FakeBrokerState } => {
  const state: FakeBrokerState = {
    authorizationCalls: 0,
    storageScopeCalls: 0,
    storageQueryCalls: 0,
    storageTransactionCalls: 0,
    secretCalls: 0,
    dnsCalls: [],
    networkCalls: [],
    coreCalls: [],
    auditEvents: [],
    idempotencyCalls: 0,
    idempotencyInputs: [],
    sensitiveChecks: 0,
    registeredSensitiveValues: [],
  }
  const atomicEntries = new Map<string, AtomicEntry>()
  const authorization = (permission: string): PermissionReauthorizationResult => ({
    decision: 'allow',
    tenantId: context.tenantId,
    installationId: context.installationId,
    pluginId: context.pluginId,
    actor: context.actor,
    permissionEpoch: context.permissionSnapshot.permission_epoch,
    permission,
    declared: true,
    granted: true,
    revoked: false,
  })
  const defaults: BrokerPorts = {
    permissions: {
      reauthorize: async ({ permission }) => {
        state.authorizationCalls += 1
        return authorization(permission)
      },
    },
    storageScopes: {
      resolveEligibleScope: async () => {
        state.storageScopeCalls += 1
        return {
          scopeId: IDS.scope,
          authorityRevision: 'structural-test-scope',
        } as StorageScope
      },
    },
    storage: {
      query: async () => {
        state.storageQueryCalls += 1
        return { rows: [{ value: 1 }], row_count: 1, truncated: false }
      },
      transaction: async ({ transaction }) => {
        state.storageTransactionCalls += 1
        return {
          statements: transaction.statements.map(() => ({
            rows: [],
            row_count: 0,
            truncated: false,
          })),
        }
      },
    },
    secrets: {
      get: async () => {
        state.secretCalls += 1
        return { value: 'exact-secret-value' }
      },
    },
    dns: {
      resolve: async ({ hostname }) => {
        state.dnsCalls.push(hostname)
        return ['93.184.216.34']
      },
    },
    network: {
      execute: async (networkRequest) => {
        state.networkCalls.push(networkRequest)
        return {
          kind: 'response',
          connectedAddress: networkRequest.address,
          status: 200,
          headers: { 'content-type': ['application/json'] },
          body: Buffer.from('{}'),
          truncated: false,
        }
      },
    },
    core: {
      execute: async (input) => {
        state.coreCalls.push(input)
        if (input.method === 'runtime.log.v1') return null
        if (input.method === 'events.emit.v1') {
          return { event_id: IDS.event, accepted: true, accepted_at: '2026-08-14T10:00:00.000Z' }
        }
        return { ok: true }
      },
    },
    audit: {
      record: async (event) => {
        state.auditEvents.push(event)
      },
    },
    idempotency: {
      executeAndCommit: async (input) => {
        state.idempotencyCalls += 1
        state.idempotencyInputs.push(input)
        const existing = atomicEntries.get(input.key)
        if (existing !== undefined) {
          if (existing.digest !== input.recordSha256) throw new Error('idempotency conflict')
          return {
            status: 'replayed',
            recordSha256: existing.digest,
            result: existing.result,
            terminalAudit: existing.terminalAudit,
          }
        }
        const result = await input.operation()
        const entry = {
          digest: input.recordSha256,
          result,
          terminalAudit: input.requiredTerminalAudit,
        }
        atomicEntries.set(input.key, entry)
        return {
          status: 'committed',
          recordSha256: input.recordSha256,
          result,
          terminalAudit: input.requiredTerminalAudit,
        }
      },
    },
    clock: { now: () => new Date('2026-08-14T10:00:00.000Z') },
    sensitiveValues: {
      assertRequestSafe: async (capabilityRequest) => {
        state.sensitiveChecks += 1
        return !containsSensitiveValue(capabilityRequest, state.registeredSensitiveValues)
      },
      register: async (values) => {
        state.registeredSensitiveValues.push(...values)
      },
    },
  }
  return { ports: { ...defaults, ...overrides }, state }
}

export const request = <M extends CapabilityMethodV1, P>(method: M, params: P, id?: string) => ({
  v: 1 as const,
  id: id ?? `rpc_${method.replace(/\./g, '_')}`,
  method,
  params,
})
