import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'

const ports = vi.hoisted(() => ({ fetch: vi.fn(), create: vi.fn(), list: vi.fn(), record: vi.fn() }))
// The fixture owns its audit tables and has no partition maintenance connection.
vi.mock('../jobs/logMaintenanceJob', () => ({ logMaintenanceJob: { ensureCurrentPartitions: vi.fn() } }))
// Register just the synthetic transport. Discovery still has to measure both capabilities.
vi.mock('../ai-runtime/capabilities/providerCapabilities', async original => {
  const registry = await original<typeof import('../ai-runtime/capabilities/providerCapabilities')>()
  return { ...registry, normalizeProviderKey: (name: string) =>
    name === 'fictional-provider' ? name : registry.normalizeProviderKey(name) }
})
vi.mock('../ai-runtime/capabilities/modelRegistry', async original => {
  const registry = await original<typeof import('../ai-runtime/capabilities/modelRegistry')>()
  return { ...registry, getProviderModelCapability: (key: { provider: string; model: string }) =>
    key.provider === 'fictional-provider' && key.model === MODEL
      ? { protocol: 'openai_chat_completions' } : registry.getProviderModelCapability(key) }
})
vi.mock('../config/env', () => ({ env: {} }))
vi.mock('./TenantProviderTransport', () => ({ createProtectedProviderFetch: (options: unknown) => { ports.create(options); return ports.fetch } }))
vi.mock('./ModelCapabilityService', () => ({
  listModelCapabilities: ports.list,
  getModelCatalogSnapshots: async () => new Map(),
  listProviderCapabilities: async (tenantId: string, names: string[]) =>
    new Map(await Promise.all(names.map(async provider => [provider, await ports.list({ tenantId, provider })] as const))),
  recordModelCapabilityObservations: ports.record,
  getModelCatalogSnapshot: async () => null,
  recordModelCatalogSnapshot: async () => undefined,
}))
vi.mock('../lib/encryption', () => ({ decryptApiKey: () => 'synthetic-secret-not-public', encryptApiKey: vi.fn(), getKeyLastFour: vi.fn(), maskApiKey: vi.fn() }))
import { discoverTenantKeyModels, fetchProviderModels, modelDiscoveryFailure, listTenantCatalogModels, modelCapabilityProviderForKey,
  resolveDiscoveredChatBinding } from './ApiKeyService'
import { buildChatModelSelection } from '../ai-runtime/capabilities/modelRegistry'
import { providerEgressPolicyService } from './ProviderEgressPolicyService'
import { auditLogService } from './logging/AuditLogService'

const TENANT = '00000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '00000000-0000-4000-8000-000000000002'
const CREDENTIAL = '00000000-0000-4000-8000-000000000003'
const ACTOR = '00000000-0000-4000-8000-000000000004'
const MODEL = 'fictional-model-v1'
const context = { tenantId: TENANT, actorUserId: ACTOR, credentialId: CREDENTIAL }
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
const imageRead = () => response({ model: MODEL, choices: [{ finish_reason: 'stop', message: { content: '7' } }], usage: { prompt_tokens: 12, completion_tokens: 1 } })
const toolRead = () => response({ model: MODEL, choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ type: 'function', function: { name: 'report_digit', arguments: '{"digit":7}' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 8 } })

function credentialDb(providerName = 'owner-label', baseUrl = 'https://fictional-provider.example/v1', providerType = 'openai', auth_mode?: 'none') {
  const state = { active: true, encrypted: 'ciphertext', prices: [] as Record<string, unknown>[] }
  const observations: Record<string, unknown>[] = []
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('insert into "audit_activity"')) return { rows: [{ id: ACTOR, created_at: new Date() }] }
    if (query.sql.includes('insert into "audit_revisions"')) return { rows: [] }
    if (query.sql.includes('"ai_pricing_version"')) return { rows: state.prices }
    if (query.sql.includes('"model_capability_observation"')) return { rows: observations }
    const p = query.parameters
    const visible = state.active && p.includes(TENANT) &&
      (!query.sql.includes('"id" =') || p.includes(CREDENTIAL)) &&
      (!query.sql.includes('"key_encrypted" =') || p.includes(state.encrypted))
    return { rows: visible ? [{ id: CREDENTIAL, tenant_id: TENANT, provider_type: providerType, provider_name: providerName, auth_mode,
      base_url: baseUrl, key_encrypted: state.encrypted, key_iv: 'iv', key_salt: 'salt', key_tag: 'tag', key_version: null, is_active: true }] : [] }
  }, streamQuery: async function* () { throw Error('No streaming in model discovery') } }) as never
  const db = new Kysely<Database>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { db, state, queries, observations }
}
const recorded = () => ports.record.mock.calls.flatMap(call => call[0])
const priorFacts = () => ({ model: MODEL, capabilities: {
  sees_images: { value: true, source: 'probe', observedAt: '2026-10-19T08:00:00.000Z' },
  tools: { value: true, source: 'probe', observedAt: '2026-10-19T08:00:00.000Z' },
  context_window: { value: 'unknown', source: null, observedAt: null },
  thinking: { value: 'unknown', source: null, observedAt: null },
} })
beforeEach(() => { for (const fn of Object.values(ports)) fn.mockReset(); ports.list.mockResolvedValue([]); ports.record.mockResolvedValue(undefined) })

describe('stored model capability reader', () => {
  it('keeps same-name models separate and scopes each snapshot to its provider and credential', async () => {
    const { listProviderCapabilities, getModelCatalogSnapshots } = await vi.importActual<typeof import('./ModelCapabilityService')>('./ModelCapabilityService')
    const { db, queries, observations } = credentialDb()
    const other = '00000000-0000-4000-8000-000000000005'
    expect((await listProviderCapabilities(TENANT, [], db)).size).toBe(0)
    expect((await getModelCatalogSnapshots(TENANT, [], db)).size).toBe(0)
    expect(queries).toHaveLength(0)
    for (const provider of ['alpha', 'beta']) observations.push({
      provider, model: MODEL, capability: 'tools', value_json: provider === 'alpha',
      source: 'probe', observed_at: null, evidence_ref: 'probe',
    })
    const facts = await listProviderCapabilities(TENANT, ['alpha', 'beta', 'beta'], db)
    expect(facts.get('alpha')?.[0].capabilities.tools.value).toBe(true)
    expect(facts.get('beta')?.[0].capabilities.tools.value).toBe(false)
    observations.length = 0
    await getModelCatalogSnapshots(TENANT, [
      { provider: 'alpha', credentialId: CREDENTIAL }, { provider: 'beta', credentialId: other },
    ], db)
    expect(queries).toHaveLength(2)
    expect(queries[1].parameters).toEqual([TENANT, 'catalog', 'alpha', CREDENTIAL, 'beta', other])
    expect(queries[1].sql).toContain('("provider" = $3 and "model" = $4) or ("provider" = $5 and "model" = $6)')
    expect(queries[1].sql).toContain('distinct on ("provider", "model")')
  })

  it('uses one scoped statement to fetch the latest detail for every distinct capability key', async () => {
    const { listModelCapabilities } = await vi.importActual<typeof import('./ModelCapabilityService')>('./ModelCapabilityService')
    const { db, queries } = credentialDb()

    await expect(listModelCapabilities({ tenantId: TENANT, provider: 'qwen' }, db)).resolves.toEqual([])

    expect(queries).toHaveLength(1)
    const [query] = queries
    expect(query.sql).toContain('"capability_keys" as materialized (select distinct "model", "capability", "provider"')
    expect(query.sql).toContain('cross join lateral')
    expect(query.sql).toContain('"provider" = "capability_keys"."provider"')
    expect(query.sql).toContain('"model" = "capability_keys"."model" and "capability" = "capability_keys"."capability"')
    expect(query.sql).toContain('order by COALESCE(observed_at, created_at) desc, "id" desc limit $8')
    expect(query.sql).toMatch(/order by "latest"\."model", "latest"\."capability"$/)
    expect(query.parameters).toEqual([
      TENANT, 'qwen', 'sees_images', 'tools', 'context_window', 'thinking', TENANT, 1,
    ])
  })
})

describe('canonical capability provider identity', () => {
  const tokenplan = 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'
  it.each([['qwen', 'qwen'], ['deepseek', 'deepseek'], ['tokenplan', 'tokenplan'],
    ['owner-label', 'tokenplan'], ['zhipu', 'zai']])('maps %s independently of its shared transport', (name, expected) => {
    expect(modelCapabilityProviderForKey({ provider_name: name, provider_type: 'openai', base_url: tokenplan })).toBe(expected)
  })
  it('reads Qwen facts and persists observations under Qwen without changing the transport', async () => {
    const f = credentialDb('qwen', tokenplan)
    const prior = priorFacts()
    ports.list.mockImplementation(async ({ provider }) => provider === 'qwen' ? [prior] : [])
    ports.fetch.mockResolvedValueOnce(response({ data: [{ id: MODEL }, { id: 'new-qwen-model' }] }))
    const models = await discoverTenantKeyModels({ ...context, db: f.db })
    expect(ports.list).toHaveBeenCalledWith({ tenantId: TENANT, provider: 'qwen' }, f.db)
    expect(models[0].model_capabilities.sees_images).toMatchObject(prior.capabilities.sees_images)
    expect(recorded().length).toBeGreaterThan(0)
    expect(recorded().every(fact => fact.provider === 'qwen' && fact.model === 'new-qwen-model')).toBe(true)
    expect(new URL(ports.fetch.mock.calls[0][0]).hostname).toBe('token-plan.ap-southeast-1.maas.aliyuncs.com')
    expect(ports.fetch).toHaveBeenCalledTimes(1)
  })
})

describe('discovered model chat eligibility', () => {
  const key = { provider_name: 'owner-label', provider_type: 'openai',
    base_url: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1' }

  it('keeps exact catalog text models available and refuses unknown modality outside the catalog', () => {
    for (const model of ['qwen3.8-flash', 'deepseek-v4-pro-0813', 'deepseek-v4.1-flash-1017']) {
      expect(resolveDiscoveredChatBinding({ key, model, modality: 'unknown' }))
        .toEqual({ provider: 'tokenplan', protocol: 'openai_chat_completions' })
    }
    expect(resolveDiscoveredChatBinding({ key, model: 'not-in-the-catalog', modality: 'unknown' })).toBeNull()
    expect(resolveDiscoveredChatBinding({ key, model: 'not-in-the-catalog' })).toBeNull()
    // API-confirmed text remains discoverable without a static per-model entry.
    expect(resolveDiscoveredChatBinding({ key, model: 'not-in-the-catalog', modality: 'text' })).not.toBeNull()
  })

  it.each(['qwen-audio-3.0-asr-flash', 'qwen-image-3.0-pro'])(
    'does not treat %s as chat even if its API output modality is text', (model) => {
      expect(resolveDiscoveredChatBinding({ key, model, modality: 'unknown' })).toBeNull()
      expect(resolveDiscoveredChatBinding({ key, model, modality: 'text' })).toBeNull()
    })

  it('returns the same media and unknown denials immediately after reading models', async () => {
    const ids = ['qwen-audio-3.0-asr-flash', 'qwen-image-3.0-pro', 'not-in-the-catalog']
    ports.fetch.mockResolvedValueOnce(response({ data: ids.map(id => ({ id })) }))
    const f = credentialDb(key.provider_name, key.base_url)
    const rows = await discoverTenantKeyModels({ ...context, db: f.db })
    expect(rows).toHaveLength(3)
    expect(rows.map(row => row.modality)).toEqual(['audio', 'image', 'unknown'])
    for (const row of rows) {
      expect(row.selection_model).toBeNull()
      expect(row.chat_unavailable_reason).toMatch(row.id === 'not-in-the-catalog'
        ? /Modellart.*unbekannt/ : /Medienmodell/)
    }
    expect(ports.fetch).toHaveBeenCalledTimes(1)
  })

  it('projects saved observations completely with German reasons and no provider calls', async () => {
    const ids = ['deepseek-v4-pro-0813', 'deepseek-v4.1-flash-1017',
      'qwen-audio-3.0-asr-flash', 'qwen-image-3.0-pro', 'not-in-the-catalog']
    ports.list.mockResolvedValue(ids.map(model => ({ ...priorFacts(), model })))
    const f = credentialDb(key.provider_name, key.base_url)
    const rows = await listTenantCatalogModels({ tenantId: TENANT, db: f.db })
    expect(rows).toHaveLength(ids.length)
    for (const row of rows) {
      const text = row.id.startsWith('deepseek-')
      expect(row.chat_available).toBe(text)
      expect(row.includedInTokenPlan).toBe(row.id !== 'not-in-the-catalog')
      if (text) {
        expect(row.selection_model).not.toBeNull()
        expect(row.modality).toBe('text')
      } else {
        expect(row.selection_model).toBeNull()
        expect(row.chat_unavailable_reason).toMatch(row.id === 'not-in-the-catalog'
          ? /Modellart.*unbekannt/ : /Medienmodell/)
      }
    }
    expect(ports.fetch).not.toHaveBeenCalled()
    expect(ports.record).not.toHaveBeenCalled()
  })
})

describe('provider model catalog completeness and facts', () => {
  it('reads a complete unfiltered OpenRouter catalog beyond the old default page size and retains all modalities', async () => {
    const models = Array.from({ length: 505 }, (_, i) => ({ id: `fictional/${i}`, name: `Model ${i}`, context_length: 16384,
      architecture: { input_modalities: i === 0 ? ['text', 'image'] : ['audio'] }, supported_parameters: i === 0 ? ['tools', 'reasoning'] : [] }))
    ports.fetch.mockResolvedValueOnce(response({ data: models }))
    const result = await fetchProviderModels('openrouter', 'synthetic-key', undefined, context)
    expect(result).toHaveLength(505)
    const first = result.find(model => model.id === 'fictional/0')!
    expect(first.observed_capabilities).toMatchObject({ sees_images: true, tools: true, thinking: true, context_window: 16384 })
    expect(result.find(model => model.id === 'fictional/1')!.observed_capabilities).toMatchObject({ sees_images: false, tools: false, thinking: null })
    const url = new URL(ports.fetch.mock.calls[0][0])
    expect(url.searchParams.get('output_modalities')).toBe('all')
    expect(url.searchParams.has('limit')).toBe(false)
    expect(url.searchParams.has('offset')).toBe(false)
    expect(first.observed_capabilities.provenance.sees_images).toMatchObject({ kind: 'api', source: 'https://openrouter.ai/api/v1/models' })
  })

  it('follows Anthropic last_id and keeps unknown client-tool support distinct from server tools', async () => {
    ports.fetch.mockResolvedValueOnce(response({ data: [{ id: 'fictional-a', max_input_tokens: 200000,
      capabilities: { image_input: { supported: false }, thinking: { supported: true }, server_tools: { supported: true } } }], has_more: true, last_id: 'fictional-a' }))
      .mockResolvedValueOnce(response({ data: [{ id: 'fictional-b' }], has_more: false }))
    const models = await fetchProviderModels('anthropic', 'synthetic-key', undefined, context)
    expect(models).toHaveLength(2)
    expect(new URL(ports.fetch.mock.calls[1][0]).searchParams.get('after_id')).toBe('fictional-a')
    expect(models[0].observed_capabilities).toMatchObject({ sees_images: false, thinking: true, tools: null, context_window: 200000 })
  })

  it('follows every Cohere cursor without replacing a model response by an assumed empty list', async () => {
    ports.fetch.mockResolvedValueOnce(response({ models: [{ name: 'fictional-a', context_length: 4096 }], next_page_token: 'opaque' }))
      .mockResolvedValueOnce(response({ models: [{ name: 'fictional-b' }] }))
    const models = await fetchProviderModels('cohere', 'synthetic-key', undefined, context)
    expect(models).toHaveLength(2)
    expect(new URL(ports.fetch.mock.calls[1][0]).searchParams.get('page_token')).toBe('opaque')
    expect(models[0].observed_capabilities.context_window).toBe(4096)
  })

  it.each(['HTTP', 'missing cursor', 'unsupported cursor', 'repeated cursor', 'malformed body'])('fails visibly for %s instead of returning a partial/empty catalog', async cause => {
    if (cause === 'HTTP') ports.fetch.mockResolvedValueOnce(response({ error: 'synthetic-secret-not-public' }, 401))
    if (cause === 'missing cursor') ports.fetch.mockResolvedValueOnce(response({ data: [], has_more: true }))
    if (cause === 'unsupported cursor') ports.fetch.mockResolvedValueOnce(response({ data: [{ id: MODEL }], next: 'https://other.example/models' }))
    if (cause === 'repeated cursor') ports.fetch.mockResolvedValueOnce(response({ data: [{ id: 'a' }], has_more: true, last_id: 'same' }))
      .mockResolvedValueOnce(response({ data: [{ id: 'b' }], has_more: true, last_id: 'same' }))
    if (cause === 'malformed body') ports.fetch.mockResolvedValueOnce(response({ data: false }))
    await expect(fetchProviderModels('openai', 'synthetic-key', undefined, context)).rejects.toMatchObject({ code: 'MODEL_CATALOG_UNAVAILABLE' })
    expect(ports.fetch.mock.calls.every(call => new URL(call[0]).hostname === 'api.openai.com')).toBe(true)
  })
})

describe('reason of a failed model discovery', () => {
  it.each([
    ['a refused key', () => ports.fetch.mockResolvedValueOnce(response({}, 401)), 'key_rejected'],
    ['a forbidden key', () => ports.fetch.mockResolvedValueOnce(response({}, 403)), 'key_rejected'],
    ['a provider error', () => ports.fetch.mockResolvedValueOnce(response({}, 503)), 'unreachable'],
    ['no connection', () => ports.fetch.mockRejectedValueOnce(new Error('connect ECONNREFUSED')), 'unreachable'],
    ['a broken list', () => ports.fetch.mockResolvedValueOnce(response({ data: false })), undefined],
  ])('names %s without provider details', async (_name, arrange, reason) => {
    arrange()
    const error = await fetchProviderModels('openai', 'synthetic-key', undefined, context).catch(caught => caught)
    expect(modelDiscoveryFailure(error)).toBe(reason)
    expect(error.message).not.toContain('ECONNREFUSED')
  })
})

describe('credential-bound capability ingestion and automatic probes', () => {
  it('keeps hosted prices apart from an identically named custom model', async () => {
    const { db, state } = credentialDb('foss-setup-custom', 'https://model.example.test/v1', 'openai_compatible')
    const facts = priorFacts()
    Object.assign(facts.capabilities.tools, { evidenceRef: '#catalog-modality=text' })
    ports.list.mockResolvedValue([facts])
    state.prices = ['input_tokens', 'output_tokens'].map(sku => ({ id: sku, sku, scope: 'platform', tenant_id: null,
      resolved_provider: 'openai', exact_model: MODEL, protocol: 'openai_chat_completions', credential_alias: null,
      unit: 'token', currency: 'USD', rate_micros: '1', unit_quantity: '1', prompt_tokens_min: null, prompt_tokens_max: null,
      effective_from: new Date(0), effective_until: new Date(Date.now() + 60_000) }))
    try {
      const catalog = () => listTenantCatalogModels({ tenantId: TENANT, db })
      await expect(catalog()).resolves.toMatchObject([{ catalog_provider: 'foss-custom', pricing: { state: 'unknown' } }])
      for (const price of state.prices) price.resolved_provider = 'foss-custom'
      await expect(catalog()).resolves.toMatchObject([{ pricing: { state: 'known' } }])
    } finally { await db.destroy() }
  })
  it.each(['native', 'probe', 'no-call', 'released-name-only', 'complete', 'unreleased'])(
    'checks only released FOSS model paths and preserves evidence (%s)', async mode => {
      const url = 'http://127.0.0.1:11434/v1'
      const { db } = credentialDb('foss-local', url, 'openai', 'none')
      vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
      const policy = vi.spyOn(providerEgressPolicyService, 'resolveForTenant').mockImplementation(async (_, target) =>
        mode === 'unreleased' || (target.endsWith('/api') && mode !== 'native') ? null : {
          id: 'policy', tenantId: TENANT, scheme: 'http:', hostname: '127.0.0.1', port: '11434',
          pathPrefix: new URL(target).pathname, allowPrivateNetwork: true, forwardCredentials: false,
          pinnedAddresses: ['127.0.0.1'], expiresAt: new Date(Date.now() + 60_000),
        })
      const audit = vi.spyOn(auditLogService, 'logMutation').mockResolvedValue(undefined as never)
      const rich = { context_length: 16384, max_output_tokens: 512, output_modalities: ['text'],
        api_capabilities: { chat_completions: { tool_calls: { supported: true } } } }
      ports.fetch.mockImplementation(async (target: string) => {
        if (target === url + '/models') return response({ data: [{ id: MODEL, ...(mode === 'complete' ? rich : {}) }] })
        if (target.endsWith('/api/ps')) return response({ models: [{ name: MODEL, context_length: 4096 }] })
        if (target.endsWith('/api/show')) return response({ capabilities: ['completion', 'tools'], model_info: { 'qwen3.context_length': 40960 } })
        return mode === 'probe' ? toolRead() : imageRead()
      })
      try {
        const discovery = discoverTenantKeyModels({ ...context, db, probeCapabilities: false,
          setupSelection: mode === 'released-name-only' ? undefined : { modelId: buildChatModelSelection({
            credentialId: CREDENTIAL, provider: 'openai', protocol: 'openai_chat_completions', nativeModel: MODEL,
          }).selectionModel, contextWindow: 8192, maxOutputTokens: 1024 } })
        if (mode === 'unreleased') {
          await expect(discovery).rejects.toThrow()
          expect(ports.fetch).not.toHaveBeenCalled()
          return
        }
        const [model] = await discovery
        expect(ports.fetch.mock.calls.map(([target]) => target).sort()).toEqual([url + '/models',
          ...(mode === 'native' ? ['http://127.0.0.1:11434/api/ps', 'http://127.0.0.1:11434/api/show'] :
            ['probe', 'no-call'].includes(mode) ? [url + '/chat/completions'] : [])].sort())
        for (const [, init] of ports.fetch.mock.calls) expect(new Headers(init.headers).has('authorization')).toBe(false)
        if (mode === 'no-call' || mode === 'released-name-only') {
          expect(model.selection_model).toBeNull()
          expect(model.model_capabilities.tools.value).toBe('unknown')
        } else {
          expect(model.model_capabilities.tools.value).toBe(true)
          expect(model.model_capabilities.context_window.value).toBe(mode === 'complete' ? 16384 : mode === 'native' ? 4096 : 8192)
          expect(model.modality).toBe('text')
          expect(model.max_output_tokens).toBe(mode === 'complete' ? 512 : 1024)
        }
      } finally {
        policy.mockRestore()
        audit.mockRestore()
        vi.unstubAllEnvs()
        await db.destroy()
      }
    })

  it('uses the approved OpenAI-compatible catalog transport for a keyed FOSS connection', async () => {
    const url = 'https://local-ai.example/v1'
    const { db } = credentialDb('foss-setup-custom', url, 'openai_compatible')
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    const policy = vi.spyOn(providerEgressPolicyService, 'resolveForTenant').mockResolvedValue({
      id: 'local-provider-policy', tenantId: TENANT, scheme: 'https:', hostname: 'local-ai.example',
      port: '443', pathPrefix: '/v1', allowPrivateNetwork: true, forwardCredentials: true,
      pinnedAddresses: ['127.0.0.1'], expiresAt: new Date(Date.now() + 60_000),
    })
    const audit = vi.spyOn(auditLogService, 'logMutation').mockResolvedValue(undefined as never)
    ports.fetch.mockResolvedValueOnce(response({ data: [{ id: MODEL, context_length: 4096, max_output_tokens: 512,
      api_capabilities: { chat_completions: { supported: true, tool_calls: { supported: true } } },
    }] }))

    try {
      await expect(discoverTenantKeyModels({ ...context, db })).resolves.toMatchObject([
        { id: MODEL, chat_protocol: 'openai_chat_completions', credential_id: CREDENTIAL },
      ])
      expect(policy).toHaveBeenCalledWith(TENANT, url)
      expect(ports.create.mock.calls[0]![0].accounting.provider).toBe('foss-custom')
      expect(ports.fetch).toHaveBeenCalledOnce()
      expect(ports.fetch).toHaveBeenCalledWith(`${url}/models`, expect.objectContaining({
        headers: { Authorization: 'Bearer synthetic-secret-not-public' },
      }))
    } finally {
      audit.mockRestore()
      policy.mockRestore()
      vi.unstubAllEnvs()
      await db.destroy()
    }
  })

  it('automatically tests a newly observed model with an independent image and inert tool, storing actual evidence in the one writer', async () => {
    const f = credentialDb()
    ports.fetch.mockResolvedValueOnce(response({ data: [{ id: MODEL }] })).mockResolvedValueOnce(imageRead()).mockResolvedValueOnce(toolRead())
    const models = await discoverTenantKeyModels({ ...context, ...{ credentialId: CREDENTIAL, actorUserId: ACTOR }, db: f.db })
    expect(models[0].model_capabilities).toMatchObject({ sees_images: { value: true, source: 'probe' }, tools: { value: true, source: 'probe' }, context_window: { value: 'unknown' }, thinking: { value: 'unknown' } })
    expect(models[0].discovery_errors).toEqual([])
    expect(ports.fetch).toHaveBeenCalledTimes(3)
    const imageBody = JSON.parse(ports.fetch.mock.calls[1][1].body)
    expect(imageBody.messages[0].content[0].text).not.toContain('7')
    expect(imageBody.messages[0].content[1]).toMatchObject({ type: 'image_url' })
    expect(imageBody.messages[0].content[1].image_url.url).toMatch(/^data:image\/png;base64,/)
    expect(JSON.parse(ports.fetch.mock.calls[2][1].body).tools[0].function.name).toBe('report_digit')
    const probes = ports.create.mock.calls.map(call => call[0]).filter(options => options.accounting.workload === 'provider.model_probe')
    expect(probes).toHaveLength(2)
    for (const probe of probes) expect(probe).toMatchObject({ tenantId: TENANT, accounting: { actorUserId: ACTOR, credentialId: CREDENTIAL, model: MODEL, provider: 'fictional-provider' } })
    expect(recorded().filter(fact => fact.source === 'probe')).toEqual(expect.arrayContaining([
      expect.objectContaining({ tenantId: TENANT, provider: 'fictional-provider', model: MODEL, capability: 'sees_images', value: true, evidenceRef: expect.stringContaining('reported_model=') }),
      expect.objectContaining({ capability: 'tools', value: true }),
    ]))
    expect(JSON.stringify(models)).not.toContain('synthetic-secret-not-public')
  })

  it.each(['HTTP rejection', 'wrong image answer', 'truncated image', 'invalid JSON'])('keeps %s unknown, never false', async cause => {
    const f = credentialDb(); ports.fetch.mockResolvedValueOnce(response({ data: [{ id: MODEL }] }))
    const bad = cause === 'HTTP rejection' ? response({ error: { message: 'synthetic-secret-not-public' } }, 400)
      : cause === 'invalid JSON' ? new Response('{') : response({ choices: [{ finish_reason: cause === 'truncated image' ? 'length' : 'stop', message: { content: cause === 'truncated image' ? '7' : '8' } }] })
    ports.fetch.mockResolvedValueOnce(bad).mockResolvedValueOnce(response({ choices: [{ finish_reason: 'stop', message: { content: 'No call' } }] }))
    const result = await discoverTenantKeyModels({ tenantId: TENANT, credentialId: CREDENTIAL, actorUserId: ACTOR, db: f.db })
    expect(result[0].model_capabilities.sees_images.value).toBe('unknown')
    expect(result[0].model_capabilities.tools.value).toBe('unknown')
    expect(result[0].discovery_errors).toHaveLength(2)
    expect(recorded().some(fact => fact.value === false)).toBe(false)
    expect(JSON.stringify(result)).not.toContain('synthetic-secret-not-public')
  })

  it('uses stored probe facts with their original dates, but explicit refresh repeats both probes', async () => {
    ports.list.mockResolvedValue([priorFacts()]); const f = credentialDb()
    ports.fetch.mockResolvedValueOnce(response({ data: [{ id: MODEL }] }))
    const first = await discoverTenantKeyModels({ tenantId: TENANT, credentialId: CREDENTIAL, actorUserId: ACTOR, db: f.db })
    expect(ports.fetch).toHaveBeenCalledTimes(1)
    expect(first[0].model_capabilities.sees_images.observedAt).toBe('2026-10-19T08:00:00.000Z')
    expect(recorded()).toHaveLength(0)
    ports.fetch.mockResolvedValueOnce(response({ data: [{ id: MODEL }] })).mockResolvedValueOnce(imageRead()).mockResolvedValueOnce(toolRead())
    await discoverTenantKeyModels({ tenantId: TENANT, credentialId: CREDENTIAL, actorUserId: ACTOR, refreshProbes: true, db: f.db })
    expect(ports.fetch).toHaveBeenCalledTimes(4)
    expect(recorded().filter(fact => fact.source === 'probe')).toHaveLength(2)
  })

  it('does not automatically repeat a previously inconclusive probe; the explicit refresh path remains available', async () => {
    const prior = priorFacts(); Object.assign(prior.capabilities.sees_images, { value: 'unknown' }); Object.assign(prior.capabilities.tools, { value: 'unknown' })
    ports.list.mockResolvedValue([prior]); const f = credentialDb(); ports.fetch.mockResolvedValueOnce(response({ data: [{ id: MODEL }] }))
    await discoverTenantKeyModels({ tenantId: TENANT, credentialId: CREDENTIAL, actorUserId: ACTOR, db: f.db })
    expect(ports.fetch).toHaveBeenCalledTimes(1)
  })

  it('does not reach a provider or writer for another tenant or an inactive credential', async () => {
    const f = credentialDb()
    await expect(discoverTenantKeyModels({ tenantId: OTHER_TENANT, credentialId: CREDENTIAL, actorUserId: ACTOR, db: f.db })).rejects.toThrow()
    f.state.active = false
    await expect(discoverTenantKeyModels({ tenantId: TENANT, credentialId: CREDENTIAL, actorUserId: ACTOR, db: f.db })).rejects.toThrow()
    expect(ports.fetch).not.toHaveBeenCalled(); expect(ports.record).not.toHaveBeenCalled()
    expect(f.queries.every(query => query.sql.includes('"tenant_id" =') && query.sql.includes('"is_active" ='))).toBe(true)
  })

  it('rechecks live credential authority after discovery and before each probe', async () => {
    const f = credentialDb()
    ports.fetch.mockResolvedValueOnce(response({ data: [{ id: MODEL }] }))
      .mockImplementationOnce(async () => { f.state.active = false; return imageRead() })
    await expect(discoverTenantKeyModels({ tenantId: TENANT, credentialId: CREDENTIAL, actorUserId: ACTOR, db: f.db })).rejects.toThrow('Credential changed')
    expect(ports.fetch).toHaveBeenCalledTimes(2)
    expect(recorded().some(fact => fact.capability === 'tools' && fact.value === true)).toBe(false)
  })

  it('leaves earlier stored observations alone when the provider catalog cannot be fetched', async () => {
    const f = credentialDb(); ports.list.mockResolvedValue([priorFacts()]); ports.fetch.mockResolvedValueOnce(response({}, 503))
    await expect(discoverTenantKeyModels({ tenantId: TENANT, credentialId: CREDENTIAL, actorUserId: ACTOR, db: f.db })).rejects.toMatchObject({ code: 'MODEL_CATALOG_UNAVAILABLE' })
    expect(ports.record).not.toHaveBeenCalled()
  })
})
