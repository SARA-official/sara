import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import outlook from '../__fixtures__/mail-thread-177/outlook.json'
import { projectEmailSpeakerView } from '../EmailMessageSpeakerView'
import { segmentEmail } from '../EmailThreadSegmenter'
import { PreparedObjectRegistrationService } from '../prepared-metadata/PreparedObjectRegistrationService'
import { PreparedObjectMetadataService } from '../prepared-metadata/PreparedObjectMetadataService'
import { EmailSemanticMetadataHandoffService } from '../atomic-units/EmailSemanticMetadataHandoffService'
import { KyselyPreparedAtomicUnitEmailSourceRepository } from './KyselyPreparedAtomicUnitEmailSourceRepository'

const ports = vi.hoisted(() => ({
  readCurrent: vi.fn(),
  project: vi.fn(),
  originals: vi.fn(),
  batch: vi.fn(),
  persist: vi.fn(),
  canonical: vi.fn(),
  prechecked: vi.fn(),
  verdict: vi.fn(),
  admission: vi.fn(),
  compatible: vi.fn(),
}))
vi.mock('../../ai-employees/canonical/promptContext', () => ({
  loadCanonicalPromptPreferences: async () => ({ user_language: { primary_language: 'en' } }),
}))
vi.mock('../semantic-memory/admission/SemanticSourceAdmissionService', () => ({
  createSemanticSourceAdmissionService: () => ({ read: ports.admission }),
}))
vi.mock('./EmailAtomicUnitSettingsPolicyCompatibility', () => ({
  emailAtomicUnitPolicyCompatible: ports.compatible,
}))
vi.mock('../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository', () => ({
  KyselyEmailMessageSemanticSourceRepository: class {
    readCurrentIdentity = ports.canonical
  },
}))
vi.mock('./KyselyPreparedAtomicUnitEmailParticipantRepository', () => ({
  KyselyPreparedAtomicUnitEmailParticipantRepository: class {
    async load() {
      return []
    }
  },
}))
vi.mock('../EmailMessageSpeakerViewService', async (original) => ({
  ...(await original<typeof import('../EmailMessageSpeakerViewService')>()),
  EmailMessageSpeakerViewService: class {
    readCurrent = ports.readCurrent
    project = ports.project
    // The thread read is one batch per mailbox; the shared mock still records each target's lookup.
    loadOriginalsBatch = async (scope: object, targets: readonly object[]) => {
      ports.batch(scope, targets)
      const results = await Promise.all(targets.map(target => ports.originals({ ...scope, ...target })))
      return { addressRoles: results[0].addressRoles, originalsByTarget: results.map(result => result.originals) }
    }
    persistCurrentSource = ports.persist
  },
}))
vi.mock('../atomic-units/ContactMailEnrichmentContracts', async (original) => ({
  ...(await original<typeof import('../atomic-units/ContactMailEnrichmentContracts')>()),
  contactMailEnrichmentActivation: () => new Date('2026-01-01T00:00:00Z'),
}))
vi.mock('../atomic-units/EmailInboundGateVerdictReader', () => ({
  EMAIL_KNOWLEDGE_NOT_PRECHECKED: 'EMAIL_MESSAGE_NOT_PRECHECKED',
  KyselyEmailInboundGateVerdictReader: class {
    readKnowledgePrecheck = ports.prechecked
    read = ports.verdict
  },
}))

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const messageId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const userId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const accountId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const objectRefId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const sourceHash = 'f'.repeat(64)
const rawHash = '1'.repeat(64)
const input = {
  tenant_id: tenantId,
  object_type: 'email_message' as const,
  object_id: messageId,
  object_ref_id: objectRefId,
  source_hash: sourceHash,
}
const projection = projectEmailSpeakerView(segmentEmail(outlook.input), {
  addressRoles: new Map([['alice@work.invalid', 'own']]),
})
const stored = {
  ...projection,
  id: '11111111-1111-4111-8111-111111111111',
  email_message_id: messageId,
  source_hash: rawHash,
  segments: projection.segments.map((segment, index) => ({
    ...segment,
    id: `22222222-2222-4222-8222-${String(index).padStart(12, '0')}`,
  })),
}
const clean = 'Legacy clean preparation remains canonical and untouched.'
function fixture(overrides: Record<string, unknown> = {}, identity?: { registered: boolean; messageBlocked?: boolean; threadBlocked?: boolean; threadDeleted?: boolean }, extraRows: Record<string, unknown>[] = []) {
  const row = {
    id: messageId,
    user_id: userId,
    source_account_id: accountId,
    source_object_id: 'provider-message',
    source_provider: 'imap',
    thread_id: '33333333-3333-4333-8333-333333333333',
    from_email_norm: 'ben@reply.invalid',
    from_name: 'Ben Example',
    to_emails_norm: ['alice@work.invalid'],
    cc_emails_norm: [],
    bcc_emails_norm: [],
    subject: 'Context subject',
    language: 'en',
    body_text: clean,
    body_clean_text: clean,
    body_html: outlook.input.bodyHtml,
    body_hash: createHash('sha256').update(clean).digest('hex'),
    direction: 'inbound',
    source_hash: sourceHash,
    source_version: 17,
    object_ref_id: objectRefId,
    speaker_source_hash: rawHash,
    received_at: new Date(outlook.input.sentAt),
    sent_at: new Date(outlook.input.sentAt),
    ingested_at: new Date(outlook.input.sentAt),
    source_observed_at: new Date(outlook.input.sentAt),
    in_reply_to: null,
    references: [],
    ...overrides,
  }
  const recording = createRecordingKysely((index) => {
    const query = recording.queries[index].sql
    const rows = [row, ...extraRows.map(extra => ({ ...row, ...extra }))]
    if (query.includes('from "email_message" as "message"')) return rows
    if (identity) {
      if (query.includes('from "email_message"')) return rows
      if (query.includes('from "email_thread"')) return identity.threadDeleted ? [] : [{ id: row.thread_id, user_id: userId }]
      if (query.includes('from "object_ref"') && recording.queries[index].parameters.includes('email_thread')) {
        return identity.threadBlocked ? [{ no_ai_usage: true, deleted_at: null }] : identity.registered
          ? [{ id: '44444444-4444-4444-8444-444444444444', no_ai_usage: false, deleted_at: null }] : []
      }
      if (query.includes('from "object_ref"') && identity.messageBlocked) return []
    }
    if (query.includes('from "object_ref"')) return [{ id: '44444444-4444-4444-8444-444444444444' }]
    return []
  })
  const repository = new KyselyPreparedAtomicUnitEmailSourceRepository(recording.db)
  vi.spyOn(repository as any, 'loadOptionalThreadContext').mockResolvedValue(undefined)
  return { ...recording, repository }
}
beforeEach(() => {
  vi.resetAllMocks()
  ports.verdict.mockResolvedValue('keep')
  ports.admission.mockResolvedValue({ admitted: true })
  ports.compatible.mockResolvedValue(true)
  ports.prechecked.mockResolvedValue(true)
  ports.canonical.mockResolvedValue({ sourceHash, noAiUsage: false, deleted: false })
  ports.readCurrent.mockResolvedValue(stored)
  ports.project.mockResolvedValue(projection)
  ports.originals.mockResolvedValue({
    addressRoles: new Map([['alice@work.invalid', 'own']]),
    originals: outlook.input.originals,
  })
})

describe('claimed mail assessment thread identity', () => {
  it('loads a final-drop job, registers its thread identity, and hydrates assessment-only without knowledge evidence', async () => {
    ports.verdict.mockResolvedValue('drop')
    ports.prechecked.mockResolvedValue(false)
    const identity = { registered: false }
    const { repository, db, queries } = fixture({}, identity)
    const register = vi.spyOn(PreparedObjectMetadataService.prototype, 'registerObjectRef')
      .mockImplementation(async () => { identity.registered = true; return '44444444-4444-4444-8444-444444444444' as any })
    const handoff = vi.spyOn(EmailSemanticMetadataHandoffService.prototype, 'ensure').mockResolvedValue(false)
    const generation = { sourceFamily: 'email_message', objectRefId, sourceObjectId: messageId,
      sourceHash, sourceVersion: '17', admissionPolicyRevision: 'revision', admissionPolicyHash: 'hash' }
    vi.spyOn(repository as any, 'readClaimRow').mockResolvedValue({ id: messageId, tenant_id: tenantId, metrics_json: {} })
    vi.spyOn(repository as any, 'buildGeneration').mockResolvedValue(generation)
    try {
      expect(await repository.loadClaimed({ tenantId, preparedJobId: messageId, workerId: 'test', leaseGeneration: 1 }))
        .toMatchObject({ sourceGeneration: generation })
      expect(register).toHaveBeenCalledTimes(1)
      expect(register).toHaveBeenCalledWith(expect.objectContaining({
        tenantId, objectType: 'email_thread', objectId: '33333333-3333-4333-8333-333333333333',
      }))
      expect(ports.compatible).toHaveBeenCalledWith(db, expect.objectContaining({ current: { admitted: true } }))
      expect(await repository.buildForJob(input as any)).toMatchObject({ state: 'ready', source: {
        expectedIndependenceGroupId: expect.any(String), evidenceBases: [],
        context: { metadata: { assessment_only: true }, assessmentInput: { untrustedText: clean } },
      } })
      expect(ports.persist).not.toHaveBeenCalled()
      const protectedReads = queries.filter(q => q.sql.includes('from "object_ref"'))
      expect(protectedReads.every(q => q.parameters.includes(tenantId))).toBe(true)
      expect(protectedReads.some(q => q.sql.includes('"no_ai_usage" =') && q.sql.includes('"deleted_at" is null'))).toBe(true)
    } finally { register.mockRestore(); handoff.mockRestore(); await db.destroy() }
  })

  it.each([
    ...['drop', 'quarantine', 'review_fallback', 'bulk'].map(verdict => ({ verdict, purpose: undefined, allowed: false })),
    { verdict: 'keep', purpose: undefined, allowed: true },
    { verdict: 'not_applicable', purpose: undefined, allowed: true },
    { verdict: 'pending', purpose: 'assessment', allowed: false },
    { verdict: undefined, purpose: 'assessment', allowed: false },
    { verdict: 'drop', purpose: 'assessment', messageBlocked: true, allowed: false },
    { verdict: 'drop', purpose: 'assessment', threadBlocked: true, allowed: false },
    { verdict: 'drop', purpose: 'assessment', threadDeleted: true, allowed: false },
  ])('preserves identity fences: %j', async ({ verdict, purpose, allowed, ...blocked }) => {
    ports.verdict.mockResolvedValue(verdict)
    const { db } = fixture({}, { registered: false, ...blocked })
    const register = vi.spyOn(PreparedObjectMetadataService.prototype, 'registerObjectRef').mockResolvedValue('ref' as any)
    try {
      expect(await new PreparedObjectRegistrationService(db).ensureEmailThreadIdentityForMessage(
        tenantId, messageId, purpose as 'assessment' | undefined)).toBe(allowed)
      expect(register).toHaveBeenCalledTimes(allowed ? 1 : 0)
    } finally { register.mockRestore(); await db.destroy() }
  })

  it('does not register identity when current admission is incompatible', async () => {
    const { repository, db } = fixture()
    ports.compatible.mockResolvedValue(false)
    vi.spyOn(repository as any, 'readClaimRow').mockResolvedValue({ id: messageId, tenant_id: tenantId, metrics_json: {} })
    vi.spyOn(repository as any, 'buildGeneration').mockResolvedValue({ sourceFamily: 'email_message', objectRefId, sourceObjectId: messageId })
    const ensure = vi.spyOn(PreparedObjectRegistrationService.prototype, 'ensureEmailThreadIdentityForMessage')
    const handoff = vi.spyOn(EmailSemanticMetadataHandoffService.prototype, 'ensure').mockResolvedValue(false)
    try {
      await repository.loadClaimed({ tenantId, preparedJobId: messageId, workerId: 'test', leaseGeneration: 1 })
      expect(ensure).not.toHaveBeenCalled()
    } finally { ensure.mockRestore(); handoff.mockRestore(); await db.destroy() }
  })
})

describe('prepared email canonical speaker source', () => {
  it.each([
    { body_hash: null, body_clean_text: null, body_text: null, body_html: '<p>SVS: Abholung bis morgen.</p>' },
    { body_hash: null, body_clean_text: null, body_text: null, body_html: '<p></p>' },
    { is_auto_generated: true },
  ])('keeps unavailable bodies and machine mail assessment-only: %j', async overrides => {
    if (overrides.is_auto_generated) ports.prechecked.mockResolvedValue(false)
    const { repository, db } = fixture(overrides)
    const result = await repository.buildForJob(input as any)
    expect(result).toMatchObject({ state: 'ready', source: { evidenceBases: [],
      context: { assessmentInput: { untrustedText: expect.any(String) }, metadata: { assessment_only: true, summary_language: 'English' } } } })
    expect(ports.persist).not.toHaveBeenCalled()
    if (result?.state === 'ready') expect(result.source.context.contactEnrichmentSources).toBeUndefined()
    await db.destroy()
  })

  it.each(['inbound', 'outbound'])('keeps unprechecked %s mail assessment-only, with current text and no knowledge/contact evidence', async direction => {
    ports.prechecked.mockResolvedValue(false)
    const { repository, db } = fixture({ direction })
    const result = await repository.buildForJob(input as any)
    expect(result).toMatchObject({ state: 'ready', source: { evidenceBases: [], context: {
      assessmentInput: { untrustedText: clean }, metadata: { assessment_only: true,
        knowledge_exclusion: 'EMAIL_MESSAGE_NOT_PRECHECKED', knowledge_exclusion_reason: 'nicht vorgeprüft' },
    } } })
    expect(ports.prechecked).toHaveBeenCalledWith({ tenantId, messageId })
    expect(ports.readCurrent).not.toHaveBeenCalled()
    expect(ports.persist).not.toHaveBeenCalled()
    if (result?.state === 'ready') expect(result.source.context.contactEnrichmentSources).toBeUndefined()
    await db.destroy()
  })

  it('creates missing speaker storage through the fenced write path and never exposes legacy flat text as evidence/contact data', async () => {
    ports.readCurrent.mockResolvedValueOnce(null).mockResolvedValue(stored)
    ports.persist.mockResolvedValue({ id: stored.id, view_hash: stored.view_hash })
    const { repository, queries, db } = fixture()
    const result = await repository.buildForJob(input as any)
    if (result?.state !== 'ready')
      throw new Error(`expected prepared source: ${JSON.stringify(result)}`)
    expect(result.source.context.metadata.summary_language).toBe('English')
    expect(queries.find(query => query.sql.includes('from "email_message" as "message"'))?.sql).toContain('"message"."body_clean_text"')
    expect(ports.persist).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        userId,
        sourceAccountId: accountId,
        emailId: messageId,
        sourceHash: rawHash,
        view: projection,
      })
    )
    expect(ports.readCurrent).toHaveBeenCalledWith(
      expect.objectContaining({ userId, sourceAccountId: accountId, segmentsVersion: 3 })
    )
    expect(
      result.source.evidenceBases.every(
        (basis) =>
          basis.evidence.kind === 'text_span' &&
          basis.evidence.segmentRef.object_type === 'email_message_segment' &&
          basis.evidence.sourceHash === sourceHash
      )
    ).toBe(true)
    expect(result.source.evidenceBases.map((basis) => basis.promptText).join('')).not.toContain(
      clean
    )
    expect(result.source.context.subject).toBe('Context subject')
    expect(result.source.context.contactEnrichmentSources?.[0]).toMatchObject({
      sourceHash,
      sourceVersion: '17',
      senderAddress: 'ben@reply.invalid',
    })
    expect(result.source.context.contactEnrichmentSources?.[0].untrustedText).toContain(
      'Ben Example'
    )
    expect(result.source.context.contactEnrichmentSources?.[0].untrustedText).not.toContain(
      'Alice Example'
    )
    expect(queries.some((query) => query.sql.includes('source_text_segment'))).toBe(false)
    expect(queries.some((query) => query.sql.startsWith('update "email_message"'))).toBe(false)
    await db.destroy()
  })

  it('reads the originals of a multi-mailbox thread with one batch per mailbox, in message order', async () => {
    const otherAccount = '99999999-9999-4999-8999-999999999999'
    const { repository, db } = fixture({ id: messageId }, { registered: true }, [
      { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01', source_object_id: 'm2', source_account_id: otherAccount },
      { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02', source_object_id: 'm3', sent_at: null, received_at: null, ingested_at: null },
    ])
    try {
      const built = await repository.buildForJob({ ...input, object_type: 'email_thread', object_id: '33333333-3333-4333-8333-333333333333' } as any)
      if (built?.state !== 'ready') throw new Error(JSON.stringify(built))
      const calls = ports.batch.mock.calls as [{ sourceAccountId: string }, { sourceObjectId: string }[]][]
      expect(calls.map(([scope]) => scope.sourceAccountId).sort()).toEqual([accountId, otherAccount].sort())
      expect(calls.flatMap(([, targets]) => targets.map(target => target.sourceObjectId)).sort())
        .toEqual(['m2', 'm3', 'provider-message'])
      expect(ports.originals).toHaveBeenCalledTimes(3)
    } finally { await db.destroy() }
  })

  it('assesses HTML-only sources without claiming that their knowledge body is prepared', async () => {
    const { repository, db } = fixture({ body_hash: null, body_text: null, body_clean_text: null })
    expect(await repository.buildForJob(input as any)).toMatchObject({
      state: 'ready', source: { evidenceBases: [], context: { metadata: { assessment_only: true } } },
    })
    expect(ports.readCurrent).not.toHaveBeenCalled()
    expect(ports.persist).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('does not use invalid views or a source snapshot that the fenced writer rejected', async () => {
    const { repository, db } = fixture()
    ports.readCurrent.mockResolvedValue({ ...stored, view_hash: 'corrupt' })
    expect(await repository.buildForJob(input as any)).toEqual({
      state: 'source_unavailable',
      code: 'EMAIL_MESSAGE_SPEAKER_VIEW_INVALID',
    })
    expect(ports.persist).not.toHaveBeenCalled()
    ports.readCurrent.mockResolvedValue(null)
    ports.persist.mockResolvedValue(null)
    expect(await repository.buildForJob(input as any)).toEqual({
      state: 'stale_reprocess_required',
      code: 'EMAIL_PREPARED_SOURCE_GENERATION_DRIFT',
    })
    await db.destroy()
  })

  it('never writes a missing speaker view during the read-only metadata prerequisite probe', async () => {
    ports.readCurrent.mockResolvedValue(null)
    const { repository, db } = fixture()
    expect(await repository.isMetadataPrerequisiteBlocking(input as any)).toBe(false)
    expect(ports.persist).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('preserves canonical no-AI refusal before reading speaker content', async () => {
    ports.canonical.mockResolvedValue({ sourceHash, noAiUsage: true, deleted: false })
    const { repository, db } = fixture()
    expect(await repository.buildForJob(input as any)).toBeNull()
    expect(ports.readCurrent).not.toHaveBeenCalled()
    expect(ports.persist).not.toHaveBeenCalled()
    await db.destroy()
  })
})
