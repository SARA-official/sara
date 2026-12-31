import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

const holder = vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgresql://unit:unit@127.0.0.1:5432/unit'
  return { db: null as unknown as Record<string | symbol, unknown>, autoCreate: vi.fn() }
})
vi.mock('../../../config/database', () => ({
  getDatabase: () =>
    new Proxy(
      {},
      {
        get: (_target, property) => {
          const value = holder.db?.[property]
          return typeof value === 'function' ? value.bind(holder.db) : value
        },
      }
    ),
}))
vi.mock('../../logging/AuditLogService', () => ({
  auditLogService: { logMutation: vi.fn(async () => undefined) },
}))

// Which words of a name are the person is judged by a model; without it every name asks for a review.
vi.mock('../DisplayNameRoleJudgment', () => ({
  judgeDisplayNameRoles: async ({ displayName }: { displayName: string }) =>
    [...displayName.matchAll(/\S+/g)].map((match) => ({
      word: match[0], start: match.index, end: match.index + match[0].length, role: 'person',
    })),
}))
vi.mock('../auto-create/AutoContactCreator', () => ({
  autoContactCreator: { create: holder.autoCreate },
}))

import { SentContactIntelligenceService } from '../../SentContactIntelligenceService'
import { ContactEmailImportService } from '../../ContactEmailImportService'
import { emailFingerprints } from './service'

const tenant = '00000000-0000-4000-8000-000000000001'
const hat = '00000000-0000-4000-8000-000000000021'
const actor = '00000000-0000-4000-8000-000000000011'
const candidateId = '00000000-0000-4000-8000-000000000101'
const trashedId = '00000000-0000-4000-8000-000000000201'
const purgedId = '00000000-0000-4000-8000-000000000202'
const sourceId = '00000000-0000-4000-8000-000000000203'
const survivorId = '00000000-0000-4000-8000-000000000204'
const address = 'ada@example.test'

interface World {
  suggested?: string | null
  emailMatches?: string[]
  purged?: boolean
  contacts?: Record<string, { deleted_at: Date | null; target_id: string | null }>
}

function install(world: World) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        const text = query.sql
        if (text.includes('contact_lifecycle_suppression'))
          return {
            rows: world.purged
              ? [
                  {
                    email_fingerprint: emailFingerprints(tenant, { email: address })[0],
                    contact_id: purgedId,
                    person_exists: false,
                    deleted_at: null,
                    purge_at: null,
                  },
                ]
              : [],
          }
        if (text.includes('contact_merge_redirect r')) {
          const row = world.contacts?.[query.parameters[1] as string]
          return { rows: row ? [row] : [] }
        }
        if (text.includes('from "contact_candidate"'))
          return {
            rows: [
              {
                id: candidateId,
                tenant_id: tenant,
                hat_id: hat,
                user_id: actor,
                email_norm: address,
                display_name: 'Ada Lovelace',
                source_json: {},
                hints_json: {},
                language: 'en',
                status: 'pending',
                suggested_contact_id: world.suggested ?? null,
              },
            ],
          }
        if (text.includes('from "contact_email_import_candidate"'))
          return {
            rows: [
              {
                id: candidateId,
                tenant_id: tenant,
                email_norm: address,
                status: 'pending',
                first_name: 'Ada',
                last_name: 'Lovelace',
                title_before: null,
                title_after: null,
                source_json: { name_parse: { source: 'manual' } },
                suggested_contact_id: null,
                domain: 'example.test',
                thread_count: 1,
                inbound_count: 1,
                outbound_count: 1,
              },
            ],
          }
        if (text.startsWith('select "id" from "contact"') && text.includes('LOWER(COALESCE'))
          return { rows: (world.emailMatches ?? []).map((id) => ({ id })) }
        if (text.startsWith('select "id", "contacts" from "contact"'))
          return {
            rows: (world.emailMatches ?? []).map((id) => ({ id, contacts: { email: address } })),
          }
        if (text.startsWith('insert into "contact"')) return { rows: [{ id: survivorId }] }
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

const wrote = (statements: CompiledQuery[], table: string) =>
  statements.filter((statement) => statement.sql.startsWith(`insert into "${table}"`))

describe('A-1 hat (sent-contact) candidate acceptance', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })
  const accept = () =>
    new SentContactIntelligenceService().acceptCandidate({
      tenantId: tenant,
      hatId: hat,
      candidateId,
      userId: actor,
      actorUserId: actor,
    })

  it('does not attach the hat to a suggested contact that is in the trash', async () => {
    const statements = install({
      suggested: trashedId,
      contacts: { [trashedId]: { deleted_at: new Date(), target_id: null } },
    })
    await expect(accept()).rejects.toMatchObject({ code: 'CONTACT_IN_TRASH', statusCode: 409 })
    expect(wrote(statements, 'hat_links')).toHaveLength(0)
    expect(wrote(statements, 'contact')).toHaveLength(0)
  })

  it('does not recreate a purged contact from its address', async () => {
    const statements = install({ purged: true })
    await expect(accept()).rejects.toMatchObject({ code: 'ADDRESS_SUPPRESSED', statusCode: 409 })
    expect(wrote(statements, 'contact')).toHaveLength(0)
    expect(wrote(statements, 'hat_links')).toHaveLength(0)
  })

  it('attaches the hat to the surviving contact of a merge', async () => {
    holder.autoCreate.mockResolvedValueOnce({ status: 'matched', contactId: survivorId, isActive: true })
    const statements = install({
      emailMatches: [sourceId],
      contacts: {
        [sourceId]: { deleted_at: null, target_id: survivorId },
        [survivorId]: { deleted_at: null, target_id: null },
      },
    })
    const result = await accept()
    expect(result).toMatchObject({ status: 'accepted', contact_id: survivorId })
    expect(holder.autoCreate).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: tenant, email: address, active: true,
      source: { kind: 'sent_mail_candidate', id: candidateId },
    }))
    expect(wrote(statements, 'contact')).toHaveLength(0)
    const link = wrote(statements, 'hat_links')
    expect(link).toHaveLength(1)
    expect(link[0]!.parameters).toContain(survivorId)
    expect(link[0]!.parameters).not.toContain(sourceId)
  })
})

describe('A-1 e-mail import candidate acceptance and generation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })
  const accept = () =>
    new ContactEmailImportService().acceptCandidates({
      tenantId: tenant,
      userId: actor,
      candidateIds: [candidateId],
    })

  it('reports a candidate whose contact is in the trash as blocked, not as an error or success', async () => {
    const statements = install({
      emailMatches: [trashedId],
      contacts: { [trashedId]: { deleted_at: new Date(), target_id: null } },
    })
    const result = await accept()
    expect(result).toMatchObject({
      success: false,
      accepted_count: 0,
      blocked_count: 1,
      error_count: 0,
      blocked: [{ candidate_id: candidateId, reason: 'contact_in_trash' }],
    })
    expect(wrote(statements, 'contact')).toHaveLength(0)
    expect(wrote(statements, 'email_contact_link')).toHaveLength(0)
  })

  it('blocks re-creating a purged contact from an import candidate', async () => {
    const statements = install({ purged: true })
    const result = await accept()
    expect(result).toMatchObject({
      blocked: [{ candidate_id: candidateId, reason: 'address_suppressed' }],
    })
    expect(wrote(statements, 'contact')).toHaveLength(0)
  })

  it('does not propose an address of a deleted contact again', async () => {
    const statements = install({ purged: true })
    // The source scan returns the deleted contact's address as the only candidate.
    const result = await withSourceRows(new ContactEmailImportService(), [
      { email_norm: address, display_name: 'Ada Lovelace', thread_count: 3 },
    ])
    expect(result).toMatchObject({ created: 0, updated: 0, skipped_deleted: 1 })
    expect(wrote(statements, 'contact_email_import_candidate')).toHaveLength(0)
  })
})

async function withSourceRows(
  service: ContactEmailImportService,
  rows: Array<Record<string, unknown>>
) {
  const spy = vi
    .spyOn(
      service as unknown as { getCandidateSourceRows: () => Promise<unknown[]> },
      'getCandidateSourceRows'
    )
    .mockResolvedValue(rows)
  try {
    return await service.generateCandidates({ tenantId: tenant, userId: actor, limit: 25 })
  } finally {
    spy.mockRestore()
  }
}

it.each([actor, '00000000-0000-4000-8000-000000000012'])('limits legacy candidate reads and rejection to member %s', async (userId) => {
  const statements = install({})
  const service = new ContactEmailImportService()
  await service.listCandidates({ tenantId: tenant, userId, page: 1, pageSize: 10 })
  await service.rejectCandidates({ tenantId: tenant, userId, candidateIds: [candidateId] })
  const queries = statements.filter(({ sql }) => sql.includes('"contact_email_import_candidate"'))
  expect(queries).toHaveLength(3)
  for (const statement of queries) {
    const position = statement.sql.match(/"user_id" = \$(\d+)/)
    expect(position).toBeTruthy()
    expect(statement.parameters[Number(position![1]) - 1]).toBe(userId)
  }
})
