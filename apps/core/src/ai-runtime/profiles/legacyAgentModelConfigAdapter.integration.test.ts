import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { resolveLegacyAgentRuntimeProfile } from './legacyAgentModelConfigAdapter'

const tenantId = id()
let db: Kysely<Database>

async function createAgentWithLegacyConfig(agentId: string) {
  await sql`
    INSERT INTO agent (
      id,
      tenant_id,
      name,
      agent_key,
      display_name,
      role,
      capabilities,
      active_projects,
      status,
      created_by,
      created_at,
      updated_at
    ) VALUES (
      ${agentId},
      ${tenantId},
      'Legacy Runtime Agent',
      ${`legacy-runtime-${agentId}`},
      'Legacy Runtime Agent',
      'planner',
      '{}'::jsonb,
      '[]'::jsonb,
      'active',
      'system',
      NOW(),
      NOW()
    )
  `.execute(db)

  await db
    .insertInto('agent_model_config')
    .values({
      agent_id: agentId,
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      temperature: 0.4,
      max_tokens: 4444,
      json_mode: true,
      updated_at: new Date(),
    })
    .execute()
}

describe('legacyAgentModelConfigAdapter', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
  })

  afterAll(async () => {
    await db
      .deleteFrom('agent_model_config')
      .where(
        'agent_id',
        'in',
        db.selectFrom('agent').select('id').where('tenant_id', '=', tenantId)
      )
      .execute()
    await db.deleteFrom('agent').where('tenant_id', '=', tenantId).execute()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('converts legacy agent_model_config into a runtime-profile-like object', async () => {
    const agentId = id()
    await createAgentWithLegacyConfig(agentId)

    const resolved = await resolveLegacyAgentRuntimeProfile({ tenantId, agentId }, db)

    expect(resolved?.source).toBe('legacy_agent_model_config')
    expect(resolved?.profile.persisted_profile_id).toBeNull()
    expect(resolved?.profile.model).toBe('deepseek-v4-flash')
    expect(resolved?.profile.response_format).toEqual({ type: 'json_object' })

    await db.deleteFrom('agent_model_config').where('agent_id', '=', agentId).execute()
    await db.deleteFrom('agent').where('id', '=', agentId).execute()
  })
})
