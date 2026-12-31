import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Kysely } from 'kysely'

import type { Database } from '../config/database'
import { KnowledgeGenerationService } from './KnowledgeGenerationService'

const { createCompletion, transport } = vi.hoisted(() => ({ createCompletion: vi.fn(), transport: vi.fn() }))

vi.mock('openai', () => ({
  default: class OpenAITestClient {
    readonly chat = { completions: { create: createCompletion } }
  },
}))
vi.mock('./TenantProviderTransport', () => ({ createProtectedProviderFetch: (options: unknown) => { transport(options); return vi.fn() } }))
vi.mock('./KnowledgeEmbeddingService', () => ({
  getKnowledgeEmbeddingService: () => ({ generateAndStoreForRecord: vi.fn() }),
}))
vi.mock('./KnowledgeRecordService', () => ({
  KnowledgeRecordService: class KnowledgeRecordServiceTestDouble {},
}))

/** `buildArtifact` never queries in these tests: the client and the collaborators are doubles. */
const db = {} as unknown as Kysely<Database>

const runtimeSettings = {
  fallbackModel: null,
  auxiliaryFallbackModel: null,
  knowledgeGenerationTemperature: 0,
  knowledgeGenerationMaxTokens: 4_096,
  knowledgeGenerationEnabled: true,
  knowledgeEmbeddingsEnabled: false,
  knowledgeEmbeddingProviderName: null,
  knowledgeEmbeddingModel: null,
  voiceInputModel: null,
  source: 'product_default' as const,
}

/**
 * Drives the private `buildArtifact` directly: it owns the raw `chat.completions.create` this
 * suite is about, and reaching it through `refreshEntity` would need the whole entity-collection
 * query path that says nothing about the request body.
 */
async function buildArtifact(provider: string, model: string, visible?: () => Promise<boolean>) {
  const service = new KnowledgeGenerationService(db, {
    resolveRuntimeSettings: async () => runtimeSettings,
  } as never)
  if (visible) Object.assign(service, { isContactAiSourceVisible: visible })
  await (
    service as unknown as {
      buildArtifact(input: Record<string, unknown>): Promise<unknown>
    }
  ).buildArtifact({
    tenantId: '10000000-0000-4000-8000-000000000001',
    userId: '20000000-0000-4000-8000-000000000001',
    sourceHash: 'hash',
    context: {
      recordType: 'note',
      generationMode: 'auto',
      title: 'title',
      statusText: null,
      rawText: 'raw text',
      language: 'en',
      links: [],
      evidence: [],
    },
    selectedModel: model,
    generationAuth: {
      apiKey: 'test-key',
      baseURL: 'https://provider.test/v1',
      credentialId: 'cred-1',
      providerType: 'openai',
      providerName: provider,
      model,
    },
    runtimeSettings,
    ...(visible ? { contactId: '30000000-0000-4000-8000-000000000001' } : {}),
  })
  return createCompletion.mock.calls[0][0] as Record<string, unknown>
}

beforeEach(() => {
  createCompletion.mockReset()
  createCompletion.mockResolvedValue({
    choices: [{ message: { content: '{"summary_short":"s","summary_long":"l"}' } }],
  })
})

describe('KnowledgeGenerationService thinking control', () => {
  it('sends enable_thinking:false for a Qwen model, which thinks by default', async () => {
    expect(await buildArtifact('qwen', 'qwen3.8-flash')).toHaveProperty('enable_thinking', false)
  })

  it('sends the disabled thinking object for a DeepSeek model', async () => {
    const request = await buildArtifact('deepseek', 'deepseek-v4-flash')
    expect(request).toMatchObject({ thinking: { type: 'disabled' } })
    expect(request).not.toHaveProperty('enable_thinking')
  })

  it('omits every thinking parameter for a model that declares no location', async () => {
    const request = await buildArtifact('deepseek', 'deepseek-chat')
    expect(request).not.toHaveProperty('thinking')
    expect(request).not.toHaveProperty('enable_thinking')
  })
})

it('hands its contact check to the transport for a retry or a fallback', async () => {
  const visible = vi.fn(async () => true)
  createCompletion.mockResolvedValue({ choices: [{ message: { content: '{}' } }] })
  await buildArtifact('openai', 'gpt-x', visible).catch(() => undefined)
  const { recheckSource } = transport.mock.calls.at(-1)![0]
  await expect(recheckSource()).resolves.toBeUndefined()
  visible.mockResolvedValue(false)
  await expect(recheckSource()).rejects.toThrow('KNOWLEDGE_SOURCE_WITHDRAWN')
})
