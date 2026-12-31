import { expect, it, vi } from 'vitest'
const generate = vi.hoisted(() => vi.fn())
vi.mock('../../ai-runtime/gateway', () => ({ AIModelGateway: class { generate = generate } }))
vi.mock('../../ai-runtime/profiles', () => ({ runtimeProfileResolver: { resolve: async () => ({ source: 'binding', profile: { provider: 'openai' } }) } }))
vi.mock('../../ai-runtime/workloads', () => ({ persistentAIWorkloadResolver: { resolve: async () => ({ metadata: { provider_name: 'openai' }, execution: {} }) } }))
import { documentImageReader } from './imagePageRead'

it('hands its access check over for a retry or a fallback, for the picture and for the merge', async () => {
  generate.mockResolvedValueOnce({ stop_reason: 'final', final_text: '{"text":"TEST","uncertain":[]}' })
    .mockResolvedValueOnce({ stop_reason: 'final', final_text: '{"text":"TEST","semantic_disagreements":[]}' })
  const checkAccess = vi.fn(async () => undefined)
  await documentImageReader({ tenantId: 't', userId: 'u', assetVersionId: 'v', checkAccess })({ bytes: Buffer.from('x'), mime: 'image/png',
    pageNumber: 1, tesseract: { text: 'TEST', metadata: { uncertain_words: [] } } as never })
  expect(generate.mock.calls.map(([input]) => input.recheckSource)).toEqual([checkAccess, checkAccess])
})
