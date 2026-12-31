import { createServer, type Server } from 'node:http'
import OpenAI from 'openai'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Real here: resolver, AIService, gateway, dispatcher, SDK transport, policy service and the egress fence,
// against real HTTP servers. Replaced: the database rows, the model catalogue, and everything outside this machine.
const world = vi.hoisted(() => ({ db: undefined as any, keys: [] as any[], policies: [] as any[], catalog: [] as any[],
  outside: [] as { host: string; text: string }[], dns: new Map<string, string[]>(), settings: null as any, epoch: 0,
  custom: [] as { url: string; authorized: boolean; model: string }[], priced: [] as string[],
  sentCustomKeyOutside: false, documents: false, hosted: 200, billing: new Map<string, { httpStatus: 402; errorStatus: null }>(), threadProfile: null as any }))
vi.mock('../config/database', async importOriginal => {
  const { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } = await import('kysely')
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: { sql: string; parameters: unknown[] }) => {
    // The runtime cache is on, as in a real installation. A new number makes every test start without old entries.
    if (query.sql.includes('runtime_configuration_revision')) return { rows: [{ revision: `${world.epoch}:1`, user_revision: null, next_boundary_at: null }] }
    if (!/^select/i.test(query.sql)) return { rows: [] }
    if (query.sql.includes('from "tenant_settings"') && world.settings) return { rows: [{ value: world.settings, revision: 1, updated_at: new Date() }] }
    if (query.sql.includes('from "provider_endpoint_policy"')) return { rows: world.policies.filter(row => row.enabled &&
      row.tenant_id === query.parameters[0] && row.hostname === query.parameters[1] && row.expires_at > new Date()) }
    if (query.sql.includes('from "tenant_api_keys"')) return { rows: world.keys.filter(row =>
      (!query.sql.includes('"id" =') || query.parameters.includes(row.id)) &&
      (!query.sql.includes('"provider_name" =') || (row.auth_mode === 'api_key' && query.parameters.includes(row.provider_name)))) }
    return { rows: [] }
  } }) as never
  world.db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  return { ...await importOriginal<typeof import('../config/database')>(), getDatabase: () => world.db }
})
vi.mock('./ApiKeyService', async importOriginal => ({
  ...await importOriginal<typeof import('./ApiKeyService')>(), listTenantCatalogModels: async () => world.catalog }))
vi.mock('./providerEgress', async importOriginal => {
  const original = await importOriginal<typeof import('./providerEgress')>()
  return { ...original, providerFetch: (url: string, init: RequestInit, options: any) => {
    const { hostname } = new URL(url)
    if (hostname === 'model.example.test') {
      // Replace only DNS and the HTTPS socket. Keep the actual release, IP, redirect and header checks.
      return original.providerFetch(url, init, { ...options, resolve: async () => world.dns.get(hostname)!,
        transport: async (target: URL, request: RequestInit) => {
          const body = JSON.parse(String(request.body))
          world.custom.push({ url: target.href, model: body.model,
            authorized: new Headers(request.headers).get('authorization') === 'Bearer ' + fixture })
          if (redirect) return new Response(null, { status: 307, headers: { location: other + '/chat/completions' } })
          if (local && !arrived.length) return Response.json({ error: { message: local.message } }, { status: local.status })
          const content = world.custom.length === 1 ? { text: '123', uncertain: [] } : { text: '123', semantic_disagreements: [] }
          return Response.json(world.documents ? { ...ANSWER, choices: [{ ...ANSWER.choices[0],
            message: { role: 'assistant', content: JSON.stringify(content) } }] } : ANSWER)
        } })
    }
    if (hostname.endsWith('.com')) {
      world.sentCustomKeyOutside ||= new Headers(init.headers).get('authorization') === 'Bearer ' + fixture
      world.outside.push({ host: hostname, text: JSON.parse(String(init.body)).messages.at(-1).content })
      if (world.hosted === 0) return Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))
      return Promise.resolve(new Response(JSON.stringify(world.hosted === 200 ? ANSWER : { error: { message: 'no' } }),
        { status: world.hosted, headers: { 'content-type': 'application/json' } }))
    }
    const addresses = world.dns.get(hostname)
    return original.providerFetch(url, init, addresses ? { ...options, resolve: async () => {
      if (!addresses.length) throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
      return addresses
    } } : options)
  } }
})
vi.mock('../ai-runtime/gateway/capturingProviderClientDispatcher', async importOriginal => {
  const original = await importOriginal<typeof import('../ai-runtime/gateway/capturingProviderClientDispatcher')>()
  return { ...original, createProviderClientDispatcher: (dependencies: any, observer?: any) =>
    original.createProviderClientDispatcher({ ...dependencies, ...offline }, observer) }
})

import { buildChatModelSelection, getCapabilityByModel, registerCatalogReadInModels } from '../ai-runtime/capabilities/modelRegistry'
import { AIModelGateway } from '../ai-runtime/gateway/AIModelGateway'
import { rebindResolvedProfileToModel } from '../ai-runtime/gateway/adapterFeatureFlags'
import { runtimeProfileResolver, type ResolvedRuntimeProfile } from '../ai-runtime/profiles'
import { ProviderAttemptAccounting } from '../ai-runtime/usage/ProviderAttemptAccounting'
import { unwrapAIBudgetExceededError } from '../ai-runtime/usage/budget/errors'
import { registerProviderFailureObserver } from '../ai-runtime/usage/providerKeyIssue'
import { aiModelRuntimeResolver } from './AIModelRuntimeResolver'
import { createAIService, createProfiledAIService } from './AIService'
import { profileModelOf, providerMemoryName } from './FossLocalProviderPolicy'
import { notificationService } from './NotificationService'
import { notifyProviderKeyIssueFromFailure } from './ProviderKeyIssueNotifier'
import { createProtectedProviderFetch } from './TenantProviderTransport'

const fixture = crypto.randomUUID()
const TENANT = '018f08d8-4c8f-7ff0-a33c-3e697eb752c7', USER = 'd373b755-19e7-4ace-b087-14fa3ad78f0e'
const LOCAL = '9d7570b1-4f1d-4eb3-b8df-f05adf5c3814'
/** Names a hosted provider uses too, and its key is there as well. That makes a bare model name dangerous. */
const AT_OPENAI = 'gpt-local-twin', AT_DEEPSEEK = 'deepseek-v4-flash'
const ANSWER = { id: 'x', model: 'any', choices: [{ index: 0, finish_reason: 'stop',
  message: { role: 'assistant', content: '{"ok":true}' } }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }
let model = AT_OPENAI
const selection = () => buildChatModelSelection({ credentialId: LOCAL, provider: 'openai',
  protocol: 'openai_chat_completions', nativeModel: model }).selectionModel
const offline = {
  capacityAdmission: { acquire: async () => ({ admitted: true, bypassed: false, waitMs: 0, release: async () => undefined }) },
  billingMemory: {
    admit: async (_tenant: string, provider: string) => ({ rejection: world.billing.get(provider) ?? null, probeToken: null }),
    inspect: async (_tenant: string, provider: string) => world.billing.get(provider) ?? null,
    reject: async (_tenant: string, provider: string, rejection: any) => { world.billing.set(provider, rejection) },
    complete: async (_tenant: string, provider: string) => { world.billing.delete(provider) }, renew: async () => undefined,
  }, budgetRequired: () => false,
  ledger: { start: async (input: any) => { world.priced.push(input.resolvedProvider); return { attemptId: input.attemptId, duplicate: false } }, finish: async (_outcome: any) => ({ duplicate: false }) },
  budget: { reserve: async () => ({ configured: false, mode: 'observe/warn', enforcementActive: false, wouldBlock: false,
    quality: 'unconfigured', reservations: [] }), settleActual: async () => [], retainUnknownLiability: async () => [],
    releaseNotDelivered: async () => [], expireStale: async () => 0 },
}
type Arrived = { url: string; authorization?: string; body: any }
const servers: Server[] = [], arrived: Arrived[] = [], elsewhere: Arrived[] = []
let base = '', other = '', redirect = false, local: { status: number; message: string; once?: boolean } | null = null

async function listen(into: Arrived[]) {
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const part of request) raw += part
    into.push({ url: request.url!, authorization: request.headers.authorization, body: JSON.parse(raw || '{}') })
    if (redirect && into === arrived) { response.writeHead(307, { location: `${other}/chat/completions` }).end(); return }
    response.setHeader('content-type', 'application/json')
    if (local && into === arrived) { response.statusCode = local.status; response.end(JSON.stringify({ error: { message: local.message } })); if (local.once) local = null; return }
    response.end(JSON.stringify(ANSWER))
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  servers.push(server)
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
}

/** One more local server, which always gives this error. */
async function answering(status: number, error: object | null) {
  const server = createServer((_request, response) => response.writeHead(status, { 'content-type': 'application/json' })
    .end(JSON.stringify(error ? { error } : { ...ANSWER, choices: [], usage: undefined })))
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  servers.push(server)
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
}

function release(baseUrl = base, more: Record<string, unknown> = {}) {
  const url = new URL(baseUrl)
  world.policies = [{ id: 'policy', tenant_id: TENANT, scheme: url.protocol, hostname: url.hostname, port: url.port,
    path_prefix: '/v1', allow_private_network: true, forward_credentials: false, pinned_addresses: ['127.0.0.1'],
    expires_at: new Date(Date.now() + 60_000), enabled: true, ...more }]
}

function connect(baseUrl: string) {
  world.keys = [{ id: LOCAL, tenant_id: TENANT, provider_name: 'foss-setup-local', provider_type: 'openai', auth_mode: 'none',
    base_url: baseUrl, is_active: true },
  ...['openai', 'deepseek'].map((provider, index) => ({ id: `9d7570b1-4f1d-4eb3-b8df-f05adf5c381${index}`, tenant_id: TENANT,
    provider, provider_name: provider, provider_type: 'openai', auth_mode: 'api_key', is_active: true,
    base_url: `https://api.${provider}.com/v1`, key_encrypted: 'e', key_iv: 'i', key_salt: 's', key_tag: 't', key_version: 'v1' }))]
  world.catalog = [{ id: model, label: model, selection_model: selection(), chat_available: true, credential_id: LOCAL,
    chat_provider: 'openai', chat_protocol: 'openai_chat_completions', credential_provider: 'foss-setup-local',
    provider_type: 'openai', provider_base_url: baseUrl, max_output_tokens: 4000, pricing: { state: 'unknown' } }]
}

/** Another released model on another server of the house. Gives the name under which it is chosen. */
function secondLocal() {
  const id = '9d7570b1-4f1d-4eb3-b8df-f05adf5c3819', name = 'second-local'
  const chosen = buildChatModelSelection({ credentialId: id, provider: 'openai', protocol: 'openai_chat_completions', nativeModel: name }).selectionModel
  const [key] = world.keys, [entry] = world.catalog, first = world.policies
  release(other); world.policies = [...first, { ...world.policies[0], id: 'second' }]
  world.keys = [...world.keys, { ...key, id, base_url: other }]
  world.catalog = [entry, { ...entry, id: name, label: name, selection_model: chosen, credential_id: id, provider_base_url: other }]
  return chosen
}

vi.mock('../lib/encryption', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/encryption')>(), decryptApiKeyAsync: async (value: string) => value === 'custom-fixture' ? fixture : 'unit-openai-key' }))

beforeAll(async () => {
  base = await listen(arrived); other = await listen(elsewhere)
  registerCatalogReadInModels([{ provider: 'openai', protocol: 'openai_chat_completions', model: AT_OPENAI, label: AT_OPENAI,
    contextWindow: 128_000, maxOutputTokens: 4_000 }])
})
afterAll(() => { for (const server of servers) server.close() })
beforeEach(() => {
  vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
  world.custom.length = 0; world.priced.length = 0; world.sentCustomKeyOutside = false; world.documents = false
  arrived.length = 0; elsewhere.length = 0; world.outside.length = 0; world.dns.clear(); world.billing.clear()
  redirect = false; local = null; world.settings = null; world.hosted = 200; world.threadProfile = null; world.epoch += 1
  model = AT_OPENAI; connect(base); release()
})
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); registerProviderFailureObserver(null) })

const resolve = () => aiModelRuntimeResolver.resolveRuntime({ tenantId: TENANT, userId: USER, overrideModel: selection() })
/** Refused, and for this reason: an accidental failure of the test setup does not count. */
async function refused(work: () => Promise<unknown>, reason: RegExp) {
  const error = await work().then(() => null, (thrown: unknown) => thrown)
  const said: string[] = []
  for (let cause = error as any; cause; cause = cause.cause) said.push(String(cause.message))
  expect(said.join(' < ')).toMatch(reason)
}
const nothingLeft = () => expect([arrived, elsewhere, world.outside]).toEqual([[], [], []])

/** As mail classification, notes actions and hats call a model. */
async function mail(recheckSource?: () => Promise<void>, workload = 'email.triage') {
  const runtime = await resolve()
  return createAIService({ tenantId: TENANT, actorUserId: USER, workload, runtimeKey: workload,
    resolvedProvider: runtime.provider_name, credentialId: runtime.credentialId, provider: 'openai', model: runtime.model,
    maxTokens: 500, apiKey: runtime.apiKey, baseURL: runtime.baseURL!, recheckSource })
    .chatCompletion([{ role: 'user', content: 'Is this mail urgent?' }])
}
/** As summaries, knowledge pages and prepared mail knowledge call a model: an SDK client of their own. */
async function summary(more: { background?: boolean; url?: string; model?: string; tools?: boolean; recheckSource?: () => Promise<void> } = {}) {
  const runtime = await resolve()
  const workload = more.background ? 'semantic_memory.wiki_projection' : 'knowledge.generation'
  return new OpenAI({ apiKey: runtime.apiKey, baseURL: more.url ?? runtime.baseURL!, maxRetries: 0,
    fetch: createProtectedProviderFetch({ tenantId: TENANT, recheckSource: more.recheckSource, accounting: { actorUserId: USER, workload,
      runtimeKey: workload, lane: more.background ? 'background' : undefined, provider: runtime.provider_name, model: runtime.model, credentialId: runtime.credentialId },
      accountingBoundary: more.tools ? new ProviderAttemptAccounting(world.db, { ledger: offline.ledger as never,
        budget: offline.budget as never, budgetRequired: () => false }) : undefined }) })
    .chat.completions.create({ model: more.model ?? runtime.model, max_tokens: 300,
      messages: [{ role: 'user', content: 'Summarize.' }],
      ...(more.tools ? { tools: [{ type: 'function' as const, function: { name: 'pick', parameters: {} } }] } : {}) })
}
const profile = () => ({ profile: { id: 'p', tenant_id: TENANT, profile_key: 'global.default', label: 'x', description: null,
  provider: 'openai', model: selection(), protocol: 'openai_chat_completions', is_enabled: true, is_system: false,
  max_tokens: 200, temperature: null, top_p: null, presence_penalty: null, frequency_penalty: null, response_format: {},
  reasoning_enabled: false, reasoning_effort: null, thinking_enabled: false, thinking_config: {}, tool_mode: 'none', runtime_flags: {} },
  capability: rebindSource(), source: 'workspace_default', warnings: [], disabled_parameters: [], resolution_trace: [] }) as unknown as ResolvedRuntimeProfile
const rebindSource = () => ({ provider: 'openai', model: selection(), nativeModel: model, label: model,
  protocol: 'openai_chat_completions', disabledParamsWhenThinking: [], supportedReasoningEfforts: [], supportedThinkingModes: [] })
const context = (key: string) => ({ tenant_id: TENANT, user_id: USER, runtime_key: key, lane: 'chat', trace_id: 'trace',
  metadata: { workload: key } })
/** As chat titles call a model: with the profile of the workload, which may name another model. */
async function title() {
  const runtime = await resolve()
  const ai = await createProfiledAIService({ tenantId: TENANT, actorUserId: USER, workload: 'chat.title', runtimeKey: 'chat.title',
    resolvedProvider: runtime.provider_name, credentialId: runtime.credentialId, provider: 'openai', apiKey: runtime.apiKey,
    model: runtime.model, baseURL: runtime.baseURL!, maxTokens: 40,
    runtimeOptions: { resolvedProfile: world.threadProfile ?? profile() } },
  { profileRuntimeKey: 'chat.title', runtimeContext: context('chat.title') })
  return ai.chatCompletionWithTools({ systemPrompt: 'Title', messages: [{ role: 'user', content: 'Office dog' }], tools: [] })
}
/** The small chat helpers, through the product's own preparation of that call. */
async function chatHelper() {
  vi.spyOn(runtimeProfileResolver, 'resolve').mockImplementation(async input =>
    (input.sessionId && world.threadProfile) || profile())
  const { resolveChatUtilityDispatch } = await import('./chat/chatSemanticMessages')
  const dispatch = await resolveChatUtilityDispatch(world.db, { tenantId: TENANT, userId: USER, agentId: USER,
    threadId: USER, sessionId: USER, turnId: USER })
  return dispatch.gateway.generate({ workload: 'chat.utility', resolved_profile: dispatch.utilityProfile!, fallback_model: null,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'What is meant?' }] }], runtime_context: dispatch.runtimeContext as never })
}

const each = [['mail classification', () => mail()], ['summary', () => summary()], ['a call with tools', () => summary({ tools: true })],
  ['chat title', title], ['small chat helper', chatHelper]] as const

describe('work on a local model the operator released', () => {
  it.each([AT_OPENAI, AT_DEEPSEEK].flatMap(name => each.map(([kind, work]) => [kind, name, work] as const)))(
    '%s (%s) reaches exactly that server, under its own model name, without a key', async (_kind, name, work) => {
      model = name; connect(base)
      await work()
      expect(arrived).toHaveLength(1)
      expect(arrived[0]).toMatchObject({ url: '/v1/chat/completions', authorization: undefined, body: { model: name } })
      expect(JSON.stringify(arrived[0].body)).not.toContain('chat-model:')
      expect(world.priced).toEqual(['openai'])
      // The provider with the same model name has a key here too. Still nothing goes there.
      expect([elsewhere, world.outside]).toEqual([[], []])
    })

  it('a service without an authenticated person takes the same way', async () => {
    const runtime = await resolve()
    const ai = createAIService({ tenantId: TENANT, workload: 'x', runtimeKey: 'x', resolvedProvider: runtime.provider_name,
      credentialId: runtime.credentialId, provider: 'openai', model: runtime.model, maxTokens: 9, apiKey: runtime.apiKey, baseURL: runtime.baseURL! })
    // No person means no authority over a credential: refused before anything is sent, also locally.
    await refused(() => ai.chatCompletion([{ role: 'user', content: 'Hi' }]), /explicit tenant and AI employee/)
    nothingLeft()
  })

  it.each(['', 'foss'])('the same name chosen from OpenAI still means OpenAI (mode "%s")', async mode => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', mode)
    const runtime = await aiModelRuntimeResolver.resolveRuntime({ tenantId: TENANT, userId: USER, overrideModel: AT_OPENAI })
    expect(runtime).toMatchObject({ model: AT_OPENAI, apiKey: 'unit-openai-key' })
  })
})

describe('what stays refused, before anything is sent', () => {
  it.each(['', 'saas', 'production', 'demo'])('the hosted product (mode "%s")', async mode => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', mode)
    for (const [, work] of each) await refused(work, /requires the approved canonical chat transport/)
    nothingLeft()
  })
  const notReleased = /needs an exact operator-approved workspace policy/, moved = /address changed outside approved policy/
  it.each([
    ['an address nobody released', notReleased, () => { world.policies = [] }],
    ['a release that has ended', notReleased, () => release(base, { expires_at: new Date(Date.now() - 1) })],
    ['a release that was switched off', notReleased, () => release(base, { enabled: false })],
    ['a release for another port', notReleased, () => release(other)],
    ['a release for another path', notReleased, () => release(base, { path_prefix: '/v2' })],
    ['a release of another workspace', notReleased, () => release(base, { tenant_id: '018f08d8-4c8f-7ff0-a33c-3e697eb752c8' })],
    ['a release without fixed addresses', notReleased, () => release(base, { pinned_addresses: [] })],
    ['a name that now points to another address', moved, () => {
      const named = base.replace('127.0.0.1', 'model.house.internal')
      connect(named); release(named); world.dns.set('model.house.internal', ['127.0.0.2'])
    }],
    ['a name that now points to one more address', moved, () => {
      const named = base.replace('127.0.0.1', 'model.house.internal')
      connect(named); release(named); world.dns.set('model.house.internal', ['127.0.0.1', '10.0.0.9'])
    }],
  ])('%s', async (_name, reason, change) => {
    change()
    for (const [, work] of each) await refused(work, reason)
    nothingLeft()
  })
  it('a redirect to another address is not followed', async () => {
    redirect = true
    for (const [, work] of each) await refused(work, /redirect rejected/)
    expect(arrived.length).toBeGreaterThanOrEqual(each.length)
    expect([elsewhere, world.outside]).toEqual([[], []])
  })
  it('the stand-in for the key never leaves, whatever address or model a caller names', async () => {
    for (const more of [{ url: other }, { url: 'https://api.openai.com/v1' }, { model: 'another-model' }]) {
      await refused(() => summary({ ...more, tools: true }),
        /does not go to the released address|does not name the selected local model/)
    }
    nothingLeft()
  })
  it('a custom endpoint without an encrypted key stays unavailable', async () => {
    world.keys[0] = { ...world.keys[0], auth_mode: 'api_key', provider_type: 'openai_compatible' }
    world.catalog[0] = { ...world.catalog[0], provider_type: 'openai_compatible' }
    await expect(resolve()).rejects.toMatchObject({ code: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING' })
    nothingLeft()
  })
})

/** What the person reads in the bell, with the real classification and the real texts. */
function bell() {
  const notices: { title: string; body: string; de: string; reason: string }[] = []
  vi.spyOn(notificationService, 'notifyProviderKeyIssue').mockImplementation(async input => {
    const [en, de] = (['en', 'de'] as const).map(language => input.text({ language, timeZone: 'UTC' }))
    notices.push({ title: en!.title, body: en!.body, de: `${de!.title} ${de!.body}`, reason: String(input.metadata.reason) })
    return 1
  })
  registerProviderFailureObserver(observation => notifyProviderKeyIssueFromFailure(observation))
  return notices
}
const hosted = (name: string) => { // A profile that names a hosted model directly.
  const base = profile()
  return { ...base, profile: { ...base.profile, provider: 'deepseek', model: name, protocol: 'deepseek_chat_completions' },
    capability: getCapabilityByModel(name)! } as ResolvedRuntimeProfile
}
const buffered = each.filter(([kind]) => kind !== 'a call with tools')

describe('a fallback model takes over from the local one', () => {
  it.each([[500, 'model runner stopped'], [500, 'the input length exceeds the context length'], [403, 'forbidden']])(
    'the notice says which provider got the text (HTTP %s, %s)', async (status, message) => {
      local = { status, message }; world.settings = { fallback_model: 'deepseek-v4-pro' }
      const notices = bell()
      for (const [kind, work] of buffered) {
        notices.length = 0; world.outside.length = 0
        await work()
        expect(world.outside, kind).toMatchObject([{ host: 'api.deepseek.com' }])
        expect(notices, kind).toHaveLength(1)
        expect(notices[0]!.title).toMatch(/: the text went to DeepSeek$/)
        expect(notices[0]!.body).toMatch(new RegExp(`with ${model} .*HTTP ${status}.*set deepseek-v4-pro as its fallback model.*the text went to DeepSeek, and the answer came from there`))
        expect(notices[0]!.de).toContain('Der Text ging deshalb an DeepSeek')
        expect(JSON.stringify(notices)).not.toMatch(/not done|no other provider|OpenAI|nicht erledigt/)
      }
    })

  it.each([[500, 'the text went to DeepSeek, without a result', /also went to DeepSeek, and it failed there too\. The step is not done/],
    [0, 'error on your model server', /did not get through\. The text stayed here\. The step is not done/]])(
    'the notice says so when the fallback fails as well (%s)', async (status, title, body) => {
      local = { status: 500, message: 'x' }; world.hosted = status; world.settings = { fallback_model: 'deepseek-v4-pro' }
      const notices = bell()
      await mail().catch(() => undefined)
      const own = notices.filter(notice => notice.title.startsWith('Sorting mail'))
      expect(own).toHaveLength(1)
      expect(own[0]!.title).toBe(`Sorting mail: ${title}`)
      expect(own[0]!.body).toMatch(body)
    })

  it('without a fallback the step is not done and nobody else got the text', async () => {
    const notices = bell()
    for (const [status, sentence] of [[500, 'reported an error (HTTP 500)'], [403, 'refused access (HTTP 403)'],
      [401, 'refused access (HTTP 401)'], [402, 'refused the request (HTTP 402)'], [404, 'does not know the model gpt-local-twin or the address (HTTP 404)']] as const) {
      local = { status, message: 'invalid api key for tool access, vision, too many tokens' }
      for (const [kind, work] of each) {
        notices.length = 0
        await expect(work(), kind).rejects.toThrow()
        expect(notices, `${kind} ${status}`).toHaveLength(1)
        expect(notices[0]!.body).toContain(sentence)
        expect(notices[0]!.body).toContain('The step is not done, and no other provider got the text.')
        expect(JSON.stringify(notices)).not.toMatch(/OpenAI|cannot call tools|cannot read images|too long|key rejected/)
      }
    }
    expect(world.outside).toEqual([])
  })

  it('an overloaded local server is called that, not a used-up OpenAI quota', async () => {
    const notices = bell(), busy = await answering(429, { message: 'You exceeded your daily quota', code: 'insufficient_quota' })
    connect(busy); release(busy)
    await expect(mail()).rejects.toThrow()
    expect(notices).toHaveLength(1)
    expect(notices[0]!.title).toBe('Sorting mail: your model server is overloaded')
    expect(JSON.stringify(notices)).not.toMatch(/OpenAI|quota/)
  })

  it('it also takes over from a server that cannot be reached and from a used-up quota, but not once the request was sent', async () => {
    world.settings = { fallback_model: 'deepseek-v4-pro' }
    const notices = bell(), named = base.replace('127.0.0.1', 'model.house.internal')
    const quota = await answering(429, { message: 'You exceeded your current quota', code: 'insufficient_quota' })
    const off = await answering(500, {}); await new Promise(done => servers.pop()!.close(done))
    // Takes the request, reads it, and hangs up.
    const broken = createServer((request, response) => { request.resume(); request.on('end', () => response.destroy()) })
    await new Promise<void>(done => broken.listen(0, '127.0.0.1', done)); servers.push(broken)
    const hangsUp = `http://127.0.0.1:${(broken.address() as { port: number }).port}/v1`
    world.dns.set('model.house.internal', [])
    for (const [address, sentence] of [[named, 'did not answer'], [quota, 'takes no more requests'], [off, 'did not answer'], [hangsUp, null]] as const) {
      connect(address); release(address)
      for (const [kind, work] of buffered) {
        notices.length = 0; world.outside.length = 0
        await work().catch(() => undefined)
        expect(world.outside, `${kind} ${address}`).toHaveLength(sentence ? 1 : 0)
        expect(notices[0]!.body, `${kind} ${address}`).toMatch(sentence ? new RegExp(`${sentence}.*the text went to DeepSeek`) : /no other provider got the text/)
      }
    }
  })

  it.each(['the port is closed', 'the TLS handshake fails'])('when %s, the switch is recorded as a failure that sent and cost nothing', async how => {
    world.settings = { fallback_model: 'deepseek-v4-pro' }
    let address = await answering(500, {})
    if (how === 'the port is closed') await new Promise(done => servers.pop()!.close(done))
    else address = address.replace('http:', 'https:') // The server speaks no TLS.
    connect(address); release(address)
    const finish = vi.spyOn(offline.ledger, 'finish'), back = vi.spyOn(offline.budget, 'releaseNotDelivered'), kept = vi.spyOn(offline.budget, 'retainUnknownLiability')
    for (const [kind, work] of buffered) {
      for (const spy of [finish, back, kept]) spy.mockClear()
      world.outside.length = 0
      const answer = await work() as any
      expect(world.outside, kind).toMatchObject([{ host: 'api.deepseek.com' }])
      expect(finish.mock.calls.map(([outcome]: any) => [outcome.terminalStatus, outcome.errorCode ?? null]), kind)
        .toEqual([['failed', 'PROVIDER_TRANSPORT_NOT_STARTED'], ['succeeded', null]])
      expect([back.mock.calls.length, kept.mock.calls.length], kind).toEqual([1, 0])
      // What the footer of a chat answer is made from.
      if (kind === 'chat title') expect(answer.servedRuntime).toMatchObject({ provider: 'deepseek', model: 'deepseek-v4-pro',
        failedOverFrom: { reason: 'PROVIDER_TRANSPORT_NOT_STARTED' } })
    }
  })

  it('a text closed to AI while the first model was failing does not go to the fallback', async () => {
    local = { status: 500, message: 'x' }; world.settings = { fallback_model: 'deepseek-v4-pro' }
    const notices = bell(), closed = vi.fn(async () => { throw new Error('closed to AI') })
    const gateway = () => new AIModelGateway().generate({ workload: 'document.page_read', resolved_profile: profile(), recheckSource: closed,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }], runtime_context: context('document.page_read') as never })
    for (const work of [() => mail(closed), () => summary({ recheckSource: closed }), gateway]) {
      closed.mockClear(); notices.length = 0; arrived.length = 0
      await expect(work()).rejects.toThrow()
      expect(closed).toHaveBeenCalled(); expect(arrived).toHaveLength(1)
      expect(notices[0]!.body).toContain('no other provider got the text')
    }
    // Through the SDK the refusal arrives as what it is, not as a connection problem that a job would repeat.
    await expect(unwrapAIBudgetExceededError(summary({ recheckSource: closed }))).rejects.toThrow('closed to AI')
    // The other provider was never asked, so the notice does not say so.
    const off = await answering(500, {}); await new Promise(done => servers.pop()!.close(done)); connect(off); release(off)
    notices.length = 0; closed.mockClear()
    await expect(mail(closed)).rejects.toThrow('closed to AI')
    expect(closed).toHaveBeenCalledOnce()
    expect(notices[0]?.body ?? 'nothing said').not.toMatch(/tried|DeepSeek/)
    expect(world.outside).toEqual([])
  })

  it.each(['none', 'fallback_model', 'auxiliary_fallback_model'])('without a fallback at another provider nothing leaves the house, whatever fails (%s)', async setting => {
    const named = base.replace('127.0.0.1', 'model.house.internal'), off = await answering(500, {})
    await new Promise(done => servers.pop()!.close(done))
    const takesOver: string[] = { none: [], fallback_model: buffered.map(([kind]) => kind),
      auxiliary_fallback_model: ['summary', 'small chat helper'] }[setting]!
    const addresses: string[] = [named, off, `${base}?release=ended`]
    for (const [status, error] of [[500, {}], [503, {}], [400, { message: 'maximum context length' }], [401, {}], [402, {}], [403, {}], [404, {}],
      [408, {}], [429, { message: 'You exceeded your current quota', code: 'insufficient_quota' }]] as const) addresses.push(await answering(status, error))
    addresses.push(await answering(200, null)) // An answer with nothing in it.
    world.dns.set('model.house.internal', [])
    bell()
    for (const address of addresses) {
      const url = address.split('?')[0]!
      connect(url); release(url, address === url ? {} : { expires_at: new Date(Date.now() - 1) })
      if (setting !== 'none') world.settings = { [setting]: secondLocal() }
      for (const [kind, work] of each) {
        elsewhere.length = 0
        const answered = await work().then(() => true, () => false)
        expect(world.outside, `${kind} ${address}`).toEqual([])
        // The other local model really takes over where a fallback may: after an HTTP 500, not for calls with tools.
        // The setting for background tasks covers less.
        if (address === addresses[3]) expect([answered, elsewhere.length], kind).toEqual(
          takesOver.includes(kind) ? [true, 1] : [false, 0])
      }
    }
  }, 60_000)

  it('a repeat that succeeds on the same server is no news', async () => {
    const notices = bell()
    local = { status: 500, message: 'x', once: true }
    await mail()
    expect(arrived).toHaveLength(2)
    expect(notices).toEqual([])
  })
})

describe('the name of a local model is only its own', () => {
  it('a fallback with the same name at a hosted provider is that hosted provider', async () => {
    model = AT_DEEPSEEK; connect(base); local = { status: 500, message: 'x' }; world.settings = { fallback_model: AT_DEEPSEEK }
    const notices = bell()
    for (const [kind, work] of buffered) {
      world.outside.length = 0
      await work()
      expect(world.outside, kind).toMatchObject([{ host: 'api.deepseek.com' }])
    }
    expect(notices.every(notice => notice.title.endsWith('the text went to DeepSeek'))).toBe(true)
  })

  it.each(['foss', ''])('hosted models resolve the same in every mode ("%s")', mode => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', mode)
    const plan = { ...profile(), profile: { ...profile().profile, provider: 'tokenplan', model: 'tokenplan/qwen3.8-flash' },
      capability: getCapabilityByModel('tokenplan/qwen3.8-flash')! } as ResolvedRuntimeProfile
    expect(rebindResolvedProfileToModel({ profile: plan, model: 'qwen3.8-flash' })!.profile)
      .toMatchObject({ provider: 'qwen', model: 'qwen3.8-flash' })
  })

  it('a conversation whose profile names another model still reaches the local server', async () => {
    model = AT_DEEPSEEK; connect(base); world.threadProfile = hosted('deepseek-v4-pro')
    for (const work of [chatHelper, title]) { arrived.length = 0; await work(); expect(arrived).toHaveLength(1) }
    expect(world.outside).toEqual([])
  })
})

describe('what SARA remembers about OpenAI is not about the local server', () => {
  it.each([null, 'deepseek-v4-pro'])('a billing refusal by OpenAI does not stop the local model (fallback %s)', async fallback => {
    world.settings = fallback ? { fallback_model: fallback } : null
    for (const [kind, work] of each) {
      world.billing.set('openai', { httpStatus: 402, errorStatus: null }); arrived.length = 0
      await work()
      expect(arrived, kind).toHaveLength(1)
      // Its success says nothing about OpenAI's bill either.
      expect(world.billing.has('openai'), kind).toBe(true)
    }
    expect(world.outside).toEqual([])
  })

  it('a 402 of the local server does not stop the real OpenAI key', async () => {
    local = { status: 402, message: 'odd' }
    for (const [, work] of each) await expect(work()).rejects.toThrow()
    expect([...world.billing]).toEqual([])
    const runtime = await aiModelRuntimeResolver.resolveRuntime({ tenantId: TENANT, userId: USER, overrideModel: AT_OPENAI })
    await createAIService({ tenantId: TENANT, actorUserId: USER, workload: 'x', runtimeKey: 'x', provider: 'openai', maxTokens: 9,
      resolvedProvider: 'openai', credentialId: runtime.credentialId, model: runtime.model, apiKey: runtime.apiKey, baseURL: runtime.baseURL! })
      .chatCompletion([{ role: 'user', content: 'Hi' }])
    expect(world.outside).toMatchObject([{ host: 'api.openai.com' }])
  })

  it('keeps its own slots, apart from OpenAI and from another local server', () => {
    const local = (credentialId: string) => providerMemoryName('openai', { approvedEndpointMode: 'local', credentialId })
    expect(new Set([local('a'), local('b'), providerMemoryName('openai', { credentialId: 'a' })]).size).toBe(3)
    expect(providerMemoryName('openai', { credentialId: 'a' })).toBe('openai')
  })
})

it('an ended release is reported at once, although the model is still remembered', async () => {
  const notices = bell()
  for (const [kind, work] of each) {
    release(); await work()
    release(base, { expires_at: new Date(Date.now() - 1) }); notices.length = 0; arrived.length = 0
    await expect(work(), kind).rejects.toThrow()
    expect(notices.map(notice => notice.title), kind).toEqual(['The release of the local model no longer applies'])
    expect(arrived).toEqual([])
  }
})

const CUSTOM = 'https://model.example.test:8443/v1'
function custom(url = CUSTOM) {
  connect(url)
  world.keys[0] = { ...world.keys[0], provider_name: 'foss-setup-custom', provider_type: 'openai_compatible',
    auth_mode: 'api_key', key_encrypted: 'custom-fixture', key_iv: 'i', key_salt: 's', key_tag: 't' }
  world.catalog[0] = { ...world.catalog[0], credential_provider: 'foss-setup-custom', provider_type: 'openai_compatible' }
  release(url, { forward_credentials: true })
  world.dns.set(new URL(url).hostname, ['127.0.0.1'])
}

async function memoryPass() {
  return new AIModelGateway().generate({ workload: 'chat.memory_pass', resolved_profile: profile(),
    runtime_context: context('canonical_agent.chat') as never, response_format: { type: 'json_object' },
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Remember.' }] }] })
}

async function today() {
  const { generateSystemC } = await import('./today/SystemCPrompt')
  return generateSystemC(world.db, { tenantId: TENANT, userId: USER } as never, { input_hash: 'test',
    packet: { owner_importance_text: '', sources: [], knowledge: [], limitations: [], date: '2026-12-30',
      time_zone: 'Europe/Vienna' } } as never, profile(), 'Test')
}

async function documentPage() {
  const { documentImageReader } = await import('./document-ocr/imagePageRead')
  const { persistentAIWorkloadResolver } = await import('../ai-runtime/workloads')
  const capabilities = await import('./ModelCapabilityService')
  vi.spyOn(runtimeProfileResolver, 'resolve').mockResolvedValue(profile())
  const resolved = await aiModelRuntimeResolver.resolveNamedWorkload({ tenantId: TENANT, userId: USER,
    workload: 'document.page_read', credentialMode: 'metadata' })
  const pageResolver: { resolve(input: { tenantId: string; userId: string; workload: 'document.page_read'
    credentialMode: 'metadata' }): Promise<typeof resolved> } = persistentAIWorkloadResolver
  vi.spyOn(pageResolver, 'resolve').mockResolvedValue(resolved)
  const capability = vi.spyOn(capabilities, 'getModelCapability').mockResolvedValue({ value: true } as never)
  const checkAccess = vi.fn(async () => {})
  const read = documentImageReader({ tenantId: TENANT, userId: USER, assetVersionId: USER, checkAccess })
  world.documents = true
  const result = await read({ bytes: Buffer.from('image'), mime: 'image/png', pageNumber: 1,
    tesseract: { text: '123', metadata: { uncertain_words: [] } } as never })
  expect(result.text).toBe('123')
  expect(checkAccess).toHaveBeenCalledTimes(3)
  expect(capability).toHaveBeenCalledWith(expect.objectContaining({ provider: 'foss-custom', capability: 'sees_images' }))
}

describe('operator-approved keyed text work', () => {
  beforeEach(() => { custom() })

  it.each([...each, ['notes from chat', memoryPass], ['documents', documentPage], ['Today', today],
    ['background summary', () => summary({ background: true })], ['note action', () => mail(undefined, 'notes.ai_action')]] as const)(
    '%s uses only its own server, key and price identity even when OpenAI refuses billing', async (kind, work) => {
      world.billing.set('openai', { httpStatus: 402, errorStatus: null })
      await work()
      const count = kind === 'documents' ? 2 : 1
      expect(world.custom).toEqual(Array(count).fill({ url: CUSTOM + '/chat/completions', authorized: true, model }))
      expect(world.priced).toEqual(Array(count).fill('foss-custom'))
      expect(world.billing.has('openai')).toBe(true)
      nothingLeft()
    })

  it('only transport sees the key and two same-name servers share neither slots nor profiles', async () => {
    const runtime = await resolve()
    expect(runtime.apiKey).toBe(selection())
    expect(profileModelOf(runtime)).toBe(selection())
    expect(new Set([providerMemoryName('openai', runtime), providerMemoryName('openai', { ...runtime, credentialId: USER }),
      providerMemoryName('openai', { ...runtime, approvedEndpointMode: 'local' }), 'openai']).size).toBe(4)
    world.threadProfile = hosted('deepseek-v4-pro')
    await title()
    expect(world.custom).toHaveLength(1)
    nothingLeft()
  })

  it.each(['', 'saas', 'production', 'demo'])('does not activate custom outside self-hosting (%s)', async mode => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', mode)
    for (const work of [mail, summary, memoryPass]) await expect(work()).rejects.toThrow()
    expect(world.custom).toEqual([])
    nothingLeft()
  })

  it.each(['', 'foss'])('a workspace without its own server still uses hosted OpenAI (%s)', async mode => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', mode)
    world.catalog = []; world.keys.shift(); world.policies = []
    const runtime = await aiModelRuntimeResolver.resolveRuntime({ tenantId: TENANT, userId: USER, overrideModel: AT_OPENAI })
    await createAIService({ tenantId: TENANT, actorUserId: USER, provider: 'openai', resolvedProvider: runtime.provider_name,
      credentialId: runtime.credentialId, model: runtime.model, apiKey: runtime.apiKey, baseURL: runtime.baseURL!, maxTokens: 10 })
      .chatCompletion([{ role: 'user', content: 'Test' }])
    expect(world.outside).toMatchObject([{ host: 'api.openai.com' }])
    expect(world.priced).toEqual(['openai'])
    expect(world.custom).toEqual([])
  })

  it.each(['http', 'tenant', 'port', 'path', 'ip', 'expired', 'keyless policy', 'disabled'])(
    'refuses a mismatched release (%s) before dispatch or fallback', async mismatch => {
      world.settings = { fallback_model: 'deepseek-v4-pro' }
      if (mismatch === 'http') custom(CUSTOM.replace('https:', 'http:'))
      if (mismatch === 'tenant') world.policies[0].tenant_id = USER
      if (mismatch === 'port') world.policies[0].port = '443'
      if (mismatch === 'path') world.policies[0].path_prefix = '/'
      if (mismatch === 'ip') world.policies[0].pinned_addresses = ['127.0.0.2']
      if (mismatch === 'expired') world.policies[0].expires_at = new Date(0)
      if (mismatch === 'keyless policy') world.policies[0].forward_credentials = false
      if (mismatch === 'disabled') world.policies[0].enabled = false
      for (const work of [mail, summary, () => summary({ tools: true })]) {
        await refused(work, /operator-approved workspace policy|address changed outside approved policy/)
      }
      expect(world.custom).toEqual([])
      nothingLeft()
    })

  it('does not forward a key to another address, model or redirect', async () => {
    for (const more of [{ url: other }, { url: 'https://api.openai.com/v1' }, { model: 'other' }])
      await refused(() => summary({ ...more, tools: true }), /released address|selected local model/)
    expect(world.custom).toEqual([])
    redirect = true
    for (const work of [mail, () => summary({ tools: true })]) await refused(work, /redirect rejected/)
    expect(world.custom.length).toBeGreaterThanOrEqual(2)
    expect(world.custom.every(call => call.url === CUSTOM + '/chat/completions')).toBe(true)
    nothingLeft()
  })

  it('a keyed refusal affects neither hosted billing nor the key of the configured fallback', async () => {
    model = AT_DEEPSEEK; custom()
    world.settings = { fallback_model: AT_DEEPSEEK }
    local = { status: 402, message: 'refused' }
    const notices = bell()
    await mail()
    expect(world.custom).toHaveLength(1)
    expect(world.billing.size).toBe(0)
    expect(world.outside).toMatchObject([{ host: 'api.deepseek.com' }])
    expect(world.sentCustomKeyOutside).toBe(false)
    expect(notices[0]?.title).toContain('the text went to DeepSeek')
    expect(JSON.stringify(notices)).not.toMatch(/OpenAI|no key/)
  })

  it('reports the keyed fallback by host, even with OpenAI billing blocked', async () => {
    const [key] = world.keys, [entry] = world.catalog, [policy] = world.policies
    connect(base); release()
    const id = '9d7570b1-4f1d-4eb3-b8df-f05adf5c3819'
    const selected = buildChatModelSelection({ credentialId: id, provider: 'openai',
      protocol: 'openai_chat_completions', nativeModel: model }).selectionModel
    world.keys.push({ ...key, id }); world.catalog.push({ ...entry, credential_id: id, selection_model: selected })
    world.policies.push(policy)
    world.settings = { fallback_model: selected }
    world.billing.set('openai', { httpStatus: 402, errorStatus: null })
    local = { status: 500, message: 'error' }
    const notices = bell()
    await summary()
    expect(world.custom).toMatchObject([{ authorized: true }])
    expect(notices[0]?.title).toContain('model.example.test:8443')
    expect(world.outside).toEqual([])
  })

  it('reports the correct renewal command for an expired release, also after catalog removal', async () => {
    const notices = bell()
    await mail()
    world.policies = []
    await expect(mail()).rejects.toThrow()
    world.catalog = []; world.epoch++
    await expect(mail()).rejects.toThrow()
    expect(notices).toHaveLength(2)
    for (const notice of notices) {
      expect(notice.body).toContain('authorize-provider custom')
      expect(notice.de).toContain('authorize-provider custom')
    }
    expect(world.custom).toHaveLength(1)
    nothingLeft()
  })

  it('a 401 never suggests a keyless server or a hosted key issue', async () => {
    const notices = bell()
    local = { status: 401, message: 'denied' }
    for (const work of [mail, () => summary({ tools: true })]) await expect(work()).rejects.toThrow()
    expect(notices).toHaveLength(2)
    for (const [input] of vi.mocked(notificationService.notifyProviderKeyIssue).mock.calls) {
      expect(input.metadata.provider).toBe('foss-custom')
      expect(input.credentialId).toBe(LOCAL)
    }
    for (const notice of notices) {
      expect(notice.body).toContain('refused access')
      expect(JSON.stringify(notice)).not.toMatch(/OpenAI|no key|keinen Schlüssel/)
    }
    nothingLeft()
  })

  it('rechecks source access before a fallback gets any text', async () => {
    world.settings = { fallback_model: 'deepseek-v4-pro' }
    local = { status: 500, message: 'error' }
    const closed = vi.fn(async () => { throw new Error('closed to AI') })
    await expect(mail(closed)).rejects.toThrow('closed to AI')
    expect(closed).toHaveBeenCalledOnce()
    expect(world.custom).toHaveLength(1)
    nothingLeft()
  })
})
