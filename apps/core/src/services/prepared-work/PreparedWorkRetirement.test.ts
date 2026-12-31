import { describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'
import { PreparedObjectRequirementService } from './PreparedObjectRequirementService'
import { PREPARATION_LANE_REGISTRY_HASH, PREPARATION_LANE_REGISTRY_VERSION, resolvePreparationLane } from './PreparationLaneRegistry'

vi.hoisted(() => { process.env.SARA_RUNTIME_ENVIRONMENT = 'demo'; process.env.BUILD_COMMIT = 'a'.repeat(40) })

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333']
describe('prepared-work retirement boundaries', () => {
  it('exposes explicit bounded scan progress and page counts without any write', async () => {
    const { db, queries } = createRecordingKysely(() => [{
      candidates: ids.slice(0, 2).map(id => ({ id, tenant_id: tenantId, reason: 'max_age_exceeded', keeper_id: null })),
      counts: { max_age_exceeded: 2 }, scan_has_more: true, next_scan_cursor: ids[1], diagnostics: { open: 2, activeLease: 0, unknownSource: 0 },
    }])
    const result = await new PreparedWorkLedgerService(db).retireObsolete({ tenantId, maxAgeDays: 7, limit: 2, apply: false })
    expect(result).toMatchObject({ counts: { max_age_exceeded: 2 }, countsScope: 'page', hasMore: true, scanHasMore: true, nextScanCursor: ids[1] })
    expect(result.retired.map(row => row.id)).toEqual(ids.slice(0, 2))
    expect(queries).toHaveLength(1)
    expect(queries[0]!.sql).not.toMatch(/\b(UPDATE|DELETE|INSERT)\b/u)
    await db.destroy()
  })

  it('rejects cross-tenant scope before any query', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    await runWithDatabaseTenantContext({ tenantId: ids[0]!, userId: ids[1]! }, async () => {
      await expect(new PreparedWorkLedgerService(db).retireObsolete({ tenantId, maxAgeDays: 7, limit: 2, apply: false }))
        .rejects.toThrow('POLICY_TENANT_MISMATCH')
    })
    expect(queries).toHaveLength(0)
    await db.destroy()
  })

  it('reuses retirement protection when ensure later observes a terminal retired job', async () => {
    const lane = resolvePreparationLane('object.enrich')!
    const existing = { id: ids[0], tenant_id: tenantId, lane: lane.id,
      lane_registry_version: PREPARATION_LANE_REGISTRY_VERSION, lane_registry_hash: 'old-registry-generation',
      lane_definition_version: `${lane.id}@${lane.version}`, requirement_id: ids[1], object_ref_id: ids[2],
      source_hash: 'hash', source_version: null, processing_revision: null, admission_policy_revision: null,
      admission_policy_hash: null, job_version: 'deterministic@1', source_job_table: null, source_job_id: null,
      status: 'skipped', error_json: { code: 'PREPARED_WORK_RETIRED', reason: 'attempts_exhausted' } }
    const { db, queries } = createRecordingKysely(() => [existing])
    const generation = vi.spyOn(PreparedObjectRequirementService.prototype, 'ensureGeneration').mockResolvedValue({ id: ids[1] } as never)
    const skipped = vi.spyOn(PreparedObjectRequirementService.prototype, 'markSkipped').mockResolvedValue(false)
    try {
      await new PreparedWorkLedgerService(db).ensure({ tenantId, objectRefId: ids[2], lane: lane.id,
        requirementKey: 'metadata', requirementVariant: 'deterministic@1', sourceHash: 'hash', jobVersion: 'deterministic@1', idempotencyKey: 'same' })
      expect(skipped).toHaveBeenCalledWith({ tenantId, preparedJobId: ids[0], reason: 'attempts_exhausted', retirement: true })
      expect(queries).toHaveLength(1) // No historical envelope rebind to a current generation.
    } finally { generation.mockRestore(); skipped.mockRestore(); await db.destroy() }
  })

  it('enqueues a new current requirement without rebinding its retired predecessor', async () => {
    const lane = resolvePreparationLane('prepared.chunk')!
    const old = { id: ids[0], tenant_id: tenantId, lane: lane.id, requirement_id: ids[1],
      lane_registry_version: PREPARATION_LANE_REGISTRY_VERSION, lane_registry_hash: 'old-registry',
      lane_definition_version: `${lane.id}@${lane.version}`, object_ref_id: ids[2], source_hash: 'hash',
      source_version: null, processing_revision: null, admission_policy_revision: null, admission_policy_hash: null,
      job_version: 'prepared-chunker.v2.complete', source_job_table: null, source_job_id: null,
      status: 'skipped', error_json: { code: 'PREPARED_WORK_RETIRED', reason: 'max_age_exceeded' } }
    const currentRequirement = '44444444-4444-4444-8444-444444444444'
    const replacement = { ...old, id: '55555555-5555-4555-8555-555555555555',
      requirement_id: currentRequirement, lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
      status: 'pending', error_json: null }
    const { db, queries } = createRecordingKysely(index => index === 0 || index === 3 ? [old] : index === 1 ? [] : [replacement])
    const generation = vi.spyOn(PreparedObjectRequirementService.prototype, 'ensureGeneration')
      .mockResolvedValue({ id: currentRequirement } as never)
    try {
      const input = { tenantId, objectRefId: ids[2],
        lane: lane.id, requirementKey: 'chunks', requirementVariant: 'default',
        sourceHash: 'hash', jobVersion: old.job_version, idempotencyKey: 'source-key' } as const
      const ledger = new PreparedWorkLedgerService(db)
      const result = await ledger.ensure(input)
      expect(result.id).toBe(replacement.id)
      expect((await ledger.ensure(input)).id).toBe(replacement.id)
      expect(queries[1]!.parameters).toContain(`source-key:requirement:${currentRequirement}`)
      expect(queries[2]!.parameters).toContain(`source-key:requirement:${currentRequirement}`)
      expect(queries.some(query => /\bUPDATE\b/i.test(query.sql))).toBe(false)
      expect(queries.filter(query => /\bINSERT\b/i.test(query.sql))).toHaveLength(1)
      expect(old.status).toBe('skipped')
      expect(old.requirement_id).toBe(ids[1])
    } finally { generation.mockRestore(); await db.destroy() }
  })
})
