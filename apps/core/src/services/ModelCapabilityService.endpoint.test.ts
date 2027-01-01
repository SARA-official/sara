import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAIChatCompletionsAdapter } from '../ai-runtime/adapters/OpenAIChatCompletionsAdapter'
import { buildChatModelSelection, getCapabilityByModel } from '../ai-runtime/capabilities/modelRegistry'
import { resolveRequestOutputLimit } from '../ai-runtime/capabilities/outputLimit'
import { testResolvedProfile } from '../ai-runtime/testHelpers'
import { RuntimeProfileService } from '../ai-runtime/profiles/RuntimeProfileService'
import type { ResolvedRuntimeProfile } from '../ai-runtime/profiles'
import { ownServerThinkingOff, withEndpointModelFacts } from './ModelCapabilityService'
import { systemCPacketBudget } from './today/SystemCService'

const tenantId = '33200000-0000-4000-8000-000000000001'
const credentialId = '33200000-0000-4000-8000-000000000002'
const selection = buildChatModelSelection({ credentialId, provider: 'openai', protocol: 'openai_chat_completions',
  nativeModel: 'qwen3:0.6b' }).selectionModel

/** What the model list of the server stated, as the catalog snapshot stores it. */
const catalog = (maximum: number) => ({ version: 1, credential_id: credentialId, status: 'ready',
  checked_at: '2026-12-31T19:00:00.000Z', listed_at: '2026-12-31T19:00:00.000Z', models: [{ id: 'qwen3:0.6b', name: 'qwen3:0.6b',
    modality: 'text', max_output_tokens: maximum, effort_levels: null, effort_default: null,
    capabilities: { sees_images: null, tools: true, context_window: null, thinking: null } }] })

/** Answers the reads: the workspace's own-server keys, the latest observation of each capability and the model list. */
function observedDb(facts: Record<string, { value: unknown; evidenceRef: string }>, maximum?: number) {
  return { selectFrom: () => {
    let capability = '', latestPerModel = false
    const query: Record<string, unknown> = {}
    Object.assign(query, {
      select: () => query, orderBy: () => query, limit: () => query,
      distinctOn: () => { latestPerModel = true; return query },
      where: (column: unknown, _operator: unknown, value: unknown) => { if (column === 'capability') capability = String(value); return query },
      execute: async () => !latestPerModel ? [{ id: credentialId, auth_mode: 'none' }]
        : maximum ? [{ model: credentialId, value_json: catalog(maximum) }] : [],
      executeTakeFirst: async () => facts[capability] && { value_json: facts[capability]!.value, source: 'api',
        observed_at: new Date('2026-12-31T19:00:00Z'), evidence_ref: facts[capability]!.evidenceRef },
    })
    return query
  } } as never
}

describe('facts of a model on the own server', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('gives Today the observed window of the selected model', async () => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    const capability = await withEndpointModelFacts(tenantId, getCapabilityByModel(selection)!,
      observedDb({ context_window: { value: 32_768, evidenceRef: 'http://127.0.0.1:11434/api/ps' } }))
    expect(systemCPacketBudget({ capability, profile: { provider: 'openai', model: selection,
      thinking_enabled: false, runtime_flags: {} } } as unknown as ResolvedRuntimeProfile).model_window).toBe(32_768)
  })

  it('never asks for a longer answer than the observed window or the stated maximum', async () => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    const window = { context_window: { value: 32_768, evidenceRef: 'http://127.0.0.1:11434/api/ps' } }
    for (const [maximum, sent] of [[undefined, 32_768], [8_192, 8_192]] as const) {
      const capability = await withEndpointModelFacts(tenantId, getCapabilityByModel(selection)!, observedDb(window, maximum))
      expect(resolveRequestOutputLimit({ explicit: 393_216, capability }).maxTokens).toBe(sent)
      expect(resolveRequestOutputLimit({ explicit: 500, capability }).maxTokens).toBe(500)
    }
  })

  it('shows the settings the observed window and the stated maximum', async () => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    const db = observedDb({ context_window: { value: 32_768, evidenceRef: 'http://127.0.0.1:11434/api/ps' } }, 8_192)
    const [shown] = await new RuntimeProfileService(db).enrichObservedProfiles([{ id: 'p', tenant_id: tenantId,
      profile_key: 'default.fast_chat', label: 'Chat', provider: 'openai', model: selection, protocol: 'openai_chat_completions',
      is_enabled: true, is_system: false, max_tokens: null, temperature: null, top_p: null, presence_penalty: null,
      frequency_penalty: null, response_format: {}, reasoning_enabled: false, reasoning_effort: null, thinking_enabled: false,
      thinking_config: {}, tool_mode: 'auto', runtime_flags: {} } as never])
    expect(shown?.context_budget_resolution.context_window_tokens).toBe(32_768)
    expect(shown?.capability?.maxOutputTokens).toBe(8_192)
  })

  it('tells a call without a resolved profile the same switch', async () => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    const thinking = observedDb({ thinking: { value: true, evidenceRef: 'http://127.0.0.1:11434/api/show' } })
    expect(await ownServerThinkingOff(tenantId, credentialId, 'qwen3:0.6b', thinking)).toEqual({ reasoning_effort: 'none' })
    vi.unstubAllEnvs()
    expect(await ownServerThinkingOff(tenantId, credentialId, 'qwen3:0.6b', null as never)).toEqual({})
  })

  it('switches thinking off on an Ollama model in the words its /v1 path understands, and leaves on alone', async () => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    const capability = await withEndpointModelFacts(tenantId, getCapabilityByModel(selection)!,
      observedDb({ thinking: { value: true, evidenceRef: 'http://127.0.0.1:11434/api/show' } }))
    const sent = (thinking_enabled: boolean) => new OpenAIChatCompletionsAdapter().buildInitialRequest({
      profile: testResolvedProfile({ provider: 'openai', model: selection, protocol: 'openai_chat_completions',
        thinking_enabled }, capability),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], tools: [], tool_mode: 'none',
      runtime_context: { tenant_id: tenantId, runtime_key: 'canonical_agent.chat', lane: 'chat' },
    } as never).request
    expect(sent(false).reasoning_effort).toBe('none')
    expect(sent(true)).not.toHaveProperty('reasoning_effort')
  })

  it('leaves another server with a thinking model as it was', async () => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    const capability = await withEndpointModelFacts(tenantId, getCapabilityByModel(selection)!,
      observedDb({ thinking: { value: true, evidenceRef: 'http://127.0.0.1:8000/v1/models' } }))
    expect(capability).toMatchObject({ supportsThinking: false, thinkingParamLocation: 'none' })
  })

  it('reads nothing and changes nothing outside a self-hosted installation', async () => {
    const capability = getCapabilityByModel(selection)!
    expect(await withEndpointModelFacts(tenantId, capability, null as never)).toBe(capability)
  })
})
