import Fastify from 'fastify'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { OperationError } from '../utils/errors'

const tenantId = '00000000-0000-4000-8000-000000000001'
const hatId = '00000000-0000-4000-8000-0000000000aa'
const accepted = '00000000-0000-4000-8000-0000000000c1'
const review = '00000000-0000-4000-8000-0000000000c2'
const trashed = '00000000-0000-4000-8000-0000000000c3'
const suppressed = '00000000-0000-4000-8000-0000000000c4'
const failing = '00000000-0000-4000-8000-0000000000c5'

const state = vi.hoisted(() => ({
  db: null as unknown,
  statements: [] as Array<{ sql: string; parameters: readonly unknown[] }>,
  acceptCandidate: vi.fn(),
  userId: '00000000-0000-4000-8000-000000000002',
}))

vi.mock('../config/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/database')>()),
  getDatabase: () => state.db,
}))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: { tenantId?: string; user?: { id: string } }) => {
    request.tenantId = tenantId
    request.user = { id: state.userId }
  },
}))
vi.mock('../coreengine', () => ({ coreEngine: {} }))
vi.mock('../lib/auth', () => ({ getSupabaseServiceClient: vi.fn() }))
vi.mock('../services/HatInjectionService', () => ({ hatInjectionService: {} }))
vi.mock('../services/HatService', () => ({ hatService: { getByIdForTenant: async () => ({ id: hatId }) } }))
vi.mock('../services/HatContextHubService', () => ({ hatContextHubService: {} }))
vi.mock('../services/HatDiscoveryService', () => ({ hatDiscoveryService: {} }))
vi.mock('../services/IntegrationAccountService', () => ({ integrationAccountService: { getProviderStatus: async () => ({ accounts: [] }) }, isMailEnabled: () => true }))
vi.mock('../services/SentContactIntelligenceService', () => ({
  sentContactIntelligenceService: { acceptCandidate: state.acceptCandidate },
}))

import { hatRoutes } from './hats'

function fakeDb() {
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        state.statements.push(query)
        if (query.sql.includes('from "contact_candidate"'))
          return {
            rows: [
              { id: review, email_norm: 'j.doe@example.test' },
              { id: trashed, email_norm: 'ada@example.test' },
              { id: suppressed, email_norm: 'gone@example.test' },
            ],
          }
        return { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }) as never
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

describe('D-2 hat sent-contact acceptance names each blocked address and why', () => {
  beforeEach(() => {
    state.statements = []
    state.db = fakeDb()
    state.acceptCandidate.mockReset()
    state.acceptCandidate.mockImplementation(async ({ candidateId }: { candidateId: string }) => {
      if (candidateId === accepted) return { status: 'accepted', candidate_id: accepted }
      if (candidateId === review)
        return { status: 'needs_review', candidate_id: review, reason: 'low_name_confidence' }
      if (candidateId === trashed)
        throw new OperationError('in the trash; restore it', 'CONTACT_IN_TRASH', 409)
      if (candidateId === suppressed)
        throw new OperationError('not recreated without confirmation', 'ADDRESS_SUPPRESSED', 409)
      throw new Error('Candidate not found')
    })
  })

  it('files trashed and deleted addresses under blocked with a reason, failures under errors', async () => {
    const app = Fastify()
    await app.register(hatRoutes, { prefix: '/api/hats' })
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/hats/${hatId}/sent-contact-candidates/accept`,
        payload: { candidate_ids: [accepted, review, trashed, suppressed, failing] },
      })
      expect(response.statusCode).toBe(200)
      const body = response.json()
      expect(body).toMatchObject({
        success: false,
        requested_count: 5,
        accepted_count: 1,
        blocked_count: 3,
        error_count: 1,
      })
      expect(
        body.blocked.map((entry: { candidate_id: string; reason: string; email: string }) => [
          entry.candidate_id,
          entry.reason,
          entry.email,
        ])
      ).toEqual([
        [review, 'low_name_confidence', 'j.doe@example.test'],
        [trashed, 'contact_in_trash', 'ada@example.test'],
        [suppressed, 'address_suppressed', 'gone@example.test'],
      ])
      expect(body.errors).toEqual([{ candidate_id: failing, message: 'Candidate not found' }])
      // The addresses are read for this hat and tenant only.
      const lookup = state.statements.find((query) => query.sql.includes('contact_candidate'))!
      expect(lookup.parameters).toEqual(expect.arrayContaining([tenantId, hatId]))
    } finally {
      await app.close()
    }
  })

  it('reads no addresses when nothing was blocked', async () => {
    const app = Fastify()
    await app.register(hatRoutes, { prefix: '/api/hats' })
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/api/hats/${hatId}/sent-contact-candidates/accept`,
        payload: { candidate_ids: [accepted] },
      })
      expect(response.json()).toMatchObject({ success: true, accepted_count: 1, blocked: [] })
      expect(state.statements).toHaveLength(0)
    } finally {
      await app.close()
    }
  })
})

it.each(['00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003'])(
  'reads and saves only the current member’s hat mail state (%s)',
  async (userId) => {
    state.userId = userId
    state.db = fakeDb()
    state.statements = []
    const app = Fastify()
    await app.register(hatRoutes, { prefix: '/api/hats' })
    try {
      const onboarding = {
        version: 1, latest_run: null,
        settings: { window: '6m', account_scope: 'all', sender_filter: null, receiver_filter: null,
          subject_filter: 'topic', content_filter: null, automation_id: null },
      }
      for (const [path, payload] of [
        ['sent-mail-onboarding-state', onboarding],
        ['mail-preferences', { prefer_provider_primary: true }],
      ] as const) {
        const url = `/api/hats/${hatId}/${path}`
        expect((await app.inject({ method: 'PATCH', url, payload })).statusCode).toBe(200)
        expect((await app.inject({ method: 'GET', url })).statusCode).toBe(200)
      }
      const settings = state.statements.filter(({ sql }) => sql.includes('"user_settings"'))
      expect(settings).toHaveLength(4)
      for (const { parameters } of [...settings, ...state.statements.filter(({ sql }) => sql.includes('"automation_run"'))]) {
        expect(parameters).toEqual(expect.arrayContaining([tenantId, userId]))
      }
      for (const key of ['mail.preferences.v1', 'onboarding.sent_mail_state.v1']) {
        expect(settings.filter(({ parameters }) => parameters.includes(`hat.${hatId}.${key}`))).toHaveLength(2)
      }
    } finally {
      await app.close()
    }
  }
)
