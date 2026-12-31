import Fastify, { type FastifyRequest } from 'fastify'
import type { CompiledQuery } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { auth, executeQuery } = vi.hoisted(() => ({
  auth: {} as { userId?: string; tenantId?: string },
  executeQuery: vi.fn(),
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest) => {
    request.tenantId = auth.tenantId
    request.user = auth.userId
      ? ({ id: auth.userId, tenant_id: 'default-tenant' } as FastifyRequest['user'])
      : undefined
  },
}))

vi.mock('../middleware/request-context', () => ({ getRequestActorContext: vi.fn() }))

vi.mock('../config/database', async () => {
  const { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } =
    await import('kysely')
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery,
    streamQuery() {
      throw new Error('Streaming is not used by contact import')
    },
  })
  const db = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { getDatabase: () => db }
})

vi.mock('../services/ContactService', () => ({ contactService: {} }))
vi.mock('../services/SentContactIntelligenceService', () => ({
  parseNameFromDisplayOrEmail: vi.fn(),
}))
vi.mock('../services/contacts/auto-create/AutoContactCreator', () => ({
  autoContactCreator: { create: vi.fn() },
}))
vi.mock('../services/contacts/imports/service', () => ({ contactFileImportService: {} }))
vi.mock('../services/logging/AuditLogService', () => ({ auditLogService: {} }))
vi.mock('./contact-candidates-hats', () => ({ contactHatCandidateRoutes: async () => {} }))
vi.mock('./contact-unmatched', () => ({ contactUnmatchedRoutes: async () => {} }))
vi.mock('../db/repositories/emailMessage', () => ({
  countContactImportEmails: async () => ({ count: '0' }),
  countContactImportThreatSignals: async () => ({ scanned: '0', risky: '0' }),
}))

import { contactEmailImportService } from '../services/ContactEmailImportService'
import { contactImportRoutes } from './contact-import'

const tenant = '00000000-0000-4000-8000-000000000001'
const otherTenant = '00000000-0000-4000-8000-000000000002'
const firstUser = '00000000-0000-4000-8000-000000000011'
const secondUser = '00000000-0000-4000-8000-000000000012'
const thirdUser = '00000000-0000-4000-8000-000000000013'
const userWithoutMail = '00000000-0000-4000-8000-000000000014'
const summaryUrl = '/api/contacts/import/email/summary'

const firstAddress = 'first@example.test'
const secondAddress = 'second@example.test'
const thirdAddress = 'third@example.test'
const sharedAddress = 'shared@example.test'
const accounts = [
  { tenantId: tenant, userId: firstUser, account_email: '  FIRST@EXAMPLE.TEST  ' },
  { tenantId: tenant, userId: firstUser, account_email: firstAddress },
  { tenantId: tenant, userId: firstUser, account_email: 'alias@example.test' },
  { tenantId: tenant, userId: firstUser, account_email: '  ' },
  { tenantId: tenant, userId: userWithoutMail, account_email: null },
  { tenantId: tenant, userId: secondUser, account_email: secondAddress },
  { tenantId: tenant, userId: null, account_email: sharedAddress },
  { tenantId: otherTenant, userId: firstUser, account_email: 'other-tenant@example.test' },
  { tenantId: otherTenant, userId: thirdUser, account_email: thirdAddress },
]

const mailboxSelect = 'select "account_email" from "integration_account" where "tenant_id" = $1'

describe('contact email import Summary mailbox scope', () => {
  let app: ReturnType<typeof Fastify>

  beforeEach(async () => {
    auth.userId = firstUser
    auth.tenantId = tenant
    executeQuery.mockReset().mockImplementation(({ sql, parameters }: CompiledQuery) => {
      if (sql === mailboxSelect || sql === mailboxSelect + ' and "user_id" = $2') {
        return {
          rows: accounts
            .filter((account) => account.tenantId === parameters[0])
            .filter((account) => sql === mailboxSelect || account.userId === parameters[1])
            .map(({ account_email }) => ({ account_email })),
        }
      }
      // The mailboxes the member may read: without one, no mail and no candidate is read at all.
      if (sql.includes('reconnect_mail_readable')) {
        return {
          rows: [{ id: '00000000-0000-4000-8000-0000000000a1', reconnect_required: false, reconnect_mail_readable: false }],
        }
      }
      if (sql.trimStart().startsWith('with participant_metrics as (')) {
        return {
          rows: [firstAddress, secondAddress, sharedAddress].map((email_norm) => ({ email_norm })),
        }
      }
      return { rows: [] }
    })

    app = Fastify()
    app.decorateRequest('user', undefined)
    app.decorateRequest('tenantId', undefined)
    await app.register(contactImportRoutes)
  })

  afterEach(async () => {
    await app.close()
  })

  it.each([
    { userId: firstUser, tenantId: tenant, expected: [firstAddress, 'alias@example.test'] },
    { userId: secondUser, tenantId: tenant, expected: [secondAddress] },
    { userId: thirdUser, tenantId: otherTenant, expected: [thirdAddress] },
    { userId: userWithoutMail, tenantId: tenant, expected: [] },
  ])(
    'returns exactly the caller’s normalized addresses ($userId)',
    async ({ userId, tenantId, expected }) => {
      auth.userId = userId
      auth.tenantId = tenantId

      const response = await app.inject({ method: 'GET', url: summaryUrl })

      expect(response.statusCode).toBe(200)
      expect(response.json<{ own_mailboxes: string[] }>().own_mailboxes.sort()).toEqual(
        [...expected].sort()
      )
      expect(executeQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          sql: mailboxSelect + ' and "user_id" = $2',
          parameters: [tenantId, userId],
        })
      )
    }
  )

  it.each([{ userId: undefined, tenantId: tenant }, { userId: firstUser, tenantId: undefined }])(
    'rejects incomplete authenticated scope',
    async ({ userId, tenantId }) => {
      auth.userId = userId
      auth.tenantId = tenantId

      const response = await app.inject({ method: 'GET', url: summaryUrl })

      expect(response.statusCode).toBe(401)
      expect(executeQuery).not.toHaveBeenCalled()
    }
  )

  it('continues to exclude every tenant mailbox from candidate generation', async () => {
    const result = await contactEmailImportService.generateCandidates({
      tenantId: tenant,
      userId: firstUser,
      limit: 25,
    })

    expect(result).toMatchObject({
      scanned_source_candidates: 3,
      skipped_own_mailbox: 3,
      created: 0,
      updated: 0,
      items: [],
    })
    expect(executeQuery).toHaveBeenCalledWith(
      expect.objectContaining({ sql: mailboxSelect, parameters: [tenant] })
    )
  })
})
