import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../config/database'
import { EmailMessageSpeakerViewService } from '../EmailMessageSpeakerViewService'
import { KyselyEmailMessageSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import { ContactMailEnrichmentService } from './ContactMailEnrichmentService'

vi.mock('../KnowledgeJobService', () => ({
  getKnowledgeJobService: () => ({ enqueueEntityRefresh: vi.fn() }),
}))
vi.mock('../prepared-metadata', () => ({
  preparedObjectRegistrationService: { registerContactById: vi.fn() },
}))
const tenantId = '00000000-0000-4000-8000-000000000001'
const owner = '00000000-0000-4000-8000-000000000002'
const account = '00000000-0000-4000-8000-000000000003'
const mailId = '00000000-0000-4000-8000-000000000004'
const contactId = '00000000-0000-4000-8000-000000000005'
const ref = '00000000-0000-4000-8000-000000000006'
const body = 'Hallo!\n\nViele Grüße\nBen Example\nConsultant\nTelefon ' + '+43 1 234'
const source = () => ({
  id: mailId,
  user_id: owner,
  source_account_id: account,
  source_provider: 'microsoft' as const,
  source_object_id: 'provider-inbound',
  thread_id: mailId,
  from_email_norm: 'ben@reply.invalid',
  from_name: 'Ben Example',
  to_emails_norm: ['owner@work.invalid'],
  direction: 'inbound',
  body_text: body as string | null,
  body_clean_text: body as string | null,
  body_html: null as string | null,
  in_reply_to: null,
  references: [],
  sent_at: new Date('2026-11-03T08:00:00Z'),
  received_at: null,
  ingested_at: new Date('2026-11-03T08:00:01Z'),
  updated_at: new Date('2026-11-03T08:01:00Z'),
  source_hash: 'a'.repeat(64),
  source_version: 1,
  objectRefId: ref,
})
function setup(message = source()) {
  const admission = { allowed: true }
  const driver = new DummyDriver()
  const statements: CompiledQuery[] = []
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      statements.push(query)
      const rows = query.sql.includes('SELECT source.id')
        ? admission.allowed
          ? [{ id: message.id }]
          : []
        : query.sql.includes('SELECT p.id, p.contacts, p.metadata')
          ? [{ id: contactId, contacts: { email: 'ben@reply.invalid' }, metadata: {} }]
          : query.sql.includes('from "integration_account"')
            ? [{ account_email: 'owner@work.invalid' }]
            : []
      return { rows }
    },
    streamQuery: async function* () {
      throw Error('unused')
    },
  })
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  vi.spyOn(
    KyselyEmailMessageSemanticSourceRepository.prototype,
    'readForContactEnrichment'
  ).mockResolvedValue(message as never)
  const load = vi
    .spyOn(EmailMessageSpeakerViewService.prototype, 'loadOriginals')
    .mockResolvedValue({
      addressRoles: new Map([['owner@work.invalid', 'own']]),
      originals: [],
    })
  const fillMissingFields = vi.fn(async ({ candidates }: any) => ({
    contactId,
    filled: candidates.map((c: any) => ({ field: c.field, value: c.value })),
    skipped: [],
  }))
  const service = new ContactMailEnrichmentService(db, { fillMissingFields })
  const apply = (
    excerpt = 'Ben Example\nConsultant\nTelefon ' + '+43 1 234',
    field = 'role',
    value = 'Consultant'
  ) =>
    (service as any).apply(
      db,
      {
        tenantId,
        contactId,
        actorContext: { actorType: 'user', actorId: owner, principalUserId: owner },
        candidates: [
          {
            field,
            value,
            source: {
              mailId,
              objectRefId: ref,
              sourceHash: message.source_hash,
              sourceVersion: '1',
              mailDate: message.sent_at.toISOString(),
              excerpt,
              proof: 'Literal synthetic evidence',
              kind: field === 'formality' ? 'owner_sent_formality' : 'person_signature',
            },
          },
        ],
      },
      owner,
      false,
      new Map([[mailId, message.updated_at.getTime()]])
    )
  return { apply, load, fillMissingFields, statements, message, admission }
}
afterEach(() => vi.restoreAllMocks())

describe('contact field writer current speaker authority', () => {
  it('accepts the actual contact native signature across HTML formatting spans', async () => {
    const message = source()
    message.body_html =
      '<p>Hallo!</p><p>Viele Grüße</p><p>Ben Example<br><b>Consultant</b><br>Telefon ' + '+43 1 234</p>'
    const test = setup(message)
    expect((await test.apply()).filled).toEqual([{ field: 'role', value: 'Consultant' }])
    expect(test.load).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        userId: owner,
        sourceAccountId: account,
        sourceObjectId: 'provider-inbound',
      })
    )
  })

  it('validates a native signature in an HTML-only raw source', async () => {
    const message = source()
    message.body_text = null
    message.body_clean_text = null
    message.body_html = '<p>Viele Grüße</p><p>Ben Example<br>Consultant<br>Telefon ' + '+43 1 234</p>'
    expect((await setup(message).apply()).filled).toEqual([{ field: 'role', value: 'Consultant' }])
  })

  it('checks the exact current source speaker admission before reading originals or filling', async () => {
    const test = setup()
    test.admission.allowed = false
    expect((await test.apply()).skipped[0].reason).toBe('speaker_source_policy_denied')
    expect(test.load).not.toHaveBeenCalled()
    expect(test.fillMissingFields).not.toHaveBeenCalled()
    const query = test.statements.find((q) => q.sql.includes('SELECT source.id'))!
    expect(query.parameters).toEqual(expect.arrayContaining([tenantId, owner, account, mailId]))
    expect(query.sql).toContain('source.source_account_id=')
    expect(query.sql).toContain("blocked_thread.object_type='email_thread'")
    expect(query.sql).toContain('blocked_thread.no_ai_usage')
    expect(query.sql).toContain('deleted_thread.deleted_at IS NOT NULL')
    expect(query.sql).toContain('deleted_mailbox.deleted_at IS NOT NULL')
  })

  it('rejects a foreign signature and its phone quoted under the contact envelope', async () => {
    const message = source()
    message.body_html =
      '<p>Hallo!</p><blockquote><p>Von: Alice &lt;owner@work.invalid&gt;</p><p>Viele Grüße</p><p>Ben Example<br>Consultant<br>Telefon ' + '+43 1 234</p></blockquote>'
    const test = setup(message)
    const result = await test.apply('Telefon ' + '+43 1 234', 'phone', '+43 1 234')
    expect(result.skipped[0].reason).toBe('excerpt_not_in_current_authored_segment')
    expect(test.fillMissingFields).not.toHaveBeenCalled()
  })

  it('rejects signature-looking words in ordinary authored text', async () => {
    const test = setup({ ...source(), body_text: 'Ben Example\nConsultant\nTelefon ' + '+43 1 234' })
    expect((await test.apply()).filled).toEqual([])
    expect(test.fillMissingFields).not.toHaveBeenCalled()
  })

  it('honors current exact sender roles rather than mailbox-derived guesses', async () => {
    const test = setup()
    test.load.mockResolvedValue({
      addressRoles: new Map([['ben@reply.invalid', 'own']]),
      originals: [],
    })
    expect((await test.apply()).skipped[0].reason).toBe('speaker_role_or_author_mismatch')
    expect(test.fillMissingFields).not.toHaveBeenCalled()
  })

  it('rejects missing raw source despite a surviving cleaned body', async () => {
    const test = setup({ ...source(), body_text: null })
    expect((await test.apply()).skipped[0].reason).toBe('speaker_source_unavailable')
    expect(test.load).not.toHaveBeenCalled()
    expect(test.fillMissingFields).not.toHaveBeenCalled()
  })

  it('rejects a previously native signature after an admitted original proves another author', async () => {
    const test = setup()
    expect((await test.apply()).filled).toHaveLength(1)
    test.load.mockResolvedValue({
      addressRoles: new Map([['owner@work.invalid', 'own']]),
      originals: [
        {
          id: 'late-original',
          author: { email: 'owner@work.invalid', name: 'Alice Example' },
          bodyText: body,
        },
      ],
    })
    expect((await test.apply()).skipped[0].reason).toBe('excerpt_not_in_current_authored_segment')
    expect(test.fillMissingFields).toHaveBeenCalledTimes(1)
  })

  it('rechecks an inline formality excerpt when its original is no longer admitted', async () => {
    const question = 'Hallo Ben, kannst du morgen die Zahlen senden?'
    const before =
      'The original project has several separate milestones and deliverables to review.'
    const after = 'We will discuss all remaining budgets and assignments next week together.'
    const message = {
      ...source(),
      direction: 'outbound',
      from_email_norm: 'owner@work.invalid',
      to_emails_norm: ['ben@reply.invalid'],
      body_text: `${before} ${question} ${after}`,
      body_html: `<blockquote><p>Von: Ben &lt;ben@reply.invalid&gt;</p><p>${before}<span style="background-color:#ffff00">${question}</span>${after}</p></blockquote>`,
    }
    const test = setup(message)
    test.load.mockResolvedValueOnce({
      addressRoles: new Map([['owner@work.invalid', 'own']]),
      originals: [
        {
          id: 'original',
          author: { email: 'ben@reply.invalid', name: 'Ben Example' },
          bodyText: `${before} ${after}`,
        },
      ],
    })
    expect((await test.apply(question, 'formality', 'du')).filled).toEqual([
      { field: 'formality', value: 'du' },
    ])
    // Same canonical hash and raw message; the original source's current admission is revoked.
    expect((await test.apply(question, 'formality', 'du')).skipped[0].reason).toBe(
      'excerpt_not_in_current_authored_segment'
    )
    expect(test.fillMissingFields).toHaveBeenCalledTimes(1)
  })

  it('accepts formality only from high current owner authored text', async () => {
    const message = {
      ...source(),
      direction: 'outbound',
      from_email_norm: 'owner@work.invalid',
      to_emails_norm: ['ben@reply.invalid'],
      body_text: 'Hallo Ben, kannst du kommen?',
    }
    const test = setup(message)
    expect((await test.apply(message.body_text, 'formality', 'du')).filled).toEqual([
      { field: 'formality', value: 'du' },
    ])
    message.body_html = '<p>Danke!</p><blockquote>Hallo Ben, kannst du kommen?</blockquote>'
    expect((await test.apply(message.body_text, 'formality', 'du')).filled).toEqual([])
  })
})
