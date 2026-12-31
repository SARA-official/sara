import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../config/database'
import { isOwnedChatNoteRetraction, readChatNoteHistoricalCorrectionState } from './ChatNoteRetractionPolicy'
import { stableOperationId } from './AtomicUnitStore'

function scopedFixtureDatabase(driver: DummyDriver) {
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  // The fake connection represents the already scoped transaction supplied by the caller.
  vi.spyOn(db, 'isTransaction', 'get').mockReturnValue(true)
  return db
}

function fixture(label: string, authority: boolean | Error) {
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.startsWith('select "label_key"')) return { rows: [{ label_key: label }] }
    if (authority instanceof Error) throw authority
    return { rows: [{ allowed: authority }] }
  } }) as never
  return { db: scopedFixtureDatabase(driver), queries }
}
const target = { tenantId: 'tenant', actorUserId: 'actor', targetId: 'unit' }
describe('notebook-specific user retirement authority', () => {
  it('does not admit another label through the notebook exception', async () => {
    const { db, queries } = fixture('user.communication_preference', true)
    try { expect(await isOwnedChatNoteRetraction(db, target)).toBeNull(); expect(queries).toHaveLength(1) }
    finally { await db.destroy() }
  })
  it.each([false,true])('retains the fresh database owner decision %s with the sealed SARA class and actor fence', async allowed => {
    const { db, queries } = fixture('sara.chat_note', allowed)
    try {
      expect(await isOwnedChatNoteRetraction(db, target)).toBe(allowed)
      expect(queries[1]!.parameters).toContain('actor')
      expect(queries[1]!.parameters).toContain('tenant')
      expect(queries[1]!.sql).toContain("candidate.inherited_policy_json->>'sara_chat_note_verified'='true'")
      expect(queries[1]!.sql).toContain("member.role IN ('admin','user')")
      expect(queries[1]!.sql).toContain('FOR SHARE OF thread, subject')
    } finally { await db.destroy() }
  })
  it.each([
    { scenario: 'allows the owner of an archived private thread', allowed: true, fence: 'thread.owner_user_id=' },
    { scenario: 'denies an archived private thread owned by someone else', allowed: false, fence: 'thread.owner_user_id=' },
    { scenario: 'denies a NoAI thread', allowed: false, fence: 'NOT subject.no_ai_usage' },
    { scenario: 'denies a deleted thread', allowed: false, fence: 'subject.deleted_at IS NULL' },
  ])('$scenario', async ({ allowed, fence }) => {
    const { db, queries } = fixture('sara.chat_note', allowed)
    try {
      expect(await isOwnedChatNoteRetraction(db, target)).toBe(allowed)
      const authorityQuery = queries[1]!
      expect(authorityQuery.sql).toContain(fence)
      expect(authorityQuery.sql).not.toContain('thread.is_archived')
    } finally { await db.destroy() }
  })
  it('does not guess admission when current ownership cannot be checked', async () => {
    const { db } = fixture('sara.chat_note', new Error('source unavailable'))
    try { await expect(isOwnedChatNoteRetraction(db, target)).rejects.toThrow('source unavailable') }
    finally { await db.destroy() }
  })
})


function correctionFixture(options: {
  originalAllowed?: boolean
  ancestry?: Array<{ target_id: string; operation_id: string; creation_operation_id: string }>
  descendantId?: string
  withdrawal?: Record<string, unknown> | null
  heads?: Array<Record<string, unknown>>
} = {}) {
  const operationId = '20000000-0000-4000-8000-000000000001'
  const hash = 'a'.repeat(64)
  const headOperation = stableOperationId('atomic-unit-governed-head-transition-v1', { operationId, headKeyHash: hash })
  const withdrawal = {
    operation_id: operationId, heads_json: [{ head_key_hash: hash, head_version: 1 }],
    unit_sequence: 4, next_state: 'inactive', transition_type: 'user_retract', affected_head_key: hash,
    transition_operation_id: headOperation, root_sequence: 3, root_state: 'invalidated', root_type: 'user_retract',
    root_operation_id: stableOperationId('atomic-unit-governed-lifecycle-operation-v1', operationId),
  }
  const heads = [{ head_key_hash: hash, head_version: 2, current_unit_id: null,
    current_assessment_id: null, exposure_state: 'inactive', winning_operation_id: headOperation }]
  const queries: CompiledQuery[] = [], driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.startsWith('select "label_key"')) return { rows: [{ label_key: 'sara.chat_note' }] }
    if (query.sql.includes('AS allowed')) return { rows: [{ allowed: options.originalAllowed !== false
      && (!options.descendantId || !query.parameters.includes(options.descendantId)) }] }
    if (query.sql.includes('SELECT DISTINCT action.target_id')) return { rows: options.ancestry ?? [] }
    if (query.sql.includes('FROM atomic_unit_trash trash')) return { rows: options.withdrawal === null
      ? [] : [{ ...withdrawal, ...options.withdrawal }] }
    if (query.sql.includes('ORDER BY head_key_hash FOR UPDATE')) return { rows: options.heads ?? heads }
    return { rows: [] }
  } }) as never
  return { db: scopedFixtureDatabase(driver), queries, operationId, hash, withdrawal, heads }
}

describe('chat-note correction ancestry', () => {
  it('admits only the exact committed same-scope AU7 replacement back to its verified SARA root', async () => {
    const operation = '30000000-0000-4000-8000-000000000001'
    const replacement = stableOperationId('atomic-unit-governed-correction-unit-v1', operation)
    const { db, queries } = correctionFixture({ descendantId: replacement, ancestry: [{ target_id: 'root-note',
      operation_id: operation, creation_operation_id: stableOperationId('atomic-unit-governed-correction-unit-operation-v1', operation) }] })
    try {
      expect(await isOwnedChatNoteRetraction(db, { ...target, targetId: replacement })).toBe(true)
      const query = queries.find(query => query.sql.includes('SELECT DISTINCT action.target_id'))!
      expect(query.sql).toContain('prior.subject_object_ref_id=unit.subject_object_ref_id')
      expect(query.sql).toContain('prior.primary_scope_object_ref_id=unit.primary_scope_object_ref_id')
      expect(query.sql).toContain("committed.state='completed'")
      expect(query.sql).toContain("decision.label_key='sara.chat_note'")
      expect(query.sql).toContain("decision.object_family='chat_thread'")
      expect(query.parameters).toContain('sara-chat-note-retirement-v1')
    } finally { await db.destroy() }
  })
  it('rejects copied lineage or a receipt whose creation operation does not bind this replacement', async () => {
    const operation = '30000000-0000-4000-8000-000000000001'
    const replacement = stableOperationId('atomic-unit-governed-correction-unit-v1', operation)
    const { db } = correctionFixture({ descendantId: replacement, ancestry: [{ target_id: 'root-note',
      operation_id: operation, creation_operation_id: 'not-the-canonical-creation' }] })
    try { expect(await isOwnedChatNoteRetraction(db, { ...target, targetId: replacement })).toBe(false) }
    finally { await db.destroy() }
  })
  it('fails closed for a correction ancestry cycle', async () => {
    const operation = '30000000-0000-4000-8000-000000000001'
    const replacement = stableOperationId('atomic-unit-governed-correction-unit-v1', operation)
    const { db } = correctionFixture({ descendantId: replacement, ancestry: [{ target_id: replacement,
      operation_id: operation, creation_operation_id: stableOperationId('atomic-unit-governed-correction-unit-operation-v1', operation) }] })
    try { expect(await isOwnedChatNoteRetraction(db, { ...target, targetId: replacement })).toBe(false) }
    finally { await db.destroy() }
  })
})

describe('historical withdrawn chat-note correction fence', () => {
  it('uses canonical all-transition seq4/inactive plus the exact root withdrawal and saved head fence', async () => {
    const { db, queries, hash } = correctionFixture()
    try {
      expect(await readChatNoteHistoricalCorrectionState(db, target, 4)).toEqual({ unitSequence: 4, previousState: 'inactive',
        replacementHeads: [{ head_key_hash: hash, head_version: 2, current_unit_id: null,
          current_assessment_id: null, exposure_state: 'inactive' }] })
      const withdrawal = queries.find(query => query.sql.includes('FROM atomic_unit_trash trash'))!.sql
      expect(withdrawal).toContain('latest.unit_sequence, latest.next_state')
      expect(withdrawal).toContain('event.affected_head_key IS NULL')
      expect(withdrawal).toContain('trash.lifecycle_changed')
      expect(withdrawal).toContain('trash.deleted_by=')
      expect(withdrawal).toContain('NOT EXISTS (SELECT 1 FROM atomic_unit_head head')
      expect(queries.find(query => query.sql.includes('ORDER BY head_key_hash FOR UPDATE'))).toBeDefined()
      expect(queries.every(query => !/\b(?:INSERT|UPDATE public|DELETE FROM)\b/.test(query.sql))).toBe(true)
    } finally { await db.destroy() }
  })
  it.each([
    { next_state: 'active' }, { transition_type: 'user_reinstate' }, { affected_head_key: null },
    { root_state: 'inactive' }, { root_type: 'content_changed' }, { root_sequence: 4 },
    { heads_json: [] }, { root_operation_id: 'wrong-withdrawal' }, { transition_operation_id: 'wrong-head-event' },
  ])('rejects an arbitrary inactive, altered or non-withdrawn snapshot: %j', async withdrawal => {
    const { db } = correctionFixture({ withdrawal })
    try { expect(await readChatNoteHistoricalCorrectionState(db, target, 4)).toBeNull() }
    finally { await db.destroy() }
  })
  it('rejects an intervening revision even when the last state still appears inactive', async () => {
    const { db } = correctionFixture()
    try { expect(await readChatNoteHistoricalCorrectionState(db, target, 3)).toBeNull() }
    finally { await db.destroy() }
  })
  it.each(['occupied', 'version', 'winning_operation', 'missing'] as const)('rejects saved heads changed by %s', async changed => {
    const initial = correctionFixture()
    await initial.db.destroy()
    const heads = changed === 'missing' ? [] : [{ ...initial.heads[0],
      ...(changed === 'occupied' ? { current_unit_id: 'another-unit' } : {}),
      ...(changed === 'version' ? { head_version: 3 } : {}),
      ...(changed === 'winning_operation' ? { winning_operation_id: 'another-operation' } : {}),
    }]
    const { db } = correctionFixture({ heads })
    try { expect(await readChatNoteHistoricalCorrectionState(db, target, 4)).toBeNull() }
    finally { await db.destroy() }
  })
  it('does not inspect or alter a withdrawn note when the current notebook authority check denies it', async () => {
    const { db, queries } = correctionFixture({ originalAllowed: false })
    try {
      expect(await readChatNoteHistoricalCorrectionState(db, target, 4)).toBeNull()
      expect(queries.some(query => query.sql.includes('FROM atomic_unit_trash trash'))).toBe(false)
    } finally { await db.destroy() }
  })
})
