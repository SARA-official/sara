import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify, {
  type FastifyReply,
  type FastifyRequest,
  type preHandlerHookHandler,
} from 'fastify'
import { normalizeTenantScope, requirePlatformAdminHook } from '../middleware/auth'
import type { AIUsageAccountingReport } from '../ai-runtime/usage/accounting/contracts'
import { aiUsageAccountingRoutes } from './ai-usage-accounting'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222'
const WINDOW = 'from=2026-07-01T00%3A00%3A00.000Z&to=2026-08-01T00%3A00%3A00.000Z'

function emptyCoverage() {
  return {
    attempt_count: 0,
    terminal_known_count: 0,
    usage_known_count: 0,
    usage_unknown_count: 0,
    cost_known_count: 0,
    cost_unknown_count: 0,
    reconciliation_known_count: 0,
    reconciliation_unknown_count: 0,
    usage_coverage_bps: 0,
    cost_coverage_bps: 0,
    reconciliation_coverage_bps: 0,
    usage_quality: 'unknown' as const,
    cost_quality: 'unknown' as const,
    reconciliation_quality: 'unknown' as const,
  }
}

function report(
  scope: 'tenant' | 'platform',
  tenantId: string | null = scope === 'tenant' ? TENANT : null
): AIUsageAccountingReport {
  return {
    schema: 'sara.ai-usage-accounting.v1',
    scope,
    generated_at: '2026-08-01T00:00:01.000Z',
    query: {
      tenant_id: tenantId,
      from: '2026-07-01T00:00:00.000Z',
      to: '2026-08-01T00:00:00.000Z',
      bucket: 'day',
      provider: null,
      model: null,
      workload: null,
      currency: null,
      timezone: 'UTC',
    },
    coverage: emptyCoverage(),
    reconciliation: {
      counts: { exact: 0, probable: 0, unmatched: 0, disputed: 0, delayed: 0, adjusted: 0 },
      last_evidence_at: null,
      reconciled_through: null,
      unresolved_since: null,
      lag_seconds: null,
      lag_as_of: '2026-08-01T00:00:01.000Z',
      lag_basis: 'unknown',
      quality: 'unknown',
    },
    budget_observation: { mode: 'observe/warn', enforcement_active: false, statuses: [] },
    reservation_observation: {
      mode: 'observe/warn',
      enforcement_active: false,
      statuses: [],
    },
    platform_policy: {
      available: scope === 'platform',
      pricing_as_of: scope === 'platform' ? '2026-07-31T23:59:59.999Z' : null,
      pricing_versions: [],
    },
    groups: [],
    unmatched_records: [],
  }
}

async function authenticate(request: FastifyRequest, reply: FastifyReply) {
  const actor = request.headers['x-test-actor']
  if (!actor) return reply.status(401).send({ error: 'Unauthorized' })
  request.tenantId = TENANT
  request.user = {
    id: '33333333-3333-4333-8333-333333333333',
    email: 'usage-test@example.invalid',
    tenant_id: TENANT,
    tenant_role: actor === 'tenant-admin' ? 'admin' : 'user',
    role: actor === 'platform-admin' ? 'platform_admin' : 'member',
    is_platform_admin: actor === 'platform-admin',
  }
}

async function tenantGuard(request: FastifyRequest, reply: FastifyReply) {
  await authenticate(request, reply)
  if (reply.sent) return
  if (request.user?.tenant_role !== 'admin' && !request.user?.is_platform_admin) {
    return reply.status(403).send({ error: 'Tenant admin required' })
  }
}

async function platformGuard(request: FastifyRequest, reply: FastifyReply) {
  await authenticate(request, reply)
  if (reply.sent) return
  if (!request.user?.is_platform_admin) {
    return reply.status(403).send({ error: 'Platform admin required' })
  }
}

describe('AI usage accounting routes', () => {
  const getReport = vi.fn()

  beforeEach(() => {
    getReport.mockReset()
    getReport.mockImplementation(async (query) => report(query.scope, query.tenantId))
  })

  async function app(platformRead: preHandlerHookHandler = platformGuard) {
    const server = Fastify()
    await server.register(aiUsageAccountingRoutes, {
      service: { getReport },
      guards: { tenantRead: tenantGuard, platformRead },
    })
    return server
  }

  it('rejects unauthenticated and non-admin tenant reads', async () => {
    const server = await app()
    const unauthenticated = await server.inject({ method: 'GET', url: `/api/usage/ai?${WINDOW}` })
    const member = await server.inject({
      method: 'GET',
      url: `/api/usage/ai?${WINDOW}`,
      headers: { 'x-test-actor': 'member' },
    })
    expect(unauthenticated.statusCode).toBe(401)
    expect(member.statusCode).toBe(403)
    expect(getReport).not.toHaveBeenCalled()
    await server.close()
  })

  it('binds tenant reads to the authenticated tenant and rejects cross-tenant selectors', async () => {
    const server = await app()
    const accepted = await server.inject({
      method: 'GET',
      url: `/api/usage/ai?${WINDOW}`,
      headers: { 'x-test-actor': 'tenant-admin' },
    })
    expect(accepted.statusCode).toBe(200)
    expect(accepted.headers['x-sara-ai-usage-target']).toBe(`tenant:${TENANT}`)
    expect(getReport).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'tenant', tenantId: TENANT }),
      expect.any(AbortSignal)
    )

    getReport.mockClear()
    const rejected = await server.inject({
      method: 'GET',
      url: `/api/usage/ai?${WINDOW}&tenant_id=${OTHER_TENANT}`,
      headers: { 'x-test-actor': 'tenant-admin' },
    })
    expect(rejected.statusCode).toBe(400)
    expect(rejected.json()).toMatchObject({ code: 'INVALID_AI_USAGE_QUERY' })
    expect(getReport).not.toHaveBeenCalled()
    await server.close()
  })

  it('rejects non-platform admins and permits explicit platform tenant drill-down', async () => {
    const server = await app()
    const forbidden = await server.inject({
      method: 'GET',
      url: `/api/admin/usage/ai?${WINDOW}`,
      headers: { 'x-test-actor': 'tenant-admin' },
    })
    expect(forbidden.statusCode).toBe(403)

    const accepted = await server.inject({
      method: 'GET',
      url: `/api/admin/usage/ai?${WINDOW}&tenant_id=${OTHER_TENANT}`,
      headers: { 'x-test-actor': 'platform-admin' },
    })
    expect(accepted.statusCode).toBe(200)
    expect(getReport).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'platform', tenantId: OTHER_TENANT }),
      expect.any(AbortSignal)
    )
    await server.close()
  })

  it('exports the same report projection as deterministic CSV', async () => {
    const server = await app()
    const response = await server.inject({
      method: 'GET',
      url: `/api/usage/ai/export?${WINDOW}`,
      headers: { 'x-test-actor': 'tenant-admin' },
    })
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toContain('text/csv')
    expect(response.headers['content-disposition']).toContain(
      'sara-ai-usage-tenant-2026-07-01-2026-08-01.csv'
    )
    expect(response.headers['cache-control']).toBe('private, no-store')
    expect(response.headers['x-content-type-options']).toBe('nosniff')
    expect(response.headers['x-sara-ai-usage-target']).toBe(`tenant:${TENANT}`)
    expect(response.body).toContain('export_schema,report_scope,record_type')
    expect(getReport).toHaveBeenCalledTimes(1)
    await server.close()
  })

  it('preserves the original explicit target across real auth normalization for report and CSV', async () => {
    const normalizingPlatformGuard = async (request: FastifyRequest, reply: FastifyReply) => {
      await authenticate(request, reply)
      if (reply.sent) return
      normalizeTenantScope(request)
      await requirePlatformAdminHook(request, reply)
    }
    const server = await app(normalizingPlatformGuard)
    const targetQuery = `${WINDOW}&tenant_id=${OTHER_TENANT}`
    const json = await server.inject({
      method: 'GET',
      url: `/api/admin/usage/ai?${targetQuery}`,
      headers: { 'x-test-actor': 'platform-admin' },
    })
    const csv = await server.inject({
      method: 'GET',
      url: `/api/admin/usage/ai/export?${targetQuery}`,
      headers: { 'x-test-actor': 'platform-admin' },
    })

    expect(json.statusCode).toBe(200)
    expect(csv.statusCode).toBe(200)
    expect(json.json().query.tenant_id).toBe(OTHER_TENANT)
    expect(json.headers['x-sara-ai-usage-target']).toBe(`tenant:${OTHER_TENANT}`)
    expect(csv.headers['x-sara-ai-usage-target']).toBe(`tenant:${OTHER_TENANT}`)
    expect(getReport).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ scope: 'platform', tenantId: OTHER_TENANT }),
      expect.any(AbortSignal)
    )
    expect(getReport).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ scope: 'platform', tenantId: OTHER_TENANT }),
      expect.any(AbortSignal)
    )
    await server.close()
  })

  it('refuses a service response whose target does not equal the verified request target', async () => {
    getReport.mockResolvedValueOnce(report('platform', TENANT))
    const server = await app()
    const response = await server.inject({
      method: 'GET',
      url: `/api/admin/usage/ai?${WINDOW}&tenant_id=${OTHER_TENANT}`,
      headers: { 'x-test-actor': 'platform-admin' },
    })
    expect(response.statusCode).toBe(502)
    expect(response.json()).toMatchObject({ code: 'AI_USAGE_TARGET_MISMATCH' })
    await server.close()
  })

  it('refuses tenant-separated rows in a platform-wide aggregate response', async () => {
    const leaked = report('platform', null)
    leaked.groups = [
      {
        bucket_start: '2026-07-01T00:00:00.000Z',
        bucket_end: '2026-07-02T00:00:00.000Z',
        tenant_id: TENANT,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        workload: 'chat.core',
        attempts: {
          total: 1,
          succeeded: 1,
          failed: 0,
          timed_out: 0,
          cancelled: 0,
          terminal_unknown: 0,
        },
        tokens: {
          input: '1',
          cached_input: '0',
          cache_write_input: '0',
          output: '1',
          reasoning: '0',
          total: '2',
          audio_input: '0',
          audio_output: '0',
        },
        other_units: { item_count: null },
        coverage: emptyCoverage(),
        costs: [],
        reconciliation: {
          exact: 0,
          probable: 0,
          unmatched: 0,
          disputed: 0,
          delayed: 0,
          adjusted: 0,
        },
      },
    ]
    getReport.mockResolvedValue(leaked)
    const server = await app()
    const response = await server.inject({
      method: 'GET',
      url: `/api/admin/usage/ai?${WINDOW}`,
      headers: { 'x-test-actor': 'platform-admin' },
    })
    const csv = await server.inject({
      method: 'GET',
      url: `/api/admin/usage/ai/export?${WINDOW}`,
      headers: { 'x-test-actor': 'platform-admin' },
    })

    expect(response.statusCode).toBe(502)
    expect(csv.statusCode).toBe(502)
    expect(response.json()).toMatchObject({ code: 'AI_USAGE_TARGET_MISMATCH' })
    expect(csv.json()).toMatchObject({ code: 'AI_USAGE_TARGET_MISMATCH' })
    await server.close()
  })

  it.each([
    ['/api/usage/ai', 'tenant-admin', false],
    ['/api/usage/ai/export', 'tenant-admin', true],
    ['/api/admin/usage/ai', 'platform-admin', false],
    ['/api/admin/usage/ai/export', 'platform-admin', true],
    ['/api/admin/usage/ai/unmatched', 'platform-admin', false],
  ] as const)('marks %s private and non-cacheable', async (path, actor, csv) => {
    const server = await app()
    const response = await server.inject({
      method: 'GET',
      url: `${path}?${WINDOW}`,
      headers: { 'x-test-actor': actor },
    })
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('private, no-store')
    if (csv) expect(response.headers['x-content-type-options']).toBe('nosniff')
    await server.close()
  })

  it('keeps unmatched evidence behind the platform guard', async () => {
    const server = await app()
    const tenant = await server.inject({
      method: 'GET',
      url: `/api/admin/usage/ai/unmatched?${WINDOW}`,
      headers: { 'x-test-actor': 'tenant-admin' },
    })
    expect(tenant.statusCode).toBe(403)
    expect(getReport).not.toHaveBeenCalled()
    await server.close()
  })
})
