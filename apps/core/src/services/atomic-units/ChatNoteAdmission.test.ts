import { beforeEach, describe, expect, it, vi } from 'vitest'
const m = vi.hoisted(() => ({ note: vi.fn(), prepare: vi.fn(), owner: vi.fn(), authority: vi.fn(), ownerSource: vi.fn(), learning: vi.fn() }))
vi.mock('../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService', () => ({
  GovernedChatAtomicUnitMaterializer: class { materializeChatNote = m.note; prepareChatNoteMailEvidence = m.prepare; materializeExplicitStatement = m.owner },
}))
vi.mock('../chat/memory-pass/ChatMemoryPassAuthority', () => ({
  requireChatMemoryPassAuthority: m.authority, readMemoryPassOwnerSource: m.ownerSource,
}))
vi.mock('./KnowledgePreferenceService', () => ({ KnowledgePreferenceService: class {} }))
vi.mock('./KnowledgeWorkingNoteService', () => ({ KnowledgeWorkingNoteService: class {} }))
vi.mock('../../settings/semantic-memory/SemanticMemoryLearningPolicy', () => ({ semanticMemoryLearningAllowed: m.learning }))
import { compileChatNoteCandidate } from './ChatNoteAdmission'
import { validateAtomicUnitCandidate } from './AtomicUnitCandidateValidator'
import { requireAtomicLabelDefinition } from './AtomicLabelRegistry'
import { evidenceRefAddress, type AtomicEvidenceRefV1 } from './AtomicUnitTypes'
import { MemoryCommitService, memoryCommitLabel } from './MemoryCommitService'
import { memoryCommitToolSchema } from '../../ai-employees/canonical/tools/schemas'

const id = (n: number) => `${n.toString().padStart(8,'0')}-1111-4111-8111-111111111111`
const source = { tenantId: id(1), requestedByUserId: id(2), threadId: id(3), turnId: id(4),
  sessionId: id(5), sourceRunId: id(6), userMessageId: id(7), replyMessageId: id(8) }
const authority = { source, preparedJobId: id(9), workerId: 'fixture', leaseGeneration: 1 }
const note = () => ({ ref: 'n1', kind: 'chat_note' as const, subject: { type: 'chat_thread' as const },
  value: 'TEST: Recherche erledigt; auf Freigabe warten.', language: 'de', scope: 'thread' as const,
  derivation: 'sara_note' as const, wording: 'inferred' as const, relation: 'new' as const, sources: [{ ref: 'a0', role: 'context' as const, quote: 'TEST working state.' }] })
const offered = { ref: 'a0', id: source.replyMessageId, type: 'chat_message' as const, role: 'assistant' as const, text: 'TEST working state.' }
const evidence = (origin: 'chat' | 'proactive_wake'): AtomicEvidenceRefV1 => ({
  object: { tenant_id: source.tenantId, object_type: 'chat_run', object_id: source.sourceRunId },
  source_hash: 'a'.repeat(64), source_version: '1', locator: { type: 'whole_object' }, role: 'supporting',
  visibility_scope: 'scope', sensitivity: 'normal', trust_tier: 'tenant_internal',
  allowed_use: ['candidate_generation', 'memory', 'context', 'retrieval'], provenance: { source: 'sara', form: 'inferred', origin },
})
const candidate = (origin: 'chat' | 'proactive_wake' = 'chat') => compileChatNoteCandidate({ source,
  note: note().value, observedAt: new Date('2026-11-04T10:00:00Z'), evidence: evidence(origin),
  provider: 'fixture', model: 'fixture', foreignContentPossible: true,
  originContext: { ...evidence(origin), role: 'contextual', object: { tenant_id: source.tenantId, object_type: 'chat_turn', object_id: source.turnId } } })
const context = (c = candidate()) => ({ expected_tenant_id: source.tenantId, sara_chat_note_verified: true,
  origin_terminal_state: 'successful' as const, coverage: 'complete' as const,
  confirmation: 'unreviewed' as const, subject_resolution: 'resolved' as const, scope_resolution: 'resolved' as const,
  evidence: Object.fromEntries(c.source_refs.map(ref => [evidenceRefAddress(ref), { source_class: 'model_inferred' as const,
    freshness: 'current' as const, source_lineage: 'a'.repeat(64), no_ai_usage: false, locator_valid: true }])) })
function fixtureDb() {
  const db: any = { transaction: () => ({ setIsolationLevel: () => ({ execute: (fn: any) => fn(db) }) }),
    getExecutor: () => ({ transformQuery: (node: any) => node, compileQuery: () => ({ sql: 'fixture lock', parameters: [] }),
      executeQuery: async () => ({ rows: [] }) }) }
  return db
}
const commit = (entry = note()) => new MemoryCommitService(fixtureDb()).commit({ authority,
  arguments: { entries: [entry] }, sources: [offered], model: 'fixture', provider: 'fixture' })
beforeEach(() => { vi.clearAllMocks(); m.prepare.mockResolvedValue(undefined); m.authority.mockResolvedValue({}); m.learning.mockResolvedValue(false);
  m.note.mockResolvedValue({ status: 'activated', unitId: id(10), operationId: id(11) }) })
describe('1.64 chat note admission through memory_commit', () => {
  it('admits earlier-note quoted lineage only in the verified historical split shape', () => {
    const c = candidate('proactive_wake')
    const original = { tenant_id: source.tenantId, object_type: 'atomic_unit' as const, object_id: id(20) }
    const quoted: AtomicEvidenceRefV1 = { ...evidence('proactive_wake'), object: original,
      role: 'contextual', quote: 'TEST source', locator: { type: 'text_span', segment_ref: original, start_offset: 0, end_offset: 11 },
      provenance: { source: 'sara', object_type: 'atomic_unit', form: 'inferred', origin: 'proactive_wake' } }
    c.source_refs.push(quoted); c.evidence_refs.push(quoted)
    expect(validateAtomicUnitCandidate(c, context(c)).ok).toBe(false)
    c.limitations.push({ code: 'policy_restricted', detail: 'HISTORICAL_SCRATCHPAD_SPLIT' })
    expect(validateAtomicUnitCandidate(c, context(c)).ok).toBe(true)
    expect(validateAtomicUnitCandidate(c, { ...context(c), sara_chat_note_verified: false }).ok).toBe(false)
    quoted.object = { ...original, tenant_id: id(21) }
    expect(validateAtomicUnitCandidate(c, context(c)).ok).toBe(false)
  })

  it.each(['chat', 'proactive_wake'] as const)('admits %s observations without owner authority', origin => {
    const c = candidate(origin)
    const result = validateAtomicUnitCandidate(c, context(c))
    expect(result, JSON.stringify(result.ok ? {} : { reasons: result.reasons, issues: result.issues })).toMatchObject({ ok: true,
      authority: { authority_policy_id: 'sara-chat-note-v1', decision: 'activate', head_action: 'preserve' } })
    expect(c.meaning).toMatchObject({ subject: { object_type: 'chat_thread', object_id: source.threadId },
      label: { key: 'sara.chat_note' } })
    expect(c.scopes).toMatchObject({ primary: { class: 'thread' }, additional: [] })
    expect(c.origin_run?.object_id).toBe(source.sourceRunId)
    expect(c.origin_turn?.object_id).toBe(source.turnId)
    expect(c.evidence_refs[0]?.provenance).toEqual({ source: 'sara', form: 'inferred', origin })
    expect(c.limitations).toContainEqual({ code: 'policy_restricted', detail: 'FOREIGN_CONTENT_READ_OR_NOT_EXCLUDED' })
    expect(c.limitations).toContainEqual({ code: 'policy_restricted', detail: 'SARA_AUTHORED_DATA_NOT_INSTRUCTIONS' })
    const label = requireAtomicLabelDefinition('sara.chat_note', 1)
    expect(label.canonical_state_role).toBe('observation_only')
    expect(label.allowed_subject_types).toEqual(['chat_thread'])
    expect(label.allowed_scope_classes).toEqual(['thread'])
  })
  it('rejects a note without the server pass attestation or with an owner/foreign-thread identity', () => {
    const c = candidate()
    expect(validateAtomicUnitCandidate(c, { ...context(c), sara_chat_note_verified: false }).ok).toBe(false)
    for (const mutate of [
      (v: typeof c) => { v.scopes.primary.ref = { ...v.scopes.primary.ref, object_id: id(22) } },
      (v: typeof c) => { v.meaning.subject.object_type = 'user' },
      (v: typeof c) => { v.evidence_refs[0]!.provenance!.source = 'owner' },
      (v: typeof c) => { v.origin.key = 'chat.memory-pass' },
    ]) { const v = structuredClone(c); mutate(v); expect(validateAtomicUnitCandidate(v, context(v)).ok).toBe(false) }
    expect(validateAtomicUnitCandidate(c, { ...context(c), expected_tenant_id: id(23) }).ok).toBe(false)
    expect(validateAtomicUnitCandidate(c, { ...context(c), origin_terminal_state: 'cancelled' }).ok).toBe(false)
  })
  it('requires the dedicated note kind, thread subject and SARA derivation in the native schema', () => {
    expect(memoryCommitLabel(memoryCommitToolSchema.parse({ entries: [note()] }).entries[0]!)).toBe('sara.chat_note')
    for (const patch of [ { derivation: 'owner_statement' }, { scope: 'user' }, { subject: { type: 'user_profile' } },
      { instruction: { ref: 'u0', quote: 'Merk dir', role: 'statement' } }, { valid_until: '2026-11-11' },
      { sources: [] }, { sources: [{ ref: 'a0', role: 'context' }] },
      { sources: [{ ref: 'a0', quote: 'TEST', role: 'statement' }] }, { kind: 'fact' },
    ]) expect(memoryCommitToolSchema.safeParse({ entries: [{ ...note(), ...patch }] }).success).toBe(false)
  })
  it('passes only selected source quotes to the same writer, never to the owner writer', async () => {
    const r = await commit()
    expect(m.authority).toHaveBeenCalledWith(expect.anything(), authority)
    expect(m.note).toHaveBeenCalledWith({ authority, note: note().value, language: 'de', sourceReadDb: expect.anything(), preparedMailEvidence: undefined,
      selectedSources: [{ source: offered, quote: 'TEST working state.' }], classifier: { model: 'fixture', provider: 'fixture' } })
    expect(m.owner).not.toHaveBeenCalled(); expect(m.ownerSource).not.toHaveBeenCalled()
    expect(r.entries[0]).toMatchObject({ unit_id: id(10), action: 'stored', kind: 'chat_note', author: 'sara',
      instruction_authority: false, thread_id: source.threadId, run_id: source.sourceRunId, turn_id: source.turnId,
      instruction_message_id: null, scope: 'thread', sources: [
        { type: 'chat_run', id: source.sourceRunId, thread_id: source.threadId, quote: null },
        { type: 'chat_turn', id: source.turnId, thread_id: source.threadId, quote: null }] })
  })
  it('writes a session note independently when knowledge learning from chat is off', async () => {
    m.learning.mockResolvedValue(false)
    expect((await commit()).entries[0]).toMatchObject({ kind: 'chat_note', action: 'stored', unit_id: id(10) })
    expect(m.learning).not.toHaveBeenCalled()
    expect(m.note).toHaveBeenCalledTimes(1)
    expect(m.owner).not.toHaveBeenCalled()
  })
  it('hands the separate canonical source-reader DB to the note writer and returns its native derivations', async () => {
    const reader = {} as never
    m.note.mockResolvedValue({ status: 'activated', unitId: id(10), operationId: id(11),
      mailSourceStatus: 'available', chatNoteSourceRefs: [{ object: { tenant_id: source.tenantId, object_type: 'email_message', object_id: id(12) }, quote: 'TEST source quote.' }] })
    const r = await new MemoryCommitService(fixtureDb(), reader).commit({ authority,
      arguments: { entries: [note()] }, sources: [offered], model: 'fixture', provider: 'fixture' })
    expect(m.note).toHaveBeenCalledWith(expect.objectContaining({ sourceReadDb: reader, authority }))
    expect(r.entries[0]?.sources).toContainEqual({ type: 'email_message', id: id(12), thread_id: source.threadId, quote: 'TEST source quote.' })
    expect(r.entries[0]?.author).toBe('sara')
    expect(r.entries[0]?.instruction_authority).toBe(false)
  })
  it('rejects unknown source refs without invoking the materializer', async () => {
    const r = await commit({ ...note(), sources: [{ ref: 'a9', role: 'context', quote: 'TEST' }] })
    expect(r.entries[0]).toMatchObject({ action: 'rejected', error_code: 'CHAT_NOTE_SOURCE_NOT_FOUND' })
    expect(m.note).not.toHaveBeenCalled()
  })
  it('propagates invalid quote rejection without inventing a successful receipt', async () => {
    m.note.mockResolvedValue({ status: 'rejected', reason: 'CHAT_NOTE_QUOTE_NOT_IN_SOURCE' })
    expect((await commit()).entries[0]).toMatchObject({ unit_id: null, action: 'rejected', error_code: 'CHAT_NOTE_QUOTE_NOT_IN_SOURCE' })
  })
  it('does not call any writer when pass authority rejects a foreign user or tenant', async () => {
    m.authority.mockRejectedValue(new Error('MEMORY_PASS_SOURCE_FENCE_INVALID'))
    await expect(commit()).rejects.toThrow('MEMORY_PASS_SOURCE_FENCE_INVALID')
    expect(m.note).not.toHaveBeenCalled(); expect(m.owner).not.toHaveBeenCalled()
  })
  it('does not store credentials and retains an honest failed-write receipt', async () => {
    const r = await commit({ ...note(), contains_credential: true } as ReturnType<typeof note>)
    expect(m.note).not.toHaveBeenCalled(); expect(r.entries[0]).toMatchObject({ action: 'rejected', value: '' })
    m.note.mockResolvedValue({ status: 'rejected', reason: 'CHAT_NOTE_SOURCE_UNAVAILABLE' })
    expect((await commit()).entries[0]).toMatchObject({ unit_id: null, action: 'rejected', error_code: 'CHAT_NOTE_SOURCE_UNAVAILABLE' })
  })
})
