import { describe, expect, it, vi } from 'vitest'
import type { AccountedDeferredProviderAttemptHandle } from './ProviderAttemptAccounting'
import {
  ProviderManagedBatchAccounting,
  type ProviderManagedBatchContext,
} from './ProviderManagedBatchAccounting'

const TENANT = '11111111-1111-4111-8111-111111111111'
const FIRST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SECOND = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const context: ProviderManagedBatchContext = {
  tenantId: TENANT,
  actorUserId: '22222222-2222-4222-8222-222222222222',
  servicePrincipal: 'knowledge-embedding-batch',
  logicalRequestId: 'embedding-batch:segment-a',
  workload: 'knowledge.embedding.batch',
  runtimeKey: 'knowledge.embedding.batch',
  lane: 'embedding-batch-item',
  provider: 'openai',
  model: 'text-embedding-3-small',
  credentialId: '33333333-3333-4333-8333-333333333333',
  protocol: 'openai_embeddings_batch_item',
  endpoint: 'https://api.openai.com/v1/embeddings',
  timeoutMs: 86_400_000,
}

function handle(attemptId: string): AccountedDeferredProviderAttemptHandle {
  return {
    attemptId,
    tenantId: TENANT,
    startedAt: new Date('2026-07-22T10:00:00.000Z'),
    itemCount: 1n,
    requestCount: null,
    streamRequested: false,
  }
}

describe('ProviderManagedBatchAccounting', () => {
  it('reserves every item before acceptance without persisting request content', async () => {
    const accounting = {
      openDeferred: vi
        .fn()
        .mockResolvedValueOnce(handle(FIRST))
        .mockResolvedValueOnce(handle(SECOND)),
      completeDeferred: vi.fn(async () => undefined),
      failDeferred: vi.fn(async () => undefined),
    }
    const service = new ProviderManagedBatchAccounting(accounting as any)

    await service.reserveItems(context, [
      {
        id: FIRST,
        startedAt: new Date('2026-07-22T10:00:00.000Z'),
        serializedProviderRequest: JSON.stringify({ input: 'private first input' }),
      },
      {
        id: SECOND,
        startedAt: new Date('2026-07-22T10:00:01.000Z'),
        serializedProviderRequest: JSON.stringify({ input: 'private second input' }),
      },
    ])

    expect(accounting.openDeferred).toHaveBeenCalledTimes(2)
    const durablePayload = JSON.stringify(accounting.openDeferred.mock.calls, (_key, value) =>
      typeof value === 'bigint' ? value.toString() : value
    )
    expect(durablePayload).not.toContain('private first input')
    expect(durablePayload).not.toContain('private second input')
    expect(accounting.openDeferred).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId: FIRST,
        idempotencyKey: `provider-batch-item:${FIRST}`,
        batchItemId: FIRST,
        reservationEstimate: expect.objectContaining({
          sku: 'input_tokens',
          unit: 'token',
          complete: true,
        }),
      })
    )
  })

  it('releases already reserved items when a later item is denied before batch acceptance', async () => {
    const firstHandle = handle(FIRST)
    const denied = new Error('budget denied')
    const accounting = {
      openDeferred: vi.fn().mockResolvedValueOnce(firstHandle).mockRejectedValueOnce(denied),
      completeDeferred: vi.fn(async () => undefined),
      failDeferred: vi.fn(async () => undefined),
    }
    const service = new ProviderManagedBatchAccounting(accounting as any)

    await expect(
      service.reserveItems(context, [
        { id: FIRST, startedAt: new Date(), serializedProviderRequest: '{}' },
        { id: SECOND, startedAt: new Date(), serializedProviderRequest: '{}' },
      ])
    ).rejects.toBe(denied)
    expect(accounting.failDeferred).toHaveBeenCalledWith(
      firstHandle,
      expect.objectContaining({ code: 'PROVIDER_CANCELLED_BEFORE_TRANSPORT' })
    )
  })

  it('maps success and failure evidence to the original durable item attempt', async () => {
    const accounting = {
      openDeferred: vi.fn(),
      completeDeferred: vi.fn(async () => undefined),
      failDeferred: vi.fn(async () => undefined),
    }
    const service = new ProviderManagedBatchAccounting(accounting as any)
    const itemHandle = handle(FIRST)

    await service.completeItem(itemHandle, {
      providerRequestId: 'req_item_1',
      httpStatus: 200,
      reportedModel: 'text-embedding-3-small',
      usagePayload: { usage: { prompt_tokens: 11, total_tokens: 11 } },
    })
    await service.failItem(handle(SECOND), {
      providerRequestId: 'req_item_2',
      httpStatus: 429,
      providerErrorCode: 'rate_limit_exceeded',
    })

    expect(accounting.completeDeferred).toHaveBeenCalledWith(
      itemHandle,
      expect.objectContaining({ providerRequestId: 'req_item_1', httpStatus: 200 })
    )
    expect(accounting.failDeferred).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId: SECOND }),
      expect.objectContaining({ code: 'PROVIDER_BATCH_ITEM_FAILED', httpStatus: 429 }),
      expect.objectContaining({ providerRequestId: 'req_item_2' })
    )
  })
})
