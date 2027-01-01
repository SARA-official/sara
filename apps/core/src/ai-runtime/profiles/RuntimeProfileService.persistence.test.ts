import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { bindingPatchSchema, profilePatchSchema } from '../../routes/ai-runtime-profiles'
import { AI_WORKLOAD_CATALOG } from '../workloads/catalog'
import { NATIVE_JUDGMENT_RUNTIME_KEYS } from '../workloads/nativeJudgmentWorkloads'
import { RuntimeProfileResolver } from './RuntimeProfileResolver'
import { RuntimeProfileService, assertNativeIntentProfileBinding } from './RuntimeProfileService'
import { RuntimeProfileValidationError } from './RuntimeProfileValidator'
import type {
  RuntimeProfile,
  RuntimeProfileBindingInput,
  RuntimeProfileInput,
} from './types'

function profileInput(model = 'deepseek-v4-flash'): RuntimeProfileInput {
  return {
    profile_key: 'test.persistence',
    label: 'Persistence test',
    description: null,
    provider: 'deepseek',
    model,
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
    runtime_flags: {},
  }
}

function inMemoryProfileDatabase(
  initialProfiles: RuntimeProfile[],
  initialBindings: Record<string, unknown>[]
) {
  const profiles: Record<string, unknown>[] = initialProfiles.map((profile) => ({ ...profile }))
  const bindings = initialBindings.map((binding) => ({ ...binding }))
  const tables: Record<string, Record<string, unknown>[]> = {
    ai_runtime_profile: profiles,
    ai_runtime_profile_binding: bindings,
  }

  return {
    selectFrom(table: string) {
      const predicates: Array<(row: Record<string, unknown>) => boolean> = []
      const builder = {
        selectAll() { return builder },
        select() { return builder },
        where(column: string, operator: string, value: unknown) {
          if (operator === '=') predicates.push((row) => row[column] === value)
          else if (operator === 'in' && Array.isArray(value)) {
            predicates.push((row) => value.includes(row[column]))
          } else throw new Error(`Unsupported mock operator: ${operator}`)
          return builder
        },
        orderBy() { return builder },
        async execute() {
          return (tables[table] ?? []).filter((row) =>
            predicates.every((predicate) => predicate(row))
          )
        },
        async executeTakeFirst() {
          return (tables[table] ?? []).find((row) => predicates.every((predicate) => predicate(row)))
        },
      }
      return builder
    },
    updateTable(table: string) {
      const predicates: Array<(row: Record<string, unknown>) => boolean> = []
      let patch: Record<string, unknown> = {}
      const builder = {
        set(value: Record<string, unknown>) { patch = value; return builder },
        where(column: string, operator: string, value: unknown) {
          if (operator !== '=') throw new Error(`Unsupported mock operator: ${operator}`)
          predicates.push((row) => row[column] === value)
          return builder
        },
        returningAll() { return builder },
        async executeTakeFirstOrThrow() {
          const row = (tables[table] ?? []).find((candidate) =>
            predicates.every((predicate) => predicate(candidate))
          )
          if (!row) throw new Error('Mock update row not found')
          Object.assign(row, patch)
          return row
        },
      }
      return builder
    },
    insertInto(table: string) {
      let rows: Record<string, unknown>[] = []
      let returnsRows = false
      let ignoreConflict = false
      const conflict = {
        doNothing() { ignoreConflict = true; return conflict },
        columns() {
          return {
            doNothing() {
              ignoreConflict = true
              return conflict
            },
          }
        },
      }
      const builder = {
        values(value: Record<string, unknown> | Record<string, unknown>[]) {
          rows = Array.isArray(value) ? value : [value]
          return builder
        },
        onConflict(configure: (value: typeof conflict) => unknown) {
          configure(conflict)
          return builder
        },
        returning() {
          returnsRows = true
          return builder
        },
        async execute() {
          const inserted: Record<string, unknown>[] = []
          for (const row of rows) {
            const tableRows = tables[table] ?? (tables[table] = [])
            const exists = tableRows.some(
              (candidate) => candidate.tenant_id === row.tenant_id && (
                table === 'ai_runtime_profile'
                  ? candidate.profile_key === row.profile_key
                  : candidate.runtime_key === row.runtime_key && candidate.scope_type === row.scope_type &&
                    (candidate.scope_id ?? null) === (row.scope_id ?? null) && candidate.profile_id === row.profile_id &&
                    candidate.is_active === true && row.is_active === true
              )
            )
            if (ignoreConflict && exists) continue
            tableRows.push({ ...row })
            inserted.push(row)
          }
          return returnsRows ? inserted : undefined
        },
      }
      return builder
    },
  }
}

function scopedProfile(tenantId: string, id: string, profileKey: string): RuntimeProfile {
  return {
    id,
    tenant_id: tenantId,
    ...profileInput(),
    profile_key: profileKey,
    label: profileKey,
    is_system: true,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-01-01T00:00:00.000Z'),
  }
}

function bindingInput(runtimeKey: string, profileId: string): RuntimeProfileBindingInput {
  return {
    runtime_key: runtimeKey,
    scope_type: 'global',
    scope_id: null,
    profile_id: profileId,
    priority: 100,
    condition: {},
    is_active: true,
  }
}

describe('RuntimeProfileService deprecated model persistence', () => {
  it('rejects a deprecated model before create reaches the database', async () => {
    const service = new RuntimeProfileService({} as never)

    await expect(service.createProfile('tenant-1', profileInput('deepseek-chat'))).rejects.toThrow(
      RuntimeProfileValidationError
    )
  })

  it('rejects updating an existing profile to a deprecated model', async () => {
    const service = new RuntimeProfileService({} as never)
    const existing = {
      id: 'profile-1',
      tenant_id: 'tenant-1',
      ...profileInput(),
      created_at: new Date(),
      updated_at: new Date(),
    } satisfies RuntimeProfile
    vi.spyOn(service, 'getProfile').mockResolvedValue(existing)

    await expect(
      service.updateProfile('tenant-1', existing.id, { model: 'deepseek-chat' })
    ).rejects.toThrow(RuntimeProfileValidationError)
  })
})

describe('runtime profile model independence', () => {
  it('persists a parsed model-only PATCH without resetting omitted preferences, and applies explicit changes', async () => {
    const existing = {
      ...scopedProfile('tenant-a', 'youtube-a', 'youtube.analysis'),
      description: 'Dedicated analysis',
      is_enabled: false,
      max_tokens: 8192,
      temperature: 0.4,
      top_p: 0.7,
      presence_penalty: 0.3,
      frequency_penalty: -0.2,
      response_format: { type: 'json_object' },
      reasoning_enabled: true,
      reasoning_effort: 'high',
      thinking_enabled: true,
      thinking_config: { budget_tokens: 2048 },
      tool_mode: 'none' as const,
      runtime_flags: { purpose: 'youtube analysis' },
    }
    const service = new RuntimeProfileService(inMemoryProfileDatabase([existing], []) as never)
    vi.spyOn(service, 'ensureTenantDefaults').mockResolvedValue(undefined)
    const modelChange = {
      provider: 'deepseek', model: 'deepseek-v4-pro', protocol: 'deepseek_chat_completions',
    }
    const updated = await service.updateProfile('tenant-a', existing.id, profilePatchSchema.parse(modelChange))
    expect(updated).toEqual({ ...existing, ...modelChange, updated_at: expect.any(Date) })

    const preferences = profilePatchSchema.parse({
      is_enabled: true, description: null, max_tokens: null, temperature: 0,
      response_format: {}, reasoning_enabled: false, reasoning_effort: null,
      thinking_enabled: false, thinking_config: {}, tool_mode: 'auto', runtime_flags: {},
    })
    expect(await service.updateProfile('tenant-a', existing.id, preferences)).toEqual({
      ...updated, ...preferences, updated_at: expect.any(Date),
    })
  })

  it('rejects YouTube and Chat profile aliases in binding create and update paths', async () => {
    const profiles = [
      scopedProfile('tenant-a', 'chat-a', 'default.fast_chat'),
      scopedProfile('tenant-a', 'youtube-a', 'youtube.analysis'),
    ]
    const bindings = [
      {
        id: 'youtube-to-chat',
        tenant_id: 'tenant-a',
        ...bindingInput('youtube.analysis', 'chat-a'),
        created_at: new Date(),
        updated_at: new Date(),
      },
      {
        id: 'chat-to-youtube',
        tenant_id: 'tenant-a',
        ...bindingInput('canonical_agent.chat', 'youtube-a'),
        created_at: new Date(),
        updated_at: new Date(),
      },
    ]
    const db = inMemoryProfileDatabase(profiles, bindings)
    const ensureDefaults = vi
      .spyOn(RuntimeProfileService.prototype, 'ensureTenantDefaults')
      .mockResolvedValue(undefined)
    const service = new RuntimeProfileService(db as never)

    try {
      await expect(
        service.createBinding('tenant-a', bindingInput('youtube.analysis', 'chat-a'))
      ).rejects.toThrow('YouTube analysis must use its dedicated runtime profile.')
      await expect(
        service.createBinding('tenant-a', bindingInput('canonical_agent.chat', 'youtube-a'))
      ).rejects.toThrow('YouTube analysis must use its dedicated runtime profile.')
      await expect(
        service.updateBinding('tenant-a', 'youtube-to-chat', { profile_id: 'chat-a' })
      ).rejects.toThrow('YouTube analysis must use its dedicated runtime profile.')
      await expect(
        service.updateBinding('tenant-a', 'chat-to-youtube', { profile_id: 'youtube-a' })
      ).rejects.toThrow('YouTube analysis must use its dedicated runtime profile.')
      await expect(
        service.createBinding('tenant-b', bindingInput('youtube.analysis', 'youtube-a'))
      ).rejects.toThrow('Runtime profile not found for binding.')
    } finally {
      ensureDefaults.mockRestore()
    }
  })

  it('rejects a persisted YouTube alias without blocking valid Chat resolution', async () => {
    const profiles = [
      scopedProfile('tenant-a', 'chat-a', 'default.fast_chat'),
      scopedProfile('tenant-a', 'youtube-a', 'youtube.analysis'),
    ]
    const wrongBinding = {
      id: 'persisted-youtube-alias',
      tenant_id: 'tenant-a',
      ...bindingInput('youtube.analysis', 'chat-a'),
      created_at: new Date(),
      updated_at: new Date(),
    }
    const resolver = new RuntimeProfileResolver(
      inMemoryProfileDatabase(profiles, [wrongBinding]) as never
    )

    await expect(
      resolver.resolve({ tenantId: 'tenant-a', runtimeKey: 'youtube.analysis' })
    ).rejects.toThrow('YouTube analysis must use its dedicated runtime profile.')

    const chat = await resolver.resolve({
      tenantId: 'tenant-a',
      runtimeKey: 'canonical_agent.chat',
    })
    expect(chat.profile.profile_key).toBe('default.fast_chat')
  })

  it('rejects a persisted Chat binding to the dedicated YouTube profile', async () => {
    const profiles = [
      scopedProfile('tenant-a', 'chat-a', 'default.fast_chat'),
      scopedProfile('tenant-a', 'youtube-a', 'youtube.analysis'),
    ]
    const wrongBinding = {
      id: 'persisted-chat-alias',
      tenant_id: 'tenant-a',
      ...bindingInput('canonical_agent.chat', 'youtube-a'),
      created_at: new Date(),
      updated_at: new Date(),
    }
    const resolver = new RuntimeProfileResolver(
      inMemoryProfileDatabase(profiles, [wrongBinding]) as never
    )

    await expect(
      resolver.resolve({ tenantId: 'tenant-a', runtimeKey: 'canonical_agent.chat' })
    ).rejects.toThrow('YouTube analysis must use its dedicated runtime profile.')
  })

  it('fails closed when the resolver encounters a scoped YouTube binding to Chat', async () => {
    const profiles = [
      scopedProfile('tenant-a', 'chat-a', 'default.fast_chat'),
      scopedProfile('tenant-a', 'youtube-a', 'youtube.analysis'),
    ]
    const wrongBinding = {
      id: 'scoped-youtube-alias',
      tenant_id: 'tenant-a',
      ...bindingInput('youtube.analysis', 'chat-a'),
      scope_type: 'user',
      scope_id: 'user-a',
      created_at: new Date(),
      updated_at: new Date(),
    }
    const db = inMemoryProfileDatabase(profiles, [wrongBinding])
    const ensureDefaults = vi
      .spyOn(RuntimeProfileService.prototype, 'ensureTenantDefaults')
      .mockResolvedValue(undefined)
    const resolver = new RuntimeProfileResolver(db as never)

    try {
      await expect(
        resolver.resolve({
          tenantId: 'tenant-a',
          runtimeKey: 'youtube.analysis',
          userId: 'user-a',
        })
      ).rejects.toThrow('YouTube analysis must use its dedicated runtime profile.')
    } finally {
      ensureDefaults.mockRestore()
    }
  })

  it('keeps YouTube and Chat model updates independent within the acting tenant', async () => {
    const profiles = [
      scopedProfile('tenant-a', 'chat-a', 'default.fast_chat'),
      scopedProfile('tenant-a', 'youtube-a', 'youtube.analysis'),
      scopedProfile('tenant-b', 'chat-b', 'default.fast_chat'),
      scopedProfile('tenant-b', 'youtube-b', 'youtube.analysis'),
    ]
    const bindings = profiles.flatMap((profile) => {
      const runtimeKey =
        profile.profile_key === 'youtube.analysis'
          ? 'youtube.analysis'
          : 'canonical_agent.chat'
      return [
        {
          id: `binding-${profile.id}`,
          tenant_id: profile.tenant_id,
          runtime_key: runtimeKey,
          scope_type: 'global',
          scope_id: null,
          profile_id: profile.id,
          priority: 100,
          condition: {},
          is_active: true,
          created_at: profile.created_at,
          updated_at: profile.updated_at,
        },
      ]
    })
    const db = inMemoryProfileDatabase(profiles, bindings)
    const ensureDefaults = vi
      .spyOn(RuntimeProfileService.prototype, 'ensureTenantDefaults')
      .mockResolvedValue(undefined)
    const service = new RuntimeProfileService(db as never)
    const resolver = new RuntimeProfileResolver(db as never)

    try {
      await service.updateProfile('tenant-a', 'youtube-a', { model: 'deepseek-v4-pro' })
      const youtubeAfterYoutubeEdit = await resolver.resolve({
        tenantId: 'tenant-a',
        runtimeKey: 'youtube.analysis',
      })
      const chatAfterYoutubeEdit = await resolver.resolve({
        tenantId: 'tenant-a',
        runtimeKey: 'canonical_agent.chat',
      })
      const otherTenantAfterYoutubeEdit = await resolver.resolve({
        tenantId: 'tenant-b',
        runtimeKey: 'youtube.analysis',
      })
      expect(youtubeAfterYoutubeEdit.profile.model).toBe('deepseek-v4-pro')
      expect(chatAfterYoutubeEdit.profile.model).toBe('deepseek-v4-flash')
      expect(otherTenantAfterYoutubeEdit.profile.model).toBe('deepseek-v4-flash')

      await service.updateProfile('tenant-a', 'chat-a', {
        provider: 'qwen',
        model: 'qwen3.8-max',
        protocol: 'openai_chat_completions',
      })
      const youtubeAfterChatEdit = await resolver.resolve({
        tenantId: 'tenant-a',
        runtimeKey: 'youtube.analysis',
      })
      const chatAfterChatEdit = await resolver.resolve({
        tenantId: 'tenant-a',
        runtimeKey: 'canonical_agent.chat',
      })
      const otherTenantAfterChatEdit = await resolver.resolve({
        tenantId: 'tenant-b',
        runtimeKey: 'canonical_agent.chat',
      })
      expect(chatAfterChatEdit.profile.model).toBe('qwen3.8-max')
      expect(youtubeAfterChatEdit.profile.model).toBe('deepseek-v4-pro')
      expect(otherTenantAfterChatEdit.profile.model).toBe('deepseek-v4-flash')
      expect(youtubeAfterChatEdit.profile_id).not.toBe(chatAfterChatEdit.profile_id)
    } finally {
      ensureDefaults.mockRestore()
    }
  })
})

describe('4.20 DeepSeek default seeding', () => {
  it('seeds Token Plan 1214 and preserves explicit selections and the unbound mail path', async () => {
    const existing = { ...scopedProfile('tenant-a', 'saved-json', 'default.json_small'),
      provider: 'qwen', model: 'qwen3.8-max', protocol: 'openai_chat_completions' }
    const db = inMemoryProfileDatabase([existing], [])
    const service = new RuntimeProfileService(db as never)
    const resolver = new RuntimeProfileResolver(db as never)
    await service.ensureTenantDefaults('tenant-a')
    for (const key of [
      'default.fast_chat', 'chat_preset.auto', 'youtube.analysis', 'canonical_agent.relationship_research',
      'prepared_metadata.agentic_enrichment', 'knowledge.generation', 'semantic_memory.wiki_projection',
      'email_triage.step_b', 'uconnector.setup_assistant',
    ]) {
      expect(await service.getProfileByKey('tenant-a', key)).toMatchObject({
        provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash-1214', protocol: 'openai_chat_completions',
      })
    }
    expect(await service.getProfileByKey('tenant-a', 'default.json_small')).toEqual(existing)
    for (const runtimeKey of ['global.default', 'canonical_agent.chat', 'youtube.analysis']) {
      const resolved = await resolver.resolve({ tenantId: 'tenant-a', runtimeKey })
      expect(resolved.capability).toMatchObject({ provider: 'tokenplan', nativeModel: 'deepseek-v4.1-flash-1214' })
      expect(resolved.profile.profile_key).toBe(runtimeKey === 'youtube.analysis' ? 'youtube.analysis' : 'default.fast_chat')
    }
    for (const runtimeKey of ['mail.compose', 'mail.composer']) {
      const resolved = await resolver.resolve({ tenantId: 'tenant-a', runtimeKey })
      expect(resolved.profile).toMatchObject({ provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash-1214' })
    }
  })
})

describe('chat profile of a workspace from before it existed', () => {
  it('starts with the chat model and thinking that workspace already has', async () => {
    const existing = { ...scopedProfile('tenant-a', 'saved-chat', 'default.fast_chat'), provider: 'qwen', model: 'qwen3.8-max',
      protocol: 'openai_chat_completions', thinking_enabled: true, thinking_config: { thinking_budget: 4096 } }
    const service = new RuntimeProfileService(inMemoryProfileDatabase([existing], []) as never)
    await service.ensureTenantDefaults('tenant-a')
    expect(await service.getProfileByKey('tenant-a', 'chat_preset.auto')).toMatchObject({
      provider: 'qwen', model: 'qwen3.8-max', thinking_enabled: true, thinking_config: { thinking_budget: 4096 } })
  })
})

describe('"Fast" preset seeding', () => {
  const off = { thinking_enabled: false, reasoning_enabled: false, reasoning_effort: null, thinking_config: {} }
  const own = { ...scopedProfile('tenant-a', 'saved-chat', 'default.fast_chat'), provider: 'qwen', model: 'qwen3.8-max',
    protocol: 'openai_chat_completions', thinking_enabled: true, thinking_config: { thinking_budget: 4096 } }

  it('gives a new workspace its chat model without thinking', async () => {
    const service = new RuntimeProfileService(inMemoryProfileDatabase([], []) as never)
    await service.ensureTenantDefaults('tenant-a')
    expect(await service.getProfileByKey('tenant-a', 'chat_preset.fast')).toMatchObject({
      provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash-1214', ...off })
    expect(await service.getProfileByKey('tenant-a', 'chat_preset.deep')).toBeNull()
  })

  it('copies the chat model a workspace already has, without its thinking', async () => {
    const service = new RuntimeProfileService(inMemoryProfileDatabase([own], []) as never)
    await service.ensureTenantDefaults('tenant-a')
    expect(await service.getProfileByKey('tenant-a', 'chat_preset.fast')).toMatchObject({
      provider: 'qwen', model: 'qwen3.8-max', ...off })
  })

  it('never touches an existing row', async () => {
    const saved = { ...scopedProfile('tenant-a', 'saved-fast', 'chat_preset.fast'), provider: 'qwen', model: 'qwen3.8-flash',
      protocol: 'openai_chat_completions', thinking_enabled: true }
    const service = new RuntimeProfileService(inMemoryProfileDatabase([own, saved], []) as never)
    await service.ensureTenantDefaults('tenant-a')
    expect(await service.getProfileByKey('tenant-a', 'chat_preset.fast')).toEqual(saved)
  })
})

describe('System C default seeding', () => {
  it('seeds and binds the measured 1214 medium JSON profile without changing an existing B profile', async () => {
    const existing = { ...scopedProfile('tenant-a', 'saved-b', 'lagebild.hint_judgment'),
      reasoning_enabled: true, thinking_enabled: true, reasoning_effort: 'high' }
    const db = inMemoryProfileDatabase([existing],
      [{ ...bindingInput('lagebild.hint_judgment', existing.id), id: 'judgment', tenant_id: 'tenant-a' }])
    const service = new RuntimeProfileService(db as never)
    await service.ensureTenantDefaults('tenant-a')
    const profile = await service.getProfileByKey('tenant-a', 'today.system_c')
    expect(profile).toMatchObject({ provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash-1214',
      reasoning_effort: 'medium', thinking_enabled: true, response_format: { type: 'json_object' } })
    expect(await db.selectFrom('ai_runtime_profile_binding').where('runtime_key', '=', 'today.system_c').execute())
      .toEqual([expect.objectContaining({ tenant_id: 'tenant-a', profile_id: profile!.id, is_active: true })])
    expect(await service.getProfileByKey('tenant-a', 'lagebild.hint_judgment')).toEqual(existing)
  })
})

describe('optional normalizer producer OFF and seeded defaults', () => {
  const runtimeKey = 'canonical_agent.tool_intent_normalizer' as const
  it('starts a new workspace with judgments, and leaves them off once somebody removes the binding', async () => {
    const db = inMemoryProfileDatabase([], [])
    const service = new RuntimeProfileService(db as never)
    const resolver = new RuntimeProfileResolver(db as never)
    await service.ensureTenantDefaults('tenant-a')
    const judgment = await resolver.resolveOptional({ tenantId: 'tenant-a', runtimeKey: 'lagebild.hint_judgment' })
    expect(await resolver.resolveOptional({ tenantId: 'tenant-a', runtimeKey })).toMatchObject({
      source: 'runtime_profile_binding', capability: { protocol: 'typesafe_systemone' },
      // The same model as the other judgments of a new workspace, not a second one.
      profile: { provider: judgment.profile!.provider, model: judgment.profile!.model, profile_key: runtimeKey } })
    const bindings = await db.selectFrom('ai_runtime_profile_binding').where('runtime_key', '=', runtimeKey).execute()
    expect(bindings).toHaveLength(1)
    Object.assign(bindings[0]!, { runtime_key: 'removed' })
    await service.ensureTenantDefaults('tenant-a')
    expect(await resolver.resolveOptional({ tenantId: 'tenant-a', runtimeKey })).toMatchObject({ profile: null, source: 'no_binding' })
  })
  it('never binds judgments in a workspace that already exists', async () => {
    const legacy = scopedProfile('tenant-a', 'standard', 'default.fast_chat')
    // Even a single switched-off assignment says that this workspace is not new.
    const db = inMemoryProfileDatabase([legacy], [
      { ...bindingInput('chat.title', legacy.id), id: 'old', tenant_id: 'tenant-a', is_active: false }])
    await new RuntimeProfileService(db as never).ensureTenantDefaults('tenant-a')
    expect(await db.selectFrom('ai_runtime_profile_binding').where('runtime_key', '=', runtimeKey).execute()).toEqual([])
  })
  it('honors scoped ON before inactive global OFF, without changing an existing selected profile', async () => {
    const legacy = scopedProfile('tenant-a', 'selected-profile', runtimeKey)
    const db = inMemoryProfileDatabase([legacy], [
      { ...bindingInput(runtimeKey, legacy.id), id: 'global-off', tenant_id: 'tenant-a', is_active: false },
      { ...bindingInput(runtimeKey, legacy.id), id: 'user-on', tenant_id: 'tenant-a', scope_type: 'user', scope_id: 'auth-a' },
    ])
    const resolver = new RuntimeProfileResolver(db as never)
    expect(await resolver.resolveOptional({ tenantId: 'tenant-a', userId: 'auth-a', runtimeKey })).toMatchObject({ profile: { id: legacy.id, model: 'deepseek-v4-flash' } })
    expect(await resolver.resolveOptional({ tenantId: 'tenant-a', userId: 'other-auth', runtimeKey })).toMatchObject({ profile: null, source: 'runtime_profile_binding', binding_id: 'global-off' })
    const bindings = await db.selectFrom('ai_runtime_profile_binding').where('runtime_key', '=', runtimeKey).execute()
    expect(bindings).toHaveLength(2)
  })
  it('skips inactive scoped bindings and selects the next eligible active binding', async () => {
    const profile = scopedProfile('tenant-a', 'selected-profile', runtimeKey)
    const db = inMemoryProfileDatabase([profile], [
      { ...bindingInput(runtimeKey, profile.id), id: 'user-off', tenant_id: 'tenant-a', scope_type: 'user', scope_id: 'auth-a', is_active: false },
      { ...bindingInput(runtimeKey, profile.id), id: 'global-on', tenant_id: 'tenant-a' },
    ])
    expect(await new RuntimeProfileResolver(db as never).resolveOptional({ tenantId: 'tenant-a', userId: 'auth-a', runtimeKey })).toMatchObject({ profile: { id: profile.id }, binding_id: 'global-on' })
  })
  it('reports the matched disabled profile truthfully without emergency fallback', async () => {
    const profile = { ...scopedProfile('tenant-a', 'disabled-profile', runtimeKey), is_enabled: false }
    const db = inMemoryProfileDatabase([profile], [{ ...bindingInput(runtimeKey, profile.id), id: 'disabled-profile-binding', tenant_id: 'tenant-a' }])
    expect(await new RuntimeProfileResolver(db as never).resolveOptional({ tenantId: 'tenant-a', runtimeKey })).toMatchObject({ profile: null, source: 'runtime_profile_binding', binding_id: 'disabled-profile-binding' })
  })
  it('preserves omitted binding PATCH values and limits native bindings to the classifier purpose', () => {
    expect(bindingPatchSchema.parse({ is_active: false })).toEqual({ is_active: false })
    expect(bindingPatchSchema.parse({ priority: 7 })).toEqual({ priority: 7 })
    expect(bindingPatchSchema.parse({})).toEqual({})
    expect(() => assertNativeIntentProfileBinding('lagebild.hint_judgment', {provider:'typesafe',protocol:'typesafe_systemone'})).not.toThrow()
    expect(() => assertNativeIntentProfileBinding(runtimeKey, { provider: 'typesafe', protocol: 'typesafe_systemone' })).not.toThrow()
    for (const key of ['canonical_agent.chat', 'prepared.embedding.query']) expect(() => assertNativeIntentProfileBinding(key, { provider: 'typesafe', protocol: 'typesafe_systemone' })).toThrow()
  })
  it('validates native classifier profiles without advertising prose controls', () => {
    const service = new RuntimeProfileService(inMemoryProfileDatabase([], []) as never)
    const native = { ...profileInput('jev-latest'), provider: 'typesafe', protocol: 'typesafe_systemone', tool_mode: 'none' as const, max_tokens: null, temperature: null }
    expect(service.normalizeProfile(native as never)).toMatchObject({ provider: 'typesafe', model: 'jev-latest', protocol: 'typesafe_systemone' })
    expect(() => service.enrichProfile({ ...native, tool_mode: 'auto' } as never)).toThrow()
  })
  it('answers an unbound key with the workspace default without borrowing optional OFF', async () => {
    const db = inMemoryProfileDatabase([], [])
    const result = await new RuntimeProfileResolver(db as never).resolve({ tenantId: 'tenant-a', runtimeKey: 'unbound.test-runtime' })
    expect(result).toMatchObject({ source: 'workspace_default', profile: { profile_key: 'default.fast_chat', provider: 'tokenplan' } })
  })
})


describe('context budget API projection', () => {
  it('exposes configured and effective input thresholds without saving profile defaults', () => {
    const service = new RuntimeProfileService({} as never)
    const profile = { ...profileInput(), id: 'test', tenant_id: 'tenant',
      created_at: new Date(), updated_at: new Date() } as RuntimeProfile
    const before = JSON.stringify(profile)
    const view = service.enrichProfile(profile)
    expect(view.context_budget_resolution).toMatchObject({
      default_compression_trigger_ratio: 0.8, compression_trigger_ratio: 0.8,
      compression_trigger_tokens: 800_000, effective_prompt_trigger_tokens: 800_000,
      output_reserve_tokens: 4096,
    })
    const configured = service.enrichProfile({ ...profile,
      runtime_flags: { context_budget: { compression_trigger_tokens: 42_000 } } })
    expect(configured.context_budget_resolution.effective_prompt_trigger_tokens).toBe(42_000)
    expect(JSON.stringify(profile)).toBe(before)
  })
})

describe('workspace Jev outage flag persistence',()=>{
 it.each([
  {profile_key:'unrelated-profile',runtime_flags:{jev_outage:{fallback_model:null}}},
  {profile_key:'canonical_agent.tool_intent_normalizer',runtime_flags:{jev_outage:{fallback_model:'unknown-model'}}},
  {profile_key:'canonical_agent.tool_intent_normalizer',runtime_flags:{jev_outage:{fallback_model:null,drop_skipped:true}}},
 ])('refuses an ineffective or unsupported policy before writing a profile (%j)',async patch=>{
  const db=inMemoryProfileDatabase([],[])
  await expect(new RuntimeProfileService(db as never).createProfile('tenant-a',{...profileInput(),...patch}))
   .rejects.toMatchObject({result:{errors:expect.arrayContaining([expect.objectContaining({code:'JEV_OUTAGE_SETTING_INVALID',field:'runtime_flags.jev_outage'})])}})
 })
})

describe('seeding: which work gets a model of its own', () => {
  const FOLLOWERS = ['today.system_c', 'lagebild.hint_semantics', 'youtube.analysis',
    'canonical_agent.relationship_research', 'prepared_metadata.agentic_enrichment', 'knowledge.generation',
    'semantic_memory.wiki_projection', 'email_triage.step_b', 'uconnector.setup_assistant', 'document.page_read']
  const bound = async (db: ReturnType<typeof inMemoryProfileDatabase>) =>
    (await db.selectFrom('ai_runtime_profile_binding').execute()).map((row: any) => row.runtime_key)

  it.each([['foss', true], ['hosted', false]] as const)('uses the untouched Today schedule in %s and respects edits', async (mode, enabled) => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', mode)
    try {
      const db = inMemoryProfileDatabase([], [])
      const service = new RuntimeProfileService(db as never)
      const resolver = new RuntimeProfileResolver(db as never)
      const resolved = await resolver.resolve({ tenantId: 'tenant-a', runtimeKey: 'today.system_c', sourceType: 'background' })
      expect(resolved).toMatchObject({ source: 'workspace_default', profile: { runtime_flags: { schedule: { enabled } } } })
      const original = scopedProfile('tenant-a', 'id', 'today.system_c')
      original.runtime_flags = { schedule: { enabled: false, min_interval_minutes: 10 } }
      expect(service.normalizeProfile(original).runtime_flags.schedule).toEqual({ enabled, min_interval_minutes: 10 })
      expect(service.normalizeProfile({ ...original, updated_at: new Date('2026-01-02') }).runtime_flags.schedule)
        .toEqual({ enabled: false, min_interval_minutes: 10 })
    } finally { vi.unstubAllEnvs() }
  })

  it('lets a new workspace set one default model, and every text job runs on it', async () => {
    const db = inMemoryProfileDatabase([], [])
    const service = new RuntimeProfileService(db as never)
    const resolver = new RuntimeProfileResolver(db as never)
    await service.ensureTenantDefaults('tenant-a')
    await service.ensureTenantDefaults('tenant-a') // An unbound profile stays unbound.
    expect((await bound(db)).filter((key: string) => FOLLOWERS.includes(key))).toEqual([])

    const standard = await service.getProfileByKey('tenant-a', 'default.fast_chat')
    await service.updateProfile('tenant-a', standard!.id, { provider: 'deepseek', model: 'deepseek-v4-flash',
      protocol: 'deepseek_chat_completions' })
    for (const runtimeKey of FOLLOWERS) {
      const own = await service.getProfileByKey('tenant-a', runtimeKey)
      const resolved = await resolver.resolve({ tenantId: 'tenant-a', runtimeKey })
      expect(resolved, runtimeKey).toMatchObject({ source: 'workspace_default', profile_id: own!.id,
        capability: { provider: 'deepseek' }, profile: { model: 'deepseek-v4-flash', profile_key: runtimeKey,
          response_format: own!.response_format, runtime_flags: own!.runtime_flags, max_tokens: own!.max_tokens,
          thinking_enabled: runtimeKey === 'today.system_c' } })
      expect(resolved.binding_id).toBeUndefined()
    }
  })

  it('completes a creation that stopped between its profiles and its assignments', async () => {
    const db = inMemoryProfileDatabase([], [])
    const service = new RuntimeProfileService(db as never)
    const insertInto = db.insertInto.bind(db)
    const stop = vi.spyOn(db, 'insertInto').mockImplementation(((table: string) => {
      if (table === 'ai_runtime_profile_binding') throw new Error('stopped')
      return insertInto(table)
    }) as never)
    await expect(service.ensureTenantDefaults('tenant-a')).rejects.toThrow('stopped')
    stop.mockRestore()
    expect(await bound(db)).toEqual([])
    expect(await db.selectFrom('ai_runtime_profile').execute()).not.toHaveLength(0)

    await service.ensureTenantDefaults('tenant-a')
    const healed = (await bound(db)).sort()
    const complete = inMemoryProfileDatabase([], [])
    await new RuntimeProfileService(complete as never).ensureTenantDefaults('tenant-a')
    expect(healed).toEqual((await bound(complete)).sort())
    expect(healed).toContain('canonical_agent.tool_intent_normalizer')
  })

  it('keeps reading images on the model of today in a workspace that already exists', async () => {
    const db = inMemoryProfileDatabase([scopedProfile('tenant-a', 'standard', 'default.fast_chat')],
      [{ ...bindingInput('global.default', 'standard'), id: 'standard-binding', tenant_id: 'tenant-a' }])
    const service = new RuntimeProfileService(db as never)
    await service.ensureTenantDefaults('tenant-a')
    await service.ensureTenantDefaults('tenant-a')
    expect((await bound(db)).filter((key: string) => key === 'document.page_read')).toHaveLength(1)
    expect(await new RuntimeProfileResolver(db as never).resolve({ tenantId: 'tenant-a', runtimeKey: 'document.page_read' }))
      .toMatchObject({ source: 'runtime_profile_binding',
        profile: { provider: 'qwen', model: 'qwen3.8-flash', thinking_enabled: false, max_tokens: null } })
  })

  it('does not touch a choice somebody already made for images', async () => {
    const own = { ...scopedProfile('tenant-a', 'own', 'document.page_read'), provider: 'qwen', model: 'qwen3.8-max',
      protocol: 'openai_chat_completions' }
    const db = inMemoryProfileDatabase([own], [{ id: 'b', tenant_id: 'tenant-a', runtime_key: 'document.page_read',
      scope_type: 'global', scope_id: null, profile_id: 'own', priority: 100, condition: {}, is_active: true,
      created_at: own.created_at, updated_at: own.updated_at }])
    await new RuntimeProfileService(db as never).ensureTenantDefaults('tenant-a')
    expect(await db.selectFrom('ai_runtime_profile_binding').where('runtime_key', '=', 'document.page_read').execute())
      .toEqual([expect.objectContaining({ id: 'b', profile_id: 'own' })])
  })
})

describe('a new workspace can do every piece of work', () => {
  it('finds a model for each catalog workload, of the kind that work needs', async () => {
    // A new workload lands here when it resolves nothing in a fresh workspace: add its row to
    // DEFAULT_GLOBAL_BINDINGS, or let it follow the default model.
    const db = inMemoryProfileDatabase([], [])
    await new RuntimeProfileService(db as never).ensureTenantDefaults('tenant-a')
    const resolver = new RuntimeProfileResolver(db as never, { initializeDefaults: false })
    const missing: string[] = []
    for (const { key, runtime_key: runtimeKey } of Object.values(AI_WORKLOAD_CATALOG)) {
      const input = { tenantId: 'tenant-a', userId: 'user', runtimeKey } as never
      const native = NATIVE_JUDGMENT_RUNTIME_KEYS.includes(runtimeKey)
      const resolved = await (native ? resolver.resolveOptional(input)
        : runtimeKey.startsWith('prepared.embedding.') ? resolver.resolveEmbedding(input) : resolver.resolve(input))
        .catch(() => null)
      if (!resolved?.profile || (resolved.profile.protocol === 'typesafe_systemone') !== native) missing.push(key)
    }
    expect(missing).toEqual([])
  })

  it('lists every native judgment as one', () => {
    // evaluateNativeIntent accepts these workloads; each needs a Jev binding, not a text model.
    const gateway = readFileSync(join(__dirname, '../gateway/AIModelGateway.ts'), 'utf8')
    const accepted = /async evaluateNativeIntent\(input: TypeSafeJudgmentInput & \{ workload\?: ([^;]+);/.exec(gateway)![1]!
    for (const key of accepted.matchAll(/'([^']+)'/g))
      expect(NATIVE_JUDGMENT_RUNTIME_KEYS).toContain(AI_WORKLOAD_CATALOG[key[1] as keyof typeof AI_WORKLOAD_CATALOG].runtime_key)
  })
})
