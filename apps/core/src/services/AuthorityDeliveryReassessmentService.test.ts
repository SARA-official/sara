import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
const calls = vi.hoisted(() => ({ intake: vi.fn(), retry: vi.fn(), save: vi.fn() }))
vi.mock('./EmailGateLaneAService', () => ({ EmailGateLaneAService: vi.fn(() => ({ persistQualification: calls.intake })) }))
vi.mock('./EmailGateProductionService', () => ({ EmailGateProductionService: vi.fn(() => ({ registerCurrentGateObjects: calls.retry })) }))
vi.mock('./prepared-work/EmailAssessmentInfoBridge', () => ({ EmailAssessmentInfoBridge: vi.fn(() => ({ saveAndNotify: calls.save })) }))
import { AuthorityDeliveryReassessmentService } from './AuthorityDeliveryReassessmentService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'

const input = { tenantId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222',
  messageId: '33333333-3333-4333-8333-333333333333', operationId: '44444444-4444-4444-8444-444444444444' }
const databases: Kysely<any>[] = []
beforeEach(() => { vi.clearAllMocks(); calls.intake.mockResolvedValue({ gate_decision: 'keep_low' }); calls.retry.mockResolvedValue(undefined);
  calls.save.mockResolvedValue({ status: 'complete', created: true }) })
afterEach(async () => { await Promise.all(databases.splice(0).map(db => db.destroy())) })
function harness(options: { visible?: boolean; senders?: string[]; referenceAvailable?: boolean } = {}) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('SELECT m.from_email_norm')) return { rows: options.visible === false ? [] : [{ from_email_norm: ['noreply_meinpostkorb', 'brz.gv.at'].join('@') }] }
    if (query.sql.includes('from "user_settings"')) return { rows: [{ value: { senders: options.senders ?? [['noreply_meinpostkorb', 'brz.gv.at'].join('@')] } }] }
    if (query.sql.includes('SELECT o.id AS object_ref_id')) {
      expect(calls.retry).toHaveBeenCalledOnce()
      return { rows: options.referenceAvailable === false ? [] : [{ object_ref_id: '55555555-5555-4555-8555-555555555555',
        source_hash: 'a'.repeat(64), source_account_id: '66666666-6666-4666-8666-666666666666' }] }
    }
    return { rows: [] }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  databases.push(db)
  return { service: new AuthorityDeliveryReassessmentService(db), queries }
}
it('registers a missing current source through the normal gate path before the existing assessment writer', async () => {
  const { service, queries } = harness()
  expect(await runWithDatabaseTenantContext(input, () => service.reassess(input))).toMatchObject({ created: true })
  expect(calls.intake).toHaveBeenCalledWith(input)
  expect(calls.retry).toHaveBeenCalledWith(input)
  expect(calls.save).toHaveBeenCalledWith(expect.objectContaining({ authorityDeliveryBackfill: true,
    claim: { tenantId: input.tenantId, preparedJobId: input.operationId,
      sourceGeneration: { sourceFamily: 'email_message', sourceObjectId: input.messageId,
        objectRefId: '55555555-5555-4555-8555-555555555555', sourceHash: 'a'.repeat(64),
        sourceAccountId: '66666666-6666-4666-8666-666666666666', ownerUserId: input.userId } } }))
  expect(queries.every(query => !/^(UPDATE|INSERT|DELETE)/i.test(query.sql.trim()))).toBe(true)
  expect(queries[0].parameters).toContain(input.tenantId)
  expect(queries[0].parameters).toContain(input.userId)
  expect(queries[0].sql).toContain('thread_policy.no_ai_usage')
})
it.each([{ visible: false }, { senders: [] }])('does not mutate inaccessible mail or a removed sender: %j', async options => {
  const { service } = harness(options)
  expect(await runWithDatabaseTenantContext(input, () => service.reassess(input))).toEqual({ status: 'not_applicable' })
  expect(calls.intake).not.toHaveBeenCalled(); expect(calls.retry).not.toHaveBeenCalled(); expect(calls.save).not.toHaveBeenCalled()
})
it('reports a missing registration rather than inventing a source or silently claiming success', async () => {
  const { service } = harness({ referenceAvailable: false })
  expect(await runWithDatabaseTenantContext(input, () => service.reassess(input))).toEqual({ status: 'source_unavailable' })
  expect(calls.save).not.toHaveBeenCalled()
})
it('rejects a mismatched owner before reading or mutating', async () => {
  const { service, queries } = harness()
  await expect(runWithDatabaseTenantContext({ ...input, userId: input.messageId }, () => service.reassess(input)))
    .rejects.toThrow('AUTHORITY_DELIVERY_ACTOR_MISMATCH')
  expect(queries).toHaveLength(0)
})
