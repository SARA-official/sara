import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

const holder = vi.hoisted(() => ({
  db: null as unknown as Record<string | symbol, unknown>,
}))
vi.mock('../../../config/database', () => ({
  getDatabase: () =>
    new Proxy(
      {},
      {
        get: (_target, property) => {
          const value = holder.db[property]
          return typeof value === 'function' ? value.bind(holder.db) : value
        },
      }
    ),
}))
vi.mock('../../logging/AuditLogService', () => ({
  auditLogService: { logMutation: vi.fn(async () => undefined) },
}))
vi.mock('../provenance/channel-observation', () => ({
  recordChannelObservation: vi.fn(async () => undefined),
}))

import { candidateIntentHash, ContactCandidateService } from './service'
import { emailFingerprints } from '../lifecycle/service'

const tenant = '00000000-0000-4000-8000-000000000001'
const actor = '00000000-0000-4000-8000-000000000011'
const candidateId = '00000000-0000-4000-8000-000000000101'
const deletedContact = '00000000-0000-4000-8000-000000000201'
const survivor = '00000000-0000-4000-8000-000000000202'
const address = 'ada@example.test'

type Lifecycle = 'trash' | 'purged' | null

function install(state: {
  lifecycle: Lifecycle
  matched?: string
  contacts?: Record<string, { deleted_at: Date | null; target_id: string | null }>
}) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        const text = query.sql
        if (text.includes('SELECT p.id, p.deleted_at FROM public.contact p') && state.matched)
          return { rows: [{ id: state.matched, deleted_at: null }] }
        if (text.includes('contact_lifecycle_suppression'))
          return {
            rows: state.lifecycle
              ? [
                  {
                    email_fingerprint: emailFingerprints(tenant, { email: address })[0],
                    contact_id: deletedContact,
                    person_exists: state.lifecycle === 'trash',
                    deleted_at: state.lifecycle === 'trash' ? new Date() : null,
                    purge_at: null,
                  },
                ]
              : [],
          }
        if (text.includes('contact_merge_redirect r')) {
          const row = state.contacts?.[query.parameters[1] as string]
          return { rows: row ? [row] : [] }
        }
        if (text.includes('FROM public.contact_email_import_candidate c'))
          return {
            rows: [
              {
                id: candidateId,
                email_norm: address,
                display_name: 'Ada Lovelace',
                first_name: 'Ada',
                last_name: 'Lovelace',
                status: 'pending',
                source_json: {},
                thread_count: 1,
                review_version: 0,
                disposition: 'pending',
                classification: null,
                contact_id: null,
              },
            ],
          }
        if (
          text.includes(
            'SELECT version, disposition, contact_id FROM public.contact_candidate_review'
          )
        )
          return { rows: [{ version: 0, disposition: 'pending', contact_id: null }] }
        if (text.includes('insert into "contact"'))
          return { rows: [{ id: '00000000-0000-4000-8000-000000000301', tenant_id: tenant }] }
        if (text.includes('SELECT id FROM public.contact_point'))
          return { rows: [{ id: '00000000-0000-4000-8000-000000000401' }] }
        if (text.includes('INSERT INTO public.contact_channel_link'))
          return { rows: [{ id: '00000000-0000-4000-8000-000000000501' }] }
        if (text.includes('SELECT id FROM public.contact WHERE'))
          return { rows: [{ id: query.parameters[1] }] }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used')
      },
    }) as never
  holder.db = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  }) as unknown as Record<string | symbol, unknown>
  return statements
}

const decide = (
  input: Partial<Parameters<ContactCandidateService['decide']>[0]> = {}
): ReturnType<ContactCandidateService['decide']> =>
  new ContactCandidateService().decide({
    tenantId: tenant,
    actorId: actor,
    addressRef: `candidate:${candidateId}`,
    requestId: 'click-1',
    expectedVersion: 0,
    decision: 'create',
    contactId: null,
    firstName: 'Ada',
    lastName: 'Lovelace',
    ...input,
  })

const createdContact = (statements: CompiledQuery[]) =>
  statements.some((statement) => statement.sql.includes('insert into "contact"'))

describe('A-1 suppression on address-candidate decisions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('refuses to create a person for an address whose contact is in the trash', async () => {
    const statements = install({ lifecycle: 'trash' })
    await expect(decide()).rejects.toMatchObject({ code: 'CONTACT_IN_TRASH', statusCode: 409 })
    expect(createdContact(statements)).toBe(false)
    expect(
      statements.some((statement) =>
        statement.sql.includes('INSERT INTO public.contact_candidate_decision')
      )
    ).toBe(false)
  })

  it('refuses a purged contact address without confirmation, even with the confirmation flag for trash', async () => {
    let statements = install({ lifecycle: 'purged' })
    await expect(decide()).rejects.toMatchObject({ code: 'ADDRESS_SUPPRESSED', statusCode: 409 })
    expect(createdContact(statements)).toBe(false)
    // A restorable contact is restored, never recreated, whatever the caller confirms.
    statements = install({ lifecycle: 'trash' })
    await expect(decide({ recreateDeleted: true })).rejects.toMatchObject({
      code: 'CONTACT_IN_TRASH',
    })
    expect(createdContact(statements)).toBe(false)
  })

  it('creates the person again only on the separate confirmed intent for a purged address', async () => {
    const statements = install({ lifecycle: 'purged' })
    const result = await decide({ recreateDeleted: true })
    expect(result.contact_id).toBe('00000000-0000-4000-8000-000000000301')
    expect(createdContact(statements)).toBe(true)
  })

  it('creates as before for an address that never belonged to a deleted contact', async () => {
    const statements = install({ lifecycle: null })
    await decide()
    expect(createdContact(statements)).toBe(true)
  })

  it('keeps every earlier receipt hash and binds the confirmation into a new one', () => {
    const intent = {
      tenantId: tenant,
      actorId: actor,
      requestId: 'click-1',
      addressRef: `candidate:${candidateId}`,
      expectedVersion: 0,
      decision: 'create' as const,
      contactId: null,
      firstName: 'Ada',
      lastName: 'Lovelace',
    }
    expect(candidateIntentHash({ ...intent, recreateDeleted: false })).toBe(
      candidateIntentHash(intent)
    )
    expect(candidateIntentHash({ ...intent, recreateDeleted: true })).not.toBe(
      candidateIntentHash(intent)
    )
  })

  it('does not link an address to a trashed contact', async () => {
    const statements = install({
      lifecycle: null,
      contacts: { [deletedContact]: { deleted_at: new Date(), target_id: null } },
    })
    await expect(decide({ decision: 'link', contactId: deletedContact })).rejects.toMatchObject({
      code: 'CONTACT_IN_TRASH',
      statusCode: 409,
    })
    expect(
      statements.some((statement) =>
        statement.sql.includes('INSERT INTO public.contact_channel_link')
      )
    ).toBe(false)
  })

  it('links an address picked on a merged-away contact to the surviving contact', async () => {
    const statements = install({
      lifecycle: null,
      contacts: {
        [deletedContact]: { deleted_at: null, target_id: survivor },
        [survivor]: { deleted_at: null, target_id: null },
      },
    })
    const result = await decide({ decision: 'link', contactId: deletedContact })
    expect(result.contact_id).toBe(survivor)
    const link = statements.find((statement) =>
      statement.sql.includes('INSERT INTO public.contact_channel_link')
    )!
    expect(link.parameters).toContain(survivor)
    expect(link.parameters).not.toContain(deletedContact)
  })
})

it.each([actor, '00000000-0000-4000-8000-000000000012'])('scopes candidate review and suppression to member %s', async (actorId) => {
  const statements = install({ lifecycle: null })
  const service = new ContactCandidateService()
  await service.list({ tenantId: tenant, actorId, page: 1, pageSize: 10 })
  await decide({ actorId, decision: 'ignore' })
  for (const statement of statements.filter(({ sql }) => sql.includes('FROM public.contact_email_import_candidate c'))) {
    const position = statement.sql.match(/c\.user_id\s*=\s*\$(\d+)::uuid/)
    expect(position).toBeTruthy()
    expect(statement.parameters[Number(position![1]) - 1]).toBe(actorId)
  }
  const suppression = statements.find(({ sql }) => sql.includes('INSERT INTO public.contact_candidate_suppression'))!
  expect(suppression.sql).toContain('ON CONFLICT (tenant_id, user_id, email_norm)')
  expect(suppression.parameters).toContain(actorId)
})

it('locks the workspace address before looking for a contact and linking it', async () => {
  const statements = install({ lifecycle: null, matched: survivor })
  const result = await decide()
  expect(result).toMatchObject({ contact_id: survivor, candidate: { disposition: 'linked' } })
  expect(createdContact(statements)).toBe(false)
  const lock = statements.findIndex(({ sql }) => sql.includes('pg_advisory_xact_lock'))
  expect(lock).toBeGreaterThanOrEqual(0)
  expect(statements[lock]!.parameters).toContain(`auto-contact:${tenant}:email:${address}`)
  expect(statements.findIndex(({ sql }) => sql.includes('SELECT p.id, p.deleted_at FROM public.contact p'))).toBeGreaterThan(lock)
})

it('excludes known workspace addresses from the pending page and count', async () => {
  const statements = install({ lifecycle: null })
  await new ContactCandidateService().list({ tenantId: tenant, actorId: actor, page: 1, pageSize: 10 })
  const page = statements.find(({ sql }) => sql.includes('total_count'))!
  expect(page.sql).toContain('public.contact_email_addresses_v1')
  expect(page.sql).toContain('public.contact_point')
})
