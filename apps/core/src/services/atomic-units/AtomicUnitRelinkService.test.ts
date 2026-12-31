import { Kysely, PostgresDialect, type CompiledQuery, type QueryResult } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  resolveObjectRef: vi.fn(),
  ensure: vi.fn(),
  complete: vi.fn(),
  fail: vi.fn(),
  link: vi.fn(),
}))
vi.mock('../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService', () => ({
  createChatAtomicUnitSubjectResolverDependencies: () => ({
    resolveObjectRef: mocks.resolveObjectRef,
  }),
  resolveChatAtomicUnitSubject: mocks.resolve,
}))
vi.mock('../prepared-work/PreparedWorkLedgerService', () => ({
  PreparedWorkLedgerService: class {
    ensure = mocks.ensure
    complete = mocks.complete
    fail = mocks.fail
  },
}))
vi.mock('./AtomicUnitStore', () => ({
  TENANT_WORKSPACE_KEY: '00000000-0000-0000-0000-000000000000',
}))
vi.mock('./AtomicUnitObjectLinkStore', () => ({
  AtomicUnitObjectLinkStore: class {
    link = mocks.link
  },
}))
import { ATOMIC_UNIT_RELINK_JOB_VERSION, AtomicUnitRelinkService } from './AtomicUnitRelinkService'

const tenantId = '11111111-1111-4111-8111-111111111111'
function harness() {
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: {} as never }) })
  const results: unknown[][] = []
  const queries: CompiledQuery[] = []
  vi.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async (query) => {
    queries.push(query)
    return { rows: results.shift() ?? [] } as QueryResult<never>
  })
  return { service: new AtomicUnitRelinkService(db), results, queries }
}
const parked = (id: string, name = 'ZQTest T1200') => ({
  id,
  subject_object_ref_id: 'user-ref',
  value_json: { type: 'string', value: `${name} mag Golf.` },
  qualifier: { kind: 'contact', name },
  actor_id: 'user-id',
  quote: null,
})

describe('1.74 AtomicUnitRelinkService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.resolve.mockResolvedValue({
      subject: { tenant_id: tenantId, object_type: 'contact', object_id: 'contact-id' },
      limitation: null,
    })
    mocks.resolveObjectRef.mockResolvedValue({ objectRefId: 'contact-ref' })
    mocks.link.mockResolvedValue({ inserted: 1, existing: 0 })
    mocks.ensure.mockResolvedValue({ id: 'job-id' })
    mocks.complete.mockResolvedValue(true)
  })

  it('queues one existing prepared.refresh job for a registered object, with stable idempotency', async () => {
    const { service, results } = harness()
    results.push([{ id: 'contact-ref', source_hash: 'source-hash', source_version: 1 }])
    await service.enqueue(tenantId, { kind: 'contact', objectId: 'contact-id' })
    expect(mocks.ensure).toHaveBeenCalledTimes(1)
    expect(mocks.ensure).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        objectRefId: 'contact-ref',
        lane: 'prepared.refresh',
        jobVersion: ATOMIC_UNIT_RELINK_JOB_VERSION,
        processingRevision: ATOMIC_UNIT_RELINK_JOB_VERSION,
        idempotencyKey: `atomic-relink:${tenantId}:contact:contact-id:source-hash`,
      })
    )
  })

  it('re-resolves a parked active head after registration and appends a relink', async () => {
    const { service, results, queries } = harness()
    results.push([parked('unit-1')], [{ count: 0 }], [{ id: 'contact-ref' }])
    const report = await service.relinkParked(tenantId, {
      kind: 'contact',
      objectId: 'contact-id',
      operationId: 'operation',
      apply: true,
    })
    expect(report.inserted).toBe(1)
    expect(mocks.resolve).toHaveBeenCalledWith(
      expect.anything(),
      tenantId,
      { kind: 'contact', name: 'ZQTest T1200' },
      expect.objectContaining({ userId: 'user-id' })
    )
    expect(mocks.link).toHaveBeenCalledWith(
      [
        {
          tenantId,
          workspaceKey: '00000000-0000-0000-0000-000000000000',
          unitId: 'unit-1',
          objectRefId: 'contact-ref',
          role: 'about',
        },
      ],
      { origin: 'relink', operationId: 'operation' }
    )
    expect(queries[0].sql).toContain("h.exposure_state='active'")
    expect(queries[0].sql).toContain('h.current_unit_id=u.id')
  })

  it('applies only approved unit-target pairs despite additional facts and speaker attribution', async () => {
    const { service, results } = harness()
    results.push([{ ...parked('approved'), value_json: { type: 'string', value: 'ZQTest T1200 ist meine Frau.' } }, parked('not-approved')], [{ count: 0 }])
    const result = await service.relinkParked(tenantId, { apply: true, approvedLinks: [{ unitId: 'approved', objectRefId: 'contact-ref' }], operationId: 'approval' })
    expect(result.inserted).toBe(1)
    expect(mocks.link).toHaveBeenCalledTimes(1)
    expect(mocks.link.mock.calls[0][0]).toEqual([expect.objectContaining({ unitId: 'approved' })])
    expect(mocks.link.mock.calls[0][1]).toEqual({ origin: 'relink', operationId: 'approval' })
  })

  it('leaves ambiguous names unlinked and reports a withdrawn head as skipped', async () => {
    const { service, results } = harness()
    results.push([parked('ambiguous')], [{ count: 1 }])
    mocks.resolve.mockResolvedValue({
      subject: null,
      limitation: { detail: 'SUBJECT_UNRESOLVED:2' },
    })
    mocks.link.mockResolvedValue({ inserted: 0, existing: 0 })
    const report = await service.relinkParked(tenantId, { apply: true })
    expect(report.decisions).toEqual([
      {
        unitId: 'ambiguous',
        kind: 'contact',
        name: 'ZQTest T1200',
        targets: [],
        reason: 'SUBJECT_UNRESOLVED:2',
      },
    ])
    expect(report.inserted).toBe(0)
    expect(report.skippedRetracted).toBe(1)
    expect(mocks.link).toHaveBeenCalledWith([], { origin: 'relink', operationId: undefined })
  })

  it('retains speaker attribution for own-family statements without changing the parked unit', async () => {
    const { service, results } = harness()
    results.push(
      [
        {
          ...parked('wife'),
          value_json: { type: 'string', value: 'ZQTest T1200 ist meine Frau.' },
        },
      ],
      [{ count: 0 }]
    )
    const report = await service.decisions(tenantId)
    expect(report.decisions[0].targets).toEqual(['contact-ref', 'user-ref'])
    expect(mocks.link).not.toHaveBeenCalled()
  })

  it("does not attribute another person's spouse to the speaker", async () => {
    const { service, results } = harness()
    results.push([{ ...parked('other-wife'), value_json: { type: 'string', value: 'ZQTest T1200 ist Peters Ehefrau.' }, actor_name: 'Fabian Beispiel' }], [{ count: 0 }])
    const report = await service.decisions(tenantId)
    expect(report.decisions[0].targets).toEqual(['contact-ref'])
  })

  it('transfers subject and additional-link units to the merge survivor and is idempotent', async () => {
    const { service, results, queries } = harness()
    for (let n = 0; n < 2; n++)
      results.push(
        [
          { unit_id: 'subject-unit', target_id: 'survivor-ref' },
          { unit_id: 'linked-unit', target_id: 'survivor-ref' },
        ],
        [],
        [{ count: 0 }],
        [{ id: 'survivor-ref' }]
      )
    mocks.link
      .mockResolvedValueOnce({ inserted: 2, existing: 0 })
      .mockResolvedValueOnce({ inserted: 0, existing: 2 })
    expect(await service.merge(tenantId, 'survivor-id', ['source-id'], 'operation')).toEqual({
      inserted: 2,
      transferred: 2,
    })
    expect(await service.merge(tenantId, 'survivor-id', ['source-id'], 'operation')).toEqual({
      inserted: 0,
      transferred: 2,
    })
    expect(mocks.link).toHaveBeenNthCalledWith(
      1,
      [
        expect.objectContaining({ unitId: 'subject-unit', objectRefId: 'survivor-ref' }),
        expect.objectContaining({ unitId: 'linked-unit', objectRefId: 'survivor-ref' }),
      ],
      { origin: 'merge', operationId: 'operation' }
    )
    expect(queries[0].sql).toContain('u.subject_object_ref_id=source.id OR EXISTS')
    expect(queries[0].sql).toContain('atomic_unit_object_link')
  })

  it('completes the claimed prepared job after appending links, preserving the lease fence', async () => {
    const { service, results } = harness()
    results.push(
      [{ metrics_json: { kind: 'contact', objectId: 'contact-id', operationId: 'operation' } }],
      [parked('unit-1')],
      [{ count: 0 }],
      [{ id: 'contact-ref' }]
    )
    const claim = { tenantId, preparedJobId: 'job-id', workerId: 'worker', leaseGeneration: 2 }
    const result = await service.executeClaimed(claim)
    expect(result).toEqual(
      expect.objectContaining({
        completed: true,
        lane: 'prepared.refresh',
        metrics: { inserted: 1 },
      })
    )
    expect(mocks.complete).toHaveBeenCalledWith({ ...claim, metrics: { inserted: 1 } })
    expect(mocks.fail).not.toHaveBeenCalled()
  })
})
