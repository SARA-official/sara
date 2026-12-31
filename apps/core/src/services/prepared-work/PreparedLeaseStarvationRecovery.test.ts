import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'
import {
  LEASE_STARVATION_RECOVERY_JOB_IDS, LEASE_STARVATION_RECOVERY_TENANT_ID,
  proveLeaseStarvationAttempts, type LeaseStarvationQueueJob,
  type LeaseStarvationRecoveryCandidate, type LeaseStarvationRecoveryQueue,
} from './PreparedLeaseStarvationRecovery'

const runtime = vi.hoisted(() => ({ runtimeEnvironment: 'demo', processName: 'sara-core-worker-demo' }))
vi.mock('../../config/runtimeEnvironment', () => ({
  getCapturedRootManagedRuntimeIdentity: () => runtime,
}))
const tenantId = LEASE_STARVATION_RECOVERY_TENANT_ID
const id = LEASE_STARVATION_RECOVERY_JOB_IDS[0]!
const now = new Date('2026-10-23T07:00:00Z')
const context = { tenantId, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true }
function candidate(patch: Partial<LeaseStarvationRecoveryCandidate> = {}) {
  return { id, tenant_id: tenantId, lane: 'prepared.embedding', job_version: 'prepared.atomic-representation.v1',
    source_hash: 'source-hash', attempt: 2, max_attempts: 2, lease_generation: '2',
    error_json: { code: 'PREPARED_PIPELINE_EXECUTION_FAILED', message: 'PREPARED_LEASE_LOST' },
    status: 'permanent_error', requirement_id: null, metrics_json: { atomic_unit_generation: 'current-generation' },
    updated_at: new Date('2026-10-23T06:00:00Z'), ...patch }
}
function queueJob(generation: number, patch: Partial<LeaseStarvationQueueJob> = {}): LeaseStarvationQueueJob {
  return { data: { tenant_id: tenantId, prepared_job_id: id, prepared_lane: 'prepared.embedding',
    prepared_work_lease_generation: generation, lease_until: new Date(3000).toISOString(),
    prepared_work_envelope: { id, tenantId, jobVersion: 'prepared.atomic-representation.v1', sourceHash: 'source-hash' } },
    processedOn: 2000, finishedOn: 5000, failedReason: 'PREPARED_LEASE_LOST',
    getState: async () => 'failed', ...patch }
}
function queue(patches: Record<number, Partial<LeaseStarvationQueueJob> | undefined> = {}): LeaseStarvationRecoveryQueue {
  return { getJob: vi.fn(async (key: string) => {
    const generation = Number(key.split('-lease-')[1])
    return Object.prototype.hasOwnProperty.call(patches, generation) && patches[generation] === undefined
      ? undefined : queueJob(generation, patches[generation])
  }) }
}

beforeEach(() => {
  runtime.runtimeEnvironment = 'demo'
  runtime.processName = 'sara-core-worker-demo'
})

describe('fixed-cohort lease starvation proof', () => {
  it('checks every failed attempt and normalizes only a proved expired start', async () => {
    const q = queue({ 1: { failedReason: 'no result', processedOn: 4000 } })
    const result = await proveLeaseStarvationAttempts(candidate(), q)
    expect(result.denied).toBeUndefined()
    expect(result.proofs.map((proof) => proof.reason)).toEqual(['PREPARED_WORK_LEASE_EXPIRED', 'PREPARED_LEASE_LOST'])
    expect(result.proofs[0]!.normalizedFromExpiredStart).toBe(true)
    expect(q.getJob).toHaveBeenCalledTimes(2)
  })

  it('refuses missing, unfinished and conflicting attempt history', async () => {
    for (const patch of [undefined, { getState: async () => 'active' },
      { data: { ...queueJob(1).data, tenant_id: 'another-tenant' } }]) {
      expect((await proveLeaseStarvationAttempts(candidate(), queue({ 1: patch }))).denied).toBeDefined()
    }
    expect((await proveLeaseStarvationAttempts(candidate({ lease_generation: '3' }), queue())).denied)
      .toBe('incomplete_attempt_history')
  })

  it('keeps business or unknown failures terminal even after lease expiry', async () => {
    for (const patch of [
      { failedReason: 'SOURCE_POLICY_DENIED', processedOn: 4000 },
      { failedReason: 'no result', processedOn: 2000 },
      { failedReason: 'no result', processedOn: 4000, returnvalue: { error: 'SOURCE_POLICY_DENIED' } },
      { failedReason: 'PREPARED_LEASE_LOST', returnvalue: { error: 'SOURCE_POLICY_DENIED' } },
    ]) {
      expect((await proveLeaseStarvationAttempts(candidate(), queue({ 1: patch }))).denied).toBeDefined()
    }
    expect((await proveLeaseStarvationAttempts(candidate({ error_json: {
      code: 'PREPARED_PIPELINE_EXECUTION_FAILED', message: 'SOURCE_POLICY_DENIED',
    } }), queue())).denied).toBe('terminal_error_not_lease_only')
  })

  it('never expands beyond the fixed incident tenant, IDs or job kinds', async () => {
    for (const patch of [{ id: 'outside-cohort' }, { tenant_id: 'another-tenant' },
      { lane: 'prepared.refresh' }, { job_version: 'prepared-embedding.v1' }]) {
      const q = queue()
      expect((await proveLeaseStarvationAttempts(candidate(patch), q)).denied).toBeDefined()
      expect(q.getJob).not.toHaveBeenCalled()
    }
  })
})

describe('one-time ledger product recovery', () => {
  it('atomically recovers once and retains error/proof audit without changing normal retry policy', async () => {
    const job = candidate()
    const { db, queries } = createRecordingKysely((index) => index === 0 ? [job] : index === 1 ? [{ id }] : [])
    const ledger = new PreparedWorkLedgerService(db)
    await runWithDatabaseTenantContext(context, async () => {
      expect(await ledger.recoverLeaseStarvedCohort({ tenantId, queue: queue(), now }))
        .toEqual({ recovered: [id], denied: [] })
      expect(await ledger.recoverLeaseStarvedCohort({ tenantId, queue: queue(), now }))
        .toEqual({ recovered: [], denied: [] })
    })
    const update = queries.find((query) => query.sql.includes('UPDATE public.prepared_job'))!
    expect(update.sql).toContain("status='pending', attempt=0")
    expect(update.sql).toContain("job.status='permanent_error'")
    expect(update.sql).toContain('job.lease_generation=')
    expect(update.sql).toContain('job.error_json IS NOT DISTINCT FROM')
    expect(update.sql).toContain('NOT (COALESCE(job.metrics_json')
    expect(update.sql).toContain("source.deleted_at IS NULL AND NOT source.no_ai_usage")
    expect(update.sql).toContain("correction.transition_type='user_correct'")
    expect(update.sql).toContain("job.metrics_json->>'atomic_unit_generation'")
    const audit = JSON.parse(update.parameters.find((value) => typeof value === 'string' && value.startsWith('{"recovery_reason"')) as string)
    expect(audit.lease_starvation_recovery).toMatchObject({ reason: 'lease_starvation_recovery', prior_attempt: 2,
      prior_lease_generation: '2', prior_error: job.error_json, attempts: expect.any(Array) })
    expect(update.sql).not.toContain('max_attempts=0')
    expect(queries.filter((query) => query.sql.includes('UPDATE public.prepared_job'))).toHaveLength(1)
  })

  it('leaves jobs terminal when proof fails or the atomic/current-source fence changed', async () => {
    const { db, queries } = createRecordingKysely((index) => index === 0 ? [candidate()] : [])
    await runWithDatabaseTenantContext(context, async () => {
      const missing = await new PreparedWorkLedgerService(db).recoverLeaseStarvedCohort({ tenantId, queue: queue({ 1: undefined }), now })
      expect(missing.recovered).toEqual([])
      expect(missing.denied).toEqual([{ preparedJobId: id, reason: 'missing_terminal_attempt' }])
    })
    expect(queries).toHaveLength(1)
    const raced = createRecordingKysely((index) => index === 0 ? [candidate()] : [])
    await runWithDatabaseTenantContext(context, async () => {
      expect(await new PreparedWorkLedgerService(raced.db).recoverLeaseStarvedCohort({ tenantId, queue: queue(), now }))
        .toEqual({ recovered: [], denied: [{ preparedJobId: id, reason: 'state_or_current_source_changed' }] })
    })
  })

  it('rejects end users, wrong tenants and non-Demo/non-worker processes before SQL or queue reads', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    const q = queue(), ledger = new PreparedWorkLedgerService(db)
    for (const invalid of [{ ...context, userId: 'user' }, { ...context, tenantId: 'other' },
      { ...context, isPlatformAdmin: false }, { ...context, tenantRole: 'admin' }]) {
      await runWithDatabaseTenantContext(invalid, async () => {
        await expect(ledger.recoverLeaseStarvedCohort({ tenantId, queue: q })).rejects.toThrow('CONTEXT_DENIED')
      })
    }
    for (const invalid of [{ runtimeEnvironment: 'production', processName: 'sara-core-worker-demo' },
      { runtimeEnvironment: 'demo', processName: 'sara-core-demo' }]) {
      Object.assign(runtime, invalid)
      await runWithDatabaseTenantContext(context, async () => {
        await expect(ledger.recoverLeaseStarvedCohort({ tenantId, queue: q })).rejects.toThrow('CONTEXT_DENIED')
      })
    }
    expect(queries).toHaveLength(0)
    expect(q.getJob).not.toHaveBeenCalled()
  })
})
