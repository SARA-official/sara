import { describe, expect, it, vi } from 'vitest'
import { KnowledgeEmbeddingBatchService } from './KnowledgeEmbeddingBatchService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const ITEM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SEGMENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const BATCH = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function item() {
  return {
    id: ITEM,
    segment_id: SEGMENT,
    tenant_id: TENANT,
    knowledge_record_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    custom_id: 'knowledge-record-1',
    language: 'en',
    text_projection: 'private embedding input',
    text_projection_hash: 'a'.repeat(64),
    status: 'pending',
    error_message: null,
    created_at: new Date('2026-07-22T10:00:00.000Z'),
    updated_at: new Date('2026-07-22T10:00:00.000Z'),
    embedded_at: null,
    provider_attempt_started_at: new Date('2026-07-22T10:00:00.000Z'),
  }
}

function fakeDb(items = [item()]) {
  const updates: Array<{ table: string; values: unknown }> = []
  return {
    updates,
    selectFrom: vi.fn(() => {
      const query: any = {
        selectAll: () => query,
        select: () => query,
        innerJoin: () => query,
        where: () => query,
        orderBy: () => query,
        execute: vi.fn(async () => items),
      }
      return query
    }),
    updateTable: vi.fn((table: string) => {
      const query: any = {
        set: (values: unknown) => {
          updates.push({ table, values })
          return query
        },
        where: () => query,
        execute: vi.fn(async () => undefined),
      }
      return query
    }),
  }
}

function fixtures() {
  return {
    batch: {
      id: BATCH,
      tenant_id: TENANT,
      user_id: USER,
      embedding_provider: 'openai',
      embedding_model: 'text-embedding-3-small',
    },
    segment: { id: SEGMENT },
    runtime: {
      tenantId: TENANT,
      provider: 'openai',
      model: 'text-embedding-3-small',
      supportsBatch: true,
      tier: 'primary',
      auth: {
        apiKey: 'test-only',
        keyId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        providerName: 'openai',
        providerType: 'openai',
      },
    },
  }
}

describe('KnowledgeEmbeddingBatchService provider accounting', () => {
  it('refuses a previously staged hidden record before provider upload', async () => {
    let selectIndex = 0
    const updates: Array<{ table: string; values: Record<string, unknown> }> = []
    const db = {
      selectFrom: vi.fn(() => {
        const rows = selectIndex++ === 0 ? [item()] : []
        const query: any = {
          selectAll: () => query,
          innerJoin: () => query,
          where: () => query,
          orderBy: () => query,
          execute: vi.fn(async () => rows),
        }
        return query
      }),
      updateTable: vi.fn((table: string) => {
        const query: any = {
          set: (values: Record<string, unknown>) => {
            updates.push({ table, values })
            return query
          },
          where: () => query,
          execute: vi.fn(async () => undefined),
        }
        return query
      }),
    }
    const client = { files: { create: vi.fn() }, batches: { create: vi.fn() } }
    const batchAccounting = { reserveItems: vi.fn() }
    const service = new KnowledgeEmbeddingBatchService({
      db: db as any,
      embeddingService: {} as any,
      batchAccounting: batchAccounting as any,
    })
    const { batch, segment, runtime } = fixtures()

    await (service as any).submitSegment(client, batch, segment, runtime)

    expect(client.files.create).not.toHaveBeenCalled()
    expect(batchAccounting.reserveItems).not.toHaveBeenCalled()
    expect(updates).toContainEqual({
      table: 'ai_knowledge_embedding_batch_item',
      values: expect.objectContaining({
        status: 'failed',
        error_message: 'Knowledge record is not eligible for tenant-wide embedding.',
      }),
    })
    expect(updates).toContainEqual({
      table: 'ai_knowledge_embedding_batch_segment',
      values: expect.objectContaining({ processed_records: 1, failed_records: 1 }),
    })
  })

  it('reserves item attempts before provider file upload and batch acceptance', async () => {
    const order: string[] = []
    const db = fakeDb()
    const batchAccounting = {
      reserveItems: vi.fn(async () => {
        order.push('reserve-items')
        return []
      }),
    }
    const client = {
      files: {
        create: vi.fn(async () => {
          order.push('upload-file')
          return { id: 'file-input' }
        }),
      },
      batches: {
        create: vi.fn(async () => {
          order.push('accept-batch')
          return { id: 'batch-provider', status: 'validating' }
        }),
      },
    }
    const service = new KnowledgeEmbeddingBatchService({
      db: db as any,
      embeddingService: {} as any,
      batchAccounting: batchAccounting as any,
    })
    const { batch, segment, runtime } = fixtures()

    await (service as any).submitSegment(client, batch, segment, runtime)

    expect(order).toEqual(['reserve-items', 'upload-file', 'accept-batch'])
    expect(batchAccounting.reserveItems).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        actorUserId: USER,
        protocol: 'openai_embeddings_batch_item',
      }),
      [
        expect.objectContaining({
          id: ITEM,
          serializedProviderRequest: expect.stringContaining('private embedding input'),
        }),
      ]
    )
    expect(client.batches.create).toHaveBeenCalledWith(
      expect.objectContaining({ input_file_id: 'file-input' }),
      { idempotencyKey: `embedding-batch:${SEGMENT}` }
    )
  })

  it('finishes the original item attempt from official output-file request and usage evidence', async () => {
    const db = fakeDb()
    const handle = {
      attemptId: ITEM,
      tenantId: TENANT,
      startedAt: item().created_at,
      itemCount: 1n,
      requestCount: null,
      streamRequested: false,
    }
    const batchAccounting = {
      handleForItem: vi.fn(() => handle),
      completeItem: vi.fn(async () => undefined),
      failItem: vi.fn(async () => undefined),
    }
    const embeddingService = { storeBatchEmbeddingForRecord: vi.fn(async () => undefined) }
    const output = JSON.stringify({
      id: 'batch_req_1',
      custom_id: 'knowledge-record-1',
      response: {
        status_code: 200,
        request_id: 'req_provider_1',
        body: {
          model: 'text-embedding-3-small-2026-01-01',
          data: [{ embedding: [0.1, 0.2, 0.3] }],
          usage: { prompt_tokens: 12, total_tokens: 12 },
        },
      },
      error: null,
    })
    const client = {
      files: { content: vi.fn(async () => new Response(output)) },
    }
    const service = new KnowledgeEmbeddingBatchService({
      db: db as any,
      embeddingService: embeddingService as any,
      batchAccounting: batchAccounting as any,
    })
    const { batch, segment } = fixtures()

    await (service as any).ingestTerminalSegment(client, batch, segment, {
      id: 'batch-provider',
      status: 'completed',
      output_file_id: 'file-output',
      error_file_id: null,
      request_counts: { total: 1, completed: 1, failed: 0 },
    })

    expect(batchAccounting.completeItem).toHaveBeenCalledWith(handle, {
      providerRequestId: 'req_provider_1',
      httpStatus: 200,
      reportedModel: 'text-embedding-3-small-2026-01-01',
      usagePayload: expect.objectContaining({
        usage: { prompt_tokens: 12, total_tokens: 12 },
      }),
    })
    expect(batchAccounting.failItem).not.toHaveBeenCalled()
    expect(embeddingService.storeBatchEmbeddingForRecord).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT, dimensions: 3 })
    )
  })

  it('records provider error-file evidence without persisting the provider error message', async () => {
    const db = fakeDb()
    const handle = {
      attemptId: ITEM,
      tenantId: TENANT,
      startedAt: item().created_at,
      itemCount: 1n,
      requestCount: null,
      streamRequested: false,
    }
    const batchAccounting = {
      handleForItem: vi.fn(() => handle),
      completeItem: vi.fn(async () => undefined),
      failItem: vi.fn(async () => undefined),
    }
    const providerErrorMessage = 'sensitive provider rendering of private embedding input'
    const errorOutput = JSON.stringify({
      id: 'batch_req_error_1',
      custom_id: 'knowledge-record-1',
      response: {
        status_code: 429,
        request_id: 'req_provider_error_1',
        body: { error: { code: 'rate_limit_exceeded', message: providerErrorMessage } },
      },
      error: null,
    })
    const client = {
      files: { content: vi.fn(async () => new Response(errorOutput)) },
    }
    const service = new KnowledgeEmbeddingBatchService({
      db: db as any,
      embeddingService: { storeBatchEmbeddingForRecord: vi.fn() } as any,
      batchAccounting: batchAccounting as any,
    })
    const { batch, segment } = fixtures()

    await (service as any).ingestTerminalSegment(client, batch, segment, {
      id: 'batch-provider',
      status: 'failed',
      output_file_id: null,
      error_file_id: 'file-error',
      request_counts: { total: 1, completed: 0, failed: 1 },
    })

    expect(batchAccounting.failItem).toHaveBeenCalledWith(handle, {
      providerRequestId: 'req_provider_error_1',
      httpStatus: 429,
      providerErrorType: null,
      providerErrorCode: 'rate_limit_exceeded',
    })
    expect(JSON.stringify(db.updates)).not.toContain(providerErrorMessage)
  })
})
