import { expect, it, vi } from 'vitest'
import { ProviderAttemptAccounting } from '../ProviderAttemptAccounting'
import { documentImageReader } from '../../../services/document-ocr/imagePageRead'
import {
  getProviderBudgetSource, providerBudgetSourceFields, providerBudgetSourceFromJob, withProviderBudgetSource,
} from './ProviderBudgetSourceContext'

const generate = vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://127.0.0.1:1/unit'
  return vi.fn()
})
vi.mock('../../gateway', () => ({ AIModelGateway: class { generate = generate } }))
vi.mock('../../profiles', () => ({ runtimeProfileResolver: { resolve: async () => ({ profile: { provider: 'fixture' } }) } }))
vi.mock('../../workloads', () => ({ persistentAIWorkloadResolver: { resolve: async () => ({ metadata: { provider_name: 'fixture' } }) } }))
vi.mock('../../../services/ModelCapabilityService', () => ({ getModelCapability: vi.fn() }))

const tenantId = '51000000-0000-4000-8000-000000000001'
const threadId = '51000000-0000-4000-8000-000000000002'
const messageId = '51000000-0000-4000-8000-000000000003'
const runId = '51000000-0000-4000-8000-000000000004'

it('carries upload ownership into both page readings and the subsequent embedding without claiming unrelated jobs', async () => {
  const upload = withProviderBudgetSource({ tenantId, threadId }, () => providerBudgetSourceFields(tenantId))
  expect(upload).toEqual({ budget_source_thread_id: threadId })
  const read = documentImageReader({ tenantId, userId: 'reader', assetVersionId: 'page', checkAccess: async () => {} })
  const page = { bytes: Buffer.from('page'), mime: 'image/png', pageNumber: 1,
    tesseract: { text: 'page', metadata: { uncertain_words: [] } } } as unknown as Parameters<typeof read>[0]
  generate.mockImplementation(async ({ runtime_context }) => ({
    stop_reason: 'final', provider: 'fixture', model: 'image',
    final_text: runtime_context.metadata.phase === 'image_read'
      ? '{"text":"page","uncertain":[]}' : '{"text":"page","semantic_disagreements":[]}',
  }))
  const next = await withProviderBudgetSource(providerBudgetSourceFromJob(tenantId, upload), async () => {
    await read(page)
    expect(getProviderBudgetSource('other')).toBeUndefined()
    return providerBudgetSourceFields(tenantId)
  })
  await read(page)
  expect(generate.mock.calls.map(([input]) => input.runtime_context.thread_id)).toEqual([threadId, threadId, undefined, undefined])
  const start = vi.fn(async () => ({ duplicate: false }))
  const accounting = new ProviderAttemptAccounting({} as never, {
    ledger: { start, finish: vi.fn(async () => ({ duplicate: false })) } as never,
    budget: { reserve: async () => ({ configured: false, enforcementActive: false, reservations: [] }),
      settleActual: async () => [] } as never, budgetRequired: () => false,
  })
  const embed = () => accounting.execute({ tenantId, servicePrincipal: 'prepared-embedding',
    workload: 'prepared.chunk_embedding', runtimeKey: 'prepared.embedding.chunk', lane: 'embedding',
    provider: 'openai', model: 'fixture', protocol: 'openai_embeddings', endpoint: 'https://example.test/embeddings',
    timeoutMs: 10000, execute: async () => ({ value: 'ok', response: new Response(null, { status: 200 }),
      usagePayload: { usage: { prompt_tokens: 4, total_tokens: 4 } } }) })
  await withProviderBudgetSource(providerBudgetSourceFromJob(tenantId, next), embed)
  await withProviderBudgetSource({ tenantId, threadId, messageId, runId }, async () => {
    const restored = providerBudgetSourceFromJob(tenantId, providerBudgetSourceFields(tenantId))
    await withProviderBudgetSource(restored, embed)
    await withProviderBudgetSource(providerBudgetSourceFromJob(tenantId, {}), embed)
  })
  expect(start).toHaveBeenNthCalledWith(1, expect.objectContaining({ threadId }))
  expect(start).toHaveBeenNthCalledWith(2, expect.objectContaining({ threadId, messageId, runId, runAttributionOnly: true }))
  expect(start).toHaveBeenNthCalledWith(3, expect.objectContaining({ threadId: null, messageId: null, runId: null }))
})
