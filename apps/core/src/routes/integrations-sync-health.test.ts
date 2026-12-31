/**
 * (residual) — sync-run failures have to be readable.
 *
 * The row shapes here are the ones measured on the shared dev database on 2026-08-14: Microsoft
 * mail running `partial` with `expected_total: 0` and a SQL error message, Google mail `partial`
 * with real totals, an in-flight calendar run with a null status, and an account that has never
 * produced a run.
 */
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  buildSyncHealthPayload,
  integrationsSyncHealthRoutes,
  resolveRunState,
  summarizeCounters,
  summarizeRunError,
  SYNC_HEALTH_SCHEMA,
} from './integrations-sync-health'

const { authState, dbState } = vi.hoisted(() => ({
  authState: { userId: 'user-1', tenantId: 'tenant-1' } as {
    userId?: string
    tenantId?: string
  },
  dbState: { rows: [] as unknown[] },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    request.user = authState.userId
      ? ({ id: authState.userId, tenant_id: authState.tenantId } as FastifyRequest['user'])
      : undefined
    request.tenantId = authState.tenantId
  },
}))

vi.mock('../config/database', () => ({
  getDatabase: () => ({}),
}))

vi.mock('kysely', async () => {
  const actual = await vi.importActual<typeof import('kysely')>('kysely')
  const sql = Object.assign(() => ({ execute: async () => ({ rows: dbState.rows }) }), {
    val: (value: unknown) => value,
    raw: (value: unknown) => value,
    join: actual.sql.join,
  })
  return { ...actual, sql }
})

async function buildApp() {
  const app = Fastify()
  app.decorateRequest('user', undefined)
  app.decorateRequest('tenantId', undefined)
  await app.register(integrationsSyncHealthRoutes, { prefix: '' })
  return app
}

describe('resolveRunState', () => {
  it('treats a null status with no finished_at as still running, not as a failure', () => {
    expect(resolveRunState({ run_id: 'run-1', status: null, finished_at: null })).toBe('running')
  })

  it('treats a finished run that never recorded a status as an error', () => {
    expect(
      resolveRunState({ run_id: 'run-1', status: null, finished_at: '2026-08-13T22:00:00Z' })
    ).toBe('error')
  })

  it('reports an account with no run at all', () => {
    expect(resolveRunState({ run_id: null, status: null, finished_at: null })).toBe('never_run')
  })

  it.each(['success', 'partial', 'error'] as const)('passes through %s verbatim', (status) => {
    expect(resolveRunState({ run_id: 'r', status, finished_at: '2026-08-13T22:00:00Z' })).toBe(
      status
    )
  })
})

describe('summarizeCounters', () => {
  it('keeps "not reported" distinct from zero', () => {
    const summary = summarizeCounters({ expected_total: 0, fetched: 1 })
    expect(summary.expected_total).toBe(0)
    expect(summary.fetched).toBe(1)
    expect(summary.upserted).toBeNull()
  })

  it('returns all-null for an absent counter bag', () => {
    const summary = summarizeCounters(null)
    expect(summary.expected_total).toBeNull()
    expect(summary.fetched).toBeNull()
    expect(summary.phase).toBeNull()
    expect(summary.resumable).toBe(false)
  })

  it('coerces numeric strings that jsonb round-trips can produce', () => {
    expect(summarizeCounters({ fetched: '64', expected_total: '67' })).toMatchObject({
      fetched: 64,
      expected_total: 67,
    })
  })
})

describe('summarizeRunError', () => {
  it('reads the measured {message} shape', () => {
    expect(summarizeRunError({ message: 'could not determine data type of parameter $1' })).toEqual(
      {
        message: 'could not determine data type of parameter $1',
        code: null,
        samples: [],
        stopped_by_operator: false,
      }
    )
  })

  it('promotes the first sample when only an errors array is present', () => {
    const summary = summarizeRunError({ errors: ['429 Too Many Requests', 'timeout'] })
    expect(summary?.message).toBe('429 Too Many Requests')
    expect(summary?.samples).toEqual(['429 Too Many Requests', 'timeout'])
  })

  it('never renders an empty error block for a payload it cannot read', () => {
    const summary = summarizeRunError({ provider: 'google', account_id: 'acc-1' })
    expect(summary?.message).toBe('Run recorded an error payload with no message')
  })

  it('returns null when there is genuinely no error', () => {
    expect(summarizeRunError(null)).toBeNull()
    expect(summarizeRunError({})).toBeNull()
  })

  it('labels an operator stop as such', () => {
    expect(summarizeRunError({ stopped_by_operator: true })?.message).toBe('Stopped by operator')
  })
})

describe('buildSyncHealthPayload', () => {
  const rows = [
    {
      integration_account_id: 'acc-ms',
      provider: 'microsoft',
      account_label: 'Work',
      account_email: 'work@example.com',
      account_status: 'active',
      heartbeat_sync_enabled: true,
      product: 'mail' as const,
      run_id: 'run-ms-mail',
      status: 'partial' as const,
      mode: 'delta',
      run_trigger: 'heartbeat',
      started_at: new Date('2026-08-13T22:43:01.553Z'),
      finished_at: new Date('2026-08-13T22:43:03.570Z'),
      counters: { expected_total: 0, fetched: 1, progress_percent: 0 },
      error: { message: 'could not determine data type of parameter $1' },
    },
    {
      integration_account_id: 'acc-ms',
      provider: 'microsoft',
      account_label: 'Work',
      account_email: 'work@example.com',
      account_status: 'active',
      heartbeat_sync_enabled: true,
      product: 'calendar' as const,
      run_id: 'run-ms-cal',
      status: null,
      mode: 'delta',
      run_trigger: 'heartbeat',
      started_at: new Date('2026-08-13T22:43:00.547Z'),
      finished_at: null,
      counters: {},
      error: null,
    },
    {
      integration_account_id: 'acc-imap',
      provider: 'imap',
      account_label: 'Legacy',
      account_email: null,
      account_status: 'active',
      heartbeat_sync_enabled: false,
      product: 'mail' as const,
      run_id: null,
      status: null,
      mode: null,
      run_trigger: null,
      started_at: null,
      finished_at: null,
      counters: null,
      error: null,
    },
  ]

  it('groups products under their account and counts every state', () => {
    const payload = buildSyncHealthPayload(rows) as any

    expect(payload.schema).toBe(SYNC_HEALTH_SCHEMA)
    expect(payload.accounts).toHaveLength(2)
    expect(payload.totals).toMatchObject({
      accounts: 2,
      products: 3,
      partial: 1,
      running: 1,
      never_run: 1,
      with_error_payload: 1,
    })
  })

  it('carries the failing run message through to the payload', () => {
    const payload = buildSyncHealthPayload(rows) as any
    const mail = payload.accounts[0].products.find((entry: any) => entry.product === 'mail')

    expect(mail.state).toBe('partial')
    expect(mail.error.message).toBe('could not determine data type of parameter $1')
    expect(mail.counters.expected_total).toBe(0)
    expect(mail.counters.fetched).toBe(1)
    expect(mail.duration_ms).toBe(2017)
  })

  it('reports an account that has never synced instead of omitting it', () => {
    const payload = buildSyncHealthPayload(rows) as any
    const imap = payload.accounts.find((entry: any) => entry.provider === 'imap')

    expect(imap.products[0]).toMatchObject({ state: 'never_run', run_id: null, error: null })
  })
})

describe('GET /api/integrations/sync-health', () => {
  let app: Awaited<ReturnType<typeof buildApp>>

  beforeEach(async () => {
    vi.clearAllMocks()
    authState.userId = 'user-1'
    authState.tenantId = 'tenant-1'
    dbState.rows = []
    app = await buildApp()
  })

  afterEach(async () => {
    await app.close()
  })

  it('rejects an unauthenticated caller', async () => {
    authState.userId = undefined
    authState.tenantId = undefined

    const response = await app.inject({ method: 'GET', url: '/api/integrations/sync-health' })
    expect(response.statusCode).toBe(401)
  })

  it('returns the health payload for the authenticated mailbox owner', async () => {
    dbState.rows = [
      {
        integration_account_id: 'acc-google',
        provider: 'google',
        account_label: 'Primary',
        account_email: 'primary@example.com',
        account_status: 'active',
        heartbeat_sync_enabled: true,
        product: 'mail',
        run_id: 'run-1',
        status: 'partial',
        mode: 'delta',
        run_trigger: 'heartbeat',
        started_at: new Date('2026-08-13T22:42:18.925Z'),
        finished_at: new Date('2026-08-13T22:42:21.979Z'),
        counters: { expected_total: 67, fetched: 64, progress_percent: 96 },
        error: { message: 'could not determine data type of parameter $1' },
      },
    ]

    const response = await app.inject({ method: 'GET', url: '/api/integrations/sync-health' })
    expect(response.statusCode).toBe(200)

    const body = response.json()
    expect(body.schema).toBe(SYNC_HEALTH_SCHEMA)
    expect(body.accounts[0].products[0].error.message).toBe(
      'could not determine data type of parameter $1'
    )
    expect(body.totals.partial).toBe(1)
  })

  it('rejects an unreadable product filter value', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/integrations/sync-health?product=' + 'x'.repeat(100),
    })
    expect(response.statusCode).toBe(400)
  })
})
