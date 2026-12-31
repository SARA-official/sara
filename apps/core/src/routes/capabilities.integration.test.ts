import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import { Kysely, sql } from 'kysely'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Database } from '../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'

// A tenant admin: execution, source and promotion routes sit behind the workspace Labs gate.
// Ordinary-member refusal is covered by capabilities.authorization.test.ts.
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    const tenantId = request.headers['x-test-tenant-id']
    if (typeof tenantId !== 'string' || !tenantId.trim()) return
    request.tenantId = tenantId
    request.tenantRole = 'admin'
    request.user = {
      id: '11111111-1111-4111-8111-111111111111',
      email: 'test@example.invalid',
      tenant_id: tenantId,
      tenant_role: 'admin',
    }
  },
  requirePlatformAdmin: vi.fn(),
  setProtectedResponseNoStore: vi.fn(),
}))

import { capabilityRoutes } from './capabilities'
import {
  capabilityArtifactService,
  capabilitySandboxService,
  capabilitySideEffectService,
} from '../capabilities'
import { actionApprovalService } from '../services/ActionApprovalService'
import { artifactRef } from '../capabilities/utils'

const tenantId = id()
const otherTenantId = id()
const capabilityId = id()
const versionId = id()
const artifactId = id()
const attemptId = id()
const olderPromotionId = id()
const newerPromotionId = id()
let db: Kysely<Database>

function contentRef() {
  return artifactRef({
    tenantId,
    capabilityId,
    version: 1,
    attemptNumber: 1,
    entrypoint: 'main.py',
  })
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

async function cleanupCapabilityRows(tenant: string) {
  await db.deleteFrom('capability_promotions').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_usages').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_evaluations').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_tests').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_artifacts').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_attempts').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_versions').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capabilities').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('capability_demands').where('tenant_id', '=', tenant).execute()
}

async function seedCapabilityEvidence() {
  const createdAt = new Date('2026-05-10T12:00:00.000Z')
  const updatedAt = new Date('2026-05-10T12:05:00.000Z')

  await db
    .insertInto('capabilities')
    .values({
      id: capabilityId,
      tenant_id: tenantId,
      slug: 'route-test-capability',
      name: 'Route Test Capability',
      description: 'Route test capability.',
      capability_type: 'extractor',
      owner_scope: 'tenant_private',
      current_version_id: null,
      status: 'draft',
      created_from_demand_id: null,
      created_from_agent_run_id: null,
      created_by_principal_type: 'human',
      created_by_principal_id: null,
      created_at: createdAt,
      updated_at: updatedAt,
    })
    .execute()

  await db
    .insertInto('capability_versions')
    .values({
      id: versionId,
      tenant_id: tenantId,
      capability_id: capabilityId,
      version: 1,
      status: 'promotion_candidate',
      runtime_type: 'python_sandbox',
      artifact_type: 'python_script',
      input_schema: jsonb({ type: 'object' }),
      output_schema: jsonb({ type: 'object' }),
      required_tools: [],
      required_permissions: [],
      required_data_sources: ['contact'],
      risk_level: 'low',
      side_effect_level: 'read_only',
      autonomy_level: 'analyze_only',
      execution_policy: jsonb({ production_mutations: false }),
      sandbox_policy: jsonb({ network: false }),
      evaluator_policy: jsonb({ required: ['promotion_evaluator'] }),
      promotion_policy: jsonb({ allowed_levels: ['private_readonly'] }),
      score_overall: 0.82,
      score_success: 0.8,
      score_safety: 0.95,
      score_reusability: null,
      score_cost_efficiency: null,
      score_determinism: null,
      score_maintainability: null,
      created_at: createdAt,
      updated_at: updatedAt,
    })
    .execute()

  await db
    .updateTable('capabilities')
    .set({ current_version_id: versionId })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', capabilityId)
    .execute()

  await db
    .insertInto('capability_attempts')
    .values({
      id: attemptId,
      tenant_id: tenantId,
      capability_id: capabilityId,
      capability_version_id: versionId,
      agent_run_id: null,
      attempt_number: 1,
      objective: 'Route test attempt.',
      hypothesis: '',
      plan_json: jsonb({}),
      generated_artifact_id: null,
      status: 'generated',
      failure_reason: null,
      evaluator_result: jsonb({}),
      score: null,
      created_at: createdAt,
    })
    .execute()

  await db
    .insertInto('capability_artifacts')
    .values({
      id: artifactId,
      tenant_id: tenantId,
      capability_id: capabilityId,
      capability_version_id: versionId,
      attempt_id: attemptId,
      artifact_type: 'python_script',
      language: 'python',
      runtime: 'python_sandbox',
      content_ref: contentRef(),
      content_hash: 'artifact-hash-route-test',
      entrypoint: 'main.py',
      dependencies: jsonb([]),
      input_schema: jsonb({ type: 'object' }),
      output_schema: jsonb({ type: 'object' }),
      permissions_requested: [],
      static_analysis_result: jsonb({ allowed: true, issues: [] }),
      created_at: createdAt,
    })
    .execute()

  await db
    .insertInto('capability_promotions')
    .values([
      {
        id: olderPromotionId,
        tenant_id: tenantId,
        capability_id: capabilityId,
        capability_version_id: versionId,
        from_level: 'demand_only',
        to_level: 'private_readonly',
        requested_by_agent_run_id: null,
        approved_by_principal_type: null,
        approved_by_principal_id: null,
        promotion_reason: 'Rejected test promotion.',
        evidence: jsonb({ score: 0.4 }),
        status: 'rejected',
        created_at: new Date('2026-05-10T12:08:00.000Z'),
        approved_at: null,
      },
      {
        id: newerPromotionId,
        tenant_id: tenantId,
        capability_id: capabilityId,
        capability_version_id: versionId,
        from_level: 'demand_only',
        to_level: 'private_readonly',
        requested_by_agent_run_id: null,
        approved_by_principal_type: 'human',
        approved_by_principal_id: null,
        promotion_reason: 'Applied test promotion.',
        evidence: jsonb({ score: 0.95 }),
        status: 'applied',
        created_at: new Date('2026-05-10T12:10:00.000Z'),
        approved_at: new Date('2026-05-10T12:10:00.000Z'),
      },
    ])
    .execute()
}

describe('capability evidence routes', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
    await ensureTenant(db, otherTenantId)
  })

  beforeEach(async () => {
    await cleanupCapabilityRows(tenantId)
    await cleanupCapabilityRows(otherTenantId)
    await seedCapabilityEvidence()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    await cleanupCapabilityRows(tenantId)
    await cleanupCapabilityRows(otherTenantId)
    await cleanupTenant(db, tenantId)
    await cleanupTenant(db, otherTenantId)
    await db.destroy()
  })

  it('returns redacted artifact metadata for the authenticated tenant', async () => {
    const app = Fastify()
    await app.register(capabilityRoutes)

    const response = await app.inject({
      method: 'GET',
      url: `/api/capabilities/${capabilityId}/artifacts`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.artifacts).toHaveLength(1)
    expect(body.artifacts[0]).toMatchObject({
      id: artifactId,
      capability_id: capabilityId,
      capability_version_id: versionId,
      artifact_type: 'python_script',
      content_hash: 'artifact-hash-route-test',
      entrypoint: 'main.py',
    })
    expect(body.artifacts[0]).not.toHaveProperty('content_ref')

    await app.close()
  })

  it('returns artifact source content for a same-tenant capability artifact without leaking refs', async () => {
    const source = 'print("route content endpoint")'
    vi.spyOn(capabilityArtifactService, 'readArtifactContent').mockResolvedValue(source)
    const app = Fastify()
    await app.register(capabilityRoutes)

    const response = await app.inject({
      method: 'GET',
      url: `/api/capabilities/${capabilityId}/artifacts/${artifactId}/content`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.artifact).toMatchObject({
      id: artifactId,
      capability_id: capabilityId,
      capability_version_id: versionId,
      artifact_type: 'python_script',
      content_hash: 'artifact-hash-route-test',
      content: source,
    })
    expect(body.artifact).not.toHaveProperty('content_ref')
    expect(JSON.stringify(body)).not.toContain('content_ref')
    expect(JSON.stringify(body)).not.toContain(contentRef())

    await app.close()
  })

  it('returns not found for cross-tenant or mismatched artifact content requests', async () => {
    const app = Fastify()
    await app.register(capabilityRoutes)

    const [crossTenantResponse, mismatchedCapabilityResponse] = await Promise.all([
      app.inject({
        method: 'GET',
        url: `/api/capabilities/${capabilityId}/artifacts/${artifactId}/content`,
        headers: { 'x-test-tenant-id': otherTenantId },
      }),
      app.inject({
        method: 'GET',
        url: `/api/capabilities/${id()}/artifacts/${artifactId}/content`,
        headers: { 'x-test-tenant-id': tenantId },
      }),
    ])

    expect(crossTenantResponse.statusCode).toBe(404)
    expect(mismatchedCapabilityResponse.statusCode).toBe(404)
    expect(crossTenantResponse.json().error.code).toBe('NOT_FOUND')
    expect(mismatchedCapabilityResponse.json().error.code).toBe('NOT_FOUND')

    await app.close()
  })

  it('returns a clear unavailable error when artifact metadata exists without source content', async () => {
    vi.spyOn(capabilityArtifactService, 'readArtifactContent').mockResolvedValue(null)
    const app = Fastify()
    await app.register(capabilityRoutes)

    const response = await app.inject({
      method: 'GET',
      url: `/api/capabilities/${capabilityId}/artifacts/${artifactId}/content`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(response.statusCode).toBe(409)
    const body = response.json()
    expect(body.error).toMatchObject({
      code: 'ARTIFACT_CONTENT_UNAVAILABLE',
      message: 'Artifact source content is unavailable',
    })
    expect(JSON.stringify(body)).not.toContain('content_ref')
    expect(JSON.stringify(body)).not.toContain(contentRef())

    await app.close()
  })

  it('returns persisted isolated-process logs for a same-tenant capability test', async () => {
    const sandbox = await capabilitySandboxService.runPython({
      content: `
import json
import sys

payload = json.loads(sys.stdin.read() or "{}")
print(json.dumps({"status": "ok", "data": {"echo": payload}, "confidence": 1, "warnings": [], "metadata": {}}))
print("api_key=route-secret-value", file=sys.stderr)
`,
      inputJson: { route: true },
    })
    expect(sandbox.logs_ref).toBeTruthy()
    const testId = id()
    await db
      .insertInto('capability_tests')
      .values({
        id: testId,
        tenant_id: tenantId,
        capability_id: capabilityId,
        capability_version_id: versionId,
        attempt_id: null,
        test_type: 'sandbox_execution',
        test_input: jsonb({ route: true }),
        expected_output: jsonb({ status: 'ok' }),
        actual_output: sandbox.output_json ? jsonb(sandbox.output_json) : null,
        passed: sandbox.success,
        score: sandbox.success ? 1 : 0,
        error: sandbox.error,
        logs_ref: sandbox.logs_ref,
        duration_ms: sandbox.duration_ms,
        cost_estimate_microcents: 0,
        created_at: new Date('2026-05-10T12:20:00.000Z'),
      })
      .execute()

    const app = Fastify()
    await app.register(capabilityRoutes)

    const response = await app.inject({
      method: 'GET',
      url: `/api/capabilities/${capabilityId}/tests/${testId}/logs`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.logs).toMatchObject({
      test_id: testId,
      capability_id: capabilityId,
      test_type: 'sandbox_execution',
      stderr_truncated: false,
    })
    expect(body.logs.stdout).toContain('"status": "ok"')
    expect(body.logs.stderr).toContain('api_key=[REDACTED]')
    expect(JSON.stringify(body)).not.toContain('route-secret-value')
    expect(JSON.stringify(body)).not.toContain('logs_ref')
    expect(JSON.stringify(body)).not.toContain('capability-sandbox-log://')

    await app.close()
  })

  it('does not leak persisted test logs across tenants or mismatched capabilities', async () => {
    const sandbox = await capabilitySandboxService.runPython({
      content: `
import json
import sys

json.loads(sys.stdin.read() or "{}")
print(json.dumps({"status": "ok", "data": {}, "confidence": 1, "warnings": [], "metadata": {}}))
print("tenant scoped logs", file=sys.stderr)
`,
      inputJson: {},
    })
    const testId = id()
    await db
      .insertInto('capability_tests')
      .values({
        id: testId,
        tenant_id: tenantId,
        capability_id: capabilityId,
        capability_version_id: versionId,
        attempt_id: null,
        test_type: 'sandbox_execution',
        test_input: jsonb({}),
        expected_output: jsonb({ status: 'ok' }),
        actual_output: sandbox.output_json ? jsonb(sandbox.output_json) : null,
        passed: sandbox.success,
        score: sandbox.success ? 1 : 0,
        error: sandbox.error,
        logs_ref: sandbox.logs_ref,
        duration_ms: sandbox.duration_ms,
        cost_estimate_microcents: 0,
        created_at: new Date('2026-05-10T12:21:00.000Z'),
      })
      .execute()

    const app = Fastify()
    await app.register(capabilityRoutes)

    const [crossTenantResponse, mismatchedCapabilityResponse] = await Promise.all([
      app.inject({
        method: 'GET',
        url: `/api/capabilities/${capabilityId}/tests/${testId}/logs`,
        headers: { 'x-test-tenant-id': otherTenantId },
      }),
      app.inject({
        method: 'GET',
        url: `/api/capabilities/${id()}/tests/${testId}/logs`,
        headers: { 'x-test-tenant-id': tenantId },
      }),
    ])

    expect(crossTenantResponse.statusCode).toBe(404)
    expect(mismatchedCapabilityResponse.statusCode).toBe(404)

    await app.close()
  })

  it('returns a clear unavailable error when a capability test has no logs', async () => {
    const testId = id()
    await db
      .insertInto('capability_tests')
      .values({
        id: testId,
        tenant_id: tenantId,
        capability_id: capabilityId,
        capability_version_id: versionId,
        attempt_id: null,
        test_type: 'sandbox_execution',
        test_input: jsonb({}),
        expected_output: jsonb({ status: 'ok' }),
        actual_output: jsonb({ status: 'ok' }),
        passed: true,
        score: 1,
        error: null,
        logs_ref: null,
        duration_ms: 1,
        cost_estimate_microcents: 0,
        created_at: new Date('2026-05-10T12:22:00.000Z'),
      })
      .execute()

    const app = Fastify()
    await app.register(capabilityRoutes)

    const response = await app.inject({
      method: 'GET',
      url: `/api/capabilities/${capabilityId}/tests/${testId}/logs`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json().error).toMatchObject({
      code: 'TEST_LOGS_UNAVAILABLE',
      message: 'Capability test logs are unavailable',
    })

    await app.close()
  })

  it('returns promotions newest first for the authenticated tenant', async () => {
    const app = Fastify()
    await app.register(capabilityRoutes)

    const response = await app.inject({
      method: 'GET',
      url: `/api/capabilities/${capabilityId}/promotions`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.promotions.map((promotion: { id: string }) => promotion.id)).toEqual([
      newerPromotionId,
      olderPromotionId,
    ])
    expect(body.promotions[0]).toMatchObject({
      status: 'applied',
      promotion_reason: 'Applied test promotion.',
    })

    await app.close()
  })

  it('does not return another tenant capability evidence', async () => {
    const app = Fastify()
    await app.register(capabilityRoutes)

    const [artifactsResponse, promotionsResponse] = await Promise.all([
      app.inject({
        method: 'GET',
        url: `/api/capabilities/${capabilityId}/artifacts`,
        headers: { 'x-test-tenant-id': otherTenantId },
      }),
      app.inject({
        method: 'GET',
        url: `/api/capabilities/${capabilityId}/promotions`,
        headers: { 'x-test-tenant-id': otherTenantId },
      }),
    ])

    expect(artifactsResponse.statusCode).toBe(200)
    expect(promotionsResponse.statusCode).toBe(200)
    expect(artifactsResponse.json().artifacts).toEqual([])
    expect(promotionsResponse.json().promotions).toEqual([])

    await app.close()
  })

  it('executes a private read-only canary without exposing artifact content references', async () => {
    const source = 'route-test-python-source-without-content-ref'
    vi.spyOn(capabilityArtifactService, 'readArtifactContent').mockResolvedValue(source)
    vi.spyOn(capabilitySandboxService, 'analyzePython').mockReturnValue({
      passed: true,
      issues: [],
      risk_flags: [],
      metadata: { analyzer: 'static_python_v1' },
    })
    vi.spyOn(capabilitySandboxService, 'runPython').mockResolvedValue({
      success: true,
      output_json: { status: 'ok', data: { route: true }, confidence: 0.88 },
      logs_ref: null,
      duration_ms: 25,
      error: null,
      resource_usage: { sandbox: 'fake-route' },
    })
    await db
      .updateTable('capabilities')
      .set({ status: 'active' })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', capabilityId)
      .execute()
    await db
      .updateTable('capability_versions')
      .set({
        status: 'private_active',
        side_effect_level: 'read_only',
        autonomy_level: 'analyze_only',
        runtime_type: 'python_sandbox',
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', versionId)
      .execute()

    const app = Fastify()
    await app.register(capabilityRoutes)

    const response = await app.inject({
      method: 'POST',
      url: `/api/capabilities/${capabilityId}/executions`,
      headers: { 'x-test-tenant-id': tenantId },
      payload: {
        capability_version_id: versionId,
        input: { raw_request: 'route canary', items: [] },
      },
    })

    expect(response.statusCode).toBe(201)
    const body = response.json()
    expect(body).toMatchObject({
      capability_id: capabilityId,
      capability_version_id: versionId,
      result: {
        success: true,
        output_json: { status: 'ok', data: { route: true }, confidence: 0.88 },
      },
      usage: {
        capability_id: capabilityId,
        capability_version_id: versionId,
        success: true,
      },
    })
    expect(JSON.stringify(body)).not.toContain('content_ref')
    expect(JSON.stringify(body)).not.toContain(contentRef())
    expect(JSON.stringify(body)).not.toContain(source)

    await app.close()
  })

  it('rejects side-effect preview requests for read-only capability versions', async () => {
    const app = Fastify()
    await app.register(capabilityRoutes)

    const response = await app.inject({
      method: 'POST',
      url: `/api/capabilities/${capabilityId}/side-effects/preview`,
      headers: { 'x-test-tenant-id': tenantId },
      payload: {
        capability_version_id: versionId,
        intent: {
          intent: 'tasks.update',
          payload: { task_id: id(), title: 'Should not preview' },
        },
      },
    })

    expect(response.statusCode).toBe(400)
    expect(response.json().error.code).toBe('NOT_SIDE_EFFECTING')

    await app.close()
  })

  it('returns the exact pending approval revision needed by the existing choice buttons', async () => {
    const actionLogId = id()
    const revision = '2026-10-08 09:30:00.123456+00'
    const sourceHash = 'a'.repeat(64)
    vi.spyOn(capabilitySideEffectService, 'createDryRunPreview').mockResolvedValue({
      test: {} as never,
      evaluation: {} as never,
      core_result: { action_log_id: actionLogId } as never,
    })
    const approvals = vi.spyOn(actionApprovalService, 'listApprovals').mockResolvedValue([
      {
        id: actionLogId,
        approval_revision_token: revision,
        approval_source_hash: sourceHash,
      },
    ])
    const app = Fastify()
    await app.register(capabilityRoutes)

    const response = await app.inject({
      method: 'POST',
      url: `/api/capabilities/${capabilityId}/side-effects/preview`,
      headers: { 'x-test-tenant-id': tenantId },
      payload: {
        capability_version_id: versionId,
        intent: { intent: 'tasks.update', payload: { task_id: id(), title: 'Preview' } },
      },
    })

    expect(response.statusCode).toBe(201)
    expect(response.json().approval_choice_snapshot).toEqual({
      approval_revision_token: revision,
      approval_source_hash: sourceHash,
    })
    expect(approvals).toHaveBeenCalledWith({
      tenantId,
      actionLogId,
      status: 'pending',
      limit: 1,
    })

    await app.close()
  })
})
