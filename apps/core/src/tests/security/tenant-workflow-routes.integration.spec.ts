import { randomUUID } from 'crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import * as jwt from 'jsonwebtoken'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { closeDatabase } from '../../config/database'
import { env } from '../../config/env'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { assetRoutes } from '../../routes/assets'
import { calendarRoutes } from '../../routes/calendar'
import { dashboardMetricsRoutes } from '../../routes/dashboard-metrics'
import { emailGateEmailsRoutes } from '../../routes/email-gate-emails'
import { integrationRoutes } from '../../routes/integrations'
import { integrationAccountService } from '../../services/IntegrationAccountService'
import { knowledgeLabRoutes } from '../../routes/knowledge-lab'
import { knowledgeRoutes } from '../../routes/knowledge'
import { preparedObjectsRoutes } from '../../routes/prepared-objects'
import { searchSettingsRoutes } from '../../routes/settings-search'
import { createTestDb, scopedFixtureSql } from '../heartbeat/test-fixtures'

interface TenantWorkflowSeed {
  tenantId: string
  userId: string
  email: string
  personId: string
  contactId: string
  integrationAccountId: string
  calendarEventId: string
  emailThreadId: string
  emailMessageId: string
  assetId: string
  assetVersionId: string
  objectRefId: string
  preparedMetadataId: string
  preparedProjectionId: string
  knowledgeRecordId: string
}

const tenantA = buildSeed('a')
const tenantB = buildSeed('b')

const fixtureDb = createTestDb()

let app: FastifyInstance | null = null

function buildSeed(label: 'a' | 'b'): TenantWorkflowSeed {
  const userId = randomUUID()
  return {
    tenantId: randomUUID(),
    userId,
    email: `tenant-workflow-${label}-${userId.slice(0, 8)}@tenant-isolation.invalid`,
    personId: randomUUID(),
    contactId: randomUUID(),
    integrationAccountId: randomUUID(),
    calendarEventId: randomUUID(),
    emailThreadId: randomUUID(),
    emailMessageId: randomUUID(),
    assetId: randomUUID(),
    assetVersionId: randomUUID(),
    objectRefId: randomUUID(),
    preparedMetadataId: randomUUID(),
    preparedProjectionId: randomUUID(),
    knowledgeRecordId: randomUUID(),
  }
}

function marker(seed: TenantWorkflowSeed): string {
  return seed.email.split('@')[0]
}

function authToken(seed: TenantWorkflowSeed): string {
  const jwtSecret = env.SUPABASE_JWT_SECRET
  if (!jwtSecret) {
    throw new Error('SUPABASE_JWT_SECRET is required for this integration test')
  }
  return jwt.sign(
    {
      sub: seed.userId,
      aud: 'authenticated',
      role: 'authenticated',
      email: seed.email,
      app_metadata: {
        tenant_id: seed.tenantId,
      },
      user_metadata: {
        tenant_id: seed.tenantId,
      },
    },
    jwtSecret,
    { expiresIn: '1h', issuer: env.SUPABASE_JWT_ISSUER }
  )
}

function authHeaders(seed: TenantWorkflowSeed): Record<string, string> {
  return {
    authorization: `Bearer ${authToken(seed)}`,
  }
}

async function buildApp(): Promise<FastifyInstance> {
  const server = Fastify({ logger: false })
  registerRequestContextHooks(server)
  registerDatabaseTenantRouteScope(server)
  await server.register(searchSettingsRoutes, { prefix: '' })
  await server.register(dashboardMetricsRoutes, { prefix: '' })
  await server.register(calendarRoutes, { prefix: '' })
  await server.register(emailGateEmailsRoutes, { prefix: '' })
  await server.register(integrationRoutes, { prefix: '' })
  await server.register(assetRoutes, { prefix: '' })
  await server.register(knowledgeRoutes, { prefix: '' })
  await server.register(knowledgeLabRoutes, { prefix: '' })
  await server.register(preparedObjectsRoutes, { prefix: '' })
  await server.ready()
  return server
}

async function cleanupSeededData(): Promise<void> {
  await cleanupTenantData(tenantA)
  await cleanupTenantData(tenantB)
}

// The contact projection triggers refuse mailbox changes without a tenant context.
async function cleanupTenantData(seed: TenantWorkflowSeed): Promise<void> {
  const seededTenantIds = [seed.tenantId]
  const seededUserIds = [seed.userId]
  await scopedFixtureSql(fixtureDb, seed.tenantId, async (client) => {
    await client.query(
      `
        DELETE FROM public.prepared_object_projection
        WHERE tenant_id = ANY($1::uuid[])
      `,
      [seededTenantIds]
    )
    await client.query(
      `
        DELETE FROM public.prepared_object_metadata
        WHERE tenant_id = ANY($1::uuid[])
      `,
      [seededTenantIds]
    )
    await client.query('DELETE FROM public.object_ref WHERE tenant_id = ANY($1::uuid[])', [
      seededTenantIds,
    ])
    await client.query('DELETE FROM public.ai_knowledge_record WHERE tenant_id = ANY($1::uuid[])', [
      seededTenantIds,
    ])
    await client.query(
      `
        DELETE FROM public.asset_derivatives
        WHERE asset_version_id IN (
          SELECT av.id
          FROM public.asset_versions av
          JOIN public.assets a ON a.id = av.asset_id
          WHERE a.tenant_id = ANY($1::uuid[])
        )
      `,
      [seededTenantIds]
    )
    await client.query(
      `
        DELETE FROM public.asset_text
        WHERE asset_version_id IN (
          SELECT av.id
          FROM public.asset_versions av
          JOIN public.assets a ON a.id = av.asset_id
          WHERE a.tenant_id = ANY($1::uuid[])
        )
      `,
      [seededTenantIds]
    )
    await client.query(
      `
        DELETE FROM public.asset_versions
        WHERE asset_id IN (
          SELECT id FROM public.assets WHERE tenant_id = ANY($1::uuid[])
        )
      `,
      [seededTenantIds]
    )
    await client.query('DELETE FROM public.assets WHERE tenant_id = ANY($1::uuid[])', [
      seededTenantIds,
    ])
    await client.query(
      `
        DELETE FROM public.calendar_attendee
        WHERE calendar_event_id IN (
          SELECT id FROM public.calendar_event WHERE tenant_id = ANY($1::uuid[])
        )
      `,
      [seededTenantIds]
    )
    await client.query('DELETE FROM public.calendar_event WHERE tenant_id = ANY($1::uuid[])', [
      seededTenantIds,
    ])
    await client.query('DELETE FROM public.email_attachment WHERE tenant_id = ANY($1::uuid[])', [
      seededTenantIds,
    ])
    await client.query('DELETE FROM public.email_message WHERE tenant_id = ANY($1::uuid[])', [
      seededTenantIds,
    ])
    await client.query('DELETE FROM public.email_thread WHERE tenant_id = ANY($1::uuid[])', [
      seededTenantIds,
    ])
    await client.query('DELETE FROM public.integration_account WHERE tenant_id = ANY($1::uuid[])', [
      seededTenantIds,
    ])
    await client.query('DELETE FROM public.tenant_settings WHERE tenant_id = ANY($1::uuid[])', [
      seededTenantIds,
    ])
    await client.query('DELETE FROM public.tenant_api_keys WHERE tenant_id = ANY($1::uuid[])', [
      seededTenantIds,
    ])
    await client.query('DELETE FROM public.contact WHERE tenant_id = ANY($1::uuid[])', [
      seededTenantIds,
    ])
    await client.query('DELETE FROM public.contact WHERE tenant_id = ANY($1::uuid[])', [
      seededTenantIds,
    ])
    await client.query('DELETE FROM public.user_roles WHERE tenant_id = ANY($1::uuid[])', [
      seededTenantIds,
    ])
    await client.query('DELETE FROM public.user_profiles WHERE user_id = ANY($1::uuid[])', [
      seededUserIds,
    ])
    await client.query('DELETE FROM public.user_preferences WHERE user_id = ANY($1::uuid[])', [
      seededUserIds,
    ])
    await client.query('DELETE FROM public.platform_admins WHERE user_id = ANY($1::uuid[])', [
      seededUserIds,
    ])
    await client.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [seededTenantIds])
    await client.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [seededUserIds])
  })
}

async function seedTenant(seed: TenantWorkflowSeed, label: 'a' | 'b'): Promise<void> {
  const seedMarker = marker(seed)
  const providerAccountId = `tenant-workflow-${label}-${seed.integrationAccountId.slice(0, 8)}`
  const storagePath = `tenant/${seed.tenantId}/asset/${seed.assetId}/v/1/${seedMarker}.txt`
  const provider = label === 'a' ? 'brave' : 'serper'
  const now = new Date('2026-05-15T10:00:00.000Z')

  await scopedFixtureSql(fixtureDb, seed.tenantId, async (client) => {
    await client.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [
      seed.tenantId,
      `tenant-workflow-${label}-${seed.tenantId.slice(0, 8)}`,
    ])
    await client.query(
      `
        INSERT INTO auth.users (
          id, aud, role, email,
          raw_app_meta_data, raw_user_meta_data, created_at, updated_at
        )
        VALUES ($1, 'authenticated', 'authenticated', $2, $3::jsonb, $4::jsonb, now(), now())
      `,
      [
        seed.userId,
        seed.email,
        JSON.stringify({ tenant_id: seed.tenantId }),
        JSON.stringify({ tenant_id: seed.tenantId, full_name: `Tenant Workflow ${label}` }),
      ]
    )
    await client.query(
      `
        INSERT INTO public.user_profiles (id, user_id, email, tenant_id, role)
        VALUES ($1, $1, $2, $3, 'admin')
        ON CONFLICT (user_id) DO UPDATE SET
          email = EXCLUDED.email,
          tenant_id = EXCLUDED.tenant_id,
          role = EXCLUDED.role,
          updated_at = now()
      `,
      [seed.userId, seed.email, seed.tenantId]
    )
    await client.query(
      'INSERT INTO public.user_roles (user_id, tenant_id, role) VALUES ($1, $2, $3)',
      [seed.userId, seed.tenantId, 'admin']
    )
    await client.query(
      `
        INSERT INTO public.contact (id, tenant_id, first_name, last_name, contacts)
        VALUES ($1, $2, $3, $4, $5::jsonb)
      `,
      [
        seed.personId,
        seed.tenantId,
        `Person ${label.toUpperCase()}`,
        seedMarker,
        JSON.stringify({ email: `person-${seedMarker}@tenant-isolation.invalid` }),
      ]
    )
    await client.query(
      `
        INSERT INTO public.contact (
          id, tenant_id, first_name, last_name, contacts, metadata, created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, $5::jsonb, '{}'::jsonb, now(), now())
      `,
      [
        seed.contactId,
        seed.tenantId,
        `Contact ${label.toUpperCase()}`,
        seedMarker,
        JSON.stringify({ email: `contact-${seedMarker}@tenant-isolation.invalid` }),
      ]
    )
    await client.query(
      `
        INSERT INTO public.tenant_settings (tenant_id, key, value, created_by, updated_by)
        VALUES ($1, 'search_provider', $2::jsonb, $3, $3)
      `,
      [seed.tenantId, JSON.stringify({ provider }), seed.userId]
    )
    await client.query(
      `
        INSERT INTO public.integration_account (
          id, tenant_id, user_id, provider, account_email, account_label, provider_account_id,
          status, enabled_products, capabilities, delta_cursor, next_sync_at, is_primary,
          last_delta_sync_at, last_full_sync_at, processing_attempts
        )
        VALUES ($1, $2, $3, 'imap', $4, $5, $6, 'active', $7::jsonb, '{}'::jsonb, '{}'::jsonb, now(), true,
          '2026-10-02T10:35:19Z', '2026-10-01T09:15:00Z', 14439)
      `,
      [
        seed.integrationAccountId,
        seed.tenantId,
        seed.userId,
        `imap-${seedMarker}@tenant-isolation.invalid`,
        `IMAP ${seedMarker}`,
        providerAccountId,
        JSON.stringify({ mail: true, contacts: false, calendar: false }),
      ]
    )
    await client.query(
      `
        INSERT INTO public.calendar_event (
          id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
          title, description, is_all_day, start_time, end_time, status, visibility, raw
        )
        VALUES ($1, $2, $3, 'imap', $4, $5, $6, $7, false, $8, $9, 'confirmed', 'default', '{}'::jsonb)
      `,
      [
        seed.calendarEventId,
        seed.tenantId,
        seed.userId,
        seed.integrationAccountId,
        `event-${seedMarker}`,
        `Calendar ${seedMarker}`,
        `Calendar description ${seedMarker}`,
        now,
        new Date(now.getTime() + 60 * 60 * 1000),
      ]
    )
    await client.query(
      `
        INSERT INTO public.email_thread (
          id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
          subject_norm, subject_canonical, last_message_at, message_count, last_sender, last_direction
        )
        VALUES ($1, $2, $3, 'imap', $4, $5, $6, $7, $8, 1, $9, 'inbound')
      `,
      [
        seed.emailThreadId,
        seed.tenantId,
        seed.userId,
        seed.integrationAccountId,
        `thread-${seedMarker}`,
        `email ${seedMarker}`,
        `Email ${seedMarker}`,
        now,
        `sender-${seedMarker}@tenant-isolation.invalid`,
      ]
    )
    await client.query(
      `
        INSERT INTO public.email_message (
          id, tenant_id, user_id, thread_id, source_provider, source_account_id, source_object_id,
          from_addr, to_addrs, subject, snippet, body_text, direction, received_at, sent_at,
          from_email_norm, from_name, provider_message_id, provider_thread_id, flags, raw
        )
        VALUES (
          $1, $2, $3, $4, 'imap', $5, $6,
          $7::jsonb, $8::jsonb, $9, $10, $11, 'inbound', $12, $12,
          $13, $14, $6, $15, '{}'::jsonb, '{}'::jsonb
        )
      `,
      [
        seed.emailMessageId,
        seed.tenantId,
        seed.userId,
        seed.emailThreadId,
        seed.integrationAccountId,
        `message-${seedMarker}`,
        JSON.stringify({ email: `sender-${seedMarker}@tenant-isolation.invalid` }),
        JSON.stringify([{ email: seed.email }]),
        `Email ${seedMarker}`,
        `Snippet ${seedMarker}`,
        `Body ${seedMarker}`,
        now,
        `sender-${seedMarker}@tenant-isolation.invalid`,
        `Sender ${seedMarker}`,
        `thread-${seedMarker}`,
      ]
    )
    await client.query(
      `
        INSERT INTO public.assets (
          id, tenant_id, owner_id, title, description, original_filename, mime,
          size_bytes, current_version, status
        )
        VALUES ($1, $2, $3, $4, $5, $6, 'text/plain', 42, 1, 'uploaded')
      `,
      [
        seed.assetId,
        seed.tenantId,
        seed.userId,
        `Asset ${seedMarker}`,
        `Asset description ${seedMarker}`,
        `${seedMarker}.txt`,
      ]
    )
    await client.query(
      `
        INSERT INTO public.asset_versions (
          id, asset_id, version_number, storage_bucket, storage_path, filename,
          mime, size_bytes, status, created_by
        )
        VALUES ($1, $2, 1, 'assets', $3, $4, 'text/plain', 42, 'uploaded', $5)
      `,
      [seed.assetVersionId, seed.assetId, storagePath, `${seedMarker}.txt`, seed.userId]
    )
    await client.query(
      `
        INSERT INTO public.object_ref (
          id, tenant_id, object_type, object_id, source_kind, source_provider,
          source_hash, owner_user_id, creator_user_id
        )
        VALUES ($1, $2, 'asset', $3, 'user_created', 'sara', $4, $5, $5)
      `,
      [seed.objectRefId, seed.tenantId, seed.assetId, `object-ref-${seedMarker}`, seed.userId]
    )
    await client.query(
      `
        INSERT INTO public.prepared_object_metadata (
          id, tenant_id, object_ref_id, object_type, object_id, source_hash,
          processing_status, enrichment_level, title, short_summary, safe_to_answer_from_overview,
          confidence_score
        )
        VALUES ($1, $2, $3, 'asset', $4, $5, 'completed', 'deterministic', $6, $7, true, 0.9)
      `,
      [
        seed.preparedMetadataId,
        seed.tenantId,
        seed.objectRefId,
        seed.assetId,
        `object-ref-${seedMarker}`,
        `Prepared ${seedMarker}`,
        `Prepared summary ${seedMarker}`,
      ]
    )
    await client.query(
      `
        INSERT INTO public.prepared_object_projection (
          id, tenant_id, object_ref_id, projection_key, projection_payload, source_hash, status
        )
        VALUES ($1, $2, $3, 'agent_context_v1', $4::jsonb, $5, 'active')
      `,
      [
        seed.preparedProjectionId,
        seed.tenantId,
        seed.objectRefId,
        JSON.stringify({
          title: `Prepared ${seedMarker}`,
          summary_short: `Prepared summary ${seedMarker}`,
          safe_to_answer_from_overview: true,
          safe_to_answer_from_metadata: true,
          answerability: {
            safe_to_answer_from_metadata: true,
            detail_required: false,
            raw_source_required: false,
            confidence_score: 0.9,
            metadata_status: 'complete',
          },
        }),
        `object-ref-${seedMarker}`,
      ]
    )
    // Every legacy knowledge write passes the atomic-unit writer fence; this family stays legacy.
    await client.query(
      `
        INSERT INTO public.atomic_unit_projection_writer_control (
          tenant_id, object_family, capability_id, capability_version, stage,
          decision_id, decision_revision, reason
        )
        VALUES ($1, 'contact', 'atomic-units.compatibility.contact', '1.0.0', 'legacy_primary',
          $2, '1', 'TENANT_WORKFLOW_ROUTES_TEST_FIXTURE')
      `,
      [seed.tenantId, randomUUID()]
    )
    await client.query(
      `
        INSERT INTO public.ai_knowledge_record (
          id, tenant_id, record_type, generation_mode, primary_entity_type, primary_entity_id,
          title, summary_short, summary_long, status_text, confidence_score
        )
        VALUES ($1, $2, 'contact_rollup', 'manual', 'contact', $3, $4, $5, $5, 'active', 0.9)
      `,
      [
        seed.knowledgeRecordId,
        seed.tenantId,
        seed.contactId,
        `Knowledge ${seedMarker}`,
        `Knowledge summary ${seedMarker}`,
      ]
    )
  })
}

describe('high-value tenant workflow route isolation', () => {
  beforeAll(async () => {
    expect(env.DATABASE_URL).toContain('sara_app')
    await cleanupSeededData()
    await seedTenant(tenantA, 'a')
    await seedTenant(tenantB, 'b')
    app = await buildApp()
  }, 45_000)

  afterAll(async () => {
    if (app) {
      await app.close()
    }
    await closeDatabase()
    await cleanupSeededData()
    await fixtureDb.destroy()
  }, 45_000)

  it('keeps search settings and dashboard table metrics scoped to the authenticated tenant', async () => {
    const [settingsResponse, metricsResponse] = await Promise.all([
      app!.inject({
        method: 'GET',
        url: '/api/users/settings/search',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: '/api/dashboard/metrics?include_global=false&include_table_metrics=true',
        headers: authHeaders(tenantA),
      }),
    ])

    expect(settingsResponse.statusCode).toBe(200)
    expect(settingsResponse.json<{ provider: string }>().provider).toBe('brave')

    expect(metricsResponse.statusCode).toBe(200)
    const metrics = metricsResponse.json<{
      tenant_id: string
      table_metrics: Array<{ table_name: string; row_count: number; scope: string }>
    }>()
    expect(metrics.tenant_id).toBe(tenantA.tenantId)
    expect(metrics.table_metrics.find((row) => row.table_name === 'assets')).toMatchObject({
      row_count: 1,
      scope: 'tenant',
    })
  })

  it('keeps calendar and export responses inside the authenticated tenant', async () => {
    const range = 'start_date=2026-05-15T00:00:00.000Z&end_date=2026-05-16T00:00:00.000Z'
    const [listResponse, exportResponse, crossDetailResponse] = await Promise.all([
      app!.inject({
        method: 'GET',
        url: `/api/calendar/events?${range}`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/calendar/export?format=json&${range}`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/calendar/events/${tenantB.calendarEventId}`,
        headers: authHeaders(tenantA),
      }),
    ])

    expect(listResponse.statusCode).toBe(200)
    expect(JSON.stringify(listResponse.json())).toContain(`Calendar ${marker(tenantA)}`)
    expect(JSON.stringify(listResponse.json())).not.toContain(`Calendar ${marker(tenantB)}`)

    expect(exportResponse.statusCode).toBe(200)
    expect(exportResponse.body).toContain(`Calendar ${marker(tenantA)}`)
    expect(exportResponse.body).not.toContain(`Calendar ${marker(tenantB)}`)

    expect(crossDetailResponse.statusCode).not.toBe(200)
  })

  it('keeps email workspace list, detail, and metrics user/tenant scoped', async () => {
    const [listResponse, metricsResponse, crossDetailResponse] = await Promise.all([
      app!.inject({
        method: 'GET',
        url: '/api/users/email-gate/emails?timeframe=all&direction=all&limit=10',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: '/api/users/email-gate/emails/metrics?timeframe=all&direction=all',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/users/email-gate/emails/${tenantB.emailMessageId}`,
        headers: authHeaders(tenantA),
      }),
    ])

    expect(listResponse.statusCode).toBe(200)
    const listBody = listResponse.json<{ rows: Array<{ id: string; subject: string }> }>()
    expect(listBody.rows.map((row) => row.id)).toContain(tenantA.emailMessageId)
    expect(listBody.rows.map((row) => row.id)).not.toContain(tenantB.emailMessageId)
    expect(JSON.stringify(listBody)).not.toContain(marker(tenantB))

    expect(metricsResponse.statusCode).toBe(200)
    expect(metricsResponse.json<{ meta: { total: number } }>().meta.total).toBe(1)

    expect(crossDetailResponse.statusCode).toBe(404)
  })

  it('keeps integrations status and visibility scoped to the authenticated user tenant', async () => {
    const googleAccountId = randomUUID()
    const microsoftAccountId = randomUUID()
    await scopedFixtureSql(fixtureDb, tenantA.tenantId, (client) =>
      client.query(
        `
        INSERT INTO public.integration_account (
          id, tenant_id, user_id, provider, account_label, provider_account_id, status,
          enabled_products, capabilities, delta_cursor, heartbeat_sync_enabled, next_sync_at
        )
        VALUES
          ($1, $2, $3, 'google', 'Google status', $4, 'active', '{}'::jsonb,
            '{"auto_sync_products":[]}'::jsonb, '{}'::jsonb, true, now()),
          ($5, $2, $3, 'microsoft', 'Microsoft status', $6, 'active', '{}'::jsonb,
            '{"auto_sync_products":["email"]}'::jsonb, '{}'::jsonb, false, now())
      `,
        [
          googleAccountId,
          tenantA.tenantId,
          tenantA.userId,
          `google-${googleAccountId}`,
          microsoftAccountId,
          `microsoft-${microsoftAccountId}`,
        ]
      )
    )

    const [statusResponse, visibilityResponse] = await Promise.all([
      app!.inject({
        method: 'GET',
        url: '/api/integrations/status',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: '/api/integrations/visibility',
        headers: authHeaders(tenantA),
      }),
    ])

    expect(statusResponse.statusCode).toBe(200)
    const status = statusResponse.json<{
      integrations: {
        imap: {
          status_access: 'available' | 'unavailable'
          connected: boolean
          accounts: Array<{
            email: string | null
            last_delta_sync_at: string | null
            last_full_sync_at: string | null
            processing_attempts: number
          }>
        }
        google: {
          futureSyncEnabledCount: number
          accounts: Array<{
            id: string
            auto_sync_products: string[]
            future_sync_enabled: boolean
            heartbeat_sync_enabled: boolean
          }>
        }
        microsoft: {
          futureSyncEnabledCount: number
          accounts: Array<{
            id: string
            auto_sync_products: string[]
            future_sync_enabled: boolean
            heartbeat_sync_enabled: boolean
          }>
        }
      }
    }>()
    expect(status.integrations.imap.status_access).toBe('available')
    expect(status.integrations.imap.connected).toBe(true)
    expect(status.integrations.imap.accounts[0]).toMatchObject({
      last_delta_sync_at: '2026-10-02T10:35:19.000Z',
      last_full_sync_at: '2026-10-01T09:15:00.000Z',
      processing_attempts: 14439,
    })
    expect(status.integrations.imap.accounts.map((account) => account.email)).toContain(
      `imap-${marker(tenantA)}@tenant-isolation.invalid`
    )
    expect(status.integrations.imap.accounts.map((account) => account.email)).not.toContain(
      `imap-${marker(tenantB)}@tenant-isolation.invalid`
    )
    expect(status.integrations.google.futureSyncEnabledCount).toBe(1)
    expect(
      status.integrations.google.accounts.find((account) => account.id === googleAccountId)
    ).toMatchObject({
      auto_sync_products: [],
      future_sync_enabled: true,
      heartbeat_sync_enabled: true,
    })
    expect(status.integrations.microsoft.futureSyncEnabledCount).toBe(0)
    expect(
      status.integrations.microsoft.accounts.find((account) => account.id === microsoftAccountId)
    ).toMatchObject({
      auto_sync_products: ['email'],
      future_sync_enabled: false,
      heartbeat_sync_enabled: false,
    })

    expect(visibilityResponse.statusCode).toBe(200)
    expect(JSON.stringify(visibilityResponse.json())).toContain(marker(tenantA))
    expect(JSON.stringify(visibilityResponse.json())).not.toContain(marker(tenantB))

    const getProviderStatus =
      integrationAccountService.getProviderStatus.bind(integrationAccountService)
    let rejectImapStatus = false
    const statusSpy = vi
      .spyOn(integrationAccountService, 'getProviderStatus')
      .mockImplementation(async (tenantId, userId, provider) => {
        if (provider !== 'imap') return getProviderStatus(tenantId, userId, provider)
        if (rejectImapStatus) throw new Error('IMAP status unavailable')
        const available = await getProviderStatus(tenantId, userId, provider)
        return { ...available, connected: false, accounts: [] }
      })

    try {
      const emptyResponse = await app!.inject({
        method: 'GET',
        url: '/api/integrations/status',
        headers: authHeaders(tenantA),
      })
      const emptyStatus = emptyResponse.json<{
        integrations: { imap: { status_access: string; connected: boolean; accounts: unknown[] } }
      }>()
      expect(emptyStatus.integrations.imap).toMatchObject({
        status_access: 'available',
        connected: false,
        accounts: [],
      })

      rejectImapStatus = true
      const rejectedResponse = await app!.inject({
        method: 'GET',
        url: '/api/integrations/status',
        headers: authHeaders(tenantA),
      })
      const rejectedStatus = rejectedResponse.json<{
        integrations: { imap: { status_access: string; connected: boolean; accounts: unknown[] } }
      }>()
      expect(rejectedStatus.integrations.imap).toMatchObject({
        status_access: 'unavailable',
        connected: false,
        accounts: [],
      })
    } finally {
      statusSpy.mockRestore()
    }
  })

  it('keeps DAM asset list/detail/mutations and storage paths tenant scoped', async () => {
    const [
      listResponse,
      detailResponse,
      crossDetailResponse,
      crossPatchResponse,
      crossDeleteResponse,
    ] = await Promise.all([
      app!.inject({
        method: 'GET',
        url: '/api/assets?limit=10',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/assets/${tenantA.assetId}`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/assets/${tenantB.assetId}`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'PATCH',
        url: `/api/assets/${tenantB.assetId}`,
        headers: { ...authHeaders(tenantA), 'content-type': 'application/json' },
        payload: { title: 'cross-tenant overwrite' },
      }),
      app!.inject({
        method: 'DELETE',
        url: `/api/assets/${tenantB.assetId}`,
        headers: authHeaders(tenantA),
      }),
    ])

    expect(listResponse.statusCode).toBe(200)
    const list = listResponse.json<{ items: Array<{ id: string; title: string }> }>()
    expect(list.items.map((asset) => asset.id)).toContain(tenantA.assetId)
    expect(list.items.map((asset) => asset.id)).not.toContain(tenantB.assetId)

    expect(detailResponse.statusCode).toBe(200)
    const detail = detailResponse.json<{
      id: string
      versions: Array<{ storage_bucket: string; storage_path: string }>
    }>()
    expect(detail.id).toBe(tenantA.assetId)
    expect(detail.versions[0]).toMatchObject({
      storage_bucket: 'assets',
      storage_path: `tenant/${tenantA.tenantId}/asset/${tenantA.assetId}/v/1/${marker(tenantA)}.txt`,
    })

    expect(crossDetailResponse.statusCode).not.toBe(200)
    expect(crossPatchResponse.statusCode).not.toBe(200)
    expect(crossDeleteResponse.statusCode).not.toBe(204)
  })

  it('keeps knowledge, knowledge lab, and prepared-object reads tenant scoped', async () => {
    const [
      overviewResponse,
      contactSearchResponse,
      preparedResponse,
      preparedStatusResponse,
      preparedProjectionResponse,
      crossPreparedResponse,
    ] = await Promise.all([
      app!.inject({
        method: 'GET',
        url: '/api/knowledge/overview',
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/knowledge-lab/contacts/search?q=${encodeURIComponent(marker(tenantA))}&limit=10`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/prepared-objects/${tenantA.objectRefId}`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/prepared-objects/${tenantA.objectRefId}/status`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/prepared-objects/${tenantA.objectRefId}/projection`,
        headers: authHeaders(tenantA),
      }),
      app!.inject({
        method: 'GET',
        url: `/api/prepared-objects/${tenantB.objectRefId}`,
        headers: authHeaders(tenantA),
      }),
    ])

    expect(overviewResponse.statusCode).toBe(200)
    expect(JSON.stringify(overviewResponse.json())).not.toContain(marker(tenantB))

    expect(contactSearchResponse.statusCode).toBe(200)
    const search = contactSearchResponse.json<{ results: Array<{ id: string; label: string }> }>()
    expect(search.results.map((row) => row.id)).toContain(tenantA.contactId)
    expect(search.results.map((row) => row.id)).not.toContain(tenantB.contactId)

    for (const response of [preparedResponse, preparedStatusResponse, preparedProjectionResponse]) {
      expect(response.statusCode).toBe(200)
      expect(JSON.stringify(response.json())).toContain(`Prepared ${marker(tenantA)}`)
      expect(JSON.stringify(response.json())).not.toContain(`Prepared ${marker(tenantB)}`)
    }

    expect(crossPreparedResponse.statusCode).toBe(404)
  })
})
