import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AI_USAGE_RECONCILIATION_IMPORT_SCHEMA } from '../ai-runtime/usage/reconciliation/contracts'
import { normalizeTenantScope, requirePlatformAdminHook } from '../middleware/auth'
import { aiUsageReconciliationRoutes } from './ai-usage-reconciliation'

const ACTIVE_TENANT = '11111111-1111-4111-8111-111111111111'
const TARGET_TENANT = '22222222-2222-4222-8222-222222222222'
const ACTOR = '33333333-3333-4333-8333-333333333333'
const HIDDEN_OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'

function body(overrides: Record<string, unknown> = {}) {
  return {
    schema: AI_USAGE_RECONCILIATION_IMPORT_SCHEMA,
    tenant_id: TARGET_TENANT,
    idempotency_key: 'provider-import-2026-07-19-route',
    reason_code: 'PROVIDER_USAGE_RECONCILIATION',
    resolved_provider: 'openai',
    credential_alias: null,
    source_kind: 'invoice',
    source_ref: 'invoice-2026-07-19',
    period_from: '2026-07-19T00:00:00.000Z',
    period_until: '2026-07-20T00:00:00.000Z',
    items: [
      {
        provider_record_id: 'invoice-line-1',
        provider_request_id: 'provider-request-1',
        reported_model: 'gpt-5.4-mini',
        sku: 'input',
        unit: 'token',
        quantity: '1000',
        amount_micros: '2000',
        currency: 'USD',
        occurred_at: '2026-07-19T10:00:00.000Z',
        evidence_available_at: '2026-07-19T10:05:00.000Z',
      },
    ],
    ...overrides,
  }
}

async function guard(request: FastifyRequest, reply: FastifyReply) {
  const actor = request.headers['x-test-actor']
  if (!actor) return reply.status(401).send({ error: 'Unauthorized' })
  request.tenantId = ACTIVE_TENANT
  request.tenantRole = actor === 'tenant-admin' ? 'admin' : 'user'
  request.isPlatformAdmin = actor === 'platform-admin'
  request.user = {
    id: ACTOR,
    email: 'platform-usage@example.invalid',
    tenant_id: ACTIVE_TENANT,
    tenant_role: request.tenantRole,
    is_platform_admin: request.isPlatformAdmin,
  }
  normalizeTenantScope(request)
  await requirePlatformAdminHook(request, reply)
}

describe('AI usage reconciliation import route', () => {
  const importBatch = vi.fn()

  beforeEach(() => {
    importBatch.mockReset()
    importBatch.mockImplementation(async (input) => ({
      schema: 'sara.ai-usage-reconciliation-result.v1',
      batch_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      target_tenant_id: input.tenantId,
      resolved_provider: input.resolvedProvider,
      credential_alias: input.credentialAlias,
      source_kind: input.sourceKind,
      source_ref: input.sourceRef,
      source_digest: input.sourceDigest,
      period_from: input.periodFrom.toISOString(),
      period_until: input.periodUntil.toISOString(),
      imported_at: '2026-07-19T12:00:00.000Z',
      item_count: input.items.length,
      state_counts: { exact: 1, unmatched: 0, disputed: 0, delayed: 0 },
      items: [],
    }))
  })

  async function app() {
    const server = Fastify()
    await server.register(aiUsageReconciliationRoutes, {
      importer: { importBatch },
      platformWriteGuard: guard,
    })
    return server
  }

  it('rejects unauthenticated users and tenant administrators', async () => {
    const server = await app()
    const unauthenticated = await server.inject({
      method: 'POST',
      url: '/api/admin/usage/ai/reconciliation/import',
      payload: body(),
    })
    const tenantAdmin = await server.inject({
      method: 'POST',
      url: '/api/admin/usage/ai/reconciliation/import',
      headers: { 'x-test-actor': 'tenant-admin' },
      payload: body(),
    })
    expect(unauthenticated.statusCode).toBe(401)
    expect(tenantAdmin.statusCode).toBe(403)
    expect(importBatch).not.toHaveBeenCalled()
    await server.close()
  })

  it('preserves the original explicit target across real auth tenant normalization', async () => {
    const server = await app()
    const response = await server.inject({
      method: 'POST',
      url: '/api/admin/usage/ai/reconciliation/import',
      headers: { 'x-test-actor': 'platform-admin' },
      payload: body(),
    })

    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('private, no-store')
    expect(response.json().target_tenant_id).toBe(TARGET_TENANT)
    expect(importBatch).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TARGET_TENANT }),
      expect.objectContaining({
        actorId: ACTOR,
        targetTenantId: TARGET_TENANT,
        isPlatformAdmin: true,
      })
    )
    await server.close()
  })

  it('rejects digest mismatches before invoking the importer', async () => {
    const server = await app()
    const response = await server.inject({
      method: 'POST',
      url: '/api/admin/usage/ai/reconciliation/import',
      headers: { 'x-test-actor': 'platform-admin' },
      payload: body({ source_digest: '0'.repeat(64) }),
    })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ code: 'AI_RECONCILIATION_DIGEST_MISMATCH' })
    expect(importBatch).not.toHaveBeenCalled()
    await server.close()
  })

  it('returns stable conflict errors without leaking identifiers from another tenant', async () => {
    const error = Object.assign(new Error('conflict'), {
      name: 'AIUsageReconciliationImportError',
      code: 'AI_RECONCILIATION_IDEMPOTENCY_CONFLICT',
      statusCode: 409,
    })
    const { AIUsageReconciliationImportError } =
      await import('../ai-runtime/usage/reconciliation/contracts')
    importBatch.mockRejectedValueOnce(
      new AIUsageReconciliationImportError(
        error.code,
        'The idempotency key was already used for a different immutable import',
        error.statusCode
      )
    )
    const server = await app()
    const response = await server.inject({
      method: 'POST',
      url: '/api/admin/usage/ai/reconciliation/import',
      headers: { 'x-test-actor': 'platform-admin' },
      payload: body(),
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({
      error: 'The idempotency key was already used for a different immutable import',
      code: 'AI_RECONCILIATION_IDEMPOTENCY_CONFLICT',
    })
    expect(response.body).not.toContain(HIDDEN_OTHER_TENANT_ID)
    await server.close()
  })

  it('maps unexpected persistence failures to one stable content-free error', async () => {
    importBatch.mockRejectedValueOnce(new Error(`database row ${HIDDEN_OTHER_TENANT_ID}`))
    const server = await app()
    const response = await server.inject({
      method: 'POST',
      url: '/api/admin/usage/ai/reconciliation/import',
      headers: { 'x-test-actor': 'platform-admin' },
      payload: body(),
    })
    expect(response.statusCode).toBe(500)
    expect(response.json()).toEqual({
      error: 'AI usage reconciliation import failed',
      code: 'AI_RECONCILIATION_IMPORT_FAILED',
    })
    expect(response.body).not.toContain(HIDDEN_OTHER_TENANT_ID)
    await server.close()
  })
})
