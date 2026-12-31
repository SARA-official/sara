import type { BrokerPorts, TrustedStorageAuthority } from '@sara/plugin-runner'

import type {
  BrokerAuditEvent,
  BrokerIdempotencyInput,
  BrokerIdempotencyOutcome,
  CoreExecutionInput,
  PermissionReauthorizationInput,
} from './runner-ports'
import { announceStandIn } from './stub-announcement'

/** Not composed. Any capability that needs one fails closed with this. */
class UncomposedCapabilityAuthorityError extends Error {
  readonly name = 'UncomposedCapabilityAuthorityError'

  constructor(capability: string) {
    super(`No ${capability} authority is composed in this host.`)
  }
}

interface CommittedIdempotencyRecord {
  readonly recordSha256: string
  readonly outcome: BrokerIdempotencyOutcome
}

/**
 * Tracks the secret plaintexts a broker issued during this process so a later request carrying one
 * back is refused. This host issues none — `secrets.get.v1` has no authority composed — so the set
 * stays empty and the scan is a formality. It is written as real logic rather than `return true`
 * because a containment port that always says "safe" is the one stand-in that would be actively
 * dangerous the moment a secret adapter is composed above it.
 */
class ProcessSensitiveValueTracker {
  private readonly values = new Set<string>()

  async assertRequestSafe(request: unknown): Promise<boolean> {
    if (this.values.size === 0) return true
    const serialized = JSON.stringify(request)
    for (const value of this.values) {
      if (value.length > 0 && serialized.includes(value)) return false
    }
    return true
  }

  async register(values: readonly string[]): Promise<void> {
    for (const value of values) this.values.add(value)
  }
}

/**
 * The capability side of the host.
 *
 * Exactly one capability is served: `runtime.log.v1`, the only method that requires no permission.
 * Everything else — secrets, network and DNS (unless `options.secrets` / `options.network` carry an
 * installation's ports), events, the Core read/command surfaces, and storage unless
 * `options.storage` carries the PLAT-104 authority — has no authority composed and fails closed. That is deliberate: `brokers/storage-policy.ts` refuses any
 * storage authority that lacks runtime nominal provenance, and the correct response to that guard
 * is to compose nothing and use nothing, not to manufacture provenance for a stand-in.
 *
 * Permission reauthorization denies unconditionally unless `options.permissions` carries the
 * PLAT-106 store-backed port (`permissions/reauthorization.ts`, S5): without it there is no
 * authority in this host that could truthfully re-check a grant against current installation state.
 * The development probe route composes neither, so it keeps the announced deny.
 */
export interface DevelopmentBrokerPortOptions {
  /**
   * PLAT-104 S4: storage authority minted by `plugins/storage/composition.ts`. When present it
   * replaces the refusing stand-ins for `storageScopes` and `storage`; it is used exactly as
   * minted, never wrapped (a wrapper would not be in the runner's trusted set and would be
   * refused). Every storage call still passes the permission reauthorization below first.
   */
  readonly storage?: TrustedStorageAuthority
  /**
   * PLAT-104 S5: the store-backed permission reauthorization port
   * (`createPermissionReauthorizationPort`), composed only for a run against a real installation
   * row. Absent, every permission-bearing capability is denied as before.
   */
  readonly permissions?: BrokerPorts['permissions']
  /**
   * PLG-L02: the installation's secret port (`PluginConfigurationService.secretPortFor`), composed
   * only for a run against a real installation row and bound to that run's handler. Absent, every
   * secret stays refused. Plaintext it returns goes to the broker only: the child receives an opaque
   * reference, and the broker registers the value with the tracker below.
   */
  readonly secrets?: BrokerPorts['secrets']
  /**
   * PLG-L04: DNS and pinned-HTTPS egress (`network-ports.ts`), composed only for a run against a
   * real installation row and always behind that installation's `sites` allowlist. Absent, both
   * stay refused. The runner's network policy still runs in front of them on every hop.
   */
  readonly network?: Pick<BrokerPorts, 'dns' | 'network'>
}

export const createDevelopmentBrokerPorts = (
  clock: { now(): Date },
  options: DevelopmentBrokerPortOptions = {}
): BrokerPorts => {
  const committed = new Map<string, CommittedIdempotencyRecord>()
  const sensitiveValues = new ProcessSensitiveValueTracker()

  return {
    permissions: options.permissions ?? {
      reauthorize: async (input: PermissionReauthorizationInput) => {
        announceStandIn(
          'Permission reauthorization denied because no authority is composed',
          'live re-check of installation grants, actor scopes and revocation',
          { permission: input.permission, installation_id: input.subject.installationId }
        )
        return {
          decision: 'deny' as const,
          tenantId: input.subject.tenantId,
          installationId: input.subject.installationId,
          pluginId: input.subject.pluginId,
          actor: input.subject.actor,
          permissionEpoch: input.subject.permissionEpoch,
          permission: input.permission,
          declared: false,
          granted: false,
          revoked: false,
        }
      },
    },
    storageScopes: options.storage?.storageScopes ?? {
      resolveEligibleScope: async () => {
        announceStandIn(
          'Storage scope resolution refused',
          'PLAT-104 storage authority (never composed here, so the runner guard stays untouched)',
          {}
        )
        return null
      },
    },
    storage: options.storage?.storage ?? {
      query: async () => {
        throw new UncomposedCapabilityAuthorityError('storage')
      },
      transaction: async () => {
        throw new UncomposedCapabilityAuthorityError('storage')
      },
    },
    secrets: options.secrets ?? {
      get: async () => {
        announceStandIn('Secret access refused', 'the tenant secret store', {})
        return null
      },
    },
    dns: options.network?.dns ?? {
      resolve: async () => {
        throw new UncomposedCapabilityAuthorityError('DNS resolution')
      },
    },
    network: options.network?.network ?? {
      execute: async () => {
        throw new UncomposedCapabilityAuthorityError('egress network')
      },
    },
    core: {
      execute: async (input: CoreExecutionInput) => {
        if (input.method !== 'runtime.log.v1') {
          throw new UncomposedCapabilityAuthorityError(`Core capability ${input.method}`)
        }
        announceStandIn(
          'Plugin log line written to the Core process log instead of an attempt log record',
          'durable per-attempt log storage and retention',
          {
            dispatch_id: input.subject.dispatchId,
            attempt_id: input.subject.attemptId,
            plugin_slug: input.subject.pluginSlug,
            payload: input.input,
          }
        )
        return null
      },
    },
    audit: {
      record: async (event: BrokerAuditEvent) => {
        announceStandIn(
          'Capability audit event written to the process log instead of the audit store',
          'durable, queryable capability audit',
          {
            type: event.type,
            method: event.method,
            request_id: event.requestId,
            attempt_id: event.attemptId,
            code: event.code ?? null,
          }
        )
      },
    },
    idempotency: {
      executeAndCommit: async (
        input: BrokerIdempotencyInput
      ): Promise<BrokerIdempotencyOutcome> => {
        const existing = committed.get(input.key)
        if (existing !== undefined) {
          if (existing.recordSha256 !== input.recordSha256) {
            // The contract wants `BrokerIdempotencyConflictError` here, which the reviewed package
            // seam does not export; this host never re-presents a key (each invocation mints a
            // fresh one), so the case surfaces as an ordinary broker failure rather than silently
            // committing a second, different operation under the same key.
            throw new Error('Idempotency key was reused for a different operation.')
          }
          announceStandIn(
            'Capability idempotency replayed from a process-memory map',
            'durable idempotency records (a restart replays nothing and re-executes everything)',
            { key: input.key, method: input.requiredTerminalAudit.method }
          )
          return { ...existing.outcome, status: 'replayed' as const }
        }
        const result = await input.operation()
        const outcome: BrokerIdempotencyOutcome = {
          status: 'committed' as const,
          recordSha256: input.recordSha256,
          result,
          terminalAudit: input.requiredTerminalAudit,
        }
        committed.set(input.key, { recordSha256: input.recordSha256, outcome })
        announceStandIn(
          'Capability result committed to a process-memory map',
          'durable idempotency records and their atomic commit with the terminal audit event',
          { key: input.key, method: input.requiredTerminalAudit.method }
        )
        return outcome
      },
    },
    clock: { now: () => clock.now() },
    sensitiveValues: {
      assertRequestSafe: (request) => sensitiveValues.assertRequestSafe(request),
      register: (values) => sensitiveValues.register(values),
    },
  }
}
