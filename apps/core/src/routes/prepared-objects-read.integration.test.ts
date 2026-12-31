import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import { Kysely, sql } from 'kysely'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Database } from '../config/database'
import {
  cleanupTenant,
  createEmailMessage,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  id,
} from '../tests/heartbeat/test-fixtures'

// Only authentication is replaced; the real module stays underneath. The workspace-capability
// gates on the prompt routes call its setProtectedResponseNoStore, which a bare factory left
// undefined (a 500 nothing saw, because this suite ran in no lane). Like the real hooks, the mock
// enters the database tenant context: the scheduled lane runs Core as the restricted sara_app role
// under FORCE RLS, where a request without that context reads no tenant row at all.
vi.mock('../middleware/auth', async (importOriginal) => {
  const { enterDatabaseTenantContext } = await import('../services/DatabaseTenantContext')
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  function authenticate(
    request: FastifyRequest,
    user: { id: string; role?: 'admin'; tenantRole?: 'admin'; platformAdmin?: boolean }
  ) {
    const tenantId = request.headers['x-test-tenant-id'] as string
    request.tenantId = tenantId
    if (user.platformAdmin) request.isPlatformAdmin = true
    request.user = {
      id: user.id,
      email: user.platformAdmin ? 'platform-admin@example.invalid' : 'test@example.invalid',
      tenant_id: tenantId,
      ...(user.role ? { role: user.role } : {}),
      ...(user.tenantRole ? { tenant_role: user.tenantRole } : {}),
      ...(user.platformAdmin ? { is_platform_admin: true } : {}),
    }
    enterDatabaseTenantContext({
      tenantId,
      userId: uuidPattern.test(user.id) ? user.id : null,
      tenantRole: user.tenantRole ?? 'user',
      isPlatformAdmin: Boolean(user.platformAdmin),
    })
  }
  function headerUserId(request: FastifyRequest) {
    const userIdHeader = request.headers['x-test-user-id']
    return typeof userIdHeader === 'string' && userIdHeader.trim() ? userIdHeader : 'test-user'
  }
  function hasTenant(request: FastifyRequest) {
    const tenantId = request.headers['x-test-tenant-id']
    return typeof tenantId === 'string' && Boolean(tenantId.trim())
  }
  return {
    ...(await importOriginal<typeof import('../middleware/auth')>()),
    requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
      if (!hasTenant(request)) return
      authenticate(request, {
        id: headerUserId(request),
        ...(request.headers['x-test-tenant-role'] === 'admin'
          ? { tenantRole: 'admin' as const }
          : {}),
      })
    },
    requireAdminHook: async (request: FastifyRequest, _reply: FastifyReply) => {
      if (!hasTenant(request)) return
      authenticate(request, { id: headerUserId(request), role: 'admin' })
    },
    requirePlatformAdmin: async (request: FastifyRequest, _reply: FastifyReply) => {
      if (!hasTenant(request)) return
      authenticate(request, { id: 'test-platform-admin', role: 'admin', platformAdmin: true })
    },
  }
})

import { preparedObjectsRoutes } from './prepared-objects'
import { executeCanonicalAgentTool } from '../ai-employees/canonical/tools/executor'

const tenantId = id()
const otherTenantId = id()
const objectRefId = id()
const objectId = id()
let db: Kysely<Database>

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

async function cleanupPreparedRows(tenant: string) {
  await db.deleteFrom('object_enrichment_job').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('prepared_metadata_prompt_eval_run').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('prepared_metadata_prompt_fixture').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('prepared_metadata_prompt_revision').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('prepared_object_evidence').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('prepared_object_item').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('prepared_object_question').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('prepared_object_projection').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('prepared_object_metadata').where('tenant_id', '=', tenant).execute()
  await db.deleteFrom('object_ref').where('tenant_id', '=', tenant).execute()
}

async function seedPreparedObject() {
  await db
    .insertInto('object_ref')
    .values({
      id: objectRefId,
      tenant_id: tenantId,
      workspace_id: null,
      object_type: 'note',
      object_id: objectId,
      source_kind: 'user_created',
      source_provider: null,
      source_external_id: null,
      source_account_id: null,
      owner_user_id: null,
      creator_user_id: null,
      active_hat_id: null,
      source_hash: 'hash-route-test',
      source_version: 1,
      visibility_scope: 'tenant',
      privacy_flags: jsonb({}),
      no_ai_usage: false,
      ai_enrichment_state: 'partial',
      enrichment_error: null,
    } as any)
    .execute()

  await db
    .insertInto('prepared_object_metadata')
    .values({
      tenant_id: tenantId,
      workspace_id: null,
      object_ref_id: objectRefId,
      object_type: 'note',
      object_id: objectId,
      source_hash: 'hash-route-test',
      processing_status: 'partial',
      enrichment_level: 'deterministic',
      intent_level: 'high',
      urgency_level: 'unknown',
      importance_level: 'medium',
      missing_context_flags: jsonb(['full_enrichment_required_for_ranking_or_final_answer']),
      ambiguity_flags: jsonb([]),
      risk_flags: jsonb([]),
      recommended_next_tool_calls: jsonb([]),
      agentic_reasoning_hints: jsonb([]),
      confidence_score: 0.55,
      detail_required: true,
      detail_reason: 'Needs detail inspection.',
      safe_to_answer_from_overview: false,
      full_enrichment_eligible: true,
    } as any)
    .execute()

  await db
    .insertInto('prepared_object_projection')
    .values({
      tenant_id: tenantId,
      workspace_id: null,
      object_ref_id: objectRefId,
      projection_key: 'agent_context_v1',
      projection_payload: jsonb({
        schema_version: 'agent_context_v1',
        title: 'Route test note',
        detail_required: true,
        raw_source_required: false,
        safe_to_answer_from_overview: false,
        recommended_next_tool_calls: [
          {
            tool: 'missing_tool',
            reason: 'Route test missing mapping.',
            payload_preview: {
              missing_tool: 'legacy_note_lookup_one',
              object_type: 'note',
              object_ref_id: objectRefId,
              reason_code: 'canonical_agent_tool_missing',
            },
          },
        ],
      }),
      source_hash: 'hash-route-test',
      status: 'active',
    } as any)
    .execute()

  await db
    .insertInto('prepared_object_evidence')
    .values({
      id: id(),
      tenant_id: tenantId,
      object_ref_id: objectRefId,
      evidence_type: 'field_presence',
      source_field: 'metadata',
      source_ref: 'fixture',
      excerpt: 'raw body should never appear in workbench inspector',
      payload: jsonb({ body_text: 'raw body should never appear' }),
      confidence_score: 0.8,
    } as any)
    .execute()
}

async function seedPreparedObjectJobs() {
  await db
    .insertInto('object_enrichment_job')
    .values({
      id: id(),
      tenant_id: tenantId,
      workspace_id: null,
      object_ref_id: objectRefId,
      recipe_id: null,
      job_kind: 'incremental',
      status: 'failed',
      input_hash: 'route-test-old-job',
      created_at: new Date('2026-09-07T10:00:00.000Z'),
      updated_at: new Date('2026-09-07T10:01:00.000Z'),
    } as any)
    .execute()

  await db
    .insertInto('object_enrichment_job')
    .values({
      id: id(),
      tenant_id: tenantId,
      workspace_id: null,
      object_ref_id: objectRefId,
      recipe_id: null,
      job_kind: 'incremental',
      status: 'completed',
      input_hash: 'route-test-new-job',
      created_at: new Date('2026-09-07T11:00:00.000Z'),
      updated_at: new Date('2026-09-07T11:01:00.000Z'),
    } as any)
    .execute()
}

describe('prepared object read routes', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
    await ensureTenant(db, otherTenantId)
  })

  beforeEach(async () => {
    await cleanupPreparedRows(tenantId)
    await cleanupPreparedRows(otherTenantId)
    await seedPreparedObject()
  })

  afterAll(async () => {
    await cleanupPreparedRows(tenantId)
    await cleanupPreparedRows(otherTenantId)
    await cleanupTenant(db, tenantId)
    await cleanupTenant(db, otherTenantId)
    await db.destroy()
  })

  it('returns 401 when authentication does not provide tenant scope', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)

    const response = await app.inject({
      method: 'GET',
      url: `/api/prepared-objects/${objectRefId}/status`,
    })

    expect(response.statusCode).toBe(401)

    const typeResponse = await app.inject({
      method: 'GET',
      url: '/api/prepared-objects/admin/workbench/object-types',
    })

    expect(typeResponse.statusCode).toBe(401)
    await app.close()
  })

  it('returns prepared projection/status for the authenticated tenant', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)

    const response = await app.inject({
      method: 'GET',
      url: `/api/prepared-objects/${objectRefId}/projection`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.prepared_object.object_ref.id).toBe(objectRefId)
    expect(body.prepared_object.status.projection_present).toBe(true)
    expect(body.prepared_object.source_policy).toMatchObject({
      raw_source_inspected: false,
      raw_bodies_included: false,
      prompt_1_executed: false,
      prompt_2_executed: false,
    })
    expect(body.prepared_object.answerability).toMatchObject({
      safe_to_answer_from_metadata: false,
      detail_required: true,
      raw_source_required: false,
    })
    expect(body.prepared_object.safety).toMatchObject({
      safe_to_answer_from_metadata: false,
      detail_required: true,
      raw_source_required: false,
    })
    await app.close()
  })

  it('does not include full source text in context packs unless the recipe allows it', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)

    const response = await app.inject({
      method: 'GET',
      url: `/api/prepared-objects/${objectRefId}/context-pack?recipe_key=object_overview_pack&include_source_text=true`,
      headers: { 'x-test-tenant-id': tenantId },
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.context_pack.source_text).toMatchObject({
      included: false,
      omitted_reason: 'recipe_disallows_full_source_text',
    })
    expect(body.context_pack.source_policy).toMatchObject({
      source_text_requested: true,
      source_text_allowed_by_recipe: false,
      full_source_included: false,
      source_text_omitted_reason: 'recipe_disallows_full_source_text',
    })
    expect(body.context_pack.recommended_next_tool_calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tool: 'item_facts_read',
          payload_preview: {
            object_ref_id: objectRefId,
            object_type: 'note',
            object_id: objectId,
          },
        }),
      ])
    )
    expect(JSON.stringify(body)).not.toContain('raw body should never appear')
    await app.close()
  })

  it('does not leak prepared objects across tenants', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)

    const response = await app.inject({
      method: 'GET',
      url: `/api/prepared-objects/${objectRefId}/status`,
      headers: { 'x-test-tenant-id': otherTenantId },
    })

    expect(response.statusCode).toBe(404)
    await app.close()
  })

  it('exposes prepared metadata prompt revisions, activation, and dry evals', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)

    // The prompt routes are gated on the workspace prompt capabilities, held by a tenant admin.
    const headers = { 'x-test-tenant-id': tenantId, 'x-test-tenant-role': 'admin' }
    const listResponse = await app.inject({
      method: 'GET',
      url: '/api/prepared-objects/admin/prompts/revisions',
      headers,
    })

    expect(listResponse.statusCode).toBe(200)
    const listBody = listResponse.json()
    expect(listBody.revisions).toHaveLength(2)
    expect(listBody.revisions.every((revision: any) => revision.status === 'draft')).toBe(true)
    expect(listBody.revisions.every((revision: any) => revision.prompt_hash?.length === 64)).toBe(
      true
    )

    const prompt1Revision = listBody.revisions.find(
      (revision: any) => revision.runtime_key === 'prepared_metadata.light_gate'
    )
    expect(prompt1Revision).toBeTruthy()
    const draftId = prompt1Revision.id
    const activateResponse = await app.inject({
      method: 'POST',
      url: `/api/prepared-objects/admin/prompts/revisions/${draftId}/activate`,
      headers,
    })

    expect(activateResponse.statusCode).toBe(200)
    expect(activateResponse.json().revision.status).toBe('active')

    const fixturesResponse = await app.inject({
      method: 'GET',
      url: '/api/prepared-objects/admin/prompts/fixtures',
      headers,
    })
    expect(fixturesResponse.statusCode).toBe(200)
    const matchingFixture = fixturesResponse
      .json()
      .fixtures.find(
        (fixture: any) =>
          fixture.runtime_key === prompt1Revision.runtime_key &&
          fixture.recipe_key === 'prepared_metadata.light_gate.email_keep_low_uncertain'
      )
    expect(fixturesResponse.json().fixtures.length).toBeGreaterThanOrEqual(14)

    const evalResponse = await app.inject({
      method: 'POST',
      url: '/api/prepared-objects/admin/prompts/evals',
      headers,
      payload: {
        prompt_revision_id: draftId,
        fixture_id: matchingFixture.id,
      },
    })

    expect(evalResponse.statusCode).toBe(200)
    const evalRun = evalResponse.json().eval_run
    expect(evalRun.passed).toBe(true)
    expect(evalRun.dry_run).toBe(true)
    expect(evalRun.token_usage_input).toBeGreaterThan(0)
    expect(evalRun.token_usage_output).toBeGreaterThan(0)
    expect(Number(evalRun.cost_microcents)).toBe(0)
    expect(evalRun.result_json.source_policy).toMatchObject({
      prompt_1_executed: false,
      prompt_2_executed: false,
      raw_source_inspected: false,
      raw_bodies_included: false,
    })
    expect(evalRun.result_json.schema_validation.valid).toBe(true)
    expect(evalRun.result_json.leakage_check.safe).toBe(true)
    expect(evalRun.result_json.metadata.missing_facts.length).toBeGreaterThan(0)

    const blockedRealEvalResponse = await app.inject({
      method: 'POST',
      url: '/api/prepared-objects/admin/prompts/evals',
      headers,
      payload: {
        prompt_revision_id: draftId,
        fixture_id: matchingFixture.id,
        eval_mode: 'real_fixture_llm',
      },
    })
    expect(blockedRealEvalResponse.statusCode).toBe(400)
    expect(blockedRealEvalResponse.json().error.message).toContain('RUN_REAL_FIXTURE_EVAL')

    await app.close()
  })

  it('exposes workbench object list, inspector, context preview, and tool mapping without raw content', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)
    const headers = { 'x-test-tenant-id': tenantId }
    await seedPreparedObjectJobs()

    const typeResponse = await app.inject({
      method: 'GET',
      url: '/api/prepared-objects/admin/workbench/object-types',
      headers,
    })
    expect(typeResponse.statusCode).toBe(200)
    expect(typeResponse.json()).toMatchObject({
      status: 'ok',
      object_types: ['note'],
    })

    const summaryResponse = await app.inject({
      method: 'GET',
      url: '/api/prepared-objects/admin/summary',
      headers,
    })
    expect(summaryResponse.statusCode).toBe(200)
    expect(summaryResponse.json().object_layer_health).toMatchObject({
      relation_candidate_count: 0,
      source_quality_warning_count: 0,
      answerability_warning_count: 0,
      identity_warning_count: 0,
    })

    const listResponse = await app.inject({
      method: 'GET',
      url: '/api/prepared-objects/admin/workbench/objects?object_type=note&missing_tool=true',
      headers,
    })
    expect(listResponse.statusCode).toBe(200)
    const listBody = listResponse.json()
    expect(listBody.objects[0]).toMatchObject({
      object_ref_id: objectRefId,
      object_type: 'note',
      title: 'Route test note',
      missing_tool: true,
      last_job_at: '2026-09-07T11:01:00.000Z',
    })

    const inspectorResponse = await app.inject({
      method: 'GET',
      url: `/api/prepared-objects/admin/workbench/objects/${objectRefId}`,
      headers,
    })
    expect(inspectorResponse.statusCode).toBe(200)
    const inspectorBody = inspectorResponse.json()
    expect(inspectorBody.inspector.evidence).toEqual([])
    expect(inspectorBody.inspector.evidence_refs[0]).not.toHaveProperty('excerpt')
    expect(inspectorBody.inspector.evidence_refs[0]).not.toHaveProperty('payload')
    expect(JSON.stringify(inspectorBody)).not.toContain('body_text')
    expect(JSON.stringify(inspectorBody)).not.toContain('raw body should never appear')

    const contextResponse = await app.inject({
      method: 'GET',
      url: `/api/prepared-objects/admin/workbench/context-bundle?object_ref_id=${objectRefId}`,
      headers,
    })
    expect(contextResponse.statusCode).toBe(200)
    const contextBody = contextResponse.json()
    expect(contextBody.tool_name).toBe('known_item_bundle_read')
    expect(contextBody.exact_tool_result.source_policy).toMatchObject({
      raw_source_inspected: false,
      raw_bodies_included: false,
      prompt_1_executed: false,
      prompt_2_executed: false,
    })

    const toolMappingResponse = await app.inject({
      method: 'GET',
      url: '/api/prepared-objects/admin/workbench/tool-mapping',
      headers,
    })
    expect(toolMappingResponse.statusCode).toBe(200)
    expect(toolMappingResponse.json().missing_tool_count).toBeGreaterThan(0)

    await app.close()
  })
})

describe('prepared object read routes — mailbox scope', () => {
  const mailboxTenantId = id()
  const ownerUserId = id()
  const otherUserId = id()
  const noteRefId = id()
  const noteObjectId = id()
  const ownEmailRefId = id()
  const foreignEmailRefId = id()
  let mailboxDb: Kysely<Database>
  let ownMessageId: string
  let foreignMessageId: string

  async function insertObjectRef(refId: string, objectType: string, objectId: string) {
    await mailboxDb
      .insertInto('object_ref')
      .values({
        id: refId,
        tenant_id: mailboxTenantId,
        workspace_id: null,
        object_type: objectType,
        object_id: objectId,
        source_kind: objectType === 'note' ? 'user_created' : 'provider_synced',
        source_provider: null,
        source_external_id: null,
        source_account_id: null,
        owner_user_id: null,
        creator_user_id: null,
        active_hat_id: null,
        source_hash: `hash-${refId}`,
        source_version: 1,
        visibility_scope: 'tenant',
        privacy_flags: jsonb({}),
        no_ai_usage: false,
        ai_enrichment_state: 'partial',
        enrichment_error: null,
      } as any)
      .execute()
  }

  beforeAll(async () => {
    mailboxDb = createTestDb()
    await ensureTenant(mailboxDb, mailboxTenantId)
    const ownAccountId = await createIntegrationAccount(mailboxDb, {
      tenantId: mailboxTenantId,
      userId: ownerUserId,
    })
    const otherAccountId = await createIntegrationAccount(mailboxDb, {
      tenantId: mailboxTenantId,
      userId: otherUserId,
    })
    ownMessageId = await createEmailMessage(mailboxDb, {
      tenantId: mailboxTenantId,
      userId: ownerUserId,
      accountId: ownAccountId,
    })
    foreignMessageId = await createEmailMessage(mailboxDb, {
      tenantId: mailboxTenantId,
      userId: otherUserId,
      accountId: otherAccountId,
    })
    await insertObjectRef(noteRefId, 'note', noteObjectId)
    await insertObjectRef(ownEmailRefId, 'email_message', ownMessageId)
    await insertObjectRef(foreignEmailRefId, 'email_message', foreignMessageId)
  })

  afterAll(async () => {
    await mailboxDb.deleteFrom('object_ref').where('tenant_id', '=', mailboxTenantId).execute()
    await cleanupTenant(mailboxDb, mailboxTenantId)
    await mailboxDb.destroy()
  })

  it('reads the acting user own email object', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)

    const response = await app.inject({
      method: 'GET',
      url: `/api/prepared-objects/${ownEmailRefId}/status`,
      headers: { 'x-test-tenant-id': mailboxTenantId, 'x-test-user-id': ownerUserId },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().prepared_object.object_ref.id).toBe(ownEmailRefId)
    await app.close()
  })

  it('answers another user email object as 404 NOT_FOUND, not a distinct denial', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)

    for (const url of [
      `/api/prepared-objects/${foreignEmailRefId}`,
      `/api/prepared-objects/${foreignEmailRefId}/status`,
      `/api/prepared-objects/${foreignEmailRefId}/projection`,
      `/api/prepared-objects/${foreignEmailRefId}/context-pack`,
      `/api/prepared-objects/${foreignEmailRefId}/relationship-graph`,
      `/api/prepared-objects/${foreignEmailRefId}/questions`,
      `/api/prepared-objects/${foreignEmailRefId}/items`,
      `/api/prepared-objects/${foreignEmailRefId}/evidence`,
      `/api/prepared-objects/admin/workbench/objects/${foreignEmailRefId}`,
    ]) {
      const response = await app.inject({
        method: 'GET',
        url,
        headers: { 'x-test-tenant-id': mailboxTenantId, 'x-test-user-id': ownerUserId },
      })
      expect(response.statusCode).toBe(404)
      expect(response.json().error.code).toBe('NOT_FOUND')
    }

    await app.close()
  })

  it('leaves a non-email object readable regardless of the acting user mailbox', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)

    const response = await app.inject({
      method: 'GET',
      url: `/api/prepared-objects/${noteRefId}/status`,
      headers: { 'x-test-tenant-id': mailboxTenantId, 'x-test-user-id': otherUserId },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().prepared_object.object_ref.id).toBe(noteRefId)
    await app.close()
  })

  it('excludes another user email object from the workbench object list, keeping own email and non-email objects', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)

    const response = await app.inject({
      method: 'GET',
      url: '/api/prepared-objects/admin/workbench/objects',
      headers: { 'x-test-tenant-id': mailboxTenantId, 'x-test-user-id': ownerUserId },
    })

    expect(response.statusCode).toBe(200)
    const ids = response.json().objects.map((row: { object_ref_id: string }) => row.object_ref_id)
    expect(ids).toContain(ownEmailRefId)
    expect(ids).toContain(noteRefId)
    expect(ids).not.toContain(foreignEmailRefId)
    await app.close()
  })

  it('reads no email object at all for a run with no acting user (negative check)', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)

    // The auth mock falls back to a non-UUID user id when x-test-user-id is absent, matching a
    // request whose token carries no usable subject: preparedObjectMailboxOwner rejects it, so
    // even the acting user's own email object must not resolve.
    const response = await app.inject({
      method: 'GET',
      url: `/api/prepared-objects/${ownEmailRefId}/status`,
      headers: { 'x-test-tenant-id': mailboxTenantId },
    })

    expect(response.statusCode).toBe(404)
    expect(response.json().error.code).toBe('NOT_FOUND')
    await app.close()
  })

  it('answers a foreign email id exactly like an id that does not exist', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)
    const missingRefId = id()
    const headers = { 'x-test-tenant-id': mailboxTenantId, 'x-test-user-id': ownerUserId }

    for (const suffix of [
      '',
      '/status',
      '/projection',
      '/context-pack',
      '/relationship-graph',
      '/questions',
      '/items',
      '/evidence',
    ]) {
      const foreign = await app.inject({
        method: 'GET',
        url: `/api/prepared-objects/${foreignEmailRefId}${suffix}`,
        headers,
      })
      const missing = await app.inject({
        method: 'GET',
        url: `/api/prepared-objects/${missingRefId}${suffix}`,
        headers,
      })
      expect(foreign.statusCode).toBe(404)
      expect(foreign.statusCode).toBe(missing.statusCode)
      expect(foreign.json()).toEqual(missing.json())
    }

    await app.close()
  })

  it('drops another user email object from the workbench context bundle like a missing one', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)
    const headers = { 'x-test-tenant-id': mailboxTenantId, 'x-test-user-id': ownerUserId }
    const normalized = async (objectRefId: string) => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/prepared-objects/admin/workbench/context-bundle?object_ref_id=${objectRefId}`,
        headers,
      })
      expect(response.statusCode).toBe(200)
      const body = response.json()
      delete body.exact_tool_result.generated_at
      return JSON.parse(JSON.stringify(body).split(objectRefId).join('<object-ref-id>'))
    }

    const foreign = await normalized(foreignEmailRefId)
    expect(foreign.exact_tool_result.object_count).toBe(0)
    expect(foreign.exact_tool_result.not_found).toHaveLength(1)
    expect(foreign).toEqual(await normalized(id()))

    const own = await normalized(ownEmailRefId)
    expect(own.exact_tool_result.object_count).toBe(1)
    await app.close()
  })

  it('reads no email object for a user without an active mailbox, and keeps non-email objects', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)
    const headers = { 'x-test-tenant-id': mailboxTenantId, 'x-test-user-id': id() }

    for (const refId of [ownEmailRefId, foreignEmailRefId]) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/prepared-objects/${refId}/status`,
        headers,
      })
      expect(response.statusCode).toBe(404)
      expect(response.json().error.code).toBe('NOT_FOUND')
    }

    const note = await app.inject({
      method: 'GET',
      url: `/api/prepared-objects/${noteRefId}/status`,
      headers,
    })
    expect(note.statusCode).toBe(200)

    const list = await app.inject({
      method: 'GET',
      url: '/api/prepared-objects/admin/workbench/objects',
      headers,
    })
    const ids = list.json().objects.map((row: { object_ref_id: string }) => row.object_ref_id)
    expect(ids).toContain(noteRefId)
    expect(ids).not.toContain(ownEmailRefId)
    expect(ids).not.toContain(foreignEmailRefId)
    await app.close()
  })

  it('keeps another user email object out of a workbench list search that matches it', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)
    const headers = { 'x-test-tenant-id': mailboxTenantId, 'x-test-user-id': ownerUserId }
    const search = async (q: string) => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/prepared-objects/admin/workbench/objects?q=${encodeURIComponent(q)}`,
        headers,
      })
      expect(response.statusCode).toBe(200)
      return response.json().objects.map((row: { object_ref_id: string }) => row.object_ref_id)
    }

    // The search matches the object id itself, so a foreign hit would be a direct oracle.
    expect(await search(foreignMessageId)).toEqual([])
    expect(await search(ownMessageId)).toEqual([ownEmailRefId])
    await app.close()
  })
})

describe('attachment-derived assets — owner scope via the parent email mailbox', () => {
  const assetTenantId = id()
  const ownerUserId = id()
  const colleagueUserId = id()
  const secretToken = `term-sheet-${id().slice(0, 8)}`
  const workspaceToken = `handbook-${id().slice(0, 8)}`
  // Linked only through email_attachment.asset_id (identification record 1).
  const attachmentAssetId = id()
  const attachmentVersionId = id()
  const attachmentRefId = id()
  const attachmentVersionRefId = id()
  // Linked only through asset_sources with a parent email (identification record 2).
  const sourcedAssetId = id()
  const sourcedVersionId = id()
  const sourcedRefId = id()
  // An uploaded workspace document with no mail provenance.
  const workspaceAssetId = id()
  const workspaceVersionId = id()
  const workspaceRefId = id()
  let assetDb: Kysely<Database>
  let ownerAccountId: string
  let ownerMessageId: string

  async function insertAsset(assetId: string, versionId: string, title: string, text: string) {
    await assetDb
      .insertInto('assets')
      .values({
        id: assetId,
        tenant_id: assetTenantId,
        owner_id: ownerUserId,
        title,
        description: null,
        original_filename: `${title}.pdf`,
        mime: 'application/pdf',
        size_bytes: 120,
        read_only: false,
        no_ai_usage: false,
        current_version: 1,
        status: 'ready',
      } as any)
      .execute()
    await assetDb
      .insertInto('asset_versions')
      .values({
        id: versionId,
        asset_id: assetId,
        version_number: 1,
        storage_bucket: 'assets',
        storage_path: `tests/${assetId}.pdf`,
        filename: `${title}.pdf`,
        mime: 'application/pdf',
        size_bytes: 120,
        checksum: null,
        metadata: jsonb({}),
        status: 'ready',
        created_by: ownerUserId,
      } as any)
      .execute()
    await assetDb
      .insertInto('asset_text')
      .values({
        asset_version_id: versionId,
        text_plain: text,
        text_source: 'pdf_native',
        confidence: 1,
      } as any)
      .execute()
  }

  async function insertAssetRef(refId: string, objectType: string, objectId: string) {
    await assetDb
      .insertInto('object_ref')
      .values({
        id: refId,
        tenant_id: assetTenantId,
        workspace_id: null,
        object_type: objectType,
        object_id: objectId,
        source_kind: 'provider_synced',
        source_provider: null,
        source_external_id: null,
        source_account_id: null,
        owner_user_id: null,
        creator_user_id: null,
        active_hat_id: null,
        source_hash: `hash-${refId}`,
        source_version: 1,
        visibility_scope: 'tenant',
        privacy_flags: jsonb({}),
        no_ai_usage: false,
        ai_enrichment_state: 'partial',
        enrichment_error: null,
      } as any)
      .execute()
  }

  async function runTool(
    userId: string | null,
    toolName: string,
    payload: Record<string, unknown>
  ): Promise<any> {
    return JSON.parse(
      await executeCanonicalAgentTool(
        { tenantId: assetTenantId, agentId: id(), userId, toolName, payload } as any,
        assetDb as any
      )
    )
  }

  function headersFor(userId: string) {
    return { 'x-test-tenant-id': assetTenantId, 'x-test-user-id': userId }
  }

  beforeAll(async () => {
    assetDb = createTestDb()
    await ensureTenant(assetDb, assetTenantId)
    ownerAccountId = await createIntegrationAccount(assetDb, {
      tenantId: assetTenantId,
      userId: ownerUserId,
    })
    // The colleague has an active mailbox of their own: invisibility must not depend on having none.
    await createIntegrationAccount(assetDb, { tenantId: assetTenantId, userId: colleagueUserId })
    ownerMessageId = await createEmailMessage(assetDb, {
      tenantId: assetTenantId,
      userId: ownerUserId,
      accountId: ownerAccountId,
    })

    await insertAsset(
      attachmentAssetId,
      attachmentVersionId,
      'attachment-term-sheet',
      `Confidential ${secretToken} attached to the owner's mail.`
    )
    await assetDb
      .insertInto('email_attachment')
      .values({
        id: id(),
        tenant_id: assetTenantId,
        user_id: ownerUserId,
        email_message_id: ownerMessageId,
        source_provider: 'imap',
        source_account_id: ownerAccountId,
        source_object_id: `attachment-${attachmentAssetId}`,
        filename: 'attachment-term-sheet.pdf',
        mime_type: 'application/pdf',
        size_bytes: 120,
        asset_id: attachmentAssetId,
        asset_version_id: attachmentVersionId,
        dam_ingest_status: 'ready',
        is_inline: false,
        disposition: 'attachment',
        raw: jsonb({}),
      } as any)
      .execute()

    await insertAsset(
      sourcedAssetId,
      sourcedVersionId,
      'sourced-attachment',
      `Sourced ${secretToken} from the owner's mail.`
    )
    await assetDb
      .insertInto('asset_sources')
      .values({
        id: id(),
        asset_id: sourcedAssetId,
        source_provider: 'imap',
        source_account_id: ownerAccountId,
        source_object_id: `provider-attachment-${sourcedAssetId}`,
        source_parent_type: 'email_message',
        source_parent_id: ownerMessageId,
      } as any)
      .execute()

    await insertAsset(
      workspaceAssetId,
      workspaceVersionId,
      'workspace-handbook',
      `Workspace ${workspaceToken} for everyone.`
    )

    await insertAssetRef(attachmentRefId, 'asset', attachmentAssetId)
    await insertAssetRef(attachmentVersionRefId, 'asset_version', attachmentVersionId)
    await insertAssetRef(sourcedRefId, 'asset', sourcedAssetId)
    await insertAssetRef(workspaceRefId, 'asset', workspaceAssetId)
  })

  afterAll(async () => {
    await assetDb.deleteFrom('object_ref').where('tenant_id', '=', assetTenantId).execute()
    await assetDb.deleteFrom('email_attachment').where('tenant_id', '=', assetTenantId).execute()
    await assetDb
      .deleteFrom('assets')
      .where('id', 'in', [attachmentAssetId, sourcedAssetId, workspaceAssetId])
      .execute()
    await cleanupTenant(assetDb, assetTenantId)
    await assetDb.destroy()
  })

  it('shows the owner their own attachment asset with an explicit private marker', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)

    for (const refId of [attachmentRefId, attachmentVersionRefId, sourcedRefId]) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/prepared-objects/${refId}`,
        headers: headersFor(ownerUserId),
      })
      expect(response.statusCode).toBe(200)
      expect(response.json().prepared_object.visibility).toMatchObject({
        scope: 'private_mail_attachment',
        label: 'Private mail attachment',
        shareable: false,
      })
    }

    const workspace = await app.inject({
      method: 'GET',
      url: `/api/prepared-objects/${workspaceRefId}`,
      headers: headersFor(ownerUserId),
    })
    expect(workspace.statusCode).toBe(200)
    expect(workspace.json().prepared_object.visibility.scope).toBe('workspace')

    const inspector = await app.inject({
      method: 'GET',
      url: `/api/prepared-objects/admin/workbench/objects/${attachmentRefId}`,
      headers: headersFor(ownerUserId),
    })
    expect(inspector.statusCode).toBe(200)
    expect(inspector.json().inspector.visibility.scope).toBe('private_mail_attachment')
    expect(inspector.json().inspector.asset_document_text.text_plain).toContain(secretToken)
    await app.close()
  })

  it('answers a colleague 404 NOT_FOUND on every read route, identical to a nonexistent asset', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)
    const missingRefId = id()

    for (const refId of [attachmentRefId, attachmentVersionRefId, sourcedRefId]) {
      for (const path of [
        `/api/prepared-objects/<ref>`,
        `/api/prepared-objects/<ref>/status`,
        `/api/prepared-objects/<ref>/projection`,
        `/api/prepared-objects/<ref>/context-pack?include_source_text=true`,
        `/api/prepared-objects/<ref>/relationship-graph`,
        `/api/prepared-objects/<ref>/questions`,
        `/api/prepared-objects/<ref>/items`,
        `/api/prepared-objects/<ref>/evidence`,
        `/api/prepared-objects/admin/workbench/objects/<ref>`,
      ]) {
        const foreign = await app.inject({
          method: 'GET',
          url: path.replace('<ref>', refId),
          headers: headersFor(colleagueUserId),
        })
        const missing = await app.inject({
          method: 'GET',
          url: path.replace('<ref>', missingRefId),
          headers: headersFor(colleagueUserId),
        })
        expect(foreign.statusCode).toBe(404)
        expect(foreign.json().error.code).toBe('NOT_FOUND')
        expect(foreign.json()).toEqual(missing.json())
        expect(foreign.body).not.toContain(secretToken)
      }
    }
    await app.close()
  })

  it('leaves a workspace asset readable for a colleague, with its workspace marker', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)

    const response = await app.inject({
      method: 'GET',
      url: `/api/prepared-objects/${workspaceRefId}`,
      headers: headersFor(colleagueUserId),
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().prepared_object.visibility.scope).toBe('workspace')
    await app.close()
  })

  it('drops an attachment asset from a colleague workbench list, also when a text search matches it', async () => {
    const app = Fastify()
    await app.register(preparedObjectsRoutes)
    const list = async (userId: string, q?: string) => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/prepared-objects/admin/workbench/objects${q ? `?q=${encodeURIComponent(q)}` : ''}`,
        headers: headersFor(userId),
      })
      expect(response.statusCode).toBe(200)
      return response
        .json()
        .objects.map((row: { object_ref_id: string }) => row.object_ref_id)
        .sort()
    }

    const colleagueAll = await list(colleagueUserId)
    expect(colleagueAll).toContain(workspaceRefId)
    for (const refId of [attachmentRefId, attachmentVersionRefId, sourcedRefId]) {
      expect(colleagueAll).not.toContain(refId)
    }
    // The workbench search matches extracted asset text; a colleague hit would be an oracle.
    expect(await list(colleagueUserId, secretToken)).toEqual([])
    expect(await list(ownerUserId, secretToken)).toEqual([attachmentRefId, sourcedRefId].sort())
    expect(await list(colleagueUserId, workspaceToken)).toEqual([workspaceRefId])
    await app.close()
  })

  it('scopes document_text_read to the owner and marks the owner result private', async () => {
    const owner = await runTool(ownerUserId, 'document_text_read', {
      asset_id: attachmentAssetId,
    })
    expect(owner.text_exact).toContain(secretToken)
    expect(owner.asset.visibility.scope).toBe('private_mail_attachment')

    const colleague = await runTool(colleagueUserId, 'document_text_read', {
      asset_id: attachmentAssetId,
    })
    const missing = await runTool(colleagueUserId, 'document_text_read', { asset_id: id() })
    expect(colleague.error_code).toBe('NOT_FOUND')
    expect(colleague).toEqual(missing)
    expect(JSON.stringify(colleague)).not.toContain(secretToken)

    const workspace = await runTool(colleagueUserId, 'document_text_read', {
      asset_id: workspaceAssetId,
    })
    expect(workspace.text_exact).toContain(workspaceToken)
    expect(workspace.asset.visibility.scope).toBe('workspace')
  })

  it('scopes the other asset tools and the prepared-object tools the same way', async () => {
    for (const [toolName, payload] of [
      ['document_lookup_one', { asset_id: sourcedAssetId }],
      ['document_text_extract', { asset_id: attachmentAssetId }],
      ['known_item_lookup_one', { selector: { object_ref_id: attachmentVersionRefId } }],
      [
        'item_facts_read',
        { selector: { object_type: 'asset', object_id: sourcedAssetId } },
      ],
    ] as const) {
      const colleague = await runTool(colleagueUserId, toolName, payload)
      expect(colleague.error_code).toBe('NOT_FOUND')
    }

    const colleagueSearch = await runTool(colleagueUserId, 'document_text_search', {
      assets: [{ asset_id: attachmentAssetId }, { asset_id: workspaceAssetId }],
      query: 'Workspace',
    })
    expect(colleagueSearch.coverage.excluded_assets).toEqual([
      { asset_id: attachmentAssetId, reason: 'not_found' },
    ])
    expect(colleagueSearch.coverage.private_mail_attachments).toEqual([])

    const ownerSearch = await runTool(ownerUserId, 'document_text_search', {
      assets: [{ asset_id: attachmentAssetId }],
      query: 'Confidential',
    })
    expect(ownerSearch.coverage.private_mail_attachments).toEqual([
      expect.objectContaining({ asset_id: attachmentAssetId }),
    ])

    const colleagueDocuments = await runTool(colleagueUserId, 'document_find', {
      query: secretToken,
      document_type: 'any',
    })
    expect(colleagueDocuments.search.candidate_count).toBe(0)
    expect(colleagueDocuments.results).toEqual([])
    // A colleague with a mailbox of their own gets no hint that anything was withheld.
    expect(colleagueDocuments.limitations).toEqual([])
    expect(colleagueSearch.coverage.limitations).toEqual([])

    const ownerDocuments = await runTool(ownerUserId, 'document_find', {
      query: secretToken,
      document_type: 'any',
    })
    expect(
      ownerDocuments.results.map((result: any) => [result.asset.id, result.asset.visibility.scope])
    ).toEqual(
      expect.arrayContaining([
        [attachmentAssetId, 'private_mail_attachment'],
        [sourcedAssetId, 'private_mail_attachment'],
      ])
    )

    const ownerPrepared = await runTool(ownerUserId, 'known_item_lookup_one', {
      selector: { object_ref_id: attachmentRefId },
    })
    expect(ownerPrepared.prepared_object.visibility.scope).toBe('private_mail_attachment')
  })

  it('reads no attachment asset without an acting user or a mailbox, and keeps workspace assets (negative check)', async () => {
    for (const userId of [null, id()]) {
      const refused = await runTool(userId, 'document_text_read', {
        asset_id: attachmentAssetId,
      })
      expect(refused.error_code).toBe('NOT_FOUND')
      expect(refused.message).toContain('This is not evidence that no such object exists.')
      expect(JSON.stringify(refused)).not.toContain(secretToken)

      const workspace = await runTool(userId, 'document_text_read', {
        asset_id: workspaceAssetId,
      })
      expect(workspace.text_exact).toContain(workspaceToken)

      // Multi-asset answers state the exclusion even when a workspace asset is returned.
      const search = await runTool(userId, 'document_text_search', {
        assets: [{ asset_id: attachmentAssetId }, { asset_id: workspaceAssetId }],
        query: 'Workspace',
      })
      expect(search.coverage.excluded_assets).toEqual([
        { asset_id: attachmentAssetId, reason: 'not_found' },
      ])
      expect(search.coverage.limitations).toEqual([
        expect.stringContaining('This is not evidence that no such object exists.'),
      ])
      const documents = await runTool(userId, 'document_find', {
        query: secretToken,
        document_type: 'any',
      })
      expect(documents.results).toEqual([])
      expect(documents.limitations).toEqual([
        expect.stringContaining('This is not evidence that no such object exists.'),
      ])
    }

    await assetDb
      .updateTable('integration_account')
      .set({ status: 'revoked' } as any)
      .where('id', '=', ownerAccountId)
      .execute()
    try {
      const revoked = await runTool(ownerUserId, 'document_text_read', {
        asset_id: attachmentAssetId,
      })
      expect(revoked.error_code).toBe('NOT_FOUND')
    } finally {
      await assetDb
        .updateTable('integration_account')
        .set({ status: 'active' } as any)
        .where('id', '=', ownerAccountId)
        .execute()
    }
  })
})
