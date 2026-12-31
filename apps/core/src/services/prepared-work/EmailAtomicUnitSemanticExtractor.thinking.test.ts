import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { OpenAIEmailAtomicUnitProvider } from './EmailAtomicUnitSemanticExtractor'

const { createCompletion } = vi.hoisted(() => ({ createCompletion: vi.fn() }))

vi.mock('openai', () => ({
  default: class OpenAITestClient {
    readonly chat = { completions: { create: createCompletion } }
  },
}))
vi.mock('../TenantProviderTransport', () => ({ createProtectedProviderFetch: () => vi.fn() }))
vi.mock('../../ai-runtime/usage/ProviderAttemptAccounting', () => ({
  ProviderAttemptAccounting: class ProviderAttemptAccountingTestDouble {},
}))

/** The provider never queries in these tests: the transport and the client are doubles. */
const db = {} as unknown as Kysely<Database>

async function invoke(provider: string, model: string) {
  const result = await new OpenAIEmailAtomicUnitProvider(db).invoke({
    tenantId: '10000000-0000-4000-8000-000000000001',
    actorUserId: '20000000-0000-4000-8000-000000000001',
    preparedJobId: '30000000-0000-4000-8000-000000000001',
    logicalRequestId: '40000000-0000-4000-8000-000000000001',
    runtime: {
      apiKey: 'test-key',
      baseURL: 'https://provider.test/v1',
      providerName: provider,
      model,
      credentialId: 'cred-1',
    },
    systemPrompt: 'system',
    userPrompt: 'user',
    maxTokens: 4_096,
    timeoutMs: 60_000,
  })
  expect(result.finishReason).toBe('stop')
  return createCompletion.mock.calls[0][0] as Record<string, unknown>
}

beforeEach(() => {
  createCompletion.mockReset()
  createCompletion.mockResolvedValue({
    choices: [{ message: { content: '{"abstain":true}' }, finish_reason: 'stop' }],
  })
})

describe('OpenAIEmailAtomicUnitProvider thinking control', () => {
  it('sends enable_thinking:false for a Qwen model, which thinks by default', async () => {
    expect(await invoke('qwen', 'qwen3.8-flash')).toHaveProperty('enable_thinking', false)
  })

  it('sends the disabled thinking object for a DeepSeek model', async () => {
    const request = await invoke('deepseek', 'deepseek-v4-flash')
    expect(request).toMatchObject({ thinking: { type: 'disabled' } })
    expect(request).not.toHaveProperty('enable_thinking')
  })

  it('omits every thinking parameter for a model that declares no location', async () => {
    const request = await invoke('deepseek', 'deepseek-chat')
    expect(request).not.toHaveProperty('thinking')
    expect(request).not.toHaveProperty('enable_thinking')
  })
})
