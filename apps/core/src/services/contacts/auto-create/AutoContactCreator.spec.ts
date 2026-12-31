import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../../config/database'

const state = vi.hoisted(() => ({
  db: null as unknown,
  people: [] as Record<string, any>[],
  receipts: new Map<string, Record<string, any>>(),
  objectRefs: new Set<string>(),
  registrationFailed: false,
  targetBlocked: false,
  foregroundAllowed: true,
  setting: null as boolean | { enabled?: boolean } | null,
  transactionSetting: undefined as boolean | undefined,
  role: 'user' as string | null,
  deleted: false,
  candidateSuppressed: false,
  rejected: false,
  mailAllowed: true,
  canonicalTypes: [] as string[],
  statements: [] as CompiledQuery[],
  audit: vi.fn(async () => {}),
  register: vi.fn(async (tenantId: string, id: string) => {
    if (!state.registrationFailed) state.objectRefs.add(`${tenantId}:${id}`)
  }),
  refreshSetting: vi.fn(async () => true),
  queue: vi.fn(),
  backfill: vi.fn(async () => {}),
  observation: vi.fn(async () => {}),
  channels: vi.fn(
    async (
      _trx: unknown,
      _ctx: unknown,
      person: { contacts?: Record<string, unknown> },
      changes: Record<string, unknown>
    ) => ({
      contacts: { ...person.contacts, ...changes },
      drafts: [],
      revisions: [],
    })
  ),
  channelObservations: vi.fn(async () => {}),
}))
vi.mock('../../../config/database', () => ({
  getDatabase: () =>
    new Proxy(
      {},
      {
        get: (_target, property) => {
          const db = state.db as Record<PropertyKey, any>
          return typeof db[property] === 'function' ? db[property].bind(db) : db[property]
        },
      }
    ),
}))
vi.mock('./ForegroundContactSource', () => ({ foregroundContactSourceAllowed: async () => state.foregroundAllowed }))
vi.mock('../../TenantSettingsService', () => ({
  tenantSettingsService: { getSetting: async () => state.setting },
  TenantSettingsService: class { async getSetting() { return state.transactionSetting ?? state.setting } },
}))
vi.mock('../../TenantAccessService', () => ({
  TenantAccessService: class {
    async listMemberships() {
      return state.role ? [{ tenant_id: tenant, role: state.role }] : []
    }
  },
}))
vi.mock('../identity/access', () => ({
  canWriteContacts: ({ tenantRole }: { tenantRole: string }) =>
    ['admin', 'user'].includes(tenantRole),
}))
vi.mock('../lifecycle/service', () => ({
  ContactLifecycleService: class {
    async deletedAddresses(_tenant: string, emails: string[]) {
      return state.deleted ? new Map([[emails[0], { state: 'purged' }]]) : new Map()
    }
    async resolveContact(_tenant: string, id: string) {
      const person = state.people.find((entry) => entry.id === id)
      return { state: !person ? 'missing' : person.deleted_at ? 'trash' : 'active', id }
    }
  },
}))
vi.mock('../../logging/AuditLogService', () => ({ auditLogService: { logMutation: state.audit } }))
vi.mock('../../prepared-metadata/PreparedObjectRegistrationService', () => ({
  preparedObjectRegistrationService: { registerContactById: state.register },
}))
vi.mock('../refreshEntityJobsSetting', () => ({
  contactRefreshEntityJobsEnabled: state.refreshSetting,
}))
vi.mock('../../../queues', () => ({ getLearnerQueue: state.queue }))
vi.mock('../channels/service', () => ({ contactChannelService: {} }))
vi.mock('../channels/backfill', () => ({ backfillContactChannels: state.backfill }))
vi.mock('../channels/writer', () => ({
  contactChannelWriter: {
    identityChanges: state.channels,
    recordIdentityChanges: state.channelObservations,
  },
}))
vi.mock('../provenance/channel-observation', () => ({
  recordChannelObservation: state.observation,
}))

import {
  autoContactCreator,
  autoContactSourceIdentity,
  type AutoContactInput,
} from './AutoContactCreator'

const tenant = '00000000-0000-4000-8000-000000000001'
const user = '00000000-0000-4000-8000-000000000002'
const agent = '00000000-0000-4000-8000-000000000003'
const contactId = '00000000-0000-4000-8000-000000000004'

function input(changes: Partial<AutoContactInput> = {}): AutoContactInput {
  return {
    tenantId: tenant,
    userId: user,
    agentId: agent,
    firstName: 'Ada',
    lastName: 'Lovelace',
    source: {
      kind: 'chat_question',
      id: 'turn-1',
      threadId: 'thread-1',
      turnId: 'turn-1',
      question: 'Who is Ada Lovelace?',
    },
    ...changes,
  }
}
function seed(changes: Record<string, unknown> = {}) {
  const person = {
    id: contactId,
    tenant_id: tenant,
    record_version: 1,
    is_active: true,
    first_name: 'User',
    last_name: 'Name',
    title_before: 'Dr.',
    title_after: null,
    formality: 'Sie',
    preferred_language: 'de',
    contacts: {},
    metadata: { source: 'manual' },
    created_at: new Date(),
    updated_at: new Date(),
    ...changes,
  }
  state.people.push(person)
  state.objectRefs.add(`${tenant}:${person.id}`)
  return person
}
function insertedValues(query: CompiledQuery) {
  const columns = query.sql
    .match(/\(([^)]+)\) values/)![1]!
    .split(', ')
    .map((name) => name.replaceAll('"', ''))
  return Object.fromEntries(columns.map((name, index) => [name, query.parameters[index]]))
}
function fakeDb() {
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        state.statements.push(query)
        const statement = query.sql
        if (statement.startsWith('insert into "contacts_identity_request"')) {
          const values = insertedValues(query)
          const key = `${values.principal_id}:${values.idempotency_key}`
          if (state.receipts.has(key)) return { rows: [] }
          state.receipts.set(key, values)
          return { rows: [{ idempotency_key: values.idempotency_key }] }
        }
        if (statement.startsWith('update "contacts_identity_request"')) {
          const key = `${query.parameters[2]}:${query.parameters[4]}`
          state.receipts.get(key)!.result_json = structuredClone(query.parameters[0])
          return { rows: [] }
        }
        if (statement.includes('from "contacts_identity_request"')) {
          const key = `${query.parameters[1]}:${query.parameters[3]}`
          return { rows: [structuredClone(state.receipts.get(key))] }
        }
        if (statement.includes('from "object_ref"')) {
          if (statement.includes('"no_ai_usage"')) return { rows: state.targetBlocked ? [{ id: 'blocked-reference' }] : [] }
          const key = `${query.parameters[0]}:${query.parameters[2]}`
          return { rows: state.objectRefs.has(key) ? [{ id: 'reference' }] : [] }
        }
        if (statement.startsWith('insert into "contact"')) {
          const person = { ...insertedValues(query), record_version: 1 }
          state.people.push(person)
          return { rows: [person] }
        }
        if (statement.startsWith('update "contact"')) {
          const id = query.parameters.at(-1)
          const index = state.people.findIndex((person) => person.id === id)
          const changes = Object.fromEntries(
            [...statement.matchAll(/"(\w+)" = \$(\d+)/g)]
              .filter((match) => statement.indexOf(match[0]) < statement.indexOf(' where '))
              .map((match) => [match[1], query.parameters[Number(match[2]) - 1]])
          )
          const person = {
            ...state.people[index],
            ...changes,
            record_version: state.people[index]!.record_version + 1,
          }
          state.people[index] = person
          return { rows: [person] }
        }
        if (statement.includes('SELECT p.* FROM public.contact p')) {
          const values = query.parameters.find(Array.isArray) as string[]
          const isEmail = query.parameters.includes('email')
          const person = state.people.find(
            (entry) =>
              entry.tenant_id === tenant &&
              (isEmail
                ? values.includes(entry.contacts?.email?.trim().toLowerCase())
                : [entry.linkedin_url, entry.metadata?.website].some((url) => values.includes(url)))
          )
          return { rows: person ? [person] : [] }
        }
        if (statement.includes('lower(trim(first_name))')) return { rows: state.people.filter(person =>
          person.tenant_id === query.parameters[0] && person.first_name?.trim().toLowerCase() === query.parameters[1] &&
          person.last_name?.trim().toLowerCase() === query.parameters[2]) }
        if (statement.includes("metadata->>'auto_creation_identity'")) {
          return {
            rows: state.people
              .filter(
                (person) =>
                  person.tenant_id === query.parameters[0] &&
                  person.metadata?.auto_creation_identity === query.parameters[1]
              )
              .slice(0, 1),
          }
        }
        if (statement.includes('SELECT * FROM public.contact')) {
          return {
            rows: state.people.filter(
              (person) =>
                person.tenant_id === query.parameters[0] && person.id === query.parameters[1]
            ),
          }
        }
        if (statement.includes('SELECT DISTINCT type'))
          return { rows: state.canonicalTypes.map((type) => ({ type })) }
        if (statement.includes('SELECT active FROM public.contact_candidate_suppression'))
          return { rows: [{ active: state.candidateSuppressed }] }
        if (statement.includes('AS blocked')) return { rows: [{ blocked: state.rejected }] }
        if (statement.includes('SELECT message.id FROM public.email_message'))
          return { rows: state.mailAllowed ? [{ id: 'message' }] : [] }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  state.db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  state.people = []
  state.receipts.clear()
  state.objectRefs.clear()
  state.registrationFailed = false
  state.targetBlocked = false
  state.foregroundAllowed = true
  state.statements = []
  state.setting = null
  state.transactionSetting = undefined
  state.role = 'user'
  state.deleted = false
  state.rejected = false
  state.candidateSuppressed = false
  state.mailAllowed = true
  state.canonicalTypes = []
  fakeDb()
})

describe('governed automatic contact creation', () => {
  it('rechecks OFF at canonical transaction admission after an initial ON read', async () => {
    state.setting = { enabled: true }
    state.transactionSetting = false
    const result = await autoContactCreator.create(input())
    expect(result.status).toBe('disabled')
    expect(state.people).toHaveLength(0)
    expect(state.audit).not.toHaveBeenCalled()
    expect(state.statements.some(query => query.sql.includes('pg_advisory_xact_lock_shared'))).toBe(true)
  })
  it('creates an explicit requested contact active through the same canonical writer and keeps admission proof private', async () => {
    state.setting = false // Automatic discovery is off; this is an explicit manual user action.
    const result = await autoContactCreator.create(input({ active: true, titleBefore: 'DI Dr.', titleAfter: 'MBA',
      source: { kind: 'chat_contact_request', id: 'turn-request', turnId: 'turn-request', threadId: 'thread-request',
        runId: 'run-request', question: 'PRIVATE ORIGINAL USER REQUEST' } }))
    expect(result).toMatchObject({ status: 'created', isActive: true })
    expect(state.people[0]).toMatchObject({ title_before: 'DI Dr.', title_after: 'MBA', is_active: true })
    expect(JSON.stringify(state.people[0]!.metadata)).not.toContain('PRIVATE ORIGINAL USER REQUEST')
    expect(state.people[0]!.metadata).not.toHaveProperty('chat_question')
    expect(state.people[0]!.metadata.auto_creation_source).not.toHaveProperty('question')
    expect(state.queue).not.toHaveBeenCalled()
  })
  it('refuses a stale/revoked foreground request before reserving a receipt or creating a contact', async () => {
    state.foregroundAllowed = false
    expect(await autoContactCreator.create(input({ active: true,
      source: { kind: 'chat_contact_request', id: 'turn-request' } })))
      .toMatchObject({ status: 'suppressed', reason: 'foreground_source_unavailable' })
    expect(state.people).toHaveLength(0)
    expect(state.audit).not.toHaveBeenCalled()
  })
  it('does not merge by bare name or create another row when a named CRM contact needs stronger identity', async () => {
    seed({ first_name: 'Ada', last_name: 'Lovelace' })
    expect(await autoContactCreator.create(input({ active: true,
      source: { kind: 'chat_contact_request', id: 'turn-request' } })))
      .toMatchObject({ status: 'suppressed', reason: 'existing_named_contact_requires_identity' })
    expect(state.people).toHaveLength(1)
    expect(state.audit).not.toHaveBeenCalled()
  })

  it('reuses one inactive question contact across three different questions and fresh chats', async () => {
    const ids: string[] = []
    for (const [index, question] of ['Who is Ada Lovelace?', 'What do we know about Ada Lovelace?',
      'Find documents for Ada Lovelace.'].entries()) {
      const result = await autoContactCreator.create(input({ active: true, source: {
        kind: 'chat_question', id: `turn-${index}`, turnId: `turn-${index}`,
        threadId: `thread-${index}`, runId: `run-${index}`, question,
      } }))
      expect(result).toMatchObject({ status: index === 0 ? 'created' : 'matched', isActive: false })
      ids.push(result.contactId!)
    }
    expect(new Set(ids).size).toBe(1)
    expect(state.people).toHaveLength(1)
    expect(state.people[0]).toMatchObject({ is_active: false, metadata: { source: 'chat_question' } })
    expect(state.people[0]!.metadata.automatic_sources).toHaveLength(3)
  })

  it.each([true, false])('links an existing named contact without changing its active state (%s)', async (active) => {
    seed({ first_name: 'Ada', last_name: 'Lovelace', is_active: active })
    for (let index = 0; index < 3; index++) {
      expect(await autoContactCreator.create(input({ source: { kind: 'chat_question',
        id: `turn-${index}`, threadId: `thread-${index}`, question: `Question ${index} about Ada Lovelace`,
      } }))).toMatchObject({ status: 'matched', contactId, isActive: active })
    }
    expect(state.people).toHaveLength(1)
    expect(state.people[0]!.metadata.automatic_sources).toHaveLength(3)
  })

  it.each(['trash', 'blocked'])('keeps the %s protection when matching a question by name', async (protection) => {
    seed({ first_name: 'Ada', last_name: 'Lovelace',
      ...(protection === 'trash' ? { deleted_at: new Date() } : {}) })
    state.targetBlocked = protection === 'blocked'
    expect(await autoContactCreator.create(input())).toMatchObject({ status: 'suppressed', contactId: null })
    expect(state.people).toHaveLength(1)
    expect(state.audit).not.toHaveBeenCalled()
  })

  it('creates an inactive named contact with source/agent/field provenance and canonical channels, without model refresh', async () => {
    const result = await autoContactCreator.create(
      input({
        email: 'Ada@Example.test',
        phone: '+43 1',
        mobile: '+43 2',
        website: 'https://example.test/ada',
      })
    )
    expect(result).toMatchObject({ status: 'created', isActive: false })
    expect(state.people[0]).toMatchObject({
      is_active: false,
      contacts: { email: 'ada@example.test', mobile: '+43 2' },
      metadata: {
        source: 'chat_question',
        created_by_agent_id: agent,
        chat_turn_id: 'turn-1',
        automatic_fields: { 'contacts.email': { value: 'ada@example.test', agent_id: agent } },
      },
    })
    expect(state.backfill).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: result.contactId })
    )
    expect(state.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ actorType: 'ai_employee', actorId: agent }),
      expect.objectContaining({ action: 'create' })
    )
    expect(state.refreshSetting).not.toHaveBeenCalled()
    expect(state.queue).not.toHaveBeenCalled()
    expect(state.register).toHaveBeenCalledWith(tenant, result.contactId, {
      fullEnrichmentEligible: false,
    })
    const firstInsert = state.statements.findIndex((query) =>
      query.sql.startsWith('insert into "contact"')
    )
    expect(
      state.statements
        .slice(0, firstInsert)
        .some((query) => query.sql.includes('pg_advisory_xact_lock'))
    ).toBe(true)
  })

  it('replays the same exact question/person across turns and retains both source turns, while distinct questions create separately', async () => {
    const first = await autoContactCreator.create(input())
    const second = await autoContactCreator.create(
      input({ source: { ...input().source, id: 'turn-2', turnId: 'turn-2', runId: 'run-2' } })
    )
    expect(second).toMatchObject({ status: 'matched', contactId: first.contactId })
    expect(state.people).toHaveLength(1)
    expect(
      state.people[0]!.metadata.automatic_sources.map(
        (entry: { source: { turnId: string } }) => entry.source.turnId
      )
    ).toEqual(['turn-1', 'turn-2'])
    expect(state.register).toHaveBeenCalledTimes(1)
    const receipt = [...state.receipts.values()][0]!
    expect(receipt.result_json.contact.record_version).toBe(state.people[0]!.record_version)
    await autoContactCreator.create(
      input({
        source: { ...input().source, id: 'turn-3', question: 'Where does Ada Lovelace work?' },
      })
    )
    expect(state.people).toHaveLength(2)
  })

  it('retries a missing object reference after swallowed registration failure, then preserves the registered policy', async () => {
    state.registrationFailed = true
    const first = await autoContactCreator.create(input())
    expect(first).toMatchObject({ status: 'created' })
    expect(state.objectRefs.size).toBe(0)
    state.registrationFailed = false
    const retry = await autoContactCreator.create(input())
    expect(retry).toMatchObject({ status: 'matched', contactId: first.contactId })
    expect(state.people).toHaveLength(1)
    expect(state.register).toHaveBeenCalledTimes(2)
    expect(state.objectRefs.has(`${tenant}:${first.contactId}`)).toBe(true)
    await autoContactCreator.create(input())
    expect(state.register).toHaveBeenCalledTimes(2)
    const lookup = state.statements.find((query) => query.sql.includes('from "object_ref"') && !query.sql.includes('"no_ai_usage"'))!
    expect(lookup.parameters).toEqual([tenant, 'contact', first.contactId])
    expect(lookup.sql).toContain('"deleted_at" is null')
  })

  it('matches exact email before URL and fills only empty fields without changing user activity or prepared eligibility', async () => {
    seed({
      contacts: { email: 'ada@example.test', phone: '+43 USER', role: 'User role' },
      linkedin_url: 'https://example.test/user',
    })
    state.people.push({
      ...state.people[0],
      id: '00000000-0000-4000-8000-000000000005',
      contacts: {},
      linkedin_url: 'https://example.test/other',
    })
    const result = await autoContactCreator.create(
      input({
        email: 'ADA@example.test',
        linkedinUrl: 'https://example.test/other',
        phone: '+43 AUTO',
        role: 'Auto role',
        titleAfter: 'PhD',
        language: 'en',
        active: false,
      })
    )
    expect(result).toMatchObject({ status: 'matched', contactId, isActive: true })
    expect(state.people[0]).toMatchObject({
      first_name: 'User',
      title_before: 'Dr.',
      title_after: 'PhD',
      preferred_language: 'de',
      is_active: true,
      linkedin_url: 'https://example.test/user',
      contacts: { phone: '+43 USER', role: 'User role' },
      metadata: { source: 'manual' },
    })
    expect(state.people).toHaveLength(2)
    expect(state.register).not.toHaveBeenCalled()
  })

  it('allows matchOnly exact-email acceptance and promotes the matched inactive contact', async () => {
    seed({ is_active: false, contacts: { email: 'ada@example.test' } })
    const result = await autoContactCreator.create(
      input({
        email: 'ada@example.test',
        matchOnly: true,
        active: true,
        source: { kind: 'sent_mail_candidate', id: 'candidate-existing' },
      })
    )
    expect(result).toMatchObject({ status: 'matched', contactId, isActive: true })
    expect(state.people).toHaveLength(1)
    expect(state.people[0]).toMatchObject({
      is_active: true,
      metadata: { automatic_fields: { is_active: { value: true } } },
    })
  })

  it('refuses matchOnly without an exact match even when a source identity record exists', async () => {
    const original = input({ matchOnly: true, email: 'missing@example.test' })
    seed({ metadata: { auto_creation_identity: autoContactSourceIdentity(original) } })
    const result = await autoContactCreator.create(original)
    expect(result).toMatchObject({ status: 'suppressed', reason: 'existing_contact_required' })
    expect(state.people).toHaveLength(1)
    expect(state.receipts.size).toBe(0)
    expect(
      state.statements.some((query) => query.sql.includes("metadata->>'auto_creation_identity'"))
    ).toBe(false)
    expect(state.statements.some((query) => query.sql.startsWith('insert into "contact"'))).toBe(
      false
    )
  })

  it('matches an exact URL when email has no match and preserves an existing canonical primary channel', async () => {
    seed({ linkedin_url: 'https://example.test/ada', contacts: {} })
    state.canonicalTypes = ['phone']
    expect(
      await autoContactCreator.create(
        input({ linkedinUrl: 'https://example.test/ada', phone: '+43 AUTO', matchOnly: true })
      )
    ).toMatchObject({ status: 'matched', contactId })
    expect(state.channels).not.toHaveBeenCalled()
    expect(state.people).toHaveLength(1)
  })

  it.each([false, { enabled: false }])(
    'honors disabled automation but allows explicit sent acceptance (%j)',
    async (setting) => {
      state.setting = setting
      expect(await autoContactCreator.create(input())).toEqual({
        status: 'disabled',
        contactId: null,
      })
      const result = await autoContactCreator.create(
        input({ source: { kind: 'sent_mail_candidate', id: 'candidate-1' }, active: true })
      )
      expect(result).toMatchObject({ status: 'created', isActive: true })
    }
  )

  it.each(['viewer', 'platform_admin', null])(
    'refuses a principal without a writing tenant membership (%s)',
    async (role) => {
      state.role = role
      expect(await autoContactCreator.create(input())).toMatchObject({
        status: 'suppressed',
        reason: 'writer_forbidden',
      })
      expect(state.people).toHaveLength(0)
      expect(state.receipts.size).toBe(0)
    }
  )

  it.each([
    'noreply+123@example.test',
    'no-reply-news@example.test',
    'newsletter@example.test',
    'mailer-daemon@example.test',
    'notifications123@example.test',
  ])('refuses non-human mail identities (%s)', async (email) => {
    expect(await autoContactCreator.create(input({ email }))).toMatchObject({ status: 'invalid' })
    expect(state.people).toHaveLength(0)
  })

  it('refuses an explicit non-human flag while preserving literal named test inputs', async () => {
    expect(await autoContactCreator.create(input({ nonHuman: true }))).toMatchObject({
      status: 'invalid',
    })
    expect(
      await autoContactCreator.create(input({ firstName: 'TEST', lastName: '1.78 1512' }))
    ).toMatchObject({ status: 'created' })
  })

  it('respects deleted address tombstones, trash matches and purged source receipts', async () => {
    state.deleted = true
    expect(await autoContactCreator.create(input({ email: 'ada@example.test' }))).toMatchObject({
      status: 'suppressed',
    })
    state.deleted = false
    seed({ contacts: { email: 'ada@example.test' }, deleted_at: new Date() })
    expect(await autoContactCreator.create(input({ email: 'ada@example.test' }))).toMatchObject({
      status: 'suppressed',
    })
    state.people = []
    await autoContactCreator.create(input())
    state.people = []
    expect(await autoContactCreator.create(input())).toMatchObject({ status: 'suppressed' })
    expect(state.people).toHaveLength(0)
  })

  it('checks cross-source rejection and lifecycle suppression even when an explicit sent accept bypasses prior rejection', async () => {
    state.rejected = true
    expect(await autoContactCreator.create(input({ email: 'ada@example.test' }))).toMatchObject({
      status: 'suppressed',
    })
    const guard = state.statements.find((query) => query.sql.includes('AS blocked'))!
    expect(guard.sql).toContain('public.contact_email_import_candidate')
    expect(guard.sql).toContain('public.contact_candidate candidate')
    expect(guard.sql).toContain('public.contact_candidate_review')
    state.deleted = true
    expect(
      await autoContactCreator.create(
        input({
          email: 'ada@example.test',
          active: true,
          source: { kind: 'sent_mail_candidate', id: 'candidate-2' },
        })
      )
    ).toMatchObject({ status: 'suppressed' })
  })

  it('rejects unavailable, deleted or no-AI mail sources before insertion', async () => {
    state.mailAllowed = false
    expect(
      await autoContactCreator.create(
        input({
          source: {
            kind: 'mail_candidate',
            id: 'candidate-1',
            emailMessageId: '00000000-0000-4000-8000-000000000010',
          },
        })
      )
    ).toMatchObject({ status: 'suppressed', reason: 'mail_source_unavailable' })
    const guard = state.statements.find((query) => query.sql.includes('SELECT message.id'))!
    expect(guard.sql).toContain('message.tenant_id =')
    expect(guard.sql).toContain('message.deleted_at IS NULL')
    expect(guard.sql).toContain('thread.deleted_at IS NULL')
    expect(guard.sql).toContain('blocked.no_ai_usage OR blocked.deleted_at IS NOT NULL')
    expect(state.people).toHaveLength(0)
  })

  it('does not enrich a policy-blocked matched contact or resolve it as a new identity', async () => {
    seed({ contacts: { email: 'test@example.test' } })
    state.targetBlocked = true
    const result = await autoContactCreator.create(input({ email: 'test@example.test', phone: 'TEST 123' }))
    expect(result).toMatchObject({ status: 'suppressed', contactId: null, reason: 'contact_source_blocked' })
    expect(state.people).toHaveLength(1)
    expect(state.people[0]!.contacts.phone).toBeUndefined()
    expect(state.audit).not.toHaveBeenCalled()
    const guard = state.statements.find(query => query.sql.includes('"no_ai_usage"'))!
    expect(guard.parameters).toContain('restricted')
    expect(guard.parameters).toContain('audit_only')
  })

  it('keeps explicit request identity separate by user, thread and typed person', () => {
    const request = input({ source: { ...input().source, kind: 'chat_contact_request' } })
    const original = autoContactSourceIdentity(request)
    expect(
      autoContactSourceIdentity(
        { ...request, source: { ...request.source, turnId: 'later', runId: 'later', id: 'later' } }
      )
    ).toBe(original)
    expect(
      autoContactSourceIdentity(
        { ...request,
          firstName: '  ADA ',
          lastName: 'LOVEｌACE',
          titleBefore: 'Dr.',
          titleAfter: 'Ph.D.',
          source: {
            ...request.source,
            id: 'later',
            turnId: 'later',
            question: '  Who  is Ada Lovelace? ',
          },
        }
      )
    ).toBe(original)
    expect(autoContactSourceIdentity({ ...request, userId: 'another-user' })).not.toBe(original)
    expect(autoContactSourceIdentity({ ...request, firstName: 'Grace' })).not.toBe(original)
    expect(
      autoContactSourceIdentity(
        { ...request, source: { ...request.source, threadId: 'another-thread' } }
      )
    ).not.toBe(original)
  })

  it('normalizes question identity by person and optional email without titles, user or chat context', () => {
    const original = input({ email: 'Ada@Example.test' })
    expect(autoContactSourceIdentity({ ...original, firstName: '  ADA ', lastName: 'LOVEｌACE',
      titleBefore: 'Dr.', titleAfter: 'MBA', email: ' ada@example.test ', userId: 'another-user',
      source: { kind: 'chat_question', id: 'later-turn', threadId: 'another-thread', question: 'A new question' },
    })).toBe(autoContactSourceIdentity(original))
    expect(autoContactSourceIdentity(input({ firstName: 'Grace' }))).not.toBe(autoContactSourceIdentity(input()))
    expect(autoContactSourceIdentity(input({ email: 'other@example.test' }))).not.toBe(autoContactSourceIdentity(original))
  })
})
