import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { RuntimeProfileResolver } from './RuntimeProfileResolver'
import { RuntimeProfileService } from './RuntimeProfileService'

const tenantId = id()
let db: Kysely<Database>

async function cleanupRuntimeRows() {
  await db.deleteFrom('ai_runtime_profile_binding').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('ai_runtime_profile').where('tenant_id', '=', tenantId).execute()
}

describe('RuntimeProfileResolver', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
  })

  beforeEach(async () => {
    await cleanupRuntimeRows()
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
    await cleanupRuntimeRows()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('resolves session binding before global binding', async () => {
    const service = new RuntimeProfileService(db)
    await service.ensureTenantDefaults(tenantId)
    const global = await service.getProfileByKey(tenantId, 'default.fast_chat')
    const custom = await service.createProfile(tenantId, {
      profile_key: 'test.session',
      label: 'Test Session',
      description: null,
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      protocol: 'deepseek_chat_completions',
      is_enabled: true,
      is_system: false,
      max_tokens: 1234,
      temperature: 0.1,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
      response_format: {},
      reasoning_enabled: false,
      reasoning_effort: null,
      thinking_enabled: false,
      thinking_config: {},
      tool_mode: 'auto',
      runtime_flags: {},
    })
    const sessionId = id()

    await service.createBinding(tenantId, {
      runtime_key: 'test.runtime',
      scope_type: 'global',
      scope_id: null,
      profile_id: global!.id,
      priority: 100,
      condition: {},
      is_active: true,
    })
    await service.createBinding(tenantId, {
      runtime_key: 'test.runtime',
      scope_type: 'session',
      scope_id: sessionId,
      profile_id: custom.id,
      priority: 1,
      condition: {},
      is_active: true,
    })

    const resolved = await new RuntimeProfileResolver(db).resolve({
      tenantId,
      runtimeKey: 'test.runtime',
      sessionId,
    })

    expect(resolved.source).toBe('runtime_profile_binding')
    expect(resolved.profile.profile_key).toBe('test.session')
    expect(resolved.profile.max_tokens).toBe(1234)
  })

  it('normalizes Postgres numeric strings when reading runtime profiles', async () => {
    const service = new RuntimeProfileService(db)
    const profile = await service.createProfile(tenantId, {
      profile_key: 'test.numeric-row',
      label: 'Test Numeric Row',
      description: null,
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      protocol: 'deepseek_chat_completions',
      is_enabled: true,
      is_system: false,
      max_tokens: 2048,
      temperature: 0.3,
      top_p: 0.8,
      presence_penalty: -0.5,
      frequency_penalty: 0.25,
      response_format: {},
      reasoning_enabled: false,
      reasoning_effort: null,
      thinking_enabled: false,
      thinking_config: {},
      tool_mode: 'auto',
      runtime_flags: {},
    })

    const raw = await db
      .selectFrom('ai_runtime_profile')
      .select(['temperature', 'top_p', 'presence_penalty', 'frequency_penalty'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', profile.id)
      .executeTakeFirstOrThrow()

    expect(typeof raw.temperature).toBe('string')
    expect(typeof raw.top_p).toBe('string')

    const loaded = await service.getProfile(tenantId, profile.id)
    expect(loaded?.temperature).toBe(0.3)
    expect(loaded?.top_p).toBe(0.8)
    expect(loaded?.presence_penalty).toBe(-0.5)
    expect(loaded?.frequency_penalty).toBe(0.25)
  })

  it('keeps normalized numeric values when patching a profile without sampling changes', async () => {
    const service = new RuntimeProfileService(db)
    const profile = await service.createProfile(tenantId, {
      profile_key: 'test.numeric-patch',
      label: 'Test Numeric Patch',
      description: null,
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      protocol: 'deepseek_chat_completions',
      is_enabled: true,
      is_system: false,
      max_tokens: 2048,
      temperature: 0.4,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
      response_format: {},
      reasoning_enabled: false,
      reasoning_effort: null,
      thinking_enabled: false,
      thinking_config: {},
      tool_mode: 'auto',
      runtime_flags: {},
    })

    const updated = await service.updateProfile(tenantId, profile.id, {
      label: 'Renamed Numeric Patch',
    })

    expect(updated.label).toBe('Renamed Numeric Patch')
    expect(updated.temperature).toBe(0.4)
  })

  it('resolves recipe binding before global binding through condition matching', async () => {
    const service = new RuntimeProfileService(db)
    await service.ensureTenantDefaults(tenantId)
    const global = await service.getProfileByKey(tenantId, 'default.fast_chat')
    const jsonSmall = await service.getProfileByKey(tenantId, 'default.json_small')

    await service.createBinding(tenantId, {
      runtime_key: 'test.recipe',
      scope_type: 'global',
      scope_id: null,
      profile_id: global!.id,
      priority: 100,
      condition: {},
      is_active: true,
    })
    await service.createBinding(tenantId, {
      runtime_key: 'test.recipe',
      scope_type: 'recipe',
      scope_id: null,
      profile_id: jsonSmall!.id,
      priority: 10,
      condition: { recipe_key: 'prepared_metadata.light_gate' },
      is_active: true,
    })

    const resolved = await new RuntimeProfileResolver(db).resolve({
      tenantId,
      runtimeKey: 'test.recipe',
      recipeKey: 'prepared_metadata.light_gate',
    })

    expect(resolved.profile.profile_key).toBe('default.json_small')
    expect(resolved.profile.tool_mode).toBe('none')
  })

  it('rejects a different stored recipe scope id even when its condition matches', async () => {
    const service = new RuntimeProfileService(db)
    await service.ensureTenantDefaults(tenantId)
    const global = await service.getProfileByKey(tenantId, 'default.fast_chat')
    const jsonSmall = await service.getProfileByKey(tenantId, 'default.json_small')

    await service.createBinding(tenantId, {
      runtime_key: 'test.recipe-id',
      scope_type: 'recipe',
      scope_id: 'different.recipe',
      profile_id: jsonSmall!.id,
      priority: 1,
      condition: { recipe_key: 'requested.recipe' },
      is_active: true,
    })
    await service.createBinding(tenantId, {
      runtime_key: 'test.recipe-id',
      scope_type: 'global',
      scope_id: null,
      profile_id: global!.id,
      priority: 100,
      condition: {},
      is_active: true,
    })

    const resolved = await new RuntimeProfileResolver(db).resolve({
      tenantId,
      runtimeKey: 'test.recipe-id',
      recipeKey: 'requested.recipe',
    })

    expect(resolved.profile.profile_key).toBe('default.fast_chat')
    expect(resolved.resolution_trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ matched: false, reason: expect.stringContaining('scope id') }),
      ])
    )
  })

  it('selects the lower numeric priority within one scope', async () => {
    const service = new RuntimeProfileService(db)
    await service.ensureTenantDefaults(tenantId)
    const global = await service.getProfileByKey(tenantId, 'default.fast_chat')
    const jsonSmall = await service.getProfileByKey(tenantId, 'default.json_small')

    await service.createBinding(tenantId, {
      runtime_key: 'test.priority',
      scope_type: 'global',
      scope_id: null,
      profile_id: global!.id,
      priority: 100,
      condition: {},
      is_active: true,
    })
    await service.createBinding(tenantId, {
      runtime_key: 'test.priority',
      scope_type: 'global',
      scope_id: null,
      profile_id: jsonSmall!.id,
      priority: 10,
      condition: {},
      is_active: true,
    })

    const resolved = await new RuntimeProfileResolver(db).resolve({
      tenantId,
      runtimeKey: 'test.priority',
    })

    expect(resolved.profile.profile_key).toBe('default.json_small')
  })

  it('falls back to built-in default when no binding or legacy config exists', async () => {
    const resolved = await new RuntimeProfileResolver(db).resolve({
      tenantId,
      runtimeKey: 'missing.runtime',
    })

    expect(resolved.source).toBe('built_in_default')
    expect(resolved.profile.model).toBe('deepseek-v4-flash')
    expect(resolved.warnings.map((warning) => warning.code)).toContain('BUILT_IN_DEFAULT_USED')
  })

  it('falls back to legacy agent_model_config before built-in default', async () => {
    const agentId = id()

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
        'Runtime Test Agent',
        ${`runtime-test-${agentId}`},
        'Runtime Test Agent',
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
        temperature: 0.3,
        max_tokens: 5555,
        json_mode: false,
        updated_at: new Date(),
      })
      .execute()

    const resolved = await new RuntimeProfileResolver(db).resolve({
      tenantId,
      runtimeKey: 'missing.runtime',
      agentId,
    })

    expect(resolved.source).toBe('legacy_agent_model_config')
    expect(resolved.profile.max_tokens).toBe(5555)
    expect(resolved.warnings.map((warning) => warning.code)).toContain(
      'LEGACY_AGENT_MODEL_CONFIG_FALLBACK'
    )

    await db.deleteFrom('agent_model_config').where('agent_id', '=', agentId).execute()
    await db.deleteFrom('agent').where('id', '=', agentId).execute()
  })
})
