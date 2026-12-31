import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { PreparedAtomicUnitRepresentationService } from './PreparedAtomicUnitRepresentationService'
import { registerCanonicalChatMessageSource } from '../chat/ChatAtomicUnitSourceRegistrationService'
import { assertPreparedSourceCurrent, readPreparedEmailSpeakerGeneration } from './PreparedChunkService'
import { PreparedRetrievalPipelineService } from './PreparedRetrievalPipelineService'

vi.mock('../chat/ChatAtomicUnitSourceRegistrationService', () => ({ registerCanonicalChatMessageSource: vi.fn() }))
vi.mock('./PreparedChunkService', () => ({
  PreparedChunkService: class {}, assertPreparedSourceCurrent: vi.fn(),
  EMAIL_SPEAKER_CHUNKER: 'prepared-chunker.v3.email-speakers', readPreparedEmailSpeakerGeneration: vi.fn(),
}))

const input = { tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', objectType: 'chat_message' as const,
  objectId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }
const objectRefId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const sourceHash = 'a'.repeat(64)

function fixture() {
  const query: any = { select: () => query, where: () => query,
    executeTakeFirst: vi.fn().mockResolvedValue({ user_id: input.userId }) }
  const db: any = { selectFrom: vi.fn(() => query) }
  const service = new PreparedRetrievalPipelineService(db)
  const nativeText = vi.spyOn(service as any, 'hasNativeText').mockResolvedValue(true)
  const next = vi.spyOn(service, 'ensureNext').mockResolvedValue({ id: 'prepared-source-job' } as any)
  return { db, service, nativeText, next }
}

beforeEach(() => {
  vi.mocked(registerCanonicalChatMessageSource).mockReset().mockResolvedValue({ ok: true, objectRefId, sourceHash })
  vi.mocked(assertPreparedSourceCurrent).mockReset().mockResolvedValue({ source_identity: sourceHash } as any)
})

/** Applies the query's own ORDER BY and LIMIT to the rows, so discovery order is what is asserted. */
function orderedPreparedJobDb(rows: Array<Record<string, unknown>>) {
  const order: Array<[string, 'asc' | 'desc']> = []
  let limit: number | undefined
  const query: any = {
    innerJoin: () => query,
    select: () => query,
    where: () => query,
    whereRef: () => query,
    orderBy: (column: string, direction: 'asc' | 'desc') => { order.push([column, direction]); return query },
    limit: (value: number) => { limit = value; return query },
    execute: async () => [...rows]
      .sort((left, right) => {
        for (const [column, direction] of order) {
          const key = column.replace(/^job\./, '')
          const a = left[key] as string | Date
          const b = right[key] as string | Date
          const delta = a < b ? -1 : a > b ? 1 : 0
          if (delta) return direction === 'asc' ? delta : -delta
        }
        return 0
      })
      .slice(0, limit ?? rows.length),
  }
  return { selectFrom: () => query } as any
}

describe('original chat source retrieval arrival', () => {
  it('queues the current original source through the existing retrieval pipeline', async () => {
    const test = fixture()
    const result = await runWithDatabaseTenantContext(input, () => test.service.ensureArrival(input))
    expect(result).toEqual({ outcome: 'queued', preparedJobId: 'prepared-source-job' })
    expect(registerCanonicalChatMessageSource).toHaveBeenCalledWith(test.db, {
      tenantId: input.tenantId, userId: input.userId, messageId: input.objectId,
    })
    expect(test.next).toHaveBeenCalledWith({ tenantId: input.tenantId, objectRefId,
      expectedSourceHash: sourceHash, expectedSourceIdentity: sourceHash })
  })

  it('does not enqueue when canonical source policy denies the message', async () => {
    vi.mocked(registerCanonicalChatMessageSource).mockResolvedValue({ ok: false, issue: 'forbidden' })
    const test = fixture()
    expect(await test.service.ensureArrival(input)).toEqual({ outcome: 'blocked', preparedJobId: null, reason: 'forbidden' })
    expect(test.next).not.toHaveBeenCalled()
  })

  it('does not claim preparation for an empty or unavailable native message', async () => {
    const test = fixture()
    test.nativeText.mockResolvedValue(false)
    expect(await test.service.ensureArrival(input)).toEqual({ outcome: 'not_ready', preparedJobId: null, reason: 'CHAT_NATIVE_TEXT_UNAVAILABLE' })
    expect(test.next).not.toHaveBeenCalled()
  })

  it('rejects a conflicting tenant context before source registration', async () => {
    const test = fixture()
    const result = await runWithDatabaseTenantContext({ tenantId: 'other', userId: input.userId },
      () => test.service.ensureArrival(input))
    expect(result.outcome).toBe('blocked')
    expect(registerCanonicalChatMessageSource).not.toHaveBeenCalled()
    expect(test.db.selectFrom).not.toHaveBeenCalled()
  })
})


describe('persisted explicit correction arrival', () => {
  const unitId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

  it('replays exactly one persisted unit using its correcting actor and canonical pipeline', async () => {
    const { db } = createRecordingKysely(() => [{ object_ref_id: objectRefId, actor_user_id: input.userId }])
    const service = new PreparedRetrievalPipelineService(db)
    const enqueue = vi.spyOn(service, 'ensureRepresentations').mockImplementation(async (value) => {
      expect(getDatabaseTenantContext()).toMatchObject({ tenantId: input.tenantId, userId: input.userId })
      return { id: 'correction-job' } as any
    })
    const result = await service.ensureCorrectedUnitRepresentation({ tenantId: input.tenantId, unitId })
    expect(result).toEqual([{ id: 'correction-job' }])
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith({ tenantId: input.tenantId, objectRefId, correctionUnitId: unitId })
  })

  it('does not turn a historical, inactive or unavailable correction into source-wide work', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    const service = new PreparedRetrievalPipelineService(db)
    const enqueue = vi.spyOn(service, 'ensureRepresentations')
    expect(await service.ensureCorrectedUnitRepresentation({ tenantId: input.tenantId, unitId })).toEqual([])
    expect(enqueue).not.toHaveBeenCalled()
    expect(queries[0]!.parameters).toContain(unitId)
    expect(queries[0]!.sql).toContain("correction.transition_type='user_correct'")
  })

  it('rejects another authenticated actor before switching context or enqueuing', async () => {
    const { db } = createRecordingKysely(() => [{ object_ref_id: objectRefId, actor_user_id: 'other-actor' }])
    const service = new PreparedRetrievalPipelineService(db)
    const enqueue = vi.spyOn(service, 'ensureRepresentations')
    await expect(runWithDatabaseTenantContext(input, () =>
      service.ensureCorrectedUnitRepresentation({ tenantId: input.tenantId, unitId })))
      .rejects.toThrow('POLICY_CORRECTION_ACTOR_MISMATCH')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('rejects a different tenant before reading persisted provenance', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    const service = new PreparedRetrievalPipelineService(db)
    await expect(runWithDatabaseTenantContext({ tenantId: 'other' }, () =>
      service.ensureCorrectedUnitRepresentation({ tenantId: input.tenantId, unitId })))
      .rejects.toThrow('POLICY_TENANT_MISMATCH')
    expect(queries).toHaveLength(0)
  })

  it('keeps the exact unit and visible correction reason on its dedicated canonical job', async () => {
    const test = fixture()
    const generation = vi.spyOn(PreparedAtomicUnitRepresentationService.prototype, 'generation').mockResolvedValue({
      hasCurrentHeads: true, generation: 'unit-generation', source: { source_hash: sourceHash, source_identity: 'source' },
    } as any)
    vi.spyOn((test.service as any).embeddings, 'resolveRuntimeForObject').mockResolvedValue({ provider: 'p', model: 'm', version: 'v' })
    const ensure = vi.spyOn((test.service as any).ledger, 'ensure').mockResolvedValue({ id: 'job' })
    await test.service.ensureRepresentations({ tenantId: input.tenantId, objectRefId, correctionUnitId: unitId })
    expect(ensure).toHaveBeenCalledWith(expect.objectContaining({
      jobVersion: 'prepared.atomic-correction-representation.v1', requirementKey: null,
      metrics: expect.objectContaining({ atomic_correction_unit_id: unitId, reason: 'explicit_user_correction' }),
    }))
    generation.mockRestore()
  })
})


describe('representation work priority', () => {
  async function enqueue(priorityClass?: 'p0') {
    const test = fixture()
    vi.spyOn(PreparedAtomicUnitRepresentationService.prototype, 'generation').mockResolvedValue({
      hasCurrentHeads: true, generation: 'unit-generation', source: { source_hash: sourceHash, source_identity: 'source' },
    } as any)
    vi.spyOn((test.service as any).embeddings, 'resolveRuntimeForObject').mockResolvedValue({ provider: 'p', model: 'm', version: 'v' })
    const ensure = vi.spyOn((test.service as any).ledger, 'ensure').mockResolvedValue({ id: 'representation-job' } as any)
    await test.service.ensureRepresentations({ tenantId: input.tenantId, objectRefId,
      ...(priorityClass ? { priorityClass } : {}) })
    return ensure.mock.calls[0]![0]
  }

  it('keeps p3 for every caller that does not name a priority class', async () => {
    expect((await enqueue()).priorityClass).toBe('p3')
  })

  it('takes the knowledge door priority p0 for a newly written unit', async () => {
    expect((await enqueue('p0')).priorityClass).toBe('p0')
  })

  it('offers the new p0 job before a thousand p3 jobs older than 24 hours', async () => {
    const now = new Date('2026-12-11T03:00:00Z')
    const backlog = Array.from({ length: 1000 }, (_, index) => ({
      id: `aged-p3-${index}`, tenant_id: input.tenantId, object_ref_id: objectRefId, lane: 'prepared.embedding',
      priority_class: 'p3', created_at: new Date(now.getTime() - 25 * 3_600_000 - index * 1_000),
    }))
    const fresh = { id: 'new-p0', tenant_id: input.tenantId, object_ref_id: objectRefId, lane: 'prepared.embedding',
      priority_class: 'p0', created_at: new Date(now.getTime() - 5_000) }
    const service = new PreparedRetrievalPipelineService(orderedPreparedJobDb([...backlog, fresh]))
    const rows = await service.discoverRunnable({ limit: 1, now })
    expect(rows.map(row => row.id)).toEqual(['new-p0'])
  })
})

describe('email speaker derivation readiness', () => {
  it('does not reuse legacy flat readiness and fingerprints the current speaker generation without changing source hash', async () => {
    const { db } = createRecordingKysely((index) => index === 0
      ? [{ source_hash: sourceHash, no_ai_usage: false, deleted_at: null }]
      : [{ source_hash: sourceHash, no_ai_usage: false, deleted_at: null, requirement_key: 'chunks', state: 'satisfied', readiness_status: 'ready', lane_variant: 'default',
          config_fingerprint: 'legacy-flat-config', output_fingerprint: 'legacy-output', output_verified_at: new Date() }])
    vi.mocked(assertPreparedSourceCurrent).mockResolvedValue({ object_type: 'email_message', object_id: input.objectId,
      owner_user_id: input.userId, source_identity: 'legacy-native-identity', source_hash: sourceHash } as any)
    vi.mocked(readPreparedEmailSpeakerGeneration).mockResolvedValue('speaker-generation-one')
    const service = new PreparedRetrievalPipelineService(db)
    const lane = vi.spyOn(service as any, 'ensureLane').mockResolvedValue({ id: 'speaker-job' })
    await service.ensureNext({ tenantId: input.tenantId, objectRefId, expectedSourceHash: sourceHash })
    expect(lane).toHaveBeenLastCalledWith(expect.objectContaining({ sourceHash, jobVersion: 'prepared-chunker.v3.email-speakers',
      configVersion: 'prepared-chunker.v3.email-speakers:legacy-native-identity:speaker:speaker-generation-one:email-embedding.v2' }))
    vi.mocked(readPreparedEmailSpeakerGeneration).mockResolvedValue('speaker-generation-two')
    await service.ensureNext({ tenantId: input.tenantId, objectRefId, expectedSourceHash: sourceHash })
    expect(lane).toHaveBeenLastCalledWith(expect.objectContaining({ sourceHash,
      configVersion: 'prepared-chunker.v3.email-speakers:legacy-native-identity:speaker:speaker-generation-two:email-embedding.v2' }))
  })
})
