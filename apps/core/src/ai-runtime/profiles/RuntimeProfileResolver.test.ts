import { Kysely, PostgresDialect } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { ModelRuntimeCache, modelRuntimeCache } from '../ModelRuntimeCache'
import {
  RUNTIME_BINDING_PRIORITY_DIRECTION,
  RuntimeProfileResolver,
  bindingMatchesScope,
  compareRuntimeBindingsWithinScope,
} from './RuntimeProfileResolver'
import { RuntimeProfileService } from './RuntimeProfileService'
import type { RuntimeProfile, RuntimeProfileBinding, RuntimeProfileResolveInput } from './types'

function binding(
  overrides: Partial<RuntimeProfileBinding> & Pick<RuntimeProfileBinding, 'scope_type' | 'scope_id'>
): RuntimeProfileBinding {
  return {
    id: overrides.id ?? 'binding-a',
    tenant_id: overrides.tenant_id ?? 'tenant-a',
    runtime_key: overrides.runtime_key ?? 'knowledge.generation',
    scope_type: overrides.scope_type,
    scope_id: overrides.scope_id,
    profile_id: overrides.profile_id ?? 'profile-a',
    priority: overrides.priority ?? 100,
    condition: overrides.condition ?? {},
    is_active: overrides.is_active ?? true,
    created_at: overrides.created_at ?? new Date('2026-07-17T00:00:00.000Z'),
    updated_at: overrides.updated_at ?? new Date('2026-07-17T00:00:00.000Z'),
  }
}

function input(overrides: Partial<RuntimeProfileResolveInput>): RuntimeProfileResolveInput {
  return {
    tenantId: 'tenant-a',
    runtimeKey: 'knowledge.generation',
    ...overrides,
  }
}

describe('RuntimeProfileResolver binding semantics', () => {
  it('matches recipe and source inputs against the stored scope id', () => {
    const recipe = binding({ scope_type: 'recipe', scope_id: 'recipe-a' })
    const source = binding({ scope_type: 'source', scope_id: 'calendar_event' })

    expect(bindingMatchesScope(recipe, input({ recipeKey: 'recipe-a' })).matched).toBe(true)
    expect(bindingMatchesScope(recipe, input({ recipeKey: 'recipe-b' })).matched).toBe(false)
    expect(bindingMatchesScope(source, input({ sourceType: 'calendar_event' })).matched).toBe(true)
    expect(bindingMatchesScope(source, input({ sourceType: 'email_message' })).matched).toBe(false)
  })

  it('allows a null recipe/source scope id only as a condition-scoped wildcard', () => {
    expect(
      bindingMatchesScope(
        binding({ scope_type: 'recipe', scope_id: null }),
        input({ recipeKey: 'recipe-a' })
      ).matched
    ).toBe(true)
    expect(
      bindingMatchesScope(
        binding({ scope_type: 'source', scope_id: null }),
        input({ sourceType: 'calendar_event' })
      ).matched
    ).toBe(true)
  })

  it('defines lower numbers as higher priority with deterministic tie-breaks', () => {
    const later = binding({
      id: 'binding-b',
      scope_type: 'global',
      scope_id: null,
      priority: 20,
      created_at: new Date('2026-07-17T00:00:01.000Z'),
    })
    const lowerNumber = binding({
      id: 'binding-c',
      scope_type: 'global',
      scope_id: null,
      priority: 10,
    })
    const earlier = binding({
      id: 'binding-a',
      scope_type: 'global',
      scope_id: null,
      priority: 20,
    })

    expect(RUNTIME_BINDING_PRIORITY_DIRECTION).toBe('lower_numeric_value_wins')
    expect([later, lowerNumber, earlier].sort(compareRuntimeBindingsWithinScope)).toEqual([
      lowerNumber,
      earlier,
      later,
    ])
  })
})


describe('RuntimeProfileResolver default initialization', () => {
  it.each([
    { label: 'read-only observation', options: { initializeDefaults: false }, seedCalls: 0 },
    { label: 'default resolution', options: undefined, seedCalls: 3 },
  ])('$label preserves fallback outcomes with $seedCalls default seed calls', async ({ options, seedCalls }) => {
    const query = {
      selectAll: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      execute: vi.fn().mockResolvedValue([]),
    }
    const db = { selectFrom: vi.fn().mockReturnValue(query) }
    const seed = vi.spyOn(RuntimeProfileService.prototype, 'ensureTenantDefaults')
      .mockResolvedValue(undefined)
    try {
      const resolver = new RuntimeProfileResolver(db as never, options)
      await expect(resolver.resolve(input({}))).rejects.toMatchObject({ code: 'AI_RUNTIME_MODEL_NOT_CONFIGURED' })

      const optional = await resolver.resolveOptional({
        ...input({}), runtimeKey: 'canonical_agent.tool_intent_normalizer',
      })
      expect(optional).toMatchObject({ profile: null, source: 'no_binding', binding_id: null })

      await expect(resolver.resolveEmbedding({
        ...input({}), runtimeKey: 'prepared.embedding.chunk',
      })).rejects.toThrow('No valid embedding runtime binding for prepared.embedding.chunk.')

      expect(seed).toHaveBeenCalledTimes(seedCalls)
      for (const call of seed.mock.calls) expect(call).toEqual(['tenant-a'])
      expect(db.selectFrom.mock.calls).toEqual([
        ['ai_runtime_profile_binding'],
        ['ai_runtime_profile_binding'], // the workspace default, before giving up
        ['ai_runtime_profile_binding'],
        ['ai_runtime_profile_binding'],
      ])
    } finally {
      seed.mockRestore()
    }
  })
})


/** Actual resolver SQL and cache, backed by fixture rows rather than a database connection. */
function cachedResolver(bindings: RuntimeProfileBinding[], profileOverrides: Partial<RuntimeProfile> = {}) {
  const profile = (id: string): RuntimeProfile => ({
    id, tenant_id: 'tenant-a', profile_key: `test.${id}`, label: id, description: null,
    provider: 'qwen', model: 'qwen3.8-flash', protocol: 'openai_chat_completions',
    is_enabled: true, is_system: false, max_tokens: 1000, temperature: null,
    top_p: null, presence_penalty: null, frequency_penalty: null, response_format: {},
    reasoning_enabled: false, reasoning_effort: null, thinking_enabled: false,
    thinking_config: {}, tool_mode: 'auto', runtime_flags: {},
    created_at: new Date('2026-07-17T00:00:00Z'), updated_at: new Date('2026-07-17T00:00:00Z'),
    ...profileOverrides,
  })
  const state = { bindings, revision: 'one', queries: [] as string[] }
  const client = {
    release: vi.fn(),
    query: vi.fn(async (text: string, values: unknown[] = []) => {
      state.queries.push(text)
      if (text.includes('from "ai_runtime_profile_binding"')) return { rows: state.bindings.filter(row =>
        row.tenant_id === values[0] && row.runtime_key === values[1] &&
        (!text.includes('"is_active" =') || row.is_active)) }
      if (text.includes('from "ai_runtime_profile"')) {
        const id = values[1]
        return { rows: typeof id === 'string' ? [profile(id)] : [] }
      }
      throw new Error(`Unexpected fixture query: ${text}`)
    }),
  }
  const db = new Kysely<any>({ dialect: new PostgresDialect({
    pool: { connect: async () => client, end: async () => {} } as never,
  }) })
  const cache = new ModelRuntimeCache(async () => state.revision)
  const read = vi.spyOn(modelRuntimeCache, 'read').mockImplementation(cache.read.bind(cache))
  return { state, resolver: new RuntimeProfileResolver(db, { initializeDefaults: false }),
    close: async () => { read.mockRestore(); await db.destroy() } }
}

describe('a workload without a setting of its own', () => {
  const standard = binding({ id: 'standard', runtime_key: 'global.default', scope_type: 'global', scope_id: null,
    profile_id: 'standard-profile' })
  const thinking = { thinking_enabled: true, reasoning_enabled: true, provider: 'tokenplan',
    model: 'tokenplan/deepseek-v4.1-flash-1214', max_tokens: null }

  it('follows the workspace default from the database, thinking included', async () => {
    const f = cachedResolver([standard], thinking)
    try {
      expect(await f.resolver.resolve({ tenantId: 'tenant-a', runtimeKey: 'notes.ai_action' })).toMatchObject({
        source: 'workspace_default', binding_id: 'standard', profile_id: 'standard-profile',
        profile: { model: 'tokenplan/deepseek-v4.1-flash-1214', thinking_enabled: true },
      })
    } finally { await f.close() }
  })

  it('keeps short labelling work without thinking until its own setting switches it on', async () => {
    const f = cachedResolver([standard], thinking)
    try {
      for (const runtimeKey of ['chat.title', 'evidence_research', 'work.capture_triage',
        'toolbroker.opportunity_query_planning', 'toolbroker.opportunity_semantic_review'])
        expect((await f.resolver.resolve({ tenantId: 'tenant-a', runtimeKey })).profile).toMatchObject({
          model: 'tokenplan/deepseek-v4.1-flash-1214', thinking_enabled: false, reasoning_enabled: false })
      f.state.bindings = [standard, binding({ id: 'own', runtime_key: 'chat.title', scope_type: 'global', scope_id: null })]
      f.state.revision = 'two'
      expect(await f.resolver.resolve({ tenantId: 'tenant-a', runtimeKey: 'chat.title' })).toMatchObject({
        source: 'runtime_profile_binding', binding_id: 'own', profile: { thinking_enabled: true } })
    } finally { await f.close() }
  })

  it('says what is missing and where to set it, instead of answering with a model from code', async () => {
    const f = cachedResolver([])
    try {
      for (const runtimeKey of ['global.default', 'chat.title', 'mail.composer', 'chat.companion'])
        await expect(f.resolver.resolve({ tenantId: 'tenant-a', runtimeKey })).rejects.toMatchObject({
          code: 'AI_RUNTIME_MODEL_NOT_CONFIGURED', message: expect.stringContaining('/automations?process=model.default') })
    } finally { await f.close() }
  })

  it('still sees a condition on the workload key after falling through to the default', async () => {
    const f = cachedResolver([standard, binding({ id: 'conditional', runtime_key: 'chat.title', scope_type: 'global',
      scope_id: null, condition: { chat_source_message_id: 'message-b' } })])
    const at = (id: string) => f.resolver.resolve({ tenantId: 'tenant-a', runtimeKey: 'chat.title',
      state: { chat_source_message_id: id } })
    try {
      expect((await at('message-a')).binding_id).toBe('standard')
      expect((await at('message-b')).binding_id).toBe('conditional')
    } finally { await f.close() }
  })
})

describe('RuntimeProfileResolver state-aware cache reuse', () => {
  it('caches missing embedding configuration but still rejects every caller; a new revision repairs it',async()=>{
    const f=cachedResolver([],{provider:'openai',model:'text-embedding-3-small',protocol:'openai_embeddings',tool_mode:'none',max_tokens:null})
    const request={tenantId:'tenant-a',userId:'owner',runtimeKey:'prepared.embedding.chunk' as const,sourceType:'prepared-retrieval'}
    try{
      for(let i=0;i<10;i++){
        await expect(f.resolver.resolveEmbedding(request)).rejects.toThrow('No valid embedding runtime binding')
        await expect(f.resolver.resolveEmbedding({...request,runtimeKey:'prepared.embedding.query'})).rejects.toThrow('No valid embedding runtime binding')
      }
      expect(f.state.queries).toHaveLength(2) // One bindings read per known missing config, not twenty.
      f.state.bindings=[binding({runtime_key:'prepared.embedding.chunk',scope_type:'global',scope_id:null,profile_id:'embedding'})]
      f.state.revision='two'
      expect((await f.resolver.resolveEmbedding(request)).profile.model).toBe('text-embedding-3-small')
      expect(f.state.queries).toHaveLength(4)
    }finally{await f.close()}
  })

  it('rechecks a cached missing embedding when conditional state changes, without a revision change',async()=>{
    const f=cachedResolver([binding({runtime_key:'prepared.embedding.chunk',scope_type:'global',scope_id:null,
      condition:{source_entity_id:'allowed'},profile_id:'embedding'})],{provider:'openai',model:'text-embedding-3-small',protocol:'openai_embeddings',tool_mode:'none',max_tokens:null})
    const request={tenantId:'tenant-a',runtimeKey:'prepared.embedding.chunk' as const,sourceType:'prepared-retrieval'}
    try{
      await expect(f.resolver.resolveEmbedding({...request,state:{source_entity_id:'other'}})).rejects.toThrow('No valid embedding runtime binding')
      expect((await f.resolver.resolveEmbedding({...request,state:{source_entity_id:'allowed'}})).profile.model).toBe('text-embedding-3-small')
      expect(f.state.queries).toHaveLength(3)
    }finally{await f.close()}
  })

  it('never converts SQL or authorization exceptions into cached missing configuration',async()=>{
    const f=cachedResolver([])
    const failure=vi.spyOn(f.resolver as any,'resolveFromBindings').mockRejectedValue(new Error('RLS_DENIED'))
    try{
      for(let i=0;i<2;i++)await expect(f.resolver.resolveEmbedding({tenantId:'tenant-a',runtimeKey:'prepared.embedding.chunk'})).rejects.toThrow('RLS_DENIED')
      expect(failure).toHaveBeenCalledTimes(2)
    }finally{failure.mockRestore();await f.close()}
  })

  it('reuses an unconditional binding across new messages and unused session/hat/recipe inputs', async () => {
    const fixture = cachedResolver([binding({ scope_type: 'global', scope_id: null })])
    try {
      const first = await fixture.resolver.resolve(input({ sessionId: 'thread-a',
        state: { chat_source_message_id: 'message-a' } }))
      const warm = await fixture.resolver.resolve(input({ sessionId: 'thread-b', hatId: 'new-hat', recipeKey: 'new-recipe',
        state: { chat_source_message_id: 'message-b' } }))
      expect(warm).toEqual(first)
      expect(fixture.state.queries).toHaveLength(2) // One bindings query and one profile query, only on the cold read.
    } finally { await fixture.close() }
  })

  it('keeps complete request state when a binding condition depends on the source message', async () => {
    const fixture = cachedResolver([
      binding({ id: 'conditional', scope_type: 'global', scope_id: null, priority: 1,
        condition: { chat_source_message_id: 'message-a' } }),
      binding({ id: 'fallback', scope_type: 'global', scope_id: null, priority: 2, profile_id: 'profile-b' }),
    ])
    try {
      expect((await fixture.resolver.resolve(input({ state: { chat_source_message_id: 'message-a' } }))).binding_id).toBe('conditional')
      expect((await fixture.resolver.resolve(input({ state: { chat_source_message_id: 'message-b' } }))).binding_id).toBe('fallback')
      expect((await fixture.resolver.resolve(input({ state: { chat_source_message_id: 'message-b' } }))).binding_id).toBe('fallback')
      expect(fixture.state.queries).toHaveLength(4)
    } finally { await fixture.close() }
  })

  it.each([
    ['session', 'sessionId'], ['hat', 'hatId'], ['recipe', 'recipeKey'],
  ] as const)('retains the %s selector when a stored binding uses it', async (scope, selector) => {
    const fixture = cachedResolver([
      binding({ id: 'scoped', scope_type: scope, scope_id: 'selected', priority: 1 }),
      binding({ id: 'fallback', scope_type: 'global', scope_id: null, profile_id: 'profile-b' }),
    ])
    try {
      expect((await fixture.resolver.resolve(input({ [selector]: 'selected' }))).binding_id).toBe('scoped')
      expect((await fixture.resolver.resolve(input({ [selector]: 'other' }))).binding_id).toBe('fallback')
    } finally { await fixture.close() }
  })

  it('honors new conditional bindings after a configuration revision changes', async () => {
    const fixture = cachedResolver([binding({ scope_type: 'global', scope_id: null })])
    try {
      await fixture.resolver.resolve(input({ state: { chat_source_message_id: 'message-a' } }))
      fixture.state.bindings = [
        binding({ id: 'now-conditional', scope_type: 'global', scope_id: null,
          condition: { chat_source_message_id: 'message-b' } }),
        binding({ id: 'default', runtime_key: 'global.default', scope_type: 'global', scope_id: null }),
      ]
      fixture.state.revision = 'two'
      expect((await fixture.resolver.resolve(input({ state: { chat_source_message_id: 'message-b' } }))).binding_id).toBe('now-conditional')
      expect((await fixture.resolver.resolve(input({ state: { chat_source_message_id: 'message-c' } }))).source).toBe('workspace_default')
      expect(fixture.state.queries).toHaveLength(8) // One of them asks for the instructions this work keeps.
    } finally { await fixture.close() }
  })

  it('retains conditional disabled-binding identity in optional resolution', async () => {
    const runtimeKey = 'canonical_agent.tool_intent_normalizer' as const
    const fixture = cachedResolver([
      binding({ id: 'off-a', runtime_key: runtimeKey, scope_type: 'global', scope_id: null,
        is_active: false, condition: { chat_source_message_id: 'message-a' } }),
      binding({ id: 'off-b', runtime_key: runtimeKey, scope_type: 'global', scope_id: null,
        is_active: false, condition: { chat_source_message_id: 'message-b' } }),
    ])
    try {
      const resolve = (message: string) => fixture.resolver.resolveOptional({ ...input({ state: { chat_source_message_id: message } }), runtimeKey })
      expect((await resolve('message-a')).binding_id).toBe('off-a')
      expect((await resolve('message-b')).binding_id).toBe('off-b')
      expect((await resolve('message-b')).binding_id).toBe('off-b')
      expect(fixture.state.queries).toHaveLength(2)
    } finally { await fixture.close() }
  })
})

describe('RuntimeProfileResolver companion inheritance', () => {
  it('inherits the chat binding until chat.companion has its own, which then wins', async () => {
    const fixture = cachedResolver([
      binding({ id: 'chat', runtime_key: 'canonical_agent.chat', scope_type: 'global', scope_id: null, profile_id: 'profile-chat' }),
    ])
    try {
      const companion = { ...input({}), runtimeKey: 'chat.companion' as const }
      expect((await fixture.resolver.resolve(companion)).binding_id).toBe('chat')
      fixture.state.bindings = [
        ...fixture.state.bindings,
        binding({ id: 'own', runtime_key: 'chat.companion', scope_type: 'global', scope_id: null, profile_id: 'profile-own' }),
      ]
      fixture.state.revision = 'two'
      expect((await fixture.resolver.resolve(companion)).binding_id).toBe('own')
      expect((await fixture.resolver.resolve({ ...companion, runtimeKey: 'canonical_agent.chat' })).binding_id).toBe('chat')
    } finally { await fixture.close() }
  })
})

describe('runtime thinking profile resolution', () => {
  it('keeps the stored model binding and applies a run-only nearest effort with an API warning', async () => {
    const stored = { provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash',
      protocol: 'openai_chat_completions', thinking_enabled: true,
      reasoning_enabled: true, reasoning_effort: 'medium' }
    const snapshot = structuredClone(stored)
    const fixture = cachedResolver([binding({ scope_type: 'global', scope_id: null })], stored)
    try {
      const resolved = await fixture.resolver.resolve(input({}))
      expect(resolved.source).toBe('runtime_profile_binding')
      expect(resolved.profile).toMatchObject({ ...stored, reasoning_effort: 'low' })
      expect(resolved.warnings).toEqual([expect.objectContaining({ code: 'THINKING_LEVEL_ADJUSTED' })])
      expect(fixture.state.queries.every(query => query.startsWith('select '))).toBe(true)
      expect(stored).toEqual(snapshot)
      const api = new RuntimeProfileService({} as never).enrichProfile({ ...resolved.profile, ...stored } as RuntimeProfile)
      expect(api.reasoning_effort).toBe('medium')
      expect(api.warnings).toEqual([expect.objectContaining({ code: 'THINKING_LEVEL_ADJUSTED' })])
    } finally { await fixture.close() }
  })
})
