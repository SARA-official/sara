import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  clientOptions: [] as Array<Record<string, unknown>>,
  fetchOptions: [] as Array<Record<string, any>>,
  resolveCredentialForModel: vi.fn(),
}))

vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: mocks.create } }
    constructor(options: Record<string, unknown>) {
      mocks.clientOptions.push(options)
    }
  },
}))
vi.mock('../../config/database', () => ({ getDatabase: () => ({ marker: 'db' }) }))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class {} }))
vi.mock('../../ai-runtime/usage/ProviderAttemptAccounting', () => ({
  ProviderAttemptAccounting: class {
    constructor(readonly db: unknown) {}
  },
}))
vi.mock('../AIModelRuntimeResolver', () => ({
  aiModelRuntimeResolver: { resolveCredentialForModel: mocks.resolveCredentialForModel },
}))
vi.mock('../TenantEffectiveAISettingsResolver', () => ({
  TenantEffectiveAISettingsResolver: { forDatabase: () => ({}) },
}))
vi.mock('../TenantProviderTransport', () => ({
  createProtectedProviderFetch: (options: Record<string, any>) => {
    mocks.fetchOptions.push(options)
    return 'protected-fetch'
  },
}))
vi.mock('../../ai-runtime/profiles/RuntimeProfileResolver', () => ({ runtimeProfileResolver: {} }))
vi.mock('../../ai-runtime/profiles/RuntimeProfileService', () => ({ runtimeProfileService: {} }))

import { getProviderModelCapability } from '../../ai-runtime/capabilities/modelRegistry'
import {
  AUDIO_PRESENTATION_OUTLINE_MAX_RESPONSE_BYTES,
  AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS,
  directOutlineCompletion,
} from './audioPresentationOutlineModel'

const TENANT = '00000000-0000-4000-8000-00000000000a'
const USER = '00000000-0000-4000-8000-00000000000b'
const JOB = '00000000-0000-4000-8000-0000000000aa'
const capability = getProviderModelCapability({ provider: 'qwen', model: 'qwen3.8-flash' })!

function request(profile: Record<string, unknown>, json = true) {
  return {
    tenantId: TENANT,
    userId: USER,
    jobId: JOB,
    purpose: 'outline',
    system: 'SYSTEM',
    user: 'USER',
    json,
    profile: {
      profile: {
        provider: 'qwen',
        model: 'qwen3.8-flash',
        max_tokens: null,
        temperature: null,
        thinking_enabled: false,
        reasoning_enabled: false,
        reasoning_effort: null,
        thinking_config: {},
        ...profile,
      },
      capability: getProviderModelCapability({
        provider: String(profile.provider ?? 'qwen'),
        model: String(profile.model ?? 'qwen3.8-flash'),
      })!,
    } as never,
  }
}

describe('outline request through the accounted provider transport', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.clientOptions.length = 0
    mocks.fetchOptions.length = 0
    mocks.resolveCredentialForModel.mockResolvedValue({
      provider_name: 'qwen',
      model: 'qwen3.8-flash',
      credentialId: 'cred-1',
      apiKey: 'k',
      baseURL: 'https://provider.example/v1',
    })
    mocks.create.mockResolvedValue({
      choices: [{ finish_reason: 'stop', message: { content: '{"slides":[]}' } }],
      usage: {
        prompt_tokens: 1480,
        completion_tokens: 900,
        total_tokens: 2380,
        completion_tokens_details: { reasoning_tokens: 0 },
      },
    })
  })

  it('has the model record this test relies on', () => {
    expect(capability).toMatchObject({ thinkingParamLocation: 'enable_thinking' })
  })

  it('sends one request with its own ten-minute deadline, thinking off, no output cap, linked to the job', async () => {
    const answer = await directOutlineCompletion(request({}))

    expect(answer).toMatchObject({
      text: '{"slides":[]}',
      stop_reason: 'final',
      model: 'qwen3.8-flash',
      usage: { input_tokens: 1480, output_tokens: 900, reasoning_tokens: 0, total_tokens: 2380 },
    })
    expect(mocks.resolveCredentialForModel).toHaveBeenCalledWith({
      userId: USER,
      tenantId: TENANT,
      model: 'qwen3.8-flash',
      maxTokens: undefined,
    })
    // The deadline of this process, not the 120 s every gateway call gets.
    expect(AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS).toBe(10 * 60_000)
    expect(mocks.clientOptions[0]).toMatchObject({
      timeout: AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS,
      maxRetries: 0,
      fetch: 'protected-fetch',
    })
    expect(mocks.fetchOptions[0]).toMatchObject({
      tenantId: TENANT,
      timeoutMs: AUDIO_PRESENTATION_OUTLINE_REQUEST_TIMEOUT_MS,
      maxBytes: AUDIO_PRESENTATION_OUTLINE_MAX_RESPONSE_BYTES,
      // Usage, cost and budget: the accounting boundary, with the job on every row.
      accounting: {
        actorUserId: USER,
        workload: 'agent.execution',
        runtimeKey: 'canonical_agent.chat',
        lane: 'audio.presentation',
        provider: 'qwen',
        model: 'qwen3.8-flash',
        credentialId: 'cred-1',
        jobId: JOB,
      },
    })
    expect(mocks.fetchOptions[0]!.accountingBoundary).toMatchObject({ db: { marker: 'db' } })

    const body = mocks.create.mock.calls[0]![0]
    expect(body).toMatchObject({
      model: 'qwen3.8-flash',
      messages: [
        { role: 'system', content: 'SYSTEM' },
        { role: 'user', content: 'USER' },
      ],
      response_format: { type: 'json_object' },
      // The switch is on the wire: an explicit false, not an omission the provider reads as on.
      enable_thinking: false,
    })
    expect(body).not.toHaveProperty('thinking_budget')
    // No cap of SARA's own: the field is sent only when the profile or the provider demands it.
    if (capability.omittedMaxTokens === 'model_maximum' || capability.omittedMaxTokens === undefined) {
      expect(body).not.toHaveProperty('max_tokens')
    } else {
      expect(body.max_tokens).toBe(capability.maxOutputTokens)
    }
  })

  it('puts a chosen thinking level and the owner limit of the profile on the wire', async () => {
    await directOutlineCompletion(
      request({ thinking_enabled: true, thinking_config: { thinking_budget: 4096 }, max_tokens: 9000 })
    )
    const body = mocks.create.mock.calls[0]![0]
    expect(body).toMatchObject({ enable_thinking: true, thinking_budget: 4096, max_tokens: 9000 })
  })

  it('keeps the Token Plan selection ID for credentials and uses its native ID for the provider and accounting', async () => {
    mocks.resolveCredentialForModel.mockResolvedValue({
      provider_name: 'tokenplan',
      model: 'tokenplan/deepseek-v4.1-flash',
      credentialId: 'tokenplan-cred',
      apiKey: 'k',
      baseURL: 'https://provider.example/v1',
    })
    const answer = await directOutlineCompletion(
      request({ provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash' })
    )

    expect(mocks.resolveCredentialForModel).toHaveBeenCalledWith({
      tenantId: TENANT,
      userId: USER,
      model: 'tokenplan/deepseek-v4.1-flash',
      maxTokens: undefined,
    })
    expect(mocks.create.mock.calls[0]![0]).toMatchObject({
      model: 'deepseek-v4.1-flash',
      enable_thinking: false,
      max_tokens: 24_576,
    })
    expect(mocks.fetchOptions[0]).toMatchObject({
      tenantId: TENANT,
      accounting: {
        actorUserId: USER,
        provider: 'tokenplan',
        model: 'deepseek-v4.1-flash',
        credentialId: 'tokenplan-cred',
        jobId: JOB,
      },
    })
    expect(answer.model).toBe('deepseek-v4.1-flash')
  })

  it('uses the measured Token Plan budget for repair too, respects owner limits and leaves other purposes unchanged', async () => {
    mocks.resolveCredentialForModel.mockResolvedValue({
      provider_name: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash',
      credentialId: 'tokenplan-cred', apiKey: 'k', baseURL: 'https://provider.example/v1',
    })
    const profile = { provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash' }
    await directOutlineCompletion({ ...request(profile), purpose: 'repair' })
    expect(mocks.create.mock.lastCall![0].max_tokens).toBe(24_576)
    await directOutlineCompletion(request({ ...profile, max_tokens: 9000 }))
    expect(mocks.create.mock.lastCall![0].max_tokens).toBe(9000)
    for (const purpose of ['facts', 'summary', 'shorten', 'fit_repair', 'condense']) {
      await directOutlineCompletion({ ...request(profile), purpose })
      expect(mocks.create.mock.lastCall![0]).not.toHaveProperty('max_tokens')
    }
  })

  it('asks for plain text when it condenses, and reports a cut-off answer as cut off', async () => {
    mocks.create.mockResolvedValue({
      choices: [{ finish_reason: 'length', message: { content: 'halb' } }],
      usage: { prompt_tokens: 5, completion_tokens: 5 },
    })
    const answer = await directOutlineCompletion(request({}, false))
    expect(mocks.create.mock.calls[0]![0]).not.toHaveProperty('response_format')
    expect(answer).toMatchObject({ text: 'halb', stop_reason: 'length' })
  })
})
