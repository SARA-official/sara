import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { assertOwnOwnerSourceFact, KyselyAtomicUnitGovernedSemanticAdapter } from './AtomicUnitGovernedSemanticAdapter'
import type { AtomicUnitGovernedActionInput } from './AtomicUnitGovernedActionCoordinator'
import { OWN_RUN_FACT_WITHDRAWAL_REVISION, OWN_SOURCE_FACT_CORRECTION_REVISION, OWN_SOURCE_FACT_CORRECTION_REVERT_REVISION, OWNER_SOURCE_FACT_CORRECTION_SCOPE } from './AtomicUnitOwnStatementWithdrawalPolicy'

const tenantConnection = vi.hoisted(() => vi.fn())
vi.mock('../../db/connection', () => ({ resolveTenantConnection: tenantConnection }))
vi.mock('../prepared-work/PreparedRetrievalPipelineService', () => ({ PreparedRetrievalPipelineService: class {} }))
vi.mock('../memory/MemoryFirewallService', () => ({ MemoryFirewallService: class {} }))
vi.mock('./AtomicUnitRuntimeFactory', () => ({ createAtomicUnitFingerprintRuntime: vi.fn() }))
vi.mock('./AtomicUnitStore', () => ({ KyselyAtomicUnitPersistenceAdapter: class {}, canonicalJson: JSON.stringify,
  stableHash: vi.fn(), stableOperationId: (name: string, operation: string) => operation === 'verified-correction'
    ? name === 'atomic-unit-governed-correction-unit-v1'
      ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' : 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    : 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
}))

const ownerTenant = '00000000-0000-4000-8000-000000000001'
const replacement = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const original = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const actor = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const request = { tenantId: ownerTenant, actorUserId: actor, targetKind: 'unit', targetId: replacement,
  action: 'correct', scope: { ...OWNER_SOURCE_FACT_CORRECTION_SCOPE, tenantId: ownerTenant },
} as AtomicUnitGovernedActionInput

function fixture(options: { revision?: string; originalAllowed?: boolean; metadataAllowed?: boolean; ancestry?: string; creation?: string } = {}) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (q: CompiledQuery) => {
    queries.push(q)
    if (q.sql.includes('SELECT decision.decision_revision')) return { rows: [{ decision_revision: options.revision ?? OWN_SOURCE_FACT_CORRECTION_REVISION }] }
    if (q.sql.includes('SELECT unit.creation_operation_id')) return { rows: options.metadataAllowed === false ? []
      : [{ creation_operation_id: options.creation ?? 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }] }
    if (q.sql.includes('SELECT DISTINCT action.target_id')) return { rows: options.ancestry
      ? [{target_id: original, operation_id: options.ancestry}] : [] }
    if (q.sql.includes('AS allowed')) return { rows: [{allowed: !!options.originalAllowed && q.sql.includes('AND count(*)>0') && q.parameters.includes(original)}] }
    return {rows: []}
  } }) as never
  const db = new Kysely<any>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
    createIntrospector:instance=>new PostgresIntrospector(instance),createQueryCompiler:()=>new PostgresQueryCompiler()}})
  tenantConnection.mockReturnValue(db)
  return {db,queries}
}

describe('1.69 persisted owner source-fact revision admission', () => {
  it.each(['correct','retract','reinstate'] as const)('admits only the new persisted revision action %s', async action => {
    const {db}=fixture()
    const transaction=vi.spyOn(db,'transaction').mockReturnValue({execute:async()=>({status:'scope_admitted',staleReadsBlocked:false,details:{}})} as never)
    try {
      expect((await new KyselyAtomicUnitGovernedSemanticAdapter(db).apply({...request,action},'operation')).status).toBe('scope_admitted')
      expect(transaction).toHaveBeenCalledOnce()
    } finally {await db.destroy()}
  })
  it('admits a matching decision and scope in another workspace', async () => {
    const tenantId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const { db, queries } = fixture()
    vi.spyOn(db, 'transaction').mockReturnValue({ execute: async () => ({ status: 'scope_admitted' }) } as never)
    try {
      const result = await new KyselyAtomicUnitGovernedSemanticAdapter(db).apply({
        ...request, tenantId, scope: { ...request.scope, tenantId },
      }, 'operation')
      expect(result.status).toBe('scope_admitted')
      expect(queries[0].parameters).toContain(tenantId)
    } finally { await db.destroy() }
  })
  it.each([
    {tenantId:'ffffffff-ffff-4fff-8fff-ffffffffffff'},
    {scope:{...request.scope,tenantId:'ffffffff-ffff-4fff-8fff-ffffffffffff'}},
    {scope:{...request.scope,objectFamily:'contact'}},
    {scope:{...request.scope,labelKey:'user.communication_preference'}},
    ...['consumerId','profileId','sourceClass','capabilityId','capabilityVersion'].map(key=>({scope:{...request.scope,[key]:'other'}})),
    {targetKind:'candidate'}, {action:'confirm'}, {action:'promote_scope'}, {action:'invalidate'},
  ])('rejects a wider scope/action before opening a write transaction: %j', async patch => {
    const {db}=fixture();const transaction=vi.spyOn(db,'transaction')
    try {
      await expect(new KyselyAtomicUnitGovernedSemanticAdapter(db).apply({...request,...patch} as AtomicUnitGovernedActionInput,'operation'))
        .rejects.toMatchObject({code:'AU7_OPERATION_DENIED',statusCode:403})
      expect(transaction).not.toHaveBeenCalled()
    } finally {await db.destroy()}
  })
  it.each([OWN_RUN_FACT_WITHDRAWAL_REVISION, OWN_SOURCE_FACT_CORRECTION_REVERT_REVISION])('keeps correction denied under withdrawal-only revision %s',async revision=>{
    const {db}=fixture({revision});const transaction=vi.spyOn(db,'transaction')
    try {
      await expect(new KyselyAtomicUnitGovernedSemanticAdapter(db).apply(request,'operation')).rejects.toMatchObject({code:'AU7_OPERATION_DENIED'})
      expect(transaction).not.toHaveBeenCalled()
    } finally {await db.destroy()}
  })
  it('checks the actual own-user target under lock before any mutation, even with a valid decision',async()=>{
    const {db,queries}=fixture({metadataAllowed:false})
    try {
      await expect(new KyselyAtomicUnitGovernedSemanticAdapter(db).apply(request,'operation')).rejects.toMatchObject({code:'AU7_OPERATION_DENIED'})
      const q=queries.find(q=>q.sql.includes('SELECT unit.creation_operation_id'))!
      expect(q.sql).toContain("unit.label_key='chat.source_fact'")
      expect(q.sql).toContain("subject.object_type='user'")
      expect(q.sql).toContain('subject.object_id=')
      expect(q.sql).toContain('subject.deleted_at IS NULL AND NOT subject.no_ai_usage')
      expect(q.sql).toContain('FOR SHARE OF subject')
      expect(q.sql).not.toContain('FOR SHARE OF unit')
      expect(q.parameters).toContain(actor)
      expect(queries.some(q=>/^\s*(INSERT|UPDATE|DELETE)/.test(q.sql))).toBe(false)
    } finally {await db.destroy()}
  })
})

describe('1.69 correction retains the original own-source boundary',()=>{
  it('allows a verified canonical replacement only after its original run fact passes every existing guard',async()=>{
    const {db,queries}=fixture({ancestry:'verified-correction',originalAllowed:true})
    try {
      await expect(assertOwnOwnerSourceFact(db as never,request)).resolves.toBeUndefined()
      const audit=queries.find(q=>q.sql.includes('SELECT DISTINCT action.target_id'))!
      expect(audit.sql).toContain("committed.state='completed'")
      expect(audit.sql).toContain("action.action='correct' AND action.target_kind='unit'")
      expect(audit.sql).toContain("decision.object_family='user' AND decision.label_key='chat.source_fact'")
      expect(audit.parameters).toContain(OWN_SOURCE_FACT_CORRECTION_REVISION)
      expect(audit.parameters).toContain(actor)
      const originalGuard=queries.find(q=>q.sql.includes('AND count(*)>0') && q.parameters.includes(original))!
      expect(originalGuard.sql).toContain('AND run.id=ref.object_id')
      expect(originalGuard.sql).toContain("step.result_status='success'")
      expect(originalGuard.sql).toContain('ref.deleted_at IS NULL AND NOT ref.no_ai_usage')
    } finally {await db.destroy()}
  })
  it.each([
    {ancestry:'verified-correction',originalAllowed:false},
    {ancestry:'forged-correction',originalAllowed:true},
    {ancestry:'verified-correction',originalAllowed:true,creation:'ffffffff-ffff-4fff-8fff-ffffffffffff'},
    {originalAllowed:true},
  ])('denies missing/forged ancestry or a denied original source: %j',async options=>{
    const {db}=fixture(options)
    try {await expect(assertOwnOwnerSourceFact(db as never,request)).rejects.toMatchObject({code:'AU7_OPERATION_DENIED'})}
    finally {await db.destroy()}
  })
})
