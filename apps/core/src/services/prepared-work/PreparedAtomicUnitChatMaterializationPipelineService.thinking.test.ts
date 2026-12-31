import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { OpenAIChatAtomicUnitSemanticExtractor } from './PreparedAtomicUnitChatMaterializationPipelineService'

const { createCompletion, resolveWorkload } = vi.hoisted(() => ({
  createCompletion: vi.fn(),
  resolveWorkload: vi.fn(),
}))

vi.mock('openai', () => ({
  default: class OpenAITestClient {
    readonly chat = { completions: { create: createCompletion } }
  },
}))
vi.mock('../TenantProviderTransport', () => ({ createProtectedProviderFetch: () => vi.fn() }))

/** The extractor never queries in these tests: the resolver and the client are doubles. */
const db = {} as unknown as Kysely<Database>

async function extract(provider: string, model: string) {
  resolveWorkload.mockResolvedValue({
    execution: {
      provider_name: provider,
      model,
      apiKey: 'test-key',
      baseURL: 'https://provider.test/v1',
      credentialId: 'cred-1',
    },
  })
  await new OpenAIChatAtomicUnitSemanticExtractor(db, {
    resolve: resolveWorkload,
  } as never).extract({
    tenantId: '10000000-0000-4000-8000-000000000001',
    requestedByUserId: '20000000-0000-4000-8000-000000000001',
    threadId: '30000000-0000-4000-8000-000000000001',
    turnId: '40000000-0000-4000-8000-000000000001',
    runId: '50000000-0000-4000-8000-000000000001',
    userMessageId: '60000000-0000-4000-8000-000000000001',
    userMessage: 'user message',
    userMessageStatedAt: '2026-09-05T12:00:00.000Z',
    context: [],
  })
  return createCompletion.mock.calls[0][0] as Record<string, unknown>
}

beforeEach(() => {
  createCompletion.mockReset()
  resolveWorkload.mockReset()
  createCompletion.mockResolvedValue({
    choices: [
      {
        message: {
          content: JSON.stringify({
            source_message_id: '60000000-0000-4000-8000-000000000001',
            source_quote: 'user message',
            source_attribution: 'user_explicit',
            abstain: true,
            proposals: [],
            abstention_reason: 'NO_SOURCE_ASSERTION',
          }),
        },
        finish_reason: 'stop',
      },
    ],
  })
})

describe('OpenAIChatAtomicUnitSemanticExtractor thinking control', () => {
  it('sends enable_thinking:false for a Qwen model, which thinks by default', async () => {
    expect(await extract('qwen', 'qwen3.8-flash')).toHaveProperty('enable_thinking', false)
  })

  it('sends the disabled thinking object for a DeepSeek model', async () => {
    const request = await extract('deepseek', 'deepseek-v4-flash')
    expect(request).toMatchObject({ thinking: { type: 'disabled' } })
    expect(request).not.toHaveProperty('enable_thinking')
  })

  it('omits every thinking parameter for a model that declares no location', async () => {
    const request = await extract('deepseek', 'deepseek-chat')
    expect(request).not.toHaveProperty('thinking')
    expect(request).not.toHaveProperty('enable_thinking')
  })
})
