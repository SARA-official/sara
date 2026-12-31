import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../config/database'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
const state = vi.hoisted(() => ({ owned: true, receipt: true, admitted: true, member: true,
  missingEvidenceHead: false, oldHead: false, sourceChanged: false, noAi: false, differentScope: false, ownedEvidence: true,
  existing: [] as Array<Record<string, unknown>>, appended: [] as Array<Record<string, unknown>>,
  policyRevision: 'sara-chat-note-retirement-v1' }))
vi.mock('./ChatNoteRetractionPolicy', () => ({
  CHAT_NOTE_RETIREMENT_SCOPE: { decision_revision: 'sara-chat-note-retirement-v1' },
  isOwnedChatNoteRetraction: async () => state.owned,
}))
vi.mock('./KnowledgeRetractionService', () => ({ KnowledgeRetractionService: class {
  readReceiptUnits = async (_input: unknown, ids: string[]) => new Map(state.admitted
    ? ids.map(id => [id, { activated: true, exposure_state: 'active' }]) : [])
} }))
vi.mock('./AtomicUnitAu7Governance', () => ({ KyselyAtomicUnitAu7GovernanceGate: class {},
  requireAtomicUnitAu7Decision: async () => ({ decisionId: 'policy', decisionRevision: state.policyRevision,
    enabled: true, stage: 'default', allowedOperations: ['governed_update'] }),
}))
vi.mock('./AtomicUnitStore', async importOriginal => {
  const actual = await importOriginal<typeof import('./AtomicUnitStore')>()
  return { ...actual, KyselyAtomicUnitPersistenceAdapter: class {
    transaction = async (work: (store: unknown) => Promise<unknown>) => work({
      nextTransitionSequence: async (id: string) => 5 + state.appended.filter(row => row.unitId === id).length,
      getLatestTransition: async (id: string) => ({ nextState: id === request.unitId ? 'superseded'
        : id === request.correctedUnitId ? 'inactive' : 'active', sequence: 4 }),
      appendTransition: async (row: Record<string, unknown>) => { state.appended.push(row); return 'inserted' },
    })
  } }
})
import { stableOperationId, TENANT_WORKSPACE_KEY } from './AtomicUnitStore'
import { ChatNoteCorrectionEvidenceService } from './ChatNoteCorrectionEvidenceService'
const id = (suffix: number) => `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`
const operation = id(90)
const request = { tenantId: id(1), userId: id(2), unitId: id(3),
  correctedUnitId: stableOperationId('atomic-unit-governed-correction-unit-v1', operation),
  correctionOperationId: operation, evidenceUnitIds: [id(5), id(6), id(7)], requestId: 'owner-correction-evidence' }
const refs = { thread: id(20), owner: id(21), source: id(22) }
function fixture() {
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.startsWith('select "role"')) return { rows: state.member ? [{ role: 'admin' }] : [] }
    if (query.sql.includes('SELECT DISTINCT action.id')) return { rows: state.receipt ? [{ id: id(50) }] : [] }
    if (query.sql.includes('SELECT id::text, label_key')) return { rows: [
      { id: request.unitId, label_key: 'sara.chat_note', subject_object_ref_id: refs.thread,
        primary_scope_object_ref_id: refs.thread, value_object_ref_id: null, creation_operation_id: id(100) },
      { id: request.correctedUnitId, label_key: 'sara.chat_note', subject_object_ref_id: state.differentScope ? refs.owner : refs.thread,
        primary_scope_object_ref_id: refs.thread, value_object_ref_id: null,
        creation_operation_id: stableOperationId('atomic-unit-governed-correction-unit-operation-v1', operation) },
      ...request.evidenceUnitIds.map((id, index) => ({ id, label_key: index ? 'chat.stable_constraint' : 'chat.source_fact',
        subject_object_ref_id: refs.owner, primary_scope_object_ref_id: refs.owner,
        value_object_ref_id: null, creation_operation_id: 'unused' })),
    ] }
    if (query.sql.includes('WITH owned_chat_evidence AS MATERIALIZED')) return { rows: state.ownedEvidence
      ? request.evidenceUnitIds.map(unit_id => ({ unit_id })) : [{ unit_id: request.evidenceUnitIds[0] }] }
    if (query.sql.includes('WITH lineage AS')) return { rows: [request.unitId, request.correctedUnitId, ...request.evidenceUnitIds]
      .sort().map(unit_id => ({ unit_id, object_ref_id: refs.source, source_version: '1', source_hash: 'aa',
        current_version: state.sourceChanged ? '2' : '1', current_hash: 'aa', deleted: false, no_ai_usage: false })) }
    if (query.sql.startsWith('select "id", "no_ai_usage", "deleted_at", "visibility_scope"')) return {
      rows: Object.values(refs).map(id => ({ id, no_ai_usage: state.noAi, deleted_at: null, visibility_scope: 'scope' })),
    }
    if (query.sql.startsWith('select "current_unit_id"')) return { rows: [
      ...(state.oldHead ? [{ current_unit_id: request.unitId, exposure_state: 'active' }] : []),
      ...request.evidenceUnitIds.slice(state.missingEvidenceHead ? 1 : 0).map(current_unit_id => ({ current_unit_id, exposure_state: 'active' })),
    ] }
    if (query.sql.startsWith('select "id" from "object_ref"')) return { rows: [{ id: refs.owner }] }
    if (query.sql.includes('from "atomic_unit_transition"')) return { rows: state.existing }
    return { rows: [] }
  } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, queries, service: new ChatNoteCorrectionEvidenceService(db) }
}
beforeEach(() => Object.assign(state, { owned: true, receipt: true, admitted: true, member: true,
  missingEvidenceHead: false, oldHead: false, sourceChanged: false, noAi: false, differentScope: false, ownedEvidence: true,
  existing: [], appended: [], policyRevision: 'sara-chat-note-retirement-v1' }))
function persistedEdges() {
  return state.appended.map(row => ({ id: row.id, unit_id: row.unitId, superseding_unit_id: row.supersedingUnitId,
    transition_operation_id: row.operationId, transition_type: row.transitionType,
    previous_state: row.previousState, next_state: row.nextState, reason_code: row.reasonCode,
    actor_type: row.actorType, actor_object_ref_id: (row.actorObjectRef as { objectRefId: string }).objectRefId }))
}
describe('same-scope corrected notebook evidence provenance', () => {
  it('appends exactly three canonical same-state edges without activating or replacing evidence', async () => {
    const { db, service, queries } = fixture()
    try {
      const result = await service.append(request)
      expect(result).toMatchObject({ status: 'correction_evidence_linked', exactRetry: false, unitId: request.unitId,
        correctedUnitId: request.correctedUnitId, evidenceUnitIds: request.evidenceUnitIds })
      expect(result.linkIds).toHaveLength(3)
      expect(state.appended).toHaveLength(3)
      expect(state.appended.map(row => row.sequence)).toEqual([5, 6, 7])
      for (const row of state.appended) expect(row).toMatchObject({ tenantId: request.tenantId,
        workspaceKey: TENANT_WORKSPACE_KEY, unitId: request.unitId, previousState: 'superseded', nextState: 'superseded',
        transitionType: 'evidence_changed', reasonCode: 'OWNER_CORRECTION_EVIDENCE', actorType: 'human_user' })
      expect(queries.find(query => query.sql.includes('SELECT DISTINCT action.id'))!.parameters).toContain(operation)
      const unitRead = queries.find(query => query.sql.includes('SELECT id::text, label_key'))!
      expect(unitRead.sql).not.toMatch(/for\s+(update|share)/i)
      const headReadIndex = queries.findIndex(query => query.sql.startsWith('select "current_unit_id"'))
      const sequenceLocks = queries.flatMap((query, index) => query.parameters.some(param =>
        typeof param === 'string' && param.startsWith('atomic-unit-transition-sequence:')) ? [index] : [])
      expect(sequenceLocks).toHaveLength(5)
      expect(sequenceLocks.every(index => index < headReadIndex)).toBe(true)
      expect(JSON.stringify(result)).not.toContain('value')
    } finally { await db.destroy() }
  })
  it('recognizes the same edges even when called with a different request id', async () => {
    const { db, service } = fixture()
    try {
      const first = await service.append(request)
      state.existing = persistedEdges(); state.appended = []
      const retry = await service.append({ ...request, requestId: 'another-receipt-request' })
      expect(retry.exactRetry).toBe(true)
      expect([...retry.linkIds].sort()).toEqual([...first.linkIds].sort())
      expect(state.appended).toEqual([])
    } finally { await db.destroy() }
  })
  it.each(['owned', 'receipt', 'admitted', 'member'] as const)('rejects lost %s authority before appending', async field => {
    state[field] = false
    const { db, service } = fixture()
    try { await expect(service.append(request)).rejects.toBeDefined(); expect(state.appended).toEqual([]) }
    finally { await db.destroy() }
  })
  it.each(['missingEvidenceHead', 'oldHead', 'sourceChanged', 'noAi', 'differentScope'] as const)(
    'rejects changed %s fences without a provenance append', async field => {
      state[field] = true
      const { db, service } = fixture()
      try { await expect(service.append(request)).rejects.toBeDefined(); expect(state.appended).toEqual([]) }
      finally { await db.destroy() }
    })
  it('rejects readable shared evidence from another owner before appending', async () => {
    const { db, service, queries } = fixture()
    state.ownedEvidence = false
    try {
      await expect(service.append(request)).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED' })
      expect(state.appended).toEqual([])
      const ownership = queries.find(query => query.sql.includes('WITH owned_chat_evidence AS MATERIALIZED'))!
      expect(ownership.sql).toContain('thread.owner_user_id=')
      expect(ownership.sql).toContain('AND NOT thread.is_archived')
      expect(ownership.sql).toContain("subject.object_type='user' AND subject.object_id=")
      expect(ownership.sql).toContain('FOR SHARE OF thread')
      expect(ownership.sql).not.toContain('LEFT JOIN')
    } finally { await db.destroy() }
  })
  it('does not silently fill partial persisted evidence history', async () => {
    const { db, service } = fixture()
    try {
      await service.append(request)
      state.existing = persistedEdges().slice(0, 1); state.appended = []
      await expect(service.append(request)).rejects.toMatchObject({ code: 'AU7_STALE_HEAD' })
      expect(state.appended).toEqual([])
    } finally { await db.destroy() }
  })
  it('rejects a different scope decision and a forged replacement id', async () => {
    const { db, service } = fixture()
    try {
      state.policyRevision = 'wiki-item-actions-owner-source-fact-correction-v1'
      await expect(service.append(request)).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED' })
      await expect(service.append({ ...request, correctedUnitId: id(99) })).rejects.toMatchObject({ code: 'AU7_CORRECTION_RECEIPT_REQUIRED' })
      expect(state.appended).toEqual([])
    } finally { await db.destroy() }
  })
})
