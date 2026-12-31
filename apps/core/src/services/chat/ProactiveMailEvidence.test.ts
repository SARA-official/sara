import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AtomicUnitCandidateRecordFactory } from '../atomic-units/AtomicUnitCandidateRecordFactory'
import { compileChatNoteCandidate } from '../atomic-units/ChatNoteAdmission'
import { appendProactiveChatNoteMailSources } from '../atomic-units/ChatNoteMailSources'
import type { AtomicEvidenceRefV1 } from '../atomic-units/AtomicUnitTypes'
import * as connection from '../../db/connection'
import { createRecordingKysely, type RecordedQuery } from '../../tests/recording-kysely'
import r75 from './memory-pass/fixtures/r75-mixed-pass-e8167755.json'
import r77 from './ProactiveMailEvidence.r77.fixture.json'
import { prepareMemoryPassMailEvidence, revalidatePreparedMemoryPassMailEvidence, readMemoryPassMailEvidence, readProactiveMailWriteRejection, readProactiveMailEvidence, proactiveMailEvidenceRef, proactiveMailSourceContext } from './ProactiveMailEvidence'

const replay = {r75:{sources:r75.source_scopes,mailId:r75.mail_ref.slice('email_message:'.length)},r77}

const ports = vi.hoisted(() => ({ detail: vi.fn(), identity: vi.fn() }))
vi.mock('../retrieval/EmailRetrievalGatewayService', () => ({ EmailRetrievalGatewayService: class { messageDetail = ports.detail } }))
vi.mock('../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository', () => ({
  KyselyEmailMessageSemanticSourceRepository: class { readCurrentIdentity = ports.identity },
}))

// Recording-only fixtures use the owner's test scope; no database connection is used.
const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '84485db2-0c69-411a-bb35-39eeb31349f1'
const runId = '11111111-1111-4111-8111-111111111111'
const sessionId = '22222222-2222-4222-8222-222222222222'
const turnId = '33333333-3333-4333-8333-333333333333'
const stepId = '44444444-4444-4444-8444-444444444444'
const messageId = '55555555-5555-4555-8555-555555555555'
const messageId2 = '66666666-6666-4666-8666-666666666666'
const ref = `email_message:${messageId}`
const ref2 = `email_message:${messageId2}`
const sourceHash = 'a'.repeat(64)
const observedAt = new Date('2026-11-07T20:00:00.000Z')
const quote = 'TEST Alpenlicht lädt am Dienstag ein.'
const scope = { tenantId, userId, runId, sessionId, turnId, stepId, quote }
const policy = { source_hash: sourceHash, source_version: 4, no_ai_usage: false, deleted_at: null,
  visibility_scope: 'scope', updated_at: observedAt }

function page(body = `Einleitung\n${quote}\nEnde`, overrides: Record<string, unknown> = {}) {
  return { message: { ref, message_id: messageId, subject: 'TEST Newsletter Alpenlicht', from_email_norm: 'newsletter@example.test',
    from_name: 'Alpenlicht TEST', sent_at: '2026-11-07T19:00:00.000Z', received_at: '2026-11-07T19:01:00.000Z',
    effective_at: '2026-11-07T19:01:00.000Z', body_preview: body, body_truncated: false, body_source: 'body_clean_text',
    ...overrides }, continuation_token: null }
}
interface Fixture {
  bindingLost?: boolean
  readRun?: string
  observations?: Record<string, unknown>[]
  idle?: Record<string, unknown>[]
  terminal?: Record<string, unknown>[]
  reads?: Record<string, unknown>[]
  brokers?: Record<string, unknown>[]
  rejections?: Record<string, unknown>[]
  sourceLockLost?: boolean
  blockedScopeMessageId?: string
  blockedScopePolicy?: boolean
  sourceOwnerId?: string
  grantRevokedAfterSourceLock?: boolean
  qualification?: Record<string, unknown> | null
  messageIds?: { id: string; message_id_header: string | null; internet_message_id: string | null }[]
  policies?: Record<string, unknown> | null | ((query: RecordedQuery) => readonly unknown[])
}
function fixture(input: Fixture = {}) {
  const recording = createRecordingKysely(index => {
    const query = recording.queries[index]
    if (query.sql.includes('memory_pass_mail_source_binding')) return input.bindingLost ? [] : [{id:runId}]
    if (query.sql.includes('b_mail_impersonation_rejection')) return input.rejections ?? []
    if (query.sql.includes('memory_pass_mail_scope_policy_lock')) return input.blockedScopePolicy ? [{deleted_at:null,no_ai_usage:true}] : []
    if (query.sql.includes('from \"chat_messages\"')) return [{id:stepId,ai_context_enabled:query.parameters.includes(input.blockedScopeMessageId ?? 'never') ? false : true,deleted_at:null,superseded_by_message_id:null},{id:messageId,ai_context_enabled:true,deleted_at:null,superseded_by_message_id:null}]
    if (query.sql.includes('b_mail_evidence_source_lock')) return input.sourceLockLost ? [] : [{user_id:input.sourceOwnerId ?? userId}]
    if (query.sql.includes('b_mail_evidence_grant_recheck')) return input.grantRevokedAfterSourceLock ? [] : [{id:messageId}]
    if (query.sql.includes('from \"tenant_settings\"')) return [{tenant_id:tenantId}]
    if (query.sql.includes('from \"user_profiles\"')) return [{user_id:userId},{user_id:input.sourceOwnerId ?? messageId}]
    if (query.sql.includes('from \"email_message_container\"')) return []
    if (query.sql.includes('b_mail_evidence_terminal_wake')) return input.terminal?.length
      ? [{ event_payload: { information: { mail: input.terminal } } }] : []
    if (query.sql.includes('b_mail_evidence_wake')) return [{ event_payload: { information: {
      mail: input.observations ?? [{ source_ref: ref, tier: 2 }], idle_mail: input.idle ?? [] } } }]
    if (query.sql.includes('b_mail_evidence_reads')) return !input.readRun || query.parameters.includes(input.readRun) ? input.reads ?? [] : []
    if (query.sql.includes('b_mail_evidence_brokers')) return input.brokers ?? []
    if (query.sql.includes('from "object_ref"')) return typeof input.policies === 'function' ? input.policies(query)
      : input.policies === null ? [] : [input.policies ?? policy]
    if (query.sql.includes('from "email_qualification"')) return input.qualification === null ? []
      : [input.qualification ?? { auth_summary_json: { verdict: 'verified' }, reason_codes_json: [] }]
    if (query.sql.includes('SELECT id, message_id_header, internet_message_id')) return input.messageIds ?? []
    throw new Error(`Unexpected query in unit fixture: ${query.sql}`)
  })
  vi.spyOn(connection, 'resolveTenantConnection').mockReturnValue(recording.db)
  return recording
}
beforeEach(() => {
  vi.resetAllMocks()
  ports.detail.mockResolvedValue(page())
  ports.identity.mockResolvedValue({ sourceHash, legacyBodySourceHash: sourceHash, noAiUsage: false, deleted: false })
})
afterEach(() => vi.restoreAllMocks())

describe('System B canonical mail evidence', () => {
  it.each(['scope', 'tenant'] as const)('keeps native %s visibility through the real note record factory', async visibility => {
    const f = fixture({ policies: { ...policy, visibility_scope: visibility } })
    try {
      const read = await readProactiveMailEvidence(f.db, scope)
      expect(read.status).toBe('ok')
      if (read.status !== 'ok') return
      const mail = proactiveMailEvidenceRef(read.sources[0]!)
      expect(mail.visibility_scope).toBe(visibility)
      const evidence: AtomicEvidenceRefV1 = { ...mail, object: { tenant_id: tenantId, object_type: 'chat_run', object_id: runId },
        visibility_scope: 'scope', trust_tier: 'tenant_internal', role: 'supporting',
        provenance: { source: 'sara', form: 'inferred', origin: 'proactive_wake' } }
      const note = compileChatNoteCandidate({ source: { tenantId, requestedByUserId: userId, threadId: sessionId,
        sessionId, sourceRunId: runId, turnId, userMessageId: stepId, replyMessageId: messageId2 },
        note: 'TEST: Newsletter gelesen; keine offenen Schritte.', observedAt, evidence,
        originContext: { ...evidence, object: { tenant_id: tenantId, object_type: 'chat_turn', object_id: turnId }, role: 'contextual' },
        provider: 'test', model: 'test', foreignContentPossible: true })
      const candidate = appendProactiveChatNoteMailSources(note, [mail])
      expect(candidate.scopes).toBe(note.scopes)
      const digest = async () => ({ algorithm: 'HMAC-SHA-256' as const, contractVersion: 1, keyVersion: 1, value: '0'.repeat(64) })
      const factory = new AtomicUnitCandidateRecordFactory({ semanticFingerprint: digest, canonicalMeaningHash: digest,
        producerIdempotencyKey: digest, sourceSetHash: digest, evidenceSetHash: digest, evidenceAddressHash: digest },
        () => new Date('2026-11-08T04:00:00Z'))
      const input = { candidate, tenantId, workspaceKey: '00000000-0000-0000-0000-000000000000',
        createdAt: observedAt, expiresAt: new Date('2026-12-01T00:00:00Z'), inheritedPolicy: {}, originFence: { originRunId: runId },
        resolveObjectRef: async (ref: AtomicEvidenceRefV1['object']) => ({ objectRefId: ref.object_id, objectType: ref.object_type, objectId: ref.object_id }),
        resolveSourceContext: async (ref: AtomicEvidenceRefV1) => ({ sourceVersion: ref.source_version!, sourceHash: ref.source_hash!,
          observedAt: new Date(ref.observed_at!), sourceRole: 'derivation' as const, policyVersion: 1, policySnapshot: {},
          exists: true, visible: true, deleted: false, noAiUsage: false, sensitivity: 'internal' as const,
          trustTier: ref.trust_tier, visibilityScope: ref.object.object_type === 'email_message' ? visibility : 'scope' as const,
          allowedUse: ['candidate_generation', 'context', 'memory'] as const }) }
      const record = await factory.create(input)
      expect(record.sources.some(source => source.object.objectType === 'email_message')).toBe(true)
      const wrong = { ...candidate, source_refs: candidate.source_refs.map(ref => ref.object.object_type === 'email_message'
        ? { ...ref, visibility_scope: visibility === 'tenant' ? 'scope' as const : 'tenant' as const } : ref) }
      await expect(factory.create({ ...input, candidate: wrong })).rejects.toMatchObject({ code: 'SOURCE_CONTEXT_MISMATCH' })
    } finally { await f.db.destroy() }
  })

  it.each([
    [{gate_decision:'keep_high',rspamd_action:'reject'},'MAIL_HARD_REJECTED'],
    [{gate_decision:'drop',rspamd_action:' reject '},'MAIL_HARD_REJECTED'],
    [{gate_decision:'quarantine',rspamd_action:'no action'},'MAIL_QUARANTINED'],
    [{gate_decision:'quarantine',rspamd_action:null},'MAIL_QUARANTINED'],
  ] as const)('rejects canonical hard-blocked mail from facts and closing notes (%j)', async (gate,reason) => {
    for(const note of [false,true]) {
      const f=fixture({qualification:{auth_summary_json:{verdict:'verified'},reason_codes_json:[],...gate}})
      try {
        expect(await readProactiveMailEvidence(f.db,note?{...scope,stepId:undefined,quote:undefined,observedOnly:true}:scope))
          .toEqual({status:'rejected',reason})
        const query=f.queries.find(q=>q.sql.includes('from "email_qualification"'))!
        expect(query.sql).toContain('"gate_decision"');expect(query.sql).toContain('"rspamd_action"')
      } finally {await f.db.destroy()}
    }
  })
  it.each([
    {gate_decision:'drop',rspamd_action:'no action',reason_codes_json:['advertisement']},
    {gate_decision:'drop',rspamd_action:'add header',reason_codes_json:['job_mail']},
    {gate_decision:'drop',rspamd_action:null,reason_codes_json:['sender_blocked']},
    {gate_decision:'keep_low',rspamd_action:'soft reject',reason_codes_json:[]},
    {gate_decision:'keep_low',rspamd_action:'greylist',reason_codes_json:[]},
  ])('keeps normal drop, soft-reject and unverified newsletters eligible (%j)', async gate => {
    const f=fixture({qualification:{auth_summary_json:{verdict:'unavailable'},...gate}})
    try {
      const r=await readProactiveMailEvidence(f.db,scope)
      expect(r.status).toBe('ok')
      if(r.status==='ok') {expect(r.sources).toHaveLength(1);expect(r.sources[0]?.trustTier).toBe('untrusted')}
    } finally {await f.db.destroy()}
  })
  it.each([{hard_rejected:true},{tier:3,subclass:'hard_rejected'},{tier:3,subclass:'quarantine'}])('rejects actual runtime hard-block markers when canonical qualification is absent (%j)',async marker=>{
    const f=fixture({qualification:null,observations:[{source_ref:ref,...marker}]})
    try {expect(await readProactiveMailEvidence(f.db,scope)).toEqual({status:'rejected',reason:'subclass' in marker && marker.subclass==='quarantine'?'MAIL_QUARANTINED':'MAIL_HARD_REJECTED'})}
    finally{await f.db.destroy()}
  })
  it.each(['MAIL_HARD_REJECTED','MAIL_QUARANTINED'])('preserves the exact prior %s reason for the closing-note guard',async code=>{
    const f=fixture({rejections:[{result_json:{tool_result:JSON.stringify({schema:'canonical_agent_tool_error.v1',status:'rejected',error_code:code,activated:false})}}]})
    try {expect(await readProactiveMailWriteRejection(f.db,scope)).toBe(code)}finally{await f.db.destroy()}
  })
  it.each([true, false])('handles lost current source policy without a false native claim (note=%s)', async note => {
    const f=fixture({sourceLockLost:true})
    Object.defineProperty(f.db,'isTransaction',{value:true})
    try {
      const s=note?{...scope,stepId:undefined,quote:undefined,observedOnly:true as const}:scope
      expect(await readProactiveMailEvidence(f.db,s)).toEqual(note?{status:'ok',sources:[]}:
        {status:'rejected',reason:'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED'})
    } finally {await f.db.destroy()}
  })
  it('inherits every real terminal wake source without a quote, prose match or selected reference', async () => {
    const f = fixture({ observations: [], terminal: [{ source_ref: ref, tier: 3 }, { source_ref: ref2, tier: 2 }] })
    ports.detail.mockImplementation(async ({ messageRef }: { messageRef: string }) => page(undefined, { ref: messageRef, message_id: messageRef.slice(14) }))
    try {
      const result = await readProactiveMailEvidence(f.db, { ...scope, stepId: undefined, quote: undefined, observedOnly: true })
      expect(result.status).toBe('ok')
      if (result.status === 'ok') expect(result.sources.map(source => source.object.object_id)).toEqual([messageId, messageId2])
      expect(f.queries.some(q => q.sql.includes('b_mail_evidence_terminal_wake'))).toBe(true)
    } finally { await f.db.destroy() }
  })

  it.each(['string', 'object'])('inherits an authorized same-run %s receipt without a UUID in the note', async encoding => {
    const payload = { provenance: { source_refs: [ref] }, message: { ref } }
    const f = fixture({ observations: [], reads: [{ args: {}, result: { tool_result: encoding === 'string' ? JSON.stringify(payload) : payload } }] })
    try {
      const result = await readProactiveMailEvidence(f.db, { ...scope, stepId: undefined, quote: undefined, observedOnly: true })
      expect(result.status === 'ok' && result.sources.map(source => source.object.object_id)).toEqual([messageId])
    } finally { await f.db.destroy() }
  })

  it('does not upgrade an unobserved selected UUID into terminal note provenance', async () => {
    const f = fixture({ observations: [] })
    try {
      expect(await readProactiveMailEvidence(f.db, { ...scope, stepId: undefined, quote: undefined,
        observedOnly: true, selectedRefs: [ref] })).toEqual({ status: 'rejected', reason: 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED' })
      expect(ports.detail).not.toHaveBeenCalled()
    } finally { await f.db.destroy() }
  })

  it.each(['absent', 'NoAI', 'deleted', 'denied'])('returns no authorized note source when it is %s', async mode => {
    const f = fixture({ observations: [], terminal: [{ source_ref: ref }],
      policies: mode === 'absent' ? null : { ...policy, no_ai_usage: mode === 'NoAI', deleted_at: mode === 'deleted' ? observedAt : null } })
    if (mode === 'denied') ports.detail.mockResolvedValue({ message: null, continuation_token: null })
    try { expect(await readProactiveMailEvidence(f.db, { ...scope, stepId: undefined, quote: undefined, observedOnly: true }))
      .toEqual({ status: 'ok', sources: [] }) }
    finally { await f.db.destroy() }
  })

  const refusal = { schema: 'canonical_agent_tool_error.v1', status: 'rejected',
    error_code: 'MAIL_IMPERSONATION_SUSPECT', activated: false }
  it.each([refusal, JSON.stringify(refusal)])('blocks a terminal note after the actual canonical mail refusal envelope (%s)', async result => {
    const f = fixture({ rejections: [{ result_json: { tool_result: result } }] })
    try {
      expect(await readProactiveMailWriteRejection(f.db, scope)).toBe('MAIL_IMPERSONATION_SUSPECT')
      const query = f.queries[0]!
      expect(query.sql).toContain("step.tool_key='knowledge_remember'")
      expect(query.sql).toContain("step.result_status='error'")
      expect(query.sql).toContain('run.finished_at IS NOT NULL')
      expect(query.sql).toContain('turn.requested_by_user_id=')
      expect(query.parameters).toEqual(expect.arrayContaining([tenantId, userId, runId, sessionId, turnId]))
    } finally { await f.db.destroy() }
  })
  it.each([null, 'MAIL_IMPERSONATION_SUSPECT', { message: 'MAIL_IMPERSONATION_SUSPECT' },
    { ...refusal, error_code: 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED' },
    { ...refusal, status: 'activated', activated: true }])('does not mistake other results or quoted error prose for a rejected mail write (%s)', async result => {
    const f = fixture({ rejections: [{ result_json: { tool_result: result } }] })
    try { expect(await readProactiveMailWriteRejection(f.db, scope)).toBeUndefined() }
    finally { await f.db.destroy() }
  })

  it.each(['mail', 'idle_mail'])('resolves runtime %s observation to literal canonical mail and scoped provenance', async kind => {
    const f = fixture(kind === 'mail' ? {} : { observations: [], idle: [{ source_ref: ref, tier: 3, subclass: 'newsletter_or_automated' }] })
    try {
      const result = await readProactiveMailEvidence(f.db, scope)
      expect(result.status).toBe('ok')
      if (result.status !== 'ok') return
      expect(result.sources).toHaveLength(1)
      const source = result.sources[0]!
      expect(source.object).toEqual({ tenant_id: tenantId, object_type: 'email_message', object_id: messageId })
      expect(source.sourceHash).toBe(sourceHash)
      expect(source.sourceVersion).toBe('4')
      expect(source.createdAt).toEqual(observedAt)
      expect(source.text.slice(source.quoteStart, source.quoteEnd)).toBe(quote)
      expect(source.snapshot).toMatchObject({ mail_id:messageId,run_id:runId,subject: 'TEST Newsletter Alpenlicht', sender_email: 'newsletter@example.test',
        sender_name: 'Alpenlicht TEST', mail_date: '2026-11-07T19:00:00.000Z', origin: 'proactive_wake', sender_authentication: 'verified' })
      expect(proactiveMailEvidenceRef(source, quote)).toMatchObject({ object: source.object, quote,
        locator: { type: 'text_span', segment_ref: source.object, start_offset: source.quoteStart, end_offset: source.quoteEnd },
        provenance: { source: 'mail', origin: 'proactive_wake' } })
      expect(ports.detail).toHaveBeenCalledWith(expect.objectContaining({ tenantId, userId, messageRef: ref }))
      expect(source.trustTier).toBe(kind === 'mail' ? 'connected_provider' : 'untrusted')
    } finally { await f.db.destroy() }
  })

  it('holds native source, account and NoAI policy locks through a governed transaction', async () => {
    const f=fixture()
    Object.defineProperty(f.db,'isTransaction',{value:true})
    try {
      expect(await readProactiveMailEvidence(f.db,scope)).toMatchObject({status:'ok',sources:[{object:{object_id:messageId}}]})
      const lock=f.queries.find(query=>query.sql.includes('b_mail_evidence_source_lock'))!
      expect(lock.sql).toContain('FOR UPDATE OF message FOR SHARE OF account,policy')
      expect(lock.sql).toContain('NOT policy.no_ai_usage')
      expect(lock.sql).toContain('policy.source_hash=')
      expect(lock.parameters).toEqual(expect.arrayContaining([tenantId,userId,messageId,sourceHash,4]))
    } finally {await f.db.destroy()}
  })

  it.each([
    ['missing authentication record', null],
    ['old unverified auth fields', { auth_summary_json: { dmarc: 'pass' }, reason_codes_json: [] }],
    ['failed verdict', { auth_summary_json: { verdict: 'failed' }, reason_codes_json: [] }],
    ['unavailable verdict', { auth_summary_json: { verdict: 'unavailable' }, reason_codes_json: [] }],
  ])('captures facts with untrusted evidence for %s', async (_name, qualification) => {
    const f = fixture({ qualification })
    try {
      const result = await readProactiveMailEvidence(f.db, scope)
      expect(result).toMatchObject({ status: 'ok', sources: [{ trustTier: 'untrusted', snapshot: { trust_tier: 'untrusted' } }] })
    } finally { await f.db.destroy() }
  })

  it.each([
    { auth_summary_json: { verdict: 'verified', impersonation_suspect: true }, reason_codes_json: [] },
    { auth_summary_json: { verdict: 'verified' }, reason_codes_json: ['impersonation_suspect'] },
    { auth_summary_json: { verdict: 'unavailable' }, reason_codes_json: [{ code: 'impersonation_suspect' }] },
  ])('rejects impersonation with an explicit reason and no source evidence', async qualification => {
    const f = fixture({ qualification })
    try {
      expect(await readProactiveMailEvidence(f.db, scope)).toEqual({ status: 'rejected', reason: 'MAIL_IMPERSONATION_SUSPECT' })
    } finally { await f.db.destroy() }
  })

  it.each([{impersonation_suspect:true},{tier:3,subclass:'impersonation_suspect'}])('rejects a runtime impersonation marker before S1 is available', async marker => {
    const f=fixture({qualification:null,observations:[{source_ref:ref,...marker}]})
    try {expect(await readProactiveMailEvidence(f.db,scope)).toEqual({status:'rejected',reason:'MAIL_IMPERSONATION_SUSPECT'})}
    finally {await f.db.destroy()}
  })

  it('uses exact Unicode body offsets across canonical continuation pages', async () => {
    const f = fixture()
    const body = 'Vorspann 🦉\nTEST „Grüße 🌄 aus Wien“\nNachspann'
    const quoted = '„Grüße 🌄 aus Wien“'
    const split = body.indexOf('aus Wien')
    ports.detail.mockResolvedValueOnce({ ...page(body.slice(0, split), { body_truncated: true }), continuation_token: 'native-cursor-1' })
      .mockResolvedValueOnce(page(body.slice(split)))
    try {
      const result = await readProactiveMailEvidence(f.db, { ...scope, quote: quoted })
      expect(result.status).toBe('ok')
      if (result.status !== 'ok') return
      expect(result.sources[0]).toMatchObject({ text: body, quoteStart: body.indexOf(quoted), quoteEnd: body.indexOf(quoted) + quoted.length })
      expect(result.sources[0]!.text.slice(result.sources[0]!.quoteStart, result.sources[0]!.quoteEnd)).toBe(quoted)
      expect(ports.detail.mock.calls[1]![0]).toMatchObject({ continuationToken: 'native-cursor-1', tenantId, userId, messageRef: ref })
    } finally { await f.db.destroy() }
  })

  it('does not accept transformed or metadata-only quotes as canonical body text', async () => {
    const f = fixture()
    try {
      expect(await readProactiveMailEvidence(f.db, { ...scope, quote: 'Alpenlicht TEST' })).toEqual({ status: 'ok', sources: [] })
      expect(await readProactiveMailEvidence(f.db, { ...scope, quote: quote.toUpperCase() })).toEqual({ status: 'ok', sources: [] })
    } finally { await f.db.destroy() }
  })

  it('accepts an exact canonical subject quote with its own text basis and offsets', async () => {
    const f = fixture()
    const subject = 'TEST 🦉 Newsletter „Alpenlicht“'
    const quoted = '„Alpenlicht“'
    ports.detail.mockResolvedValue(page(undefined, { subject }))
    try {
      const result = await readProactiveMailEvidence(f.db, { ...scope, quote: quoted })
      expect(result.status).toBe('ok')
      if (result.status !== 'ok') return
      expect(result.sources).toHaveLength(1)
      const source = result.sources[0]!
      expect(source).toMatchObject({ text: subject, quoteStart: subject.indexOf(quoted),
        quoteEnd: subject.indexOf(quoted) + quoted.length, snapshot: { text_basis: 'canonical_mail_subject' } })
      expect(proactiveMailEvidenceRef(source, quoted)).toMatchObject({ quote: quoted,
        locator: { type: 'text_span', start_offset: subject.indexOf(quoted), end_offset: subject.indexOf(quoted) + quoted.length } })
    } finally { await f.db.destroy() }
  })

  it('resolves mail opened in an earlier successful step of this run', async () => {
    const f = fixture({ observations: [], reads: [{ args: { domain: 'email', read_mode: 'detail', record_ref: ref }, result: {
      tool_result: JSON.stringify({ provenance: { source_refs: [ref] }, records: [{ ref, body_preview: quote }] }) } }] })
    try {
      expect(await readProactiveMailEvidence(f.db, scope)).toMatchObject({ status: 'ok', sources: [{ object: { object_id: messageId } }] })
      const read = f.queries.find(q => q.sql.includes('b_mail_evidence_reads'))!
      expect(read.sql).toContain("step.result_status='success'")
      expect(read.sql).toContain('step.step_index <')
      expect(read.sql).toContain('writer.tenant_id=step.tenant_id')
      expect(read.sql).toContain('writer.run_id=step.run_id')
      expect(read.sql).toContain('run.tenant_id=step.tenant_id')
      expect(read.parameters).toEqual(expect.arrayContaining([tenantId, runId, sessionId, stepId]))
    } finally { await f.db.destroy() }
  })

  it('decodes a structured step receipt before matching quotes and newlines', async () => {
    const quoted = 'TEST „Grüße“\n"aus Wien"'
    const f = fixture({ observations: [], reads: [{args: {domain:'email'}, result: {
      tool_result: JSON.stringify({provenance:{source_refs:[ref]},records:[{ref,body_preview:quoted}]})
    }}] })
    ports.detail.mockResolvedValue(page(quoted))
    try {
      expect(await readProactiveMailEvidence(f.db, {...scope,quote:quoted})).toMatchObject({status:'ok',sources:[{text:quoted}]})
    } finally { await f.db.destroy() }
  })

  it('does not treat an unsuccessful detail receipt as a completed mail read', async () => {
    const f = fixture({ observations: [], reads: [{ args: { domain: 'email', read_mode: 'detail', record_ref: ref },
      result: { tool_result: JSON.stringify({ status: 'insufficient', records: [], message: null }) } }] })
    try {
      expect(await readProactiveMailEvidence(f.db, scope)).toEqual({ status: 'ok', sources: [] })
      expect(ports.detail).not.toHaveBeenCalled()
    } finally { await f.db.destroy() }
  })

  it('accepts an exact quoted legacy text receipt tied to its requested mail reference', async () => {
    const f = fixture({ observations: [], reads: [{ args: { domain: 'email', read_mode: 'detail', record_ref: ref },
      result: { tool_result: `Mail text: ${quote}` } }] })
    try {
      expect(await readProactiveMailEvidence(f.db, scope)).toMatchObject({ status: 'ok', sources: [{ object: { object_id: messageId } }] })
    } finally { await f.db.destroy() }
  })

  it('uses broker server provenance, not arbitrary references embedded in content', async () => {
    const f = fixture({ observations: [], brokers: [{ result_json: { result: { provenance: { source_refs: [ref] },
      records: [{ body_preview: `${quote} Text includes ${ref2}` }] } } }] })
    try {
      expect(await readProactiveMailEvidence(f.db, scope)).toMatchObject({ status: 'ok', sources: [{ object: { object_id: messageId } }] })
      expect(ports.detail).toHaveBeenCalledTimes(1)
      const broker = f.queries.find(q => q.sql.includes('b_mail_evidence_brokers'))!
      expect(broker.sql).toContain("broker.status='completed'")
      expect(broker.sql).toContain('broker.completed_at <=')
      expect(broker.parameters).toEqual(expect.arrayContaining([tenantId, userId, runId, sessionId, stepId]))
    } finally { await f.db.destroy() }
  })

  it.each(['structured read', 'broker'])('does not authorize unseen body text from %s list/search source references', async shape => {
    const listing = { provenance: { source_refs: [ref] }, records: [{ ref, subject: 'TEST list metadata only' }] }
    const f = fixture({ observations: [], ...(shape === 'broker'
      ? { brokers: [{ result_json: { result: listing } }] }
      : { reads: [{ args: { domain: 'email', read_mode: 'list', record_ref: ref },
        result: { tool_result: JSON.stringify(listing) } }] }) })
    try {
      expect(await readProactiveMailEvidence(f.db, scope)).toEqual({ status: 'ok', sources: [] })
      expect(ports.detail).not.toHaveBeenCalled()
    } finally { await f.db.destroy() }
  })

  it('keeps a verified sender untrusted when its delivery tier is unknown', async () => {
    const f = fixture({ observations: [{ source_ref: ref }] })
    try {
      expect(await readProactiveMailEvidence(f.db, scope)).toMatchObject({ status: 'ok',
        sources: [{ trustTier: 'untrusted', snapshot: { sender_authentication: 'verified', tier: null, trust_tier: 'untrusted' } }] })
    } finally { await f.db.destroy() }
  })

  it('ignores mail-shaped strings in wake prose and tool result bodies without server source selection', async () => {
    const f = fixture({ observations: [{ content: `${ref} ${quote}`, source_ref: 'chat_message:55555555-5555-4555-8555-555555555555' }],
      reads: [{ args: { domain: 'web' }, result: { tool_result: `${ref} ${quote}` } }] })
    try {
      expect(await readProactiveMailEvidence(f.db, scope)).toEqual({ status: 'ok', sources: [] })
      expect(ports.detail).not.toHaveBeenCalled()
    } finally { await f.db.destroy() }
  })

  it.each([
    ['missing or foreign reference', null], ['NoAI reference', { ...policy, no_ai_usage: true }],
    ['deleted reference', { ...policy, deleted_at: observedAt }], ['restricted reference', { ...policy, visibility_scope: 'restricted' }],
    ['audit-only reference', { ...policy, visibility_scope: 'audit_only' }],
  ])('denies %s before canonical content access', async (_name, policies) => {
    const f = fixture({ policies })
    try {
      expect(await readProactiveMailEvidence(f.db, scope)).toEqual({ status: 'ok', sources: [] })
      expect(ports.detail).not.toHaveBeenCalled()
      const q = f.queries.find(q => q.sql.includes('from "object_ref"'))!
      expect(q.parameters).toEqual(expect.arrayContaining([tenantId, 'email_message', messageId]))
    } finally { await f.db.destroy() }
  })

  it.each([
    ['missing', undefined], ['deleted', { sourceHash, noAiUsage: false, deleted: true }],
    ['NoAI', { sourceHash, noAiUsage: true, deleted: false }],
    ['changed native generation', { sourceHash: 'b'.repeat(64), noAiUsage: false, deleted: false }],
  ])('rejects %s canonical source identity before reading its body', async (_name, native) => {
    const f = fixture()
    ports.identity.mockResolvedValue(native)
    try {
      expect(await readProactiveMailEvidence(f.db, scope)).toEqual({ status: 'ok', sources: [] })
      expect(ports.detail).not.toHaveBeenCalled()
      expect(ports.identity).toHaveBeenCalledWith({ tenantId, sourceObjectId: messageId })
    } finally { await f.db.destroy() }
  })

  it('cannot convert a current mailbox access denial into evidence', async () => {
    const f = fixture()
    ports.detail.mockResolvedValue({ message: null, continuation_token: null })
    try { expect(await readProactiveMailEvidence(f.db, scope)).toEqual({ status: 'ok', sources: [] }) }
    finally { await f.db.destroy() }
  })

  it('requires every explicitly referenced notebook mail to be currently readable', async () => {
    const f = fixture({ observations: [], terminal: [{ source_ref: ref, tier: 3 }],
      policies: query => query.parameters.includes(messageId2) ? [] : [policy] })
    try {
      expect(await readProactiveMailEvidence(f.db, { ...scope, stepId: undefined, quote: undefined, selectedRefs: [ref, ref2] }))
        .toEqual({ status: 'rejected', reason: 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED' })
      expect(ports.detail).toHaveBeenCalledTimes(1)
      const terminal = f.queries.find(q => q.sql.includes('b_mail_evidence_terminal_wake'))!
      expect(terminal.sql).toContain('run.finished_at IS NOT NULL')
      expect(terminal.parameters).toEqual(expect.arrayContaining([tenantId, userId, runId, sessionId, turnId]))
    } finally { await f.db.destroy() }
  })

  it.each([
    { name: 'keeps both copies of the same quoted message', internetId: null, header: 'copy@example.test', accepted: true },
    { name: 'rejects the same quote in different messages', internetId: 'other@example.test', header: 'copy@example.test', accepted: false },
    { name: 'rejects an ambiguous quote when one message ID is missing', internetId: null, header: null, accepted: false },
  ])('quoted message identity: $name', async ({ internetId, header, accepted }) => {
    const f = fixture({
      observations: [{ source_ref: ref2, tier: 2 }, { source_ref: ref, tier: 2 }],
      messageIds: [
        { id: messageId2, message_id_header: header, internet_message_id: internetId },
        { id: messageId, message_id_header: null, internet_message_id: '<Copy@example.test>' },
      ],
    })
    ports.detail.mockImplementation(async ({ messageRef }: { messageRef: string }) => page(undefined, { ref: messageRef, message_id: messageRef.slice(14) }))
    try {
      const result = await readProactiveMailEvidence(f.db, scope)
      if (accepted)
        expect(result.status === 'ok' && result.sources.map(source => source.object.object_id)).toEqual([messageId, messageId2])
      else
        expect(result).toEqual({ status: 'rejected', reason: 'MAIL_QUOTE_SOURCE_AMBIGUOUS' })
      const queries = f.queries.filter(q => q.sql.includes('SELECT id, message_id_header, internet_message_id'))
      expect(queries).toHaveLength(1)
      expect(queries[0]?.sql).toContain('WHERE tenant_id = $1::uuid AND id = ANY($2::uuid[])')
      expect(queries[0]?.parameters).toEqual([tenantId, [messageId, messageId2]])
    } finally { await f.db.destroy() }
  })

  it('includes tenant, actor, run, session and turn fences in the emitted runtime selection SQL', async () => {
    const f = fixture({ observations: [] })
    try {
      await readProactiveMailEvidence(f.db, scope)
      const wake = f.queries.find(q => q.sql.includes('b_mail_evidence_wake'))!
      expect(wake.sql).toContain('turn.tenant_id=wake.tenant_id')
      expect(wake.sql).toContain('turn.active_run_id=')
      expect(wake.sql).toContain('turn.requested_by_user_id=')
      expect(wake.sql).toContain("wake.event_payload->>'chat_turn_id'=turn.id::text")
      expect(wake.parameters).toEqual(expect.arrayContaining([tenantId, userId, runId, sessionId, turnId]))
      expect(f.queries.every(q => !/INSERT|UPDATE|DELETE/iu.test(q.sql))).toBe(true)
    } finally { await f.db.destroy() }
  })

  it('carries mail trust and snapshot into the governed evidence context without changing its policy', async () => {
    const f = fixture({ qualification: null })
    try {
      const result = await readProactiveMailEvidence(f.db, scope)
      if (result.status !== 'ok') throw new Error('Expected canonical source')
      const source = result.sources[0]!
      const context = { sourceVersion: '4', sourceHash, observedAt, sourceRole: 'derivation', policyVersion: 1,
        policySnapshot: { no_ai_usage: false, source_hash: sourceHash }, exists: true, visible: true, deleted: false,
        noAiUsage: false, sensitivity: 'internal', trustTier: 'system', visibilityScope: 'scope', allowedUse: ['memory'] } as const
      expect(proactiveMailSourceContext(context, source)).toMatchObject({ trustTier: 'untrusted', sourceHash, sourceVersion: '4',
        policySnapshot: { no_ai_usage: false, source_hash: sourceHash, mail: {...source.snapshot,mail_id:messageId,run_id:runId,
          sender_name:'Alpenlicht TEST',sender_email:'newsletter@example.test',mail_date:'2026-11-07T19:00:00.000Z',origin:'proactive_wake'} } })
      expect(proactiveMailSourceContext({ ...context, sourceHash: 'b'.repeat(64) }, source)).toBeUndefined()
      expect(proactiveMailSourceContext({ ...context, noAiUsage: true }, source)?.visible).toBe(false)
    } finally { await f.db.destroy() }
  })
})


describe('memory-pass native derivation from server delta scopes (offline)', () => {
  // Persisted R75/R77 TEST identities only. All queries and policy states are replayed
  // with recording Kysely; no live DB, mailbox, model or provider is contacted.
  const authority = (sources = replay.r75.sources) => ({ source: sources.at(-1)!, sourceScopes: sources,
    preparedJobId: stepId, workerId: 'offline-replay', leaseGeneration: 1 })
  it.each(['r75','r77'] as const)('replays %s with a readable native source; old receipt keeps its own run', async name => {
    const saved = replay[name], original = saved.sources[0]!, nativeRef = `email_message:${saved.mailId}`
    const f = fixture({observations: [], readRun: original.sourceRunId,
      reads: [{args:{},result:{tool_result:{provenance:{source_refs:[nativeRef]}}}}]})
    ports.detail.mockResolvedValue(page('TEST source text', {ref:nativeRef,message_id:saved.mailId}))
    try {
      const result = await readMemoryPassMailEvidence(f.db, authority(saved.sources))
      expect(result.status).toBe('ok')
      if (result.status !== 'ok') return
      expect(result.sources).toHaveLength(1)
      expect(result.sources[0]).toMatchObject({object:{object_id:saved.mailId},snapshot:{run_id:original.sourceRunId,source_run_ids:[original.sourceRunId]}})
      expect(proactiveMailEvidenceRef(result.sources[0]!).object.object_id).toBe(saved.mailId)
      const bindings=f.queries.filter(q=>q.sql.includes('memory_pass_mail_source_binding'))
      expect(bindings).toHaveLength(saved.sources.length)
      expect(bindings[0]!.sql).toContain('reply.agent_session_run_id=answer.id')
      expect(bindings[0]!.sql).toContain('turn.requested_by_user_id=')
      expect(bindings[0]!.sql).toContain('(answer.started_at,answer.id)<=')
    } finally {await f.db.destroy()}
  })
  it('does not derive a mail from model-shaped UUIDs or requested refs', async () => {
    const f=fixture({observations:[],readRun:replay.r75.sources[0]!.sourceRunId,reads:[{args:{message_ref:ref},result:{tool_result:{text:ref}}}]})
    try {expect(await readMemoryPassMailEvidence(f.db,authority())).toEqual({status:'ok',sources:[]});expect(ports.detail).not.toHaveBeenCalled()}
    finally {await f.db.destroy()}
  })
  it('ignores a successful receipt from a run outside the supplied delta scopes', async () => {
    const f=fixture({observations:[],readRun:runId,reads:[{args:{},result:{tool_result:{provenance:{source_refs:[ref]}}}}]})
    try {expect(await readMemoryPassMailEvidence(f.db,authority())).toEqual({status:'ok',sources:[]});expect(ports.detail).not.toHaveBeenCalled()}
    finally {await f.db.destroy()}
  })
  it.each(['tenantId','requestedByUserId','threadId','sessionId'] as const)('rejects a foreign %s before reading native mail', async field => {
    const scopes=structuredClone(replay.r75.sources);scopes[0]![field]=messageId2
    const f=fixture({observations:[]})
    try {expect(await readMemoryPassMailEvidence(f.db,authority(scopes))).toEqual({status:'rejected',reason:'MEMORY_PASS_DELTA_SOURCE_MISMATCH'});expect(ports.detail).not.toHaveBeenCalled()}
    finally {await f.db.destroy()}
  })
  it('rejects lost/forged run-turn-reply binding before receipt lookup', async () => {
    const f=fixture({bindingLost:true})
    try {expect(await readMemoryPassMailEvidence(f.db,authority())).toEqual({status:'rejected',reason:'MEMORY_PASS_DELTA_SOURCE_UNAVAILABLE'});expect(f.queries).toHaveLength(1)}
    finally {await f.db.destroy()}
  })
  it.each([{...policy,no_ai_usage:true},{...policy,deleted_at:observedAt},null])('R75 revoked/deleted/missing source produces no native claim (%j)',async policies=>{
    const f=fixture({observations:[],readRun:replay.r75.sources[0]!.sourceRunId,policies,
      reads:[{args:{},result:{tool_result:{provenance:{source_refs:[ref]}}}}]})
    try {expect(await readMemoryPassMailEvidence(f.db,authority())).toEqual({status:'ok',sources:[]});expect(ports.detail).not.toHaveBeenCalled()}
    finally {await f.db.destroy()}
  })
  it.each(['reject','quarantine','impersonation'])('keeps %s denial from a historical source',async reason=>{
    const f=fixture({observations:[{source_ref:ref}],qualification:{auth_summary_json:{verdict:'unavailable'},
      gate_decision:reason==='quarantine'?'quarantine':'keep_low',rspamd_action:reason==='reject'?'reject':'no action',
      reason_codes_json:reason==='impersonation'?['impersonation_suspect']:[]}})
    try {expect(await readMemoryPassMailEvidence(f.db,authority())).toEqual({status:'rejected',reason:reason==='reject'?'MAIL_HARD_REJECTED':reason==='quarantine'?'MAIL_QUARANTINED':'MAIL_IMPERSONATION_SUSPECT'})}
    finally {await f.db.destroy()}
  })
  it('deduplicates native mail while retaining both original run identities',async()=>{
    const f=fixture({observations:[{source_ref:ref}]})
    try {const r=await readMemoryPassMailEvidence(f.db,authority());expect(r.status).toBe('ok');if(r.status==='ok'){
      expect(r.sources).toHaveLength(1);expect(r.sources[0]!.snapshot.source_run_ids).toEqual(replay.r75.sources.map(s=>s.sourceRunId).sort())
    }} finally {await f.db.destroy()}
  })
})


describe('memory-pass evidence prepared before the lease-row write lock',()=>{
 const current={tenantId,requestedByUserId:userId,threadId:sessionId,sessionId,sourceRunId:runId,turnId,userMessageId:stepId,replyMessageId:messageId}
 const prior={...current,sourceRunId:'11111111-2222-4222-8222-111111111111',turnId:'22222222-3333-4333-8333-222222222222',userMessageId:'33333333-4444-4444-8444-333333333333',replyMessageId:'44444444-5555-4555-8555-444444444444'}
 const authority={source:current,sourceScopes:[prior,current],preparedJobId:stepId,workerId:'TEST lease writer',leaseGeneration:1}
 const transaction=(db:unknown)=>Object.defineProperty(db,'isTransaction',{value:true,configurable:true})
 it('keeps all source scopes and rechecks pinned identities without canonical-body/receipt replay',async()=>{
  const f=fixture()
  try{
   const ticket=await prepareMemoryPassMailEvidence(f.db,authority)
   const details=ports.detail.mock.calls.length
   expect(details).toBe(2)
   transaction(f.db)
   const before=f.queries.length
   const result=await revalidatePreparedMemoryPassMailEvidence(f.db,authority,ticket)
   expect(result.status).toBe('ok');expect(ports.detail).toHaveBeenCalledTimes(details)
   const final=f.queries.slice(before)
   expect(final.filter(q=>q.sql.includes('memory_pass_mail_source_binding'))).toHaveLength(2)
   expect(final.some(q=>q.sql.includes('b_mail_evidence_reads')||q.sql.includes('b_mail_evidence_wake')||q.sql.includes('b_mail_evidence_brokers'))).toBe(false)
   expect(final.some(q=>q.sql.includes('FOR SHARE OF answer,turn,thread,reply,current_run'))).toBe(true)
   const locked=f.queries.length
   expect(await revalidatePreparedMemoryPassMailEvidence(f.db,authority,ticket)).toBe(result)
   expect(f.queries).toHaveLength(locked)
  }finally{await f.db.destroy()}
 })
 it('rejects a forged preparation or a changed worker generation before looking up sources',async()=>{
  const f=fixture()
  try{
   const ticket=await prepareMemoryPassMailEvidence(f.db,authority)
   transaction(f.db);const before=f.queries.length
   expect(await revalidatePreparedMemoryPassMailEvidence(f.db,authority,{} as never)).toEqual({status:'rejected',reason:'MEMORY_PASS_MAIL_PREPARATION_INVALID'})
   expect(await revalidatePreparedMemoryPassMailEvidence(f.db,{...authority,leaseGeneration:2},ticket)).toEqual({status:'rejected',reason:'MEMORY_PASS_MAIL_PREPARATION_INVALID'})
   expect(f.queries).toHaveLength(before)
  }finally{await f.db.destroy()}
 })
 it.each(['binding','prior_message','scope_policy','mail_access','native_hash','qualification','grant_revoke'] as const)(
  'denies a changed or revoked source after preparation: %s',async changed=>{
   const options:Fixture={}
   const f=fixture(options)
   try{
    const ticket=await prepareMemoryPassMailEvidence(f.db,authority)
    transaction(f.db)
    if(changed==='binding')options.bindingLost=true
    if(changed==='prior_message')options.blockedScopeMessageId=prior.userMessageId
    if(changed==='scope_policy')options.blockedScopePolicy=true
    if(changed==='mail_access')options.sourceLockLost=true
    if(changed==='native_hash')ports.identity.mockResolvedValue({sourceHash:'b'.repeat(64),noAiUsage:false,deleted:false})
    if(changed==='grant_revoke'){options.sourceOwnerId='55555555-6666-4666-8666-555555555555';options.grantRevokedAfterSourceLock=true}
    if(changed==='qualification')options.qualification={auth_summary_json:{verdict:'failed'},reason_codes_json:[]}
    const result=await revalidatePreparedMemoryPassMailEvidence(f.db,authority,ticket)
    expect(result.status).toBe('rejected')
   }finally{await f.db.destroy()}
  })
})
