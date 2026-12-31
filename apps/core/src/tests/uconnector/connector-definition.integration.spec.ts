import { randomUUID } from 'crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDb, createTenantContextTestDb, ensureTenant } from '../heartbeat/test-fixtures'
import { ConnectorDefinitionRepository, summarizeConnectorDefinition } from '../../connectors/ConnectorDefinitionRepository'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'

const tenantA = randomUUID()
const tenantB = randomUUID()
const actorId = randomUUID()
const email = `connector-definition-${actorId.slice(0, 8)}@integration.invalid`
const adminDb = createTestDb()
const db = createTenantContextTestDb()
const repository = new ConnectorDefinitionRepository(db)

function inTenant<T>(tenantId: string, action: () => Promise<T>): Promise<T> {
  return runWithDatabaseTenantContext(
    { tenantId, userId: actorId, tenantRole: 'admin', isPlatformAdmin: false },
    action
  )
}

function manifest(path = '/api/customers') {
  return {
    schema: 'sara.connector-definition.v1',
    connector_key: 'custom.integration-fixture',
    version: '1.0.0',
    profile: 'custom',
    owner: { scope: 'tenant' },
    supported_owner_scopes: ['tenant'],
    auth: { kind: 'bearer' },
    transport: {
      kind: 'http_json',
      path_resolution: 'origin_relative',
      require_https: true,
    },
    operations: {
      'customer.list': {
        effect: 'read',
        method: 'GET',
        path,
        response_root_path: 'data',
        pagination: { kind: 'none' },
      },
    },
    bindings: [],
  }
}

beforeAll(async () => {
  await ensureTenant(adminDb, tenantA)
  await ensureTenant(adminDb, tenantB)
  await (adminDb as any)
    .insertInto('auth.users')
    .values({
      id: actorId,
      aud: 'authenticated',
      role: 'authenticated',
      email,
      raw_app_meta_data: { tenant_id: tenantA },
      raw_user_meta_data: { tenant_id: tenantA },
      created_at: new Date(),
      updated_at: new Date(),
    })
    .execute()
  await (adminDb as any)
    .insertInto('user_profiles')
    .values({ id: actorId, user_id: actorId, email, tenant_id: tenantA, role: 'admin' })
    .onConflict((oc: any) => oc.column('user_id').doNothing())
    .execute()
  await (adminDb as any)
    .insertInto('user_roles')
    .values([tenantA, tenantB].map((tenant_id) => ({ tenant_id, user_id: actorId, role: 'admin' })))
    .onConflict((oc: any) => oc.columns(['user_id', 'tenant_id']).doNothing())
    .execute()
})

afterAll(async () => {
  await (adminDb as any)
    .deleteFrom('connector_definition_revision')
    .where('tenant_id', 'in', [tenantA, tenantB])
    .execute()
  await (adminDb as any)
    .deleteFrom('user_roles')
    .where('tenant_id', 'in', [tenantA, tenantB])
    .execute()
  await (adminDb as any).deleteFrom('user_profiles').where('user_id', '=', actorId).execute()
  await (adminDb as any).deleteFrom('tenant').where('id', 'in', [tenantA, tenantB]).execute()
  await (adminDb as any).deleteFrom('auth.users').where('id', '=', actorId).execute()
  await db.destroy()
  await adminDb.destroy()
})

describe('connector definition repository', () => {
  it('persists immutable tenant revisions and resolves exact versions only within their tenant', async () => {
    const input = { tenantId: tenantA, actorId, manifest: manifest() }
    const first = await inTenant(tenantA, () => repository.publishTenantDefinition(input))
    const repeated = await inTenant(tenantA, () => repository.publishTenantDefinition(input))

    expect(summarizeConnectorDefinition(first)).toMatchObject({
      auth_profiles: [{ kind: 'bearer' }],
      capabilities: [],
    })
    expect(first).toMatchObject({
      owner_scope: 'tenant',
      tenant_id: tenantA,
      connector_key: 'custom.integration-fixture',
      version: '1.0.0',
      state: 'published',
      published_by: actorId,
    })
    expect(repeated.id).toBe(first.id)

    await expect(
      inTenant(tenantA, () =>
        repository.publishTenantDefinition({ ...input, manifest: manifest('/api/changed') })
      )
    ).rejects.toThrow(/immutable/)

    await expect(
      inTenant(tenantA, () =>
        repository.getPublishedVersion(tenantA, 'custom.integration-fixture', '1.0.0')
      )
    ).resolves.toMatchObject({ id: first.id, content_hash: first.content_hash })
    await expect(
      inTenant(tenantB, () =>
        repository.getPublishedVersion(tenantB, 'custom.integration-fixture', '1.0.0')
      )
    ).resolves.toBeNull()
    await expect(
      inTenant(tenantB, () => repository.getPublishedByIdVisibleToTenant(tenantB, first.id))
    ).resolves.toBeNull()
    await expect(
      inTenant(tenantB, () => repository.getPublishedByIdVisibleToTenant(tenantA, first.id))
    ).resolves.toBeNull()
    await expect(
      inTenant(tenantA, () =>
        repository.publishTenantDefinition({ tenantId: tenantB, actorId, manifest: manifest() })
      )
    ).rejects.toThrow()
  })
})
