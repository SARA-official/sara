import { randomUUID } from 'crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import * as jwt from 'jsonwebtoken'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDatabase } from '../../config/database'
import { env } from '../../config/env'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import {
  KyselyUconnectorWriteAuthorizationStore,
  UconnectorWriteAuthorizationService,
} from '../../routes/UconnectorWriteAuthorizationService'
import { uconnectorRoutes } from '../../routes/uconnector'
import { UniversalConnectorService } from '../../services/uconnector/UniversalConnectorService'
import { createTestDb } from '../heartbeat/test-fixtures'

interface TenantSeed {
  tenantId: string
  userId: string
  email: string
}

const tenantA: TenantSeed = {
  tenantId: randomUUID(),
  userId: randomUUID(),
  email: `uconnector-a-${randomUUID().slice(0, 8)}@tenant-isolation.invalid`,
}

const tenantB: TenantSeed = {
  tenantId: randomUUID(),
  userId: randomUUID(),
  email: `uconnector-b-${randomUUID().slice(0, 8)}@tenant-isolation.invalid`,
}

const db = createTestDb()
let app: FastifyInstance | null = null
let hasUconnectorRecipeTable = false

function authToken(seed: TenantSeed): string {
  const jwtSecret = env.SUPABASE_JWT_SECRET
  if (!jwtSecret) throw new Error('SUPABASE_JWT_SECRET is required for this integration test')
  const jwtIssuer = env.SUPABASE_JWT_ISSUER
  if (!jwtIssuer) throw new Error('SUPABASE_JWT_ISSUER is required for this integration test')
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
    { expiresIn: '1h', issuer: jwtIssuer }
  )
}

function authHeaders(seed: TenantSeed) {
  return {
    authorization: `Bearer ${authToken(seed)}`,
  }
}

async function buildApp(): Promise<FastifyInstance> {
  const server = Fastify({ logger: false })
  registerRequestContextHooks(server)
  registerDatabaseTenantRouteScope(server)
  await server.register(uconnectorRoutes, { prefix: '' })
  await server.ready()
  return server
}

async function cleanupSeededData(): Promise<void> {
  const tenantIds = [tenantA.tenantId, tenantB.tenantId]
  const userIds = [tenantA.userId, tenantB.userId]

  await db.transaction().execute(async (trx) => {
    await sql`SET LOCAL session_replication_role = replica`.execute(trx)

    if (hasUconnectorRecipeTable) {
      await (trx as any)
        .deleteFrom('uconnector_recipe')
        .where('tenant_id', 'in', tenantIds)
        .execute()
    }
    await (trx as any)
      .deleteFrom('uconnector_write_request')
      .where('tenant_id', 'in', tenantIds)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_record_field_index')
      .where('tenant_id', 'in', tenantIds)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_record_version')
      .where('tenant_id', 'in', tenantIds)
      .execute()
    await (trx as any).deleteFrom('uconnector_record').where('tenant_id', 'in', tenantIds).execute()
    await (trx as any)
      .deleteFrom('uconnector_sync_run')
      .where('tenant_id', 'in', tenantIds)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_sync_profile')
      .where('tenant_id', 'in', tenantIds)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_field_map')
      .where('tenant_id', 'in', tenantIds)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_operation_binding')
      .where('tenant_id', 'in', tenantIds)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_resource_activation')
      .where('tenant_id', 'in', tenantIds)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_resource')
      .where('tenant_id', 'in', tenantIds)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_discovery_run')
      .where('tenant_id', 'in', tenantIds)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_hat_assignment')
      .where('tenant_id', 'in', tenantIds)
      .execute()
    await (trx as any)
      .deleteFrom('uconnector_connection')
      .where('tenant_id', 'in', tenantIds)
      .execute()
    await (trx as any)
      .deleteFrom('object_ref')
      .where('tenant_id', 'in', tenantIds)
      .where('source_provider', '=', 'uconnector')
      .execute()
    await (trx as any)
      .deleteFrom('tenant_api_keys')
      .where('tenant_id', 'in', tenantIds)
      .where('provider_type', '=', 'uconnector')
      .execute()
    await (trx as any).deleteFrom('hats').where('tenant_id', 'in', tenantIds).execute()
    await (trx as any).deleteFrom('user_roles').where('tenant_id', 'in', tenantIds).execute()
    await (trx as any).deleteFrom('user_profiles').where('user_id', 'in', userIds).execute()
    await (trx as any).deleteFrom('tenant').where('id', 'in', tenantIds).execute()
    await (trx as any).deleteFrom('auth.users').where('id', 'in', userIds).execute()
  })
}

async function publicTableExists(tableName: string): Promise<boolean> {
  const result = await sql<{ exists: boolean }>`
    select to_regclass(${`public.${tableName}`}) is not null as exists
  `.execute(db as any)
  return result.rows[0]?.exists === true
}

async function seedTenant(seed: TenantSeed, label: 'a' | 'b'): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await (trx as any)
      .insertInto('tenant')
      .values({
        id: seed.tenantId,
        name: `uconnector-test-${label}-${seed.tenantId.slice(0, 8)}`,
        created_at: new Date(),
      })
      .execute()

    await (trx as any)
      .insertInto('auth.users')
      .values({
        id: seed.userId,
        aud: 'authenticated',
        role: 'authenticated',
        email: seed.email,
        raw_app_meta_data: { tenant_id: seed.tenantId },
        raw_user_meta_data: {
          tenant_id: seed.tenantId,
          full_name: `uConnector Tenant ${label.toUpperCase()}`,
        },
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute()

    await (trx as any)
      .insertInto('user_profiles')
      .values({
        id: seed.userId,
        user_id: seed.userId,
        email: seed.email,
        tenant_id: seed.tenantId,
        role: 'user',
      })
      .onConflict((oc: any) =>
        oc.column('user_id').doUpdateSet({
          email: seed.email,
          tenant_id: seed.tenantId,
          role: 'user',
          updated_at: new Date(),
        })
      )
      .execute()

    await (trx as any)
      .insertInto('user_roles')
      .values({
        user_id: seed.userId,
        tenant_id: seed.tenantId,
        role: 'user',
      })
      .execute()
  })
}

function createFakeHttpClient(records: Array<Record<string, unknown>>) {
  return {
    async fetchPath(
      _baseUrl: string,
      _path: string,
      options?: { auth?: { apiKey?: string | null } }
    ) {
      if (!options?.auth?.apiKey) {
        return {
          ok: false,
          status: 401,
          url: 'https://api.example.test/deals',
          data: { error: 'authentication required' },
        }
      }
      return {
        ok: true,
        status: 200,
        url: 'https://api.example.test/deals',
        data: { data: records },
      }
    },
    async requestPath() {
      throw new Error('External writeback should not execute in this test')
    },
  }
}

function createPagedFakeHttpClient(records: Array<Record<string, unknown>>) {
  const calls: string[] = []
  return {
    calls,
    async fetchPath(
      _baseUrl: string,
      path: string,
      options?: { auth?: { apiKey?: string | null } }
    ) {
      if (!options?.auth?.apiKey) {
        return {
          ok: false,
          status: 401,
          url: new URL(path, 'https://api.example.test').toString(),
          data: { error: 'authentication required' },
        }
      }
      if (/[?&](?:start|limit)=/.test(path)) calls.push(path)
      const parsed = new URL(path, 'https://api.example.test')
      const start = Number.parseInt(parsed.searchParams.get('start') ?? '0', 10)
      const limit = Number.parseInt(parsed.searchParams.get('limit') ?? '50', 10)
      return {
        ok: true,
        status: 200,
        url: parsed.toString(),
        data: { data: records.slice(start, start + limit) },
      }
    },
    async requestPath() {
      throw new Error('External writeback should not execute in this test')
    },
  }
}

async function verifyFakeProtectedRead(
  service: UniversalConnectorService,
  tenantId: string,
  connectionId: string
): Promise<void> {
  await expect(service.testConnection(tenantId, connectionId)).resolves.toMatchObject({
    ok: true,
    overall_status: 'connected',
    probe: {
      authenticated_status: 200,
      anonymous_status: 401,
    },
  })
}

function portableRecipe() {
  return {
    schema: 'uconnector.recipe.v1',
    provider: {
      key: 'generic_billing',
      label: 'Generic Billing',
      confidence: 'medium',
      evidence: ['Imported test recipe'],
    },
    auth: {
      mode: 'api_key_header',
      header_name: 'X-API-Key',
      query_param_name: null,
      required_user_fields: ['base_url', 'api_key'],
    },
    static_headers: {
      'X-Entity': 'default',
    },
    discovery: {
      openapi_url: null,
      postman_url: null,
      docs_url: 'https://api.example.test/docs',
    },
    operation_policies: {
      read: 'allowed_after_connection_test',
      write: 'preview_and_human_approval_required',
      delete: 'exact_target_tool_broker_confirmation_and_coreengine_required',
    },
    resources: [
      {
        resource_key: 'invoices',
        display_name: 'Invoices',
        activation: {
          external_id_path: 'id',
          display_path: 'number',
          object_type: 'uconnector.generic_billing.invoice',
          operations: {
            list: {
              method: 'GET',
              path_template: '/invoices',
              response_root_path: 'data',
            },
          },
          field_maps: [
            {
              field_key: 'number',
              external_path: 'number',
              value_type: 'string',
              direction: 'read',
            },
          ],
          sync_profile: {
            page_param: 'page',
            page_size_param: 'limit',
            page_size: 50,
            response_root_path: 'data',
            max_pages: 1,
          },
        },
      },
      {
        resource_key: 'deals',
        display_name: 'Deals',
        activation: {
          external_id_path: 'id',
          display_path: 'title',
          object_type: 'uconnector.generic_billing.deal',
          operations: {
            list: {
              method: 'GET',
              path_template: '/deals',
              response_root_path: 'data',
            },
            comment: {
              method: 'POST',
              path_template: '/deals/{id}/comments',
            },
          },
          field_maps: [
            {
              field_key: 'title',
              external_path: 'title',
              value_type: 'string',
              direction: 'read',
            },
            {
              field_key: 'comment',
              external_path: 'comment',
              value_type: 'string',
              direction: 'write',
              required_for_write: true,
            },
          ],
          sync_profile: {
            page_param: 'page',
            page_size_param: 'limit',
            page_size: 50,
            response_root_path: 'data',
            max_pages: 1,
          },
        },
      },
    ],
  }
}

describe('uConnector DB-backed workflows', () => {
  beforeAll(async () => {
    expect(env.DATABASE_URL).toContain('sara_app')
    hasUconnectorRecipeTable = await publicTableExists('uconnector_recipe')
    await cleanupSeededData()
    await seedTenant(tenantA, 'a')
    await seedTenant(tenantB, 'b')
    app = await buildApp()
  }, 30_000)

  afterAll(async () => {
    if (app) {
      await app.close()
    }
    await closeDatabase()
    await cleanupSeededData()
    await db.destroy()
  }, 30_000)

  it('creates and updates connections with encrypted credentials and tenant isolation', async () => {
    await db
      .updateTable('user_roles')
      .set({ role: 'admin' })
      .where('tenant_id', '=', tenantA.tenantId)
      .where('user_id', '=', tenantA.userId)
      .execute()

    const createResponse = await app!.inject({
      method: 'POST',
      url: '/api/uconnector/connections',
      headers: authHeaders(tenantA),
      payload: {
        display_name: 'Pipedrive test',
        base_url: 'https://api.pipedrive.com',
        auth_mode: 'api_key_header',
        auth_header_name: 'x-api-token',
        api_key: 'pd_test_token_123456789',
      },
    })

    expect(createResponse.statusCode).toBe(201)
    const created = createResponse.json<{
      connection: {
        id: string
        auth_mode: string
        auth_header_name: string | null
        auth_query_param_name: string | null
        credential_api_key_id: string
        hat_ids: string[]
      }
    }>().connection

    expect(created.auth_mode).toBe('api_key_header')
    expect(created.auth_header_name).toBe('x-api-token')
    expect(created.auth_query_param_name).toBeNull()
    expect(created.credential_api_key_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    )
    expect(created.hat_ids).toHaveLength(1)

    const credentialRow = await (db as any)
      .selectFrom('tenant_api_keys')
      .select(['tenant_id', 'provider_type', 'provider_name', 'key_last_four', 'key_encrypted'])
      .where('id', '=', created.credential_api_key_id)
      .executeTakeFirstOrThrow()

    expect(credentialRow).toMatchObject({
      tenant_id: tenantA.tenantId,
      provider_type: 'uconnector',
      provider_name: `uconnector.${created.id}`,
      key_last_four: '6789',
    })
    expect(credentialRow.key_encrypted).not.toContain('pd_test_token')

    const updateResponse = await app!.inject({
      method: 'PATCH',
      url: `/api/uconnector/connections/${created.id}`,
      headers: authHeaders(tenantA),
      payload: {
        auth_mode: 'api_key_query',
        auth_query_param_name: 'api_token',
        api_key: 'pd_test_token_987654321',
      },
    })

    expect(updateResponse.statusCode).toBe(200)
    const updated = updateResponse.json<{
      connection: {
        id: string
        auth_mode: string
        auth_header_name: string | null
        auth_query_param_name: string | null
      }
    }>().connection
    expect(updated.auth_mode).toBe('api_key_query')
    expect(updated.auth_header_name).toBeNull()
    expect(updated.auth_query_param_name).toBe('api_token')

    const tenantAList = await app!.inject({
      method: 'GET',
      url: '/api/uconnector/connections',
      headers: authHeaders(tenantA),
    })
    expect(tenantAList.statusCode).toBe(200)
    expect(tenantAList.json<{ connections: Array<{ id: string }> }>().connections).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: created.id })])
    )

    const tenantBDetail = await app!.inject({
      method: 'GET',
      url: `/api/uconnector/connections/${created.id}`,
      headers: authHeaders(tenantB),
    })
    expect(tenantBDetail.statusCode).toBe(404)
  })

  it('applies write authorization with an admin-only exact revision CAS', async () => {
    const server = app
    if (!server) throw new Error('uConnector test server is not initialized.')
    const createResponse = await server.inject({
      method: 'POST',
      url: '/api/uconnector/connections',
      headers: authHeaders(tenantA),
      payload: {
        display_name: 'Write authorization CAS test',
        base_url: 'https://api.example.test',
        auth_mode: 'api_key_header',
        auth_header_name: 'Authorization',
        api_key: 'write_auth_test_token_123456',
      },
    })
    expect(createResponse.statusCode).toBe(201)
    const connectionId = createResponse.json<{ connection: { id: string } }>().connection.id

    await sql`
      UPDATE user_roles
      SET role = 'admin'
      WHERE tenant_id = ${tenantA.tenantId}
        AND user_id = ${tenantA.userId}
    `.execute(db)
    await db
      .updateTable('uconnector_connection')
      .set({
        status: 'connected',
        auth_state: 'verified',
        auth_verified_revision: 1,
        credential_revision: 1,
        auth_config_fingerprint: 'write-auth-cas-fingerprint',
        auth_verified_config_fingerprint: 'write-auth-cas-fingerprint',
      })
      .where('tenant_id', '=', tenantA.tenantId)
      .where('id', '=', connectionId)
      .execute()

    const enabled = await server.inject({
      method: 'PATCH',
      url: `/api/uconnector/connections/${connectionId}`,
      headers: authHeaders(tenantA),
      payload: { writes_enabled: true, expected_write_authorization_revision: 0 },
    })
    expect(enabled.statusCode).toBe(200)
    expect(
      enabled.json<{ connection: { write_access: unknown } }>().connection.write_access
    ).toEqual(expect.objectContaining({ enabled: true, revision: 1 }))

    const stale = await server.inject({
      method: 'PATCH',
      url: `/api/uconnector/connections/${connectionId}`,
      headers: authHeaders(tenantA),
      payload: { writes_enabled: false, expected_write_authorization_revision: 0 },
    })
    expect(stale.statusCode).toBe(409)

    const row = await db
      .selectFrom('uconnector_connection')
      .select(['writes_enabled', 'write_authorization_revision'])
      .where('tenant_id', '=', tenantA.tenantId)
      .where('id', '=', connectionId)
      .executeTakeFirstOrThrow()
    expect(row).toMatchObject({ writes_enabled: true, write_authorization_revision: 1 })
  })

  it('does not let an older in-flight verification validate a newer credential revision', async () => {
    await runWithDatabaseTenantContext(
      {
        tenantId: tenantA.tenantId,
        userId: tenantA.userId,
        tenantRole: 'user',
        isPlatformAdmin: false,
      },
      async () => {
        let releaseAuthenticatedRead!: () => void
        let signalAuthenticatedRead!: () => void
        const authenticatedReadStarted = new Promise<void>((resolve) => {
          signalAuthenticatedRead = resolve
        })
        const authenticatedReadReleased = new Promise<void>((resolve) => {
          releaseAuthenticatedRead = resolve
        })
        const service = new UniversalConnectorService(
          db as any,
          undefined as any,
          {
            async fetchPath(
              _baseUrl: string,
              _path: string,
              options?: { auth?: { apiKey?: string | null } }
            ) {
              if (!options?.auth?.apiKey) {
                return {
                  ok: false,
                  status: 401,
                  url: 'https://api.example.test/protected',
                  data: { error: 'authentication required' },
                }
              }
              signalAuthenticatedRead()
              await authenticatedReadReleased
              return {
                ok: true,
                status: 200,
                url: 'https://api.example.test/protected',
                data: { data: [] },
              }
            },
          } as any
        )
        const connection = await service.createConnection(tenantA.tenantId, tenantA.userId, {
          display_name: 'Revision-fenced verification',
          base_url: 'https://api.example.test',
          auth_mode: 'api_key_header',
          auth_header_name: 'X-API-Key',
          api_key: 'initial_test_token_12345',
        })
        await (db as any)
          .insertInto('uconnector_resource')
          .values({
            tenant_id: tenantA.tenantId,
            connection_id: connection.id,
            resource_key: 'protected_records',
            display_name: 'Protected records',
            source_type: 'manual',
            operations_json: JSON.stringify([
              { method: 'GET', path: '/protected', label: 'List protected records' },
            ]),
            schema_json: JSON.stringify({}),
            raw_json: JSON.stringify({}),
          })
          .execute()

        const verification = service.testConnection(tenantA.tenantId, connection.id)
        await authenticatedReadStarted
        await service.updateConnection(tenantA.tenantId, tenantA.userId, connection.id, {
          api_key: 'newer_test_token_67890',
        })
        releaseAuthenticatedRead()

        await expect(verification).resolves.toMatchObject({
          ok: false,
          overall_status: 'verification_required',
          error_code: 'VERIFICATION_INVALIDATED',
        })
        await expect(service.getConnection(tenantA.tenantId, connection.id)).resolves.toMatchObject(
          {
            credential_revision: 2,
            overall_status: 'verification_required',
            health: { auth_state: 'unverified', verified_revision: null },
          }
        )
      }
    )
  }, 15_000)

  it('invalidates verified auth and write access when server-owned request headers change', async () => {
    await runWithDatabaseTenantContext(
      {
        tenantId: tenantA.tenantId,
        userId: tenantA.userId,
        tenantRole: 'user',
        isPlatformAdmin: false,
      },
      async () => {
        const service = new UniversalConnectorService(
          db as any,
          undefined as any,
          {
            async fetchPath(
              baseUrl: string,
              path: string,
              options?: { auth?: { apiKey?: string | null } }
            ) {
              if (!options?.auth?.apiKey) {
                return {
                  ok: false,
                  status: 401,
                  url: new URL(path, baseUrl).toString(),
                  data: { error: 'authentication required' },
                }
              }
              return {
                ok: true,
                status: 200,
                url: new URL(path, baseUrl).toString(),
                data: { data: [] },
              }
            },
          } as any
        )
        const connection = await service.createConnection(tenantA.tenantId, tenantA.userId, {
          display_name: 'Setup metadata auth invalidation',
          base_url: 'https://api.example.test',
          auth_mode: 'api_key_header',
          auth_header_name: 'X-API-Key',
          api_key: 'setup_metadata_token_12345',
        })
        await db
          .updateTable('uconnector_connection')
          .set({
            metadata_json: {
              setup_assistant: { retained: 'setup-value' },
              recipe_import: { retained: 'recipe-value' },
            } as any,
          })
          .where('tenant_id', '=', tenantA.tenantId)
          .where('id', '=', connection.id)
          .execute()
        await (db as any)
          .insertInto('uconnector_resource')
          .values({
            tenant_id: tenantA.tenantId,
            connection_id: connection.id,
            resource_key: 'protected_records',
            display_name: 'Protected records',
            source_type: 'manual',
            operations_json: JSON.stringify([
              { method: 'GET', path: '/protected', label: 'List protected records' },
            ]),
            schema_json: JSON.stringify({}),
            raw_json: JSON.stringify({}),
          })
          .execute()

        await verifyFakeProtectedRead(service, tenantA.tenantId, connection.id)
        await service.updateConnection(tenantA.tenantId, tenantA.userId, connection.id, {
          writes_enabled: true,
        })
        const verified = await service.getConnection(tenantA.tenantId, connection.id)
        expect(verified.write_access.enabled).toBe(true)
        const verifiedConfigRevision = verified.config_revision

        const updated = await service.updateConnection(
          tenantA.tenantId,
          tenantA.userId,
          connection.id,
          {
            static_headers_json: { 'X-Entity': 'tenant-a' },
            metadata_patch: {
              setup_assistant: { updated_at: '2026-10-08T00:00:00.000Z' },
              recipe_import: { recipe_key: 'billing-v1' },
            },
          }
        )

        expect(updated.overall_status).toBe('verification_required')
        expect(updated.health).toMatchObject({ auth_state: 'unverified', verified_revision: null })
        expect(updated.write_access.enabled).toBe(false)
        expect(updated.write_access.revision).toBe(2)
        expect(updated.config_revision).toBeGreaterThan(verifiedConfigRevision ?? 0)

        const persisted = await db
          .selectFrom('uconnector_connection')
          .select('metadata_json')
          .where('tenant_id', '=', tenantA.tenantId)
          .where('id', '=', connection.id)
          .executeTakeFirstOrThrow()
        expect(persisted.metadata_json).toMatchObject({
          static_headers_json: { 'X-Entity': 'tenant-a' },
          setup_assistant: {
            retained: 'setup-value',
            updated_at: '2026-10-08T00:00:00.000Z',
          },
          recipe_import: { retained: 'recipe-value', recipe_key: 'billing-v1' },
        })

        await verifyFakeProtectedRead(service, tenantA.tenantId, connection.id)
        await service.updateConnection(tenantA.tenantId, tenantA.userId, connection.id, {
          writes_enabled: true,
        })
        const reverified = await service.getConnection(tenantA.tenantId, connection.id)
        const reverifiedConfigRevision = reverified.config_revision
        const annotationOnly = await service.updateConnection(
          tenantA.tenantId,
          tenantA.userId,
          connection.id,
          { metadata_patch: { setup_assistant: { phase: 'complete' } } }
        )
        expect(annotationOnly.overall_status).toBe('connected')
        expect(annotationOnly.health.auth_state).toBe('verified')
        expect(annotationOnly.write_access.enabled).toBe(true)
        expect(annotationOnly.config_revision).toBeGreaterThan(reverifiedConfigRevision ?? 0)
      }
    )
  })

  it('does not treat an anonymous provider or rate-limit failure as authentication proof', async () => {
    await runWithDatabaseTenantContext(
      {
        tenantId: tenantA.tenantId,
        userId: tenantA.userId,
        tenantRole: 'user',
        isPlatformAdmin: false,
      },
      async () => {
        const service = new UniversalConnectorService(
          db as any,
          undefined as any,
          {
            async fetchPath(
              _baseUrl: string,
              _path: string,
              options?: { auth?: { apiKey?: string | null } }
            ) {
              return options?.auth?.apiKey
                ? {
                    ok: true,
                    status: 200,
                    url: 'https://api.example.test/protected',
                    data: { data: [] },
                  }
                : {
                    ok: false,
                    status: 429,
                    url: 'https://api.example.test/protected',
                    data: { error: 'rate limited' },
                  }
            },
          } as any
        )
        const connection = await service.createConnection(tenantA.tenantId, tenantA.userId, {
          display_name: 'Anonymous-control failure',
          base_url: 'https://api.example.test',
          auth_mode: 'api_key_header',
          auth_header_name: 'X-API-Key',
          api_key: 'anonymous_control_token_12345',
        })
        await (db as any)
          .insertInto('uconnector_resource')
          .values({
            tenant_id: tenantA.tenantId,
            connection_id: connection.id,
            resource_key: 'protected_records',
            display_name: 'Protected records',
            source_type: 'manual',
            operations_json: JSON.stringify([
              { method: 'GET', path: '/protected', label: 'List protected records' },
            ]),
            schema_json: JSON.stringify({}),
            raw_json: JSON.stringify({}),
          })
          .execute()

        await expect(
          service.testConnection(tenantA.tenantId, connection.id)
        ).resolves.toMatchObject({
          ok: false,
          overall_status: 'verification_required',
          error_code: 'PROTECTED_READ_NOT_PROVEN',
        })
        await expect(service.getConnection(tenantA.tenantId, connection.id)).resolves.toMatchObject(
          {
            overall_status: 'verification_required',
            health: { auth_state: 'indeterminate', verified_revision: null },
          }
        )
      }
    )
  }, 15_000)

  it('preserves activated resource state across identity-preserving rediscovery', async () => {
    await runWithDatabaseTenantContext(
      {
        tenantId: tenantA.tenantId,
        userId: tenantA.userId,
        tenantRole: 'user',
        isPlatformAdmin: false,
      },
      async () => {
        const discoveryResults = [
          {
            source_type: 'openapi',
            source_url: 'https://api.example.test/openapi.json',
            status: 'completed',
            resources: [
              {
                resource_key: 'projects',
                display_name: 'Projects',
                description: 'Initial project metadata',
                source_type: 'openapi',
                sample_path: '/projects',
                operations_json: [
                  {
                    method: 'GET',
                    path: '/projects',
                    operation_id: 'listProjects',
                    summary: 'List projects',
                  },
                ],
                schema_json: { revision: 1 },
                raw_json: { revision: 1 },
              },
              {
                resource_key: 'legacy_contacts',
                display_name: 'Legacy contacts',
                description: 'Present only in the first discovery result',
                source_type: 'openapi',
                sample_path: '/legacy-contacts',
                operations_json: [
                  {
                    method: 'GET',
                    path: '/legacy-contacts',
                    operation_id: 'listLegacyContacts',
                    summary: 'List legacy contacts',
                  },
                ],
                schema_json: { revision: 1 },
                raw_json: { revision: 1 },
              },
            ],
            result_json: { revision: 1 },
          },
          {
            source_type: 'openapi',
            source_url: 'https://api.example.test/openapi.json',
            status: 'completed',
            resources: [
              {
                resource_key: 'projects',
                display_name: 'Projects API',
                description: 'Updated project metadata',
                source_type: 'openapi',
                sample_path: '/v2/projects',
                operations_json: [
                  {
                    method: 'GET',
                    path: '/v2/projects',
                    operation_id: 'listProjectsV2',
                    summary: 'List projects using the current API',
                  },
                ],
                schema_json: { revision: 2 },
                raw_json: { revision: 2 },
              },
              {
                resource_key: 'invoices',
                display_name: 'Invoices',
                description: 'Newly discovered resource',
                source_type: 'openapi',
                sample_path: '/invoices',
                operations_json: [
                  {
                    method: 'GET',
                    path: '/invoices',
                    operation_id: 'listInvoices',
                    summary: 'List invoices',
                  },
                ],
                schema_json: { revision: 1 },
                raw_json: { revision: 1 },
              },
            ],
            result_json: { revision: 2 },
          },
        ]
        let discoveryIndex = 0
        const fakeDiscovery = {
          async discover() {
            const result = discoveryResults[discoveryIndex]
            discoveryIndex += 1
            if (!result) throw new Error('Unexpected extra discovery call')
            return result
          },
        }
        const service = new UniversalConnectorService(
          db as any,
          fakeDiscovery as any,
          createFakeHttpClient([
            {
              id: 'project-1',
              title: 'Preserved project',
            },
          ]) as any
        )

        const connection = await service.createConnection(tenantA.tenantId, tenantA.userId, {
          display_name: 'Rediscovery preservation',
          base_url: 'https://api.example.test',
          auth_mode: 'api_key_header',
          auth_header_name: 'X-API-Key',
          api_key: 'rediscovery_test_token_12345',
          openapi_url: 'https://api.example.test/openapi.json',
        })

        const firstDiscovery = await service.discoverConnection(
          tenantA.tenantId,
          tenantA.userId,
          connection.id
        )
        const firstResources = await service.listResources(tenantA.tenantId, connection.id)
        const projectBefore = firstResources.find(
          (resource) => resource.resource_key === 'projects'
        )
        const legacyBefore = firstResources.find(
          (resource) => resource.resource_key === 'legacy_contacts'
        )
        expect(projectBefore).toBeDefined()
        expect(legacyBefore).toBeDefined()
        expect(projectBefore?.discovery_run_id).toBe(firstDiscovery.run_id)

        const activationBefore = await service.activateResource(
          tenantA.tenantId,
          tenantA.userId,
          connection.id,
          'projects',
          {
            external_id_path: 'id',
            display_path: 'title',
            object_type: 'uconnector.test.project',
            operations: {
              list: {
                method: 'GET',
                path_template: '/projects',
                response_root_path: 'data',
              },
            },
            field_maps: [
              {
                field_key: 'title',
                external_path: 'title',
                value_type: 'string',
                direction: 'read',
              },
            ],
            sync_profile: {
              response_root_path: 'data',
              page_size: 25,
              max_pages: 2,
            },
          }
        )
        await verifyFakeProtectedRead(service, tenantA.tenantId, connection.id)
        const sync = await service.syncResource(
          tenantA.tenantId,
          tenantA.userId,
          connection.id,
          'projects',
          {
            max_pages: 1,
            context: {
              tenant_id: tenantA.tenantId,
              principal: { kind: 'human', id: tenantA.userId, on_behalf_of_user_id: null },
              hat_id: null,
              trace_id: 'uconnector-rediscovery-test',
              server_run_lineage_id: null,
            },
            authorizeUse: async () => {},
          }
        )
        expect(sync.records).toHaveLength(1)

        const secondDiscovery = await service.discoverConnection(
          tenantA.tenantId,
          tenantA.userId,
          connection.id
        )
        const secondResources = await service.listResources(tenantA.tenantId, connection.id)
        const secondResourcesWithHistory = await service.listResources(
          tenantA.tenantId,
          connection.id,
          { include_superseded: true }
        )
        const projectAfter = secondResources.find(
          (resource) => resource.resource_key === 'projects'
        )
        const legacyAfter = secondResourcesWithHistory.find(
          (resource) => resource.resource_key === 'legacy_contacts'
        )
        const invoiceAfter = secondResources.find(
          (resource) => resource.resource_key === 'invoices'
        )

        expect(projectAfter).toMatchObject({
          id: projectBefore?.id,
          discovery_run_id: secondDiscovery.run_id,
          display_name: 'Projects API',
          description: 'Updated project metadata',
          source_type: 'openapi',
          sample_path: '/v2/projects',
          schema_json: { revision: 2 },
          raw_json: { revision: 2 },
        })
        expect(projectAfter?.operations_json).toEqual([
          expect.objectContaining({
            method: 'GET',
            path: '/v2/projects',
            operation_id: 'listProjectsV2',
          }),
        ])
        expect(
          secondResources.some((resource) => resource.resource_key === 'legacy_contacts')
        ).toBe(false)
        expect(legacyAfter).toMatchObject({
          id: legacyBefore?.id,
          discovery_run_id: firstDiscovery.run_id,
          display_name: 'Legacy contacts',
          discovery_current: false,
          superseded_by_discovery_run_id: secondDiscovery.run_id,
        })
        expect(invoiceAfter).toMatchObject({
          discovery_run_id: secondDiscovery.run_id,
          display_name: 'Invoices',
          sample_path: '/invoices',
        })

        const activationAfter = await service.getResourceActivation(
          tenantA.tenantId,
          connection.id,
          'projects'
        )
        expect(activationAfter).not.toBeNull()
        expect(activationAfter?.activation.id).toBe(activationBefore.activation.id)
        expect(activationAfter?.activation.resource_id).toBe(projectBefore?.id)
        expect(activationAfter?.operation_bindings.map((binding) => binding.id)).toEqual(
          activationBefore.operation_bindings.map((binding) => binding.id)
        )
        expect(activationAfter?.operation_bindings[0]).toMatchObject({
          path_template: '/projects',
        })
        expect(activationAfter?.field_maps.map((field) => field.id)).toEqual(
          activationBefore.field_maps.map((field) => field.id)
        )
        expect(activationAfter?.field_maps[0]).toMatchObject({
          field_key: 'title',
          external_path: 'title',
        })
        expect(activationAfter?.sync_profile?.id).toBe(activationBefore.sync_profile?.id)
        expect(activationAfter?.sync_profile).toMatchObject({
          page_size: 25,
          max_pages: 2,
        })

        const recordsAfter = await service.queryRecords(
          tenantA.tenantId,
          connection.id,
          'projects',
          {}
        )
        expect(recordsAfter.records).toEqual([
          expect.objectContaining({
            id: sync.records[0]?.id,
            external_id: 'project-1',
            object_ref_id: sync.records[0]?.object_ref_id,
          }),
        ])
        expect(discoveryIndex).toBe(2)
      }
    )
  })

  it('imports portable recipes through the route without embedding credentials', async () => {
    if (!hasUconnectorRecipeTable) {
      return
    }

    const previewResponse = await app!.inject({
      method: 'POST',
      url: '/api/uconnector/recipes/import',
      headers: authHeaders(tenantA),
      payload: {
        recipe: portableRecipe(),
        display_name: 'Portable billing preview',
        apply_resource_keys: ['invoices'],
      },
    })

    expect(previewResponse.statusCode).toBe(201)
    const preview = previewResponse.json<{
      mode: string
      persisted: boolean
      recipe_key: string
      connection: null
      applied_resources: unknown[]
      preview: {
        provider_key: string
        selected_resource_keys: string[]
        resource_count: number
        static_header_names: string[]
      }
      recipe: { resources: Array<{ resource_key: string }> }
    }>()

    expect(preview.mode).toBe('stored_preview')
    expect(preview.persisted).toBe(true)
    expect(preview.connection).toBeNull()
    expect(preview.applied_resources).toEqual([])
    expect(preview.preview).toMatchObject({
      provider_key: 'generic_billing',
      selected_resource_keys: ['invoices'],
      resource_count: 1,
      static_header_names: ['X-Entity'],
    })
    expect(preview.recipe.resources.map((resource) => resource.resource_key)).toEqual(['invoices'])

    const previewRecipeRow = await (db as any)
      .selectFrom('uconnector_recipe')
      .select(['connection_id', 'recipe_json'])
      .where('tenant_id', '=', tenantA.tenantId)
      .where('recipe_key', '=', preview.recipe_key)
      .executeTakeFirstOrThrow()

    expect(previewRecipeRow.connection_id).toBeNull()
    expect(previewRecipeRow.recipe_json.resources).toHaveLength(1)
    expect(JSON.stringify(previewRecipeRow.recipe_json)).not.toContain('test_token')

    const emptySelectionResponse = await app!.inject({
      method: 'POST',
      url: '/api/uconnector/recipes/import',
      headers: authHeaders(tenantA),
      payload: {
        recipe: portableRecipe(),
        display_name: 'Portable billing invalid',
        apply_resource_keys: [],
      },
    })

    expect(emptySelectionResponse.statusCode).toBe(400)

    const applyResponse = await app!.inject({
      method: 'POST',
      url: '/api/uconnector/recipes/import',
      headers: authHeaders(tenantA),
      payload: {
        recipe: portableRecipe(),
        display_name: 'Portable billing applied',
        base_url: 'https://api.example.test',
        api_key: 'portable_recipe_test_token_12345',
        apply_resource_keys: ['deals'],
      },
    })

    expect(applyResponse.statusCode).toBe(201)
    const applied = applyResponse.json<{
      mode: string
      persisted: boolean
      recipe_key: string
      connection: { id: string; credential_api_key_id: string; metadata_json?: unknown }
      applied_resources: Array<{ activation: { resource_key: string; object_type: string } }>
      recipe: { resources: Array<{ resource_key: string }> }
    }>()

    expect(applied.mode).toBe('applied')
    expect(applied.persisted).toBe(true)
    expect(applied.connection.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    )
    expect(applied.applied_resources).toHaveLength(1)
    expect(applied.applied_resources[0]?.activation.resource_key).toBe('deals')
    expect(applied.recipe.resources.map((resource) => resource.resource_key)).toEqual(['deals'])

    const appliedRecipeRow = await (db as any)
      .selectFrom('uconnector_recipe')
      .select(['connection_id', 'recipe_json'])
      .where('tenant_id', '=', tenantA.tenantId)
      .where('recipe_key', '=', applied.recipe_key)
      .executeTakeFirstOrThrow()

    expect(appliedRecipeRow.connection_id).toBe(applied.connection.id)
    expect(appliedRecipeRow.recipe_json.resources).toHaveLength(1)
    expect(JSON.stringify(appliedRecipeRow.recipe_json)).not.toContain(
      'portable_recipe_test_token_12345'
    )
  })

  it('activates resources, syncs records, queries details, and cancels write requests', async () => {
    await runWithDatabaseTenantContext(
      {
        tenantId: tenantA.tenantId,
        userId: tenantA.userId,
        tenantRole: 'user',
        isPlatformAdmin: false,
      },
      async () => {
        const fakeRecords = [
          {
            id: 'deal-1',
            title: 'Alpha rollout',
            value: 1200,
            status: 'open',
          },
          {
            id: 'deal-2',
            title: 'Beta renewal',
            value: 500,
            status: 'won',
          },
        ]
        const service = new UniversalConnectorService(
          db as any,
          undefined as any,
          createFakeHttpClient(fakeRecords) as any
        )

        const connection = await service.createConnection(tenantA.tenantId, tenantA.userId, {
          display_name: 'Generic deals',
          base_url: 'https://api.example.test',
          auth_mode: 'api_key_query',
          auth_query_param_name: 'api_token',
          api_key: 'generic_test_token_12345',
        })

        await (db as any)
          .insertInto('uconnector_resource')
          .values({
            tenant_id: tenantA.tenantId,
            connection_id: connection.id,
            resource_key: 'deals',
            display_name: 'Deals',
            source_type: 'manual',
            operations_json: JSON.stringify([
              { method: 'GET', path: '/deals', label: 'List deals' },
              { method: 'PATCH', path: '/deals/{id}', label: 'Update deal' },
            ]),
            schema_json: JSON.stringify({}),
            raw_json: JSON.stringify({}),
          })
          .execute()

        const activation = await service.activateResource(
          tenantA.tenantId,
          tenantA.userId,
          connection.id,
          'deals',
          {
            external_id_path: 'id',
            display_path: 'title',
            object_type: 'uconnector.test.deal',
            operations: {
              list: {
                method: 'GET',
                path_template: '/deals',
                response_root_path: 'data',
              },
              update: {
                method: 'PATCH',
                path_template: '/deals/{id}',
              },
            },
            field_maps: [
              {
                field_key: 'title',
                external_path: 'title',
                value_type: 'string',
                direction: 'read',
              },
              {
                field_key: 'value',
                external_path: 'value',
                value_type: 'number',
                direction: 'read',
              },
              {
                field_key: 'status',
                external_path: 'status',
                value_type: 'string',
                direction: 'both',
              },
            ],
            sync_profile: {
              response_root_path: 'data',
              max_pages: 1,
              page_size: 50,
            },
          }
        )

        expect(activation.activation.object_type).toBe('uconnector.test.deal')
        expect(activation.operation_bindings.map((binding) => binding.operation_role)).toEqual(
          expect.arrayContaining(['list', 'update'])
        )

        await verifyFakeProtectedRead(service, tenantA.tenantId, connection.id)
        await new UconnectorWriteAuthorizationService(
          new KyselyUconnectorWriteAuthorizationStore(db)
        ).compareAndSet({
          tenantId: tenantA.tenantId,
          actorId: tenantA.userId,
          connectionId: connection.id,
          enabled: true,
          expectedRevision: 0,
        })
        const sync = await service.syncResource(
          tenantA.tenantId,
          tenantA.userId,
          connection.id,
          'deals',
          {
            max_pages: 1,
            context: {
              tenant_id: tenantA.tenantId,
              principal: { kind: 'human', id: tenantA.userId, on_behalf_of_user_id: null },
              hat_id: null,
              trace_id: 'uconnector-record-sync-test',
              server_run_lineage_id: null,
            },
            authorizeUse: async () => {},
          }
        )
        expect(sync.run.status).toBe('completed')
        expect(sync.records.map((record) => record.external_id).sort()).toEqual([
          'deal-1',
          'deal-2',
        ])

        const query = await service.queryRecords(tenantA.tenantId, connection.id, 'deals', {
          filters: [{ field_key: 'value', operator: 'gte', value: 1000 }],
          sort: { field_key: 'value', direction: 'desc' },
        })
        expect(query.records).toHaveLength(1)
        expect(query.records[0]?.display_name).toBe('Alpha rollout')

        const detail = await service.getRecordDetail(tenantA.tenantId, query.records[0]!.id)
        expect(detail.field_index.map((field) => field.field_key)).toEqual(
          expect.arrayContaining(['status', 'title', 'value'])
        )
        expect(detail.record.object_ref_id).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
        )

        await expect(
          service.queryRecords(tenantB.tenantId, connection.id, 'deals', {})
        ).rejects.toThrow(/activated|activation|not found/i)

        const preview = await service.previewWriteRequest(
          tenantA.tenantId,
          connection.id,
          'deals',
          {
            operation_role: 'update',
            record_id: query.records[0]!.id,
            payload_json: {
              id: 'deal-1',
              title: 'Alpha rollout',
              value: 1500,
              status: 'won',
            },
          }
        )
        expect(preview.valid).toBe(true)
        expect(preview.target_external_id).toBe('deal-1')
        expect(preview.diff_json.changed_fields).toEqual(
          expect.arrayContaining(['status', 'value'])
        )

        const writeRequest = await service.createWriteRequest(
          tenantA.tenantId,
          tenantA.userId,
          connection.id,
          'deals',
          {
            operation_role: 'update',
            record_id: query.records[0]!.id,
            payload_json: preview.payload_json,
          }
        )
        expect(writeRequest.status).toBe('previewed')

        const cancelled = await service.cancelWriteRequest(
          tenantA.tenantId,
          tenantA.userId,
          writeRequest.id
        )
        expect(cancelled.status).toBe('cancelled')
      }
    )
  })

  it('syncs paged resources exhaustively and searches generic payload text', async () => {
    await runWithDatabaseTenantContext(
      {
        tenantId: tenantA.tenantId,
        userId: tenantA.userId,
        tenantRole: 'user',
        isPlatformAdmin: false,
      },
      async () => {
        const fakeRecords = Array.from({ length: 51 }, (_, index) => {
          const id = index + 1
          return {
            id,
            title: id === 51 ? 'Muster GmbH follow-up' : `Note ${id}`,
            note:
              id === 51
                ? `${'Long Pipedrive note text. '.repeat(160)} @Erika Muster Ms. Example hätte gerne Infos vorab per Mail`
                : `General note ${id}`,
            organization: id === 51 ? 'Muster GmbH' : `Company ${id}`,
          }
        })
        const fakeHttp = createPagedFakeHttpClient(fakeRecords)
        const service = new UniversalConnectorService(db as any, undefined as any, fakeHttp as any)

        const connection = await service.createConnection(tenantA.tenantId, tenantA.userId, {
          display_name: 'Paged notes',
          base_url: 'https://api.example.test',
          auth_mode: 'api_key_query',
          auth_query_param_name: 'api_token',
          api_key: 'generic_test_token_paged_12345',
        })

        await (db as any)
          .insertInto('uconnector_resource')
          .values({
            tenant_id: tenantA.tenantId,
            connection_id: connection.id,
            resource_key: 'notes',
            display_name: 'Notes',
            source_type: 'manual',
            operations_json: JSON.stringify([
              { method: 'GET', path: '/notes', label: 'List notes' },
            ]),
            schema_json: JSON.stringify({}),
            raw_json: JSON.stringify({}),
          })
          .execute()

        await service.activateResource(tenantA.tenantId, tenantA.userId, connection.id, 'notes', {
          external_id_path: 'id',
          display_path: 'title',
          object_type: 'uconnector.test.note',
          operations: {
            list: {
              method: 'GET',
              path_template: '/notes',
              response_root_path: 'data',
            },
          },
          field_maps: [
            {
              field_key: 'title',
              external_path: 'title',
              value_type: 'string',
              direction: 'read',
            },
            {
              field_key: 'note',
              external_path: 'note',
              value_type: 'string',
              direction: 'read',
            },
          ],
          sync_profile: {
            response_root_path: 'data',
            page_param: 'start',
            page_size_param: 'limit',
            page_size: 25,
            max_pages: 10,
          },
        })

        await verifyFakeProtectedRead(service, tenantA.tenantId, connection.id)
        const sync = await service.syncResource(
          tenantA.tenantId,
          tenantA.userId,
          connection.id,
          'notes',
          {
            max_pages: 10,
            page_size: 25,
            context: {
              tenant_id: tenantA.tenantId,
              principal: { kind: 'human', id: tenantA.userId, on_behalf_of_user_id: null },
              hat_id: null,
              trace_id: 'uconnector-pagination-test',
              server_run_lineage_id: null,
            },
            authorizeUse: async () => {},
          }
        )

        expect(sync.run.status).toBe('completed')
        expect(sync.run.record_count).toBe(51)
        expect(sync.run.page_count).toBe(3)
        expect(sync.run.result_json).toMatchObject({
          coverage_mode: 'complete',
          pagination_mode: 'offset',
          completion_reason: 'short_page',
        })
        expect(fakeHttp.calls.map((path) => new URL(path, 'https://api.example.test'))).toEqual([
          expect.objectContaining({ search: '?limit=25&start=0' }),
          expect.objectContaining({ search: '?limit=25&start=25' }),
          expect.objectContaining({ search: '?limit=25&start=50' }),
        ])

        const query = await service.queryRecords(tenantA.tenantId, connection.id, 'notes', {
          search: '@Erika Muster',
          limit: 10,
        })
        expect(query.records).toHaveLength(1)
        expect(query.records[0]?.display_name).toBe('Muster GmbH follow-up')
        expect(query.coverage).toMatchObject({
          mode: 'complete',
          cached_record_count: 51,
          warning: null,
        })

        const detail = await service.getRecordDetail(tenantA.tenantId, query.records[0]!.id)
        expect(detail.field_index).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              field_key: expect.stringMatching(/^__full_text_/),
              normalized_value: expect.stringContaining('@erika muster'),
            }),
          ])
        )

        const estimate = await service.estimateSyncResource(
          tenantA.tenantId,
          connection.id,
          'notes'
        )
        expect(estimate).toMatchObject({
          cached_record_count: 51,
          coverage_mode: 'complete',
          pagination: {
            mode: 'offset',
            page_size: 25,
            max_pages: 10,
          },
        })

        const loadedRun = await service.getSyncRun(tenantA.tenantId, sync.run.id)
        expect(loadedRun.id).toBe(sync.run.id)
        expect(loadedRun.result_json).toMatchObject({ coverage_mode: 'complete' })
      }
    )
  }, 15_000)

  it('proposes field-map payloads without creating or executing write requests', async () => {
    await runWithDatabaseTenantContext(
      {
        tenantId: tenantA.tenantId,
        userId: tenantA.userId,
        tenantRole: 'user',
        isPlatformAdmin: false,
      },
      async () => {
        let externalWriteCalls = 0
        const service = new UniversalConnectorService(
          db as any,
          undefined as any,
          {
            async fetchPath(
              _baseUrl: string,
              _path: string,
              options?: { auth?: { apiKey?: string | null } }
            ) {
              if (!options?.auth?.apiKey) {
                return {
                  ok: false,
                  status: 401,
                  url: 'https://api.example.test/proposal-deals',
                  data: { error: 'authentication required' },
                }
              }
              return {
                ok: true,
                status: 200,
                url: 'https://api.example.test/proposal-deals',
                data: {
                  data: [
                    {
                      id: 'proposal-1',
                      deal: {
                        title: 'Original deal',
                        status: 'open',
                        amount: 100,
                      },
                    },
                  ],
                },
              }
            },
            async requestPath() {
              externalWriteCalls += 1
              throw new Error('proposal endpoint must not execute external writes')
            },
          } as any
        )

        const connection = await service.createConnection(tenantA.tenantId, tenantA.userId, {
          display_name: 'Proposal deals',
          base_url: 'https://api.example.test',
          auth_mode: 'api_key_query',
          auth_query_param_name: 'api_token',
          api_key: 'generic_test_token_proposal_12345',
        })

        await (db as any)
          .insertInto('uconnector_resource')
          .values({
            tenant_id: tenantA.tenantId,
            connection_id: connection.id,
            resource_key: 'proposal_deals',
            display_name: 'Proposal deals',
            source_type: 'manual',
            operations_json: JSON.stringify([
              { method: 'GET', path: '/proposal-deals', label: 'List proposal deals' },
              { method: 'PATCH', path: '/proposal-deals/{id}', label: 'Update proposal deal' },
            ]),
            schema_json: JSON.stringify({}),
            raw_json: JSON.stringify({}),
          })
          .execute()

        await service.activateResource(
          tenantA.tenantId,
          tenantA.userId,
          connection.id,
          'proposal_deals',
          {
            external_id_path: 'id',
            display_path: 'deal.title',
            object_type: 'uconnector.test.proposal_deal',
            operations: {
              list: {
                method: 'GET',
                path_template: '/proposal-deals',
                response_root_path: 'data',
              },
              update: {
                method: 'PATCH',
                path_template: '/proposal-deals/{id}',
              },
            },
            field_maps: [
              {
                field_key: 'title',
                external_path: 'deal.title',
                value_type: 'string',
                direction: 'both',
                required_for_write: true,
              },
              {
                field_key: 'status',
                external_path: 'deal.status',
                value_type: 'string',
                direction: 'both',
              },
              {
                field_key: 'amount',
                external_path: 'deal.amount',
                value_type: 'number',
                direction: 'write',
              },
              {
                field_key: 'read_only',
                external_path: 'deal.read_only',
                value_type: 'string',
                direction: 'read',
              },
            ],
          }
        )

        await verifyFakeProtectedRead(service, tenantA.tenantId, connection.id)
        const sync = await service.syncResource(
          tenantA.tenantId,
          tenantA.userId,
          connection.id,
          'proposal_deals',
          {
            max_pages: 1,
            context: {
              tenant_id: tenantA.tenantId,
              principal: { kind: 'human', id: tenantA.userId, on_behalf_of_user_id: null },
              hat_id: null,
              trace_id: 'uconnector-proposal-test',
              server_run_lineage_id: null,
            },
            authorizeUse: async () => {},
          }
        )
        const beforeCount = await sql<{ count: number }>`
          select count(*)::int as count
          from uconnector_write_request
          where tenant_id = ${tenantA.tenantId}
        `.execute(db as any)

        const proposal = await service.proposeWritePayload(
          tenantA.tenantId,
          connection.id,
          'proposal_deals',
          {
            operation_role: 'update',
            intent: 'Prepare an update for the deal without executing it',
            record_id: sync.records[0]!.id,
            known_fields: {
              title: 'Updated deal',
              'deal.amount': 250,
            },
          }
        )

        const afterCount = await sql<{ count: number }>`
          select count(*)::int as count
          from uconnector_write_request
          where tenant_id = ${tenantA.tenantId}
        `.execute(db as any)

        expect(proposal.proposal_only).toBe(true)
        expect(proposal.can_preview).toBe(true)
        expect(proposal.operation_role).toBe('update')
        expect(proposal.payload_json).toEqual({
          deal: {
            title: 'Updated deal',
            status: 'open',
            amount: 250,
          },
        })
        expect(proposal.target_external_id).toBe('proposal-1')
        expect(proposal.field_map_evidence).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ field_key: 'title', source: 'known_fields' }),
            expect.objectContaining({ field_key: 'status', source: 'record' }),
            expect.objectContaining({ field_key: 'amount', source: 'known_fields' }),
          ])
        )
        expect(proposal.field_map_evidence).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ field_key: 'read_only' })])
        )
        expect(proposal.explanation).toMatch(/does not create a write request/i)
        expect(externalWriteCalls).toBe(0)
        expect(afterCount.rows[0]?.count).toBe(beforeCount.rows[0]?.count)
      }
    )
  })

  it('returns useful missing fields when write binding and field maps are absent', async () => {
    await runWithDatabaseTenantContext(
      {
        tenantId: tenantA.tenantId,
        userId: tenantA.userId,
        tenantRole: 'user',
        isPlatformAdmin: false,
      },
      async () => {
        const service = new UniversalConnectorService(
          db as any,
          undefined as any,
          createFakeHttpClient([]) as any
        )
        const connection = await service.createConnection(tenantA.tenantId, tenantA.userId, {
          display_name: 'Missing proposal config',
          base_url: 'https://api.example.test',
          auth_mode: 'api_key_query',
          auth_query_param_name: 'api_token',
          api_key: 'generic_test_token_missing_12345',
        })

        await (db as any)
          .insertInto('uconnector_resource')
          .values({
            tenant_id: tenantA.tenantId,
            connection_id: connection.id,
            resource_key: 'proposal_missing',
            display_name: 'Proposal missing config',
            source_type: 'manual',
            operations_json: JSON.stringify([
              { method: 'GET', path: '/proposal-missing', label: 'List missing config' },
            ]),
            schema_json: JSON.stringify({}),
            raw_json: JSON.stringify({}),
          })
          .execute()

        await service.activateResource(
          tenantA.tenantId,
          tenantA.userId,
          connection.id,
          'proposal_missing',
          {
            external_id_path: 'id',
            operations: {
              list: {
                method: 'GET',
                path_template: '/proposal-missing',
                response_root_path: 'data',
              },
            },
            field_maps: [],
          }
        )

        const proposal = await service.proposeWritePayload(
          tenantA.tenantId,
          connection.id,
          'proposal_missing',
          {
            operation_role: 'update',
            intent: 'Prepare an update when setup is incomplete',
            target_external_id: 'proposal-1',
            known_fields: { status: 'won' },
          }
        )

        expect(proposal.can_preview).toBe(false)
        expect(proposal.binding).toBeNull()
        expect(proposal.payload_json).toEqual({})
        expect(proposal.missing_fields).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ field_key: 'operation_binding' }),
            expect.objectContaining({ field_key: 'field_maps' }),
          ])
        )
        expect(proposal.risk.level).toBe('high')
      }
    )
  })

  it('accepts governed delete proposal syntax before resource resolution', async () => {
    const response = await app!.inject({
      method: 'POST',
      url: `/api/uconnector/connections/${randomUUID()}/resources/deals/write-proposal`,
      headers: authHeaders(tenantA),
      payload: {
        operation_role: 'delete',
        intent: 'Delete a remote deal',
        target_external_id: 'deal-42',
        known_fields: {},
      },
    })

    expect(response.statusCode).toBe(404)
    expect(response.json<{ error: string }>().error).toMatch(/activation|resource/i)
  })
})
