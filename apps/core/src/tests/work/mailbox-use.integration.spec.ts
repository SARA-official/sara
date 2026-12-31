import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import { closeDatabase, getDatabase } from '../../config/database'
import { findEmailSummarySource, lockContactEnrichmentMessage, readTriagePreviewEmail, readWorkspaceMessageDetail } from '../../db/repositories/emailMessage'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { currentProactiveMailAssessmentSources } from '../../services/EmailMessageAssessmentRead'
import { PreparedRetrievalPipelineService } from '../../services/prepared-work/PreparedRetrievalPipelineService'
import { EmailOpenThreadJudgmentService } from '../../services/retrieval/EmailOpenThreadJudgment'
import { readChatMailboxes } from '../../services/chat/chatMailboxList'
import { EmailRetrievalGatewayService, ProcessingEmailRetrievalGatewayService } from '../../services/retrieval/EmailRetrievalGatewayService'
import { createProcessingReadAdapterRegistry } from '../../services/read-adapters/ReadAdapterRegistry'
import { ContactMailEnrichmentService } from '../../services/atomic-units/ContactMailEnrichmentService'
import { revalidateProactiveMailSource } from '../../services/chat/ProactiveMailEvidence'
import { PreparedChunkService } from '../../services/prepared-work/PreparedChunkService'
import { PreparedEmbeddingService } from '../../services/prepared-work/PreparedEmbeddingService'
import { PreparedRetrievalIndexService } from '../../services/prepared-work/PreparedRetrievalIndexService'
import { createSemanticSourceAdmissionService } from '../../services/semantic-memory/admission/SemanticSourceAdmissionService'
import { KyselyEmailMessageSemanticSourceRepository } from '../../services/semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import { admin, insert, newTenant, type Person, type Tenant } from './work-fixture'

/**
 * A person reads their own stored mail in every connection status; what SARA does with
 * stored mail on its own (model, index, judgment) sees connected mailboxes only.
 */
let tenant: Tenant
let owner: Person
const mail: Record<'active' | 'error' | 'revoked', string> = { active: '', error: '', revoked: '' }

async function seed(rows: Array<[string, Record<string, unknown>]>) {
  const connection = await admin.connect()
  try {
    await connection.query('BEGIN')
    await connection.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant.tenantId])
    for (const [table, row] of rows) {
      const keys = Object.keys(row)
      await connection.query(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row))
    }
    await connection.query('COMMIT')
  } catch (error) {
    await connection.query('ROLLBACK')
    throw error
  } finally {
    connection.release()
  }
}

/** Mailbox rows have triggers that ask for the tenant of the transaction, as the seed above does. */
async function setAccount(account: string, set: string) {
  const connection = await admin.connect()
  try {
    await connection.query('BEGIN')
    await connection.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant.tenantId])
    await connection.query(`UPDATE integration_account SET ${set} WHERE id = $1`, [account])
    await connection.query('COMMIT')
  } catch (error) {
    await connection.query('ROLLBACK')
    throw error
  } finally {
    connection.release()
  }
}

/** A registered mail names its owner and mailbox. */
async function setObjectSource(refId: string, account: string) {
  await admin.query('UPDATE object_ref SET owner_user_id = $1, source_account_id = $2 WHERE id = $3', [owner.userId, account, refId])
}

const asOwner = <T>(run: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId: tenant.tenantId, userId: owner.userId, tenantRole: 'user', isPlatformAdmin: false }, run)

beforeAll(async () => {
  tenant = await newTenant('TEST Mailbox use')
  owner = tenant.member
  for (const status of ['active', 'error', 'revoked'] as const) {
    const account = randomUUID(), thread = randomUUID(), message = randomUUID(), at = new Date(Date.UTC(2026, 11, 1))
    const own = { tenant_id: tenant.tenantId, user_id: owner.userId, source_provider: 'imap', source_account_id: account }
    await seed([
      ['integration_account', { id: account, tenant_id: tenant.tenantId, user_id: owner.userId, provider: 'imap', provider_account_id: account,
        account_email: `${status}@use.invalid`, account_label: status, status, enabled_products: '{}', capabilities: '{}' }],
      ['email_thread', { ...own, id: thread, source_object_id: thread, subject_norm: status, subject_canonical: status,
        message_count: 1, first_message_at: at, last_message_at: at, outbound_ratio: 0 }],
      ['email_message', { ...own, id: message, source_object_id: message, thread_id: thread, subject: status, subject_raw: status,
        from_email_norm: 'sender@use.invalid', body_clean_text: `Please answer ${status}.`, sent_at: at, received_at: at, direction: 'inbound' }],
    ])
    await insert('object_ref', { tenant_id: tenant.tenantId, object_type: 'email_message', object_id: message, source_hash: status })
    mail[status] = message
  }
})
afterAll(async () => { await closeDatabase(); await admin.end() })

it('reads all three, names the two without a connection, and reads only the connected one on its own', async () => {
  const input = () => ({ tenantId: tenant.tenantId, userId: owner.userId, participants: [], dateBasis: 'ingested_at' as const })
  const read = await asOwner(() => new EmailRetrievalGatewayService(getDatabase()).senderRecency(input()))
  expect(read.messages.map(row => row.message_id).sort()).toEqual(Object.values(mail).sort())
  expect(read.mailbox_scope.mail_not_connected).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'error@use.invalid' }),
    expect.objectContaining({ name: 'revoked@use.invalid', last_mail_vienna: '2026-12-01 01:00' }),
  ]))
  expect(read.coverage.negative_claims_allowed).toBe(false)
  const own = await asOwner(() => new ProcessingEmailRetrievalGatewayService(getDatabase()).senderRecency(input()))
  expect(own.messages.map(row => row.message_id)).toEqual([mail.active])
})

it('judges open threads with a model only for the connected mailbox', async () => {
  const evaluate = vi.fn(async () => ({ status: 'failed' }) as never)
  await asOwner(() => new EmailOpenThreadJudgmentService(getDatabase(), { evaluate }).judge({ tenantId: tenant.tenantId,
    userId: owner.userId, refs: Object.values(mail).map(id => `email_message:${id}`) }))
  expect(evaluate).toHaveBeenCalledTimes(1)
})

it('summarises, previews, proposes, prepares and enriches only mail of a connected mailbox', async () => {
  const scope = () => ({ tenantId: tenant.tenantId })
  const found = async (id: string) => asOwner(async () => ({
    summary: !!await findEmailSummarySource(scope(), owner.userId, id),
    preview: !!await readTriagePreviewEmail(scope(), owner.userId, id),
    proactive: (await currentProactiveMailAssessmentSources(getDatabase(), tenant.tenantId, owner.userId, [`email_message:${id}`])).size > 0,
    enrichment: !!await getDatabase().transaction().execute(db => lockContactEnrichmentMessage({ db, tenantId: tenant.tenantId,
      sourceObjectId: id, actorUserId: owner.userId })),
    prepared: (await new PreparedRetrievalPipelineService(getDatabase()).ensureArrival({ tenantId: tenant.tenantId,
      userId: owner.userId, objectType: 'email_message', objectId: id })
      // Past the mailbox gate the job asks for the speaker view, which this fixture does not build.
      .then(result => result.outcome !== 'blocked', (error: Error) => error.message === 'OUTPUT_MISSING_EMAIL_SPEAKER_VIEW')),
  }))
  expect(await found(mail.active)).toEqual({ summary: true, preview: true, proactive: true, enrichment: true, prepared: true })
  for (const id of [mail.error, mail.revoked]) {
    expect(await found(id)).toEqual({ summary: false, preview: false, proactive: false, enrichment: false, prepared: false })
  }
})

// Runs last: it adds a mailbox of its own.
it('dates the last mail of a disconnected mailbox that only has sent mail', async () => {
  const account = randomUUID(), thread = randomUUID(), at = new Date(Date.UTC(2026, 10, 5, 8, 30)), chat = randomUUID()
  const own = { tenant_id: tenant.tenantId, user_id: owner.userId, source_provider: 'imap', source_account_id: account }
  await seed([
    ['integration_account', { id: account, tenant_id: tenant.tenantId, user_id: owner.userId, provider: 'imap', provider_account_id: account,
      account_email: 'sent-only@use.invalid', account_label: 'sent-only', status: 'revoked', enabled_products: '{}', capabilities: '{}' }],
    ['email_thread', { ...own, id: thread, source_object_id: thread, subject_norm: 'sent', subject_canonical: 'sent',
      message_count: 1, first_message_at: at, last_message_at: at, outbound_ratio: 1 }],
    ['email_message', { ...own, id: randomUUID(), source_object_id: randomUUID(), thread_id: thread, subject: 'sent', subject_raw: 'sent',
      body_clean_text: 'Sent.', sent_at: at, direction: 'outbound' }],
  ])
  await insert('chat_threads', { id: chat, tenant_id: tenant.tenantId, owner_user_id: owner.userId, title: 'TEST', visibility: 'private' })
  const read = await asOwner(() => new EmailRetrievalGatewayService(getDatabase()).senderRecency({ tenantId: tenant.tenantId,
    userId: owner.userId, participants: [], dateBasis: 'ingested_at' }))
  expect(read.mailbox_scope.mail_not_connected).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'sent-only@use.invalid', last_mail_vienna: '2026-11-05 09:30' })]))
  const named = await asOwner(() => readChatMailboxes(getDatabase(), { tenantId: tenant.tenantId, userId: owner.userId, threadId: chat }))
  expect(named.find(box => box.name === 'sent-only')?.lastMailVienna).toBe('05.11.2026 09:30')
})

const ref = async (messageId: string) => (await admin.query<{ id: string; source_hash: string; source_version: string; visibility_scope: 'scope' | 'tenant' }>(
  `SELECT id, source_hash, source_version::text, visibility_scope FROM object_ref WHERE tenant_id = $1 AND object_id = $2`, [tenant.tenantId, messageId])).rows[0]!

it('refuses a queued chunk, index and embedding job, and proactive evidence, for mail of a mailbox in error', async () => {
  for (const status of ['error', 'revoked'] as const) {
    const source = await ref(mail[status])
    const job = { tenantId: tenant.tenantId, objectRefId: source.id, sourceHash: source.source_hash }
    for (const run of [
      () => new PreparedChunkService(getDatabase()).prepare(job),
      () => new PreparedRetrievalIndexService(getDatabase()).prepare(job),
      () => new PreparedEmbeddingService(getDatabase()).prepare(job),
    ]) await expect(asOwner(run)).rejects.toThrow('POLICY_SOURCE_UNAVAILABLE')
  }
  const evidence = async (id: string) => {
    const source = await ref(id)
    return asOwner(() => getDatabase().transaction().execute(db => revalidateProactiveMailSource(db,
      { tenantId: tenant.tenantId, userId: owner.userId }, { object: { object_id: id } as never, sourceHash: source.source_hash,
        sourceVersion: source.source_version, visibilityScope: source.visibility_scope, snapshot: {} } as never)))
  }
  expect(await evidence(mail.error)).toMatchObject({ reason: 'lock_failed' })
  expect(await evidence(mail.active)).not.toMatchObject({ reason: 'lock_failed' })
})

it('offers no formality excerpt from a mailbox that is not connected', async () => {
  const contact = (await insert('contact', { tenant_id: tenant.tenantId, first_name: 'To', last_name: 'TEST',
    contacts: JSON.stringify({ email: 'to@use.invalid' }) })).id
  const excerpts = async (status: 'active' | 'error') => {
    const account = (await admin.query<{ id: string }>('SELECT source_account_id AS id FROM email_message WHERE id = $1', [mail[status]])).rows[0]!.id
    // The source read before it is stubbed, so this decides on the sending mailbox alone.
    const source = vi.spyOn(KyselyEmailMessageSemanticSourceRepository.prototype, 'readForContactEnrichment').mockResolvedValue({
      user_id: owner.userId, direction: 'outbound', to_emails_norm: ['to@use.invalid'], source_account_id: account,
      from_email_norm: `${status}@use.invalid`, body_text: 'Liebe TEST', objectRefId: randomUUID(), source_hash: 'h', source_version: 1,
      updated_at: new Date(), sent_at: new Date() } as never)
    const reader = { contactSentRecency: async () => ({ messages: [{ message_id: mail[status] }], limitations: [],
      coverage: { has_more: false, continuation: { cursor: null } } }) as never }
    try {
      const result = await asOwner(() => new ContactMailEnrichmentService(getDatabase(), {} as never, reader).enrichContact({
        tenantId: tenant.tenantId, contactId: contact, selections: [],
        actorContext: { tenantId: tenant.tenantId, actorType: 'user', actorId: owner.userId } as never,
        evidenceContext: { threadId: randomUUID(), runId: randomUUID(), references: new Map() } }))
      return result.formalityEvidence?.sources.length
    } finally { source.mockRestore() }
  }
  expect(await excerpts('active')).toBe(1)
  expect(await excerpts('error')).toBe(0)
})

it('reads like a chat in a turn a person wrote and like processing in a run of its own', async () => {
  const agentId = tenant.agents.sara, chat = randomUUID()
  await insert('chat_threads', { id: chat, tenant_id: tenant.tenantId, owner_user_id: owner.userId, assigned_agent_id: agentId, visibility: 'private', title: 'TEST' })
  const session = (await insert('agent_session', { tenant_id: tenant.tenantId, id: randomUUID(), agent_id: agentId, session_type: 'chat',
    source_entity_type: 'chat_thread', source_entity_id: chat })).id
  const turn = async (role: 'user' | 'system') => {
    const message = (await insert('chat_messages', { id: randomUUID(), thread_id: chat, role, content: 'TEST', ai_context_enabled: true })).id
    return (await insert('chat_turn', { tenant_id: tenant.tenantId, id: randomUUID(), thread_id: chat, user_message_id: message,
      requested_by_user_id: owner.userId, agent_id: agentId, agent_session_id: session, status: 'completed' })).id
  }
  const listed = async (turnId: string | null) => (await runWithDatabaseTenantContext({ tenantId: tenant.tenantId, userId: owner.userId,
    tenantRole: 'user', isPlatformAdmin: false, canonicalAgentOperation: { tenantId: tenant.tenantId, userId: owner.userId, agentId,
      sessionId: session, runId: randomUUID(), threadId: chat, turnId, leaseOwner: null, leaseGeneration: null } },
  () => new EmailRetrievalGatewayService(getDatabase()).senderRecency({ tenantId: tenant.tenantId, userId: owner.userId,
    participants: [], dateBasis: 'ingested_at' }))).messages.length
  expect(await listed(await turn('user'))).toBe(3)
  expect(await listed(await turn('system'))).toBe(1)
  expect(await listed(null)).toBe(1)
  // A job's registry reads the same way, whatever it asks for.
  const job = await asOwner(() => createProcessingReadAdapterRegistry(getDatabase()).email.read({ domain: 'email', tenantId: tenant.tenantId,
    userId: owner.userId, answerContract: 'list', count: 10, readMode: 'list', direction: 'all' } as never))
  expect(job.records).toHaveLength(1)
})

// Mail and the knowledge resting on it, state by state. Runs last: it changes the mailbox of one mail.
it('shows the owner knowledge exactly where the mail itself is shown, and processes only a connected mailbox', async () => {
  const source = await ref(mail.error)
  const account = (await admin.query<{ id: string }>('SELECT source_account_id AS id FROM email_message WHERE id = $1', [mail.error])).rows[0]!.id
  const colleague = tenant.userId
  // Mail counts as knowledge only under a rule of the workspace that admits it.
  await seed([['semantic_source_admission_rule', { tenant_id: tenant.tenantId, scope_kind: 'tenant', rule_key: `rule.sha256:${'a'.repeat(64)}`, revision: 1,
    is_current: true, enabled: true, source_family: 'email_message', source_account_id: account, party_role: 'any', direction: 'inbound',
    admission_action: 'include', processing_policy: 'remote_allowed', include_thread_context: true, include_attachments: false,
    selector_hash: 'b'.repeat(64), operation_id: randomUUID(), created_by: owner.userId }]])
  await setObjectSource(source.id, account)
  const seen = async () => asOwner(async () => {
    const input = { tenantId: tenant.tenantId, objectRefId: source.id }
    const shown = createSemanticSourceAdmissionService(getDatabase(), { ignoreHistoryWindow: true })
    return {
      mail: (await new EmailRetrievalGatewayService(getDatabase()).senderRecency({ tenantId: tenant.tenantId, userId: owner.userId,
        participants: [], dateBasis: 'ingested_at' })).messages.some(row => row.message_id === mail.error),
      knowledge: (await shown.read({ ...input, userId: owner.userId }))!.admitted,
      processing: (await createSemanticSourceAdmissionService(getDatabase()).read({ ...input, userId: owner.userId }))!.admitted,
      other: (await shown.read({ ...input, userId: colleague }))!.admitted,
    }
  })
  const state = async (change: string) => {
    await setAccount(account, `status = 'active', capabilities = '{}'::jsonb, deleted_at = NULL`)
    if (change) await setAccount(account, change)
    return seen()
  }
  const open = { mail: true, knowledge: true, processing: false, other: false }
  const closed = { mail: false, knowledge: false, processing: false, other: false }
  expect(await state('')).toMatchObject({ mail: true, knowledge: true, processing: true })
  expect(await state(`status = 'error'`)).toEqual(open)
  expect(await state(`status = 'paused'`)).toEqual(open)
  // Disconnected on purpose.
  expect(await state(`status = 'revoked'`)).toEqual(open)
  expect(await state(`status = 'revoked', capabilities = '{"mail_archive":{}}'::jsonb`)).toEqual(closed)
  expect(await state(`status = 'revoked', deleted_at = now()`)).toEqual(closed)
  // Deleted while the row still says active: mail, knowledge, processing and the workspace detail are closed.
  const detail = () => asOwner(() => readWorkspaceMessageDetail({ tenantId: tenant.tenantId, userId: owner.userId, emailId: mail.error }))
  await state('')
  expect(await detail()).toBeTruthy()
  expect(await state('deleted_at = now()')).toEqual(closed)
  expect(await detail()).toBeFalsy()
})
