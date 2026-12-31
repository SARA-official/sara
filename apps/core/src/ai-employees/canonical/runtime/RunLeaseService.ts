import { randomUUID } from 'node:crypto'
import type { Kysely, Transaction } from 'kysely'
import type { TenantScope } from '../../../db/base'
import { renewAgentRunLease, recognizeCompletedRunLeaseReply, claimExpiredAgentRunLease, releaseAgentRunLease } from '../../../db/repositories/agentSession'

import type { Database } from '../../../config/database'
import { assertAgentRuntimeDurabilityAvailable } from './schemaReadiness'

export interface RunLeaseFence {
  owner: string
  generation: number
}

export interface RunLease extends RunLeaseFence {
  runId: string
  expiresAt: Date
}

export class RunLeaseLostError extends Error {
  readonly code = 'RUN_LEASE_LOST'
  readonly retryable = false

  constructor(runId: string) {
    super(`Run lease is no longer authoritative for ${runId}.`)
    this.name = 'RunLeaseLostError'
  }
}

/**
 * Readiness inputs for the durability fence.
 *
 * Injectable for the same reason `resolveAgentRuntimeSchemaReadiness` already takes `envSource` and
 * `inspect`: the lease statements below are unreachable in production, and a suite that pins their
 * SQL shape needs to reach them. This is one fence with injectable inputs, not a second code path —
 * production passes nothing and therefore always reads the real environment.
 */
export type RunLeaseDurabilityInputs = Pick<
  Parameters<typeof assertAgentRuntimeDurabilityAvailable>[0],
  'envSource' | 'inspect'
>

export class RunLeaseService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly leaseMs = 60_000,
    private readonly durability: RunLeaseDurabilityInputs = {}
  ) {}

  /**
   * Fail closed before using the Schema V1 lease columns on `agent_session_run`.
   *
   * The three `lease_*` columns are part of the applied Schema V1 surface. Durable lease operations
   * still require the activation flag and the complete runtime-schema census to pass; this is the
   * path-local fence rather than the former gate at `canonicalAgentLoopStrategy.execute`, which
   * blocked every AI-employee turn. `newLease` remains deliberately unfenced: it allocates an
   * in-memory identity and writes nothing.
   */
  private async assertDurabilityAvailable(path: string): Promise<void> {
    await assertAgentRuntimeDurabilityAvailable({ db: this.db, path, ...this.durability })
  }

  private assertTenantId(tenantId: string): void {
    if (!tenantId || tenantId !== tenantId.trim()) throw new Error('A normalized tenant ID is required for run leases')
  }

  private withTenantScope<T>(tenantId: string, fn: (scope: TenantScope) => Promise<T>): Promise<T> {
    if (this.db.isTransaction) return fn({ tenantId, trx: this.db as Transaction<Database> })
    return this.db.transaction().execute(trx => fn({ tenantId, trx }))
  }

  newLease(runId: string, now = new Date()): RunLease {
    return {
      runId,
      owner: randomUUID(),
      generation: 1,
      expiresAt: new Date(now.getTime() + this.leaseMs),
    }
  }

  async renew(lease: RunLease, now = new Date(), tenantId: string): Promise<RunLease> {
    this.assertTenantId(tenantId)
    await this.assertDurabilityAvailable('RunLeaseService.renew')
    const expiresAt = new Date(now.getTime() + this.leaseMs)
    const row = await this.withTenantScope(tenantId, scope => renewAgentRunLease(scope, lease, now, expiresAt))
    if (!row) {
      // A timer already in flight can observe the atomic Chat reply commit before the loop
      // stops it. That is successful completion, not a lost lease. Never renew a finished run:
      // only recognize the exact unexpired owner with its persisted, attributed final reply.
      const completedReply = await this.withTenantScope(tenantId, scope => recognizeCompletedRunLeaseReply(scope, lease, now))
      if (!completedReply?.lease_expires_at) throw new RunLeaseLostError(lease.runId)
      return { ...lease, expiresAt: completedReply.lease_expires_at }
    }
    return { ...lease, expiresAt }
  }

  async claimExpired(runId: string, now = new Date(), tenantId: string): Promise<RunLease | null> {
    this.assertTenantId(tenantId)
    await this.assertDurabilityAvailable('RunLeaseService.claimExpired')
    const owner = randomUUID()
    const expiresAt = new Date(now.getTime() + this.leaseMs)
    const row = await this.withTenantScope(tenantId, scope => claimExpiredAgentRunLease(scope, runId, owner, now, expiresAt))
    return row
      ? { runId: row.id, owner, generation: Number(row.lease_generation), expiresAt }
      : null
  }

  async release(lease: RunLeaseFence & { runId: string }, now = new Date(), tenantId: string): Promise<void> {
    this.assertTenantId(tenantId)
    await this.assertDurabilityAvailable('RunLeaseService.release')
    const row = await this.withTenantScope(tenantId, scope => releaseAgentRunLease(scope, lease, now))
    if (!row) throw new RunLeaseLostError(lease.runId)
  }
}
