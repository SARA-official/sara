import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import {
  RuntimeProfileService,
  type RuntimeProfileMutationAuditContext,
} from './RuntimeProfileService'
import type { RuntimeProfileInput } from './types'

const tenantId = id()
const actorUserId = id()
let db: Kysely<Database>
let service: RuntimeProfileService

function profileInput(): RuntimeProfileInput {
  return {
    profile_key: 'chat_preset.audit_test',
    label: 'Audit test preset',
    description: null,
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
    protocol: 'deepseek_chat_completions',
    is_enabled: true,
    is_system: false,
    max_tokens: 4096,
    temperature: 0.2,
    top_p: null,
    presence_penalty: null,
    frequency_penalty: null,
    response_format: {},
    reasoning_enabled: false,
    reasoning_effort: null,
    thinking_enabled: false,
    thinking_config: {},
    tool_mode: 'auto',
    runtime_flags: { purpose: 'audit test', api_key: 'must-not-reach-audit' },
  }
}

function audit(reason: string): RuntimeProfileMutationAuditContext {
  return {
    actorUserId,
    requestId: `request-${reason}`,
    correlationId: `trace-${reason}`,
    reason,
  }
}

describe('RuntimeProfileService mutation audit', () => {
  beforeAll(async () => {
    db = createTestDb()
    service = new RuntimeProfileService(db)
    await ensureTenant(db, tenantId)
  })

  afterAll(async () => {
    await db.deleteFrom('ai_runtime_profile_binding').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('ai_runtime_profile').where('tenant_id', '=', tenantId).execute()
    await sql`DELETE FROM public.settings_mutation_event WHERE tenant_id = ${tenantId}::uuid`.execute(
      db
    )
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('records secret-safe create, update and delete events for profiles and bindings', async () => {
    await service.ensureTenantDefaults(tenantId)
    const beforeMutationEvents = await sql<{ count: string }>`
      SELECT count(*)::text AS count
      FROM public.settings_mutation_event
      WHERE tenant_id = ${tenantId}::uuid
        AND setting_key = 'ai.runtime_profiles'
    `.execute(db)
    expect(beforeMutationEvents.rows).toEqual([{ count: '0' }])

    const profile = await service.createProfile(
      tenantId,
      profileInput(),
      audit('ai_runtime_profile_create')
    )
    const updatedProfile = await service.updateProfile(
      tenantId,
      profile.id,
      { label: 'Updated audit test preset' },
      audit('ai_runtime_profile_update')
    )
    const binding = await service.createBinding(
      tenantId,
      {
        runtime_key: 'audit.test',
        scope_type: 'global',
        scope_id: null,
        profile_id: profile.id,
        priority: 100,
        condition: { credential: 'must-not-reach-audit', mode: 'test' },
        is_active: true,
      },
      audit('ai_runtime_profile_binding_create')
    )
    await service.updateBinding(
      tenantId,
      binding.id,
      { priority: 10 },
      audit('ai_runtime_profile_binding_update')
    )
    await service.deleteBinding(tenantId, binding.id, audit('ai_runtime_profile_binding_delete'))
    await service.deleteProfile(tenantId, profile.id, false, audit('ai_runtime_profile_delete'))

    const result = await sql<{
      actor_user_id: string
      capability: string
      setting_key: string
      operation: string
      before_value: Record<string, unknown> | null
      after_value: Record<string, unknown> | null
      reason: string
      request_id: string
      correlation_id: string
    }>`
      SELECT actor_user_id::text, capability, setting_key, operation, before_value, after_value,
             reason, request_id, correlation_id
      FROM public.settings_mutation_event
      WHERE tenant_id = ${tenantId}::uuid
        AND setting_key = 'ai.runtime_profiles'
    `.execute(db)

    expect(result.rows).toHaveLength(6)
    const events = new Map(result.rows.map((event) => [event.reason, event]))
    for (const [reason, operation] of [
      ['ai_runtime_profile_create', 'create'],
      ['ai_runtime_profile_update', 'update'],
      ['ai_runtime_profile_binding_create', 'create'],
      ['ai_runtime_profile_binding_update', 'update'],
      ['ai_runtime_profile_binding_delete', 'delete'],
      ['ai_runtime_profile_delete', 'delete'],
    ]) {
      expect(events.get(reason)).toMatchObject({
        actor_user_id: actorUserId,
        capability: 'workspace.ai_runtime.manage',
        setting_key: 'ai.runtime_profiles',
        operation,
        request_id: `request-${reason}`,
        correlation_id: `trace-${reason}`,
      })
    }

    expect(events.get('ai_runtime_profile_create')?.before_value).toBeNull()
    expect(events.get('ai_runtime_profile_create')?.after_value).toMatchObject({
      resource_type: 'profile',
      id: profile.id,
      label: 'Audit test preset',
      runtime_flags: { purpose: 'audit test', api_key: '[redacted]' },
    })
    expect(events.get('ai_runtime_profile_update')?.before_value).toMatchObject({
      resource_type: 'profile',
      id: profile.id,
      label: 'Audit test preset',
    })
    expect(events.get('ai_runtime_profile_update')?.after_value).toMatchObject({
      resource_type: 'profile',
      id: profile.id,
      label: updatedProfile.label,
    })
    expect(events.get('ai_runtime_profile_binding_create')?.after_value).toMatchObject({
      resource_type: 'binding',
      id: binding.id,
      runtime_key: 'audit.test',
      condition: { credential: '[redacted]', mode: 'test' },
    })
    expect(events.get('ai_runtime_profile_binding_update')?.before_value).toMatchObject({
      resource_type: 'binding',
      id: binding.id,
      priority: 100,
    })
    expect(events.get('ai_runtime_profile_binding_update')?.after_value).toMatchObject({
      resource_type: 'binding',
      id: binding.id,
      priority: 10,
    })
    expect(events.get('ai_runtime_profile_binding_delete')?.before_value).toMatchObject({
      resource_type: 'binding',
      id: binding.id,
    })
    expect(events.get('ai_runtime_profile_binding_delete')?.after_value).toBeNull()
    expect(events.get('ai_runtime_profile_delete')?.before_value).toMatchObject({
      resource_type: 'profile',
      id: profile.id,
    })
    expect(events.get('ai_runtime_profile_delete')?.after_value).toBeNull()
  })
})
