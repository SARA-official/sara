import { createHash, randomUUID } from 'crypto'
import OpenAI from 'openai'
import { AIBudgetExceededError, unwrapAIBudgetExceededError } from '../ai-runtime/usage/budget'
import {
  ProviderManagedBatchAccounting,
  type ProviderManagedBatchContext,
} from '../ai-runtime/usage/ProviderManagedBatchAccounting'
import {
  AccountedProviderCallError,
  ProviderAttemptAccounting,
} from '../ai-runtime/usage/ProviderAttemptAccounting'
import type { Job } from 'bullmq'
import { getDatabase, type Database } from '../config/database'
import type { LearnerJobData } from '../queues'
import { getLearnerQueue } from '../queues'
import {
  getKnowledgeEmbeddingService,
  type KnowledgeEmbeddingRuntime,
} from './KnowledgeEmbeddingService'
import { tenantVisibleKnowledgeRecordSql } from './KnowledgeMailScope'
import { createProtectedProviderFetch } from './TenantProviderTransport'

type BatchStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function toJson(value: unknown): string {
  return JSON.stringify(value ?? {})
}

function lines(...values: Array<string | null | undefined>): string {
  return values
    .flatMap((value) => (value ? [value] : []))
    .map((value) => value.trim())
    .filter(Boolean)
    .join('\n')
}

function parseJsonLines<T>(raw: string): T[] {
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as T]
      } catch {
        return []
      }
    })
}

export class KnowledgeEmbeddingBatchService {
  private readonly db: ReturnType<typeof getDatabase>
  private readonly embeddingService: ReturnType<typeof getKnowledgeEmbeddingService>
  private readonly batchAccounting: ProviderManagedBatchAccounting

  constructor(
    dependencies: {
      db?: ReturnType<typeof getDatabase>
      embeddingService?: ReturnType<typeof getKnowledgeEmbeddingService>
      batchAccounting?: ProviderManagedBatchAccounting
    } = {}
  ) {
    this.db = dependencies.db ?? getDatabase()
    this.embeddingService = dependencies.embeddingService ?? getKnowledgeEmbeddingService()
    this.batchAccounting =
      dependencies.batchAccounting ??
      new ProviderManagedBatchAccounting(new ProviderAttemptAccounting(this.db))
  }

  private getSegmentationPlan(totalRecords: number) {
    const segmentCountTarget = totalRecords > 1000 ? 100 : 10
    const totalSegments =
      totalRecords === 0 ? 0 : Math.min(segmentCountTarget, Math.max(1, totalRecords))
    const segmentSize = totalSegments > 0 ? Math.ceil(totalRecords / totalSegments) : 0
    return {
      strategy: totalRecords > 1000 ? '1_percent' : '10_percent',
      totalSegments,
      segmentSize,
    }
  }

  async createBatchRun(input: {
    tenantId: string
    userId: string
    scope: string
    knowledgeJobId?: string | null
    totalRecords: number
  }) {
    const runtime = await this.embeddingService.resolveEmbeddingRuntime({
      tenantId: input.tenantId,
      tier: 'primary',
    })
    if (!runtime?.supportsBatch) {
      throw new Error('The active embedding runtime does not support batch embedding')
    }

    const now = new Date()
    const batchId = randomUUID()
    const plan = this.getSegmentationPlan(input.totalRecords)

    await this.db
      .insertInto('ai_knowledge_embedding_batch')
      .values({
        id: batchId,
        tenant_id: input.tenantId,
        user_id: input.userId,
        knowledge_job_id: input.knowledgeJobId || null,
        scope: input.scope,
        status: input.totalRecords > 0 ? 'running' : 'completed',
        embedding_provider: runtime.provider,
        embedding_model: runtime.model,
        completion_window: '24h',
        total_records: input.totalRecords,
        eligible_records: 0,
        processed_records: 0,
        embedded_records: 0,
        failed_records: 0,
        total_segments: plan.totalSegments,
        completed_segments: 0,
        failed_segments: 0,
        progress_percentage: input.totalRecords > 0 ? 0 : 100,
        error_message: null,
        metadata_json: toJson({
          phase: input.totalRecords > 0 ? 'preparing' : 'completed',
          segmentation: {
            strategy: plan.strategy,
            total_segments: plan.totalSegments,
            segment_size: plan.segmentSize,
          },
        }),
        created_at: now,
        updated_at: now,
        started_at: input.totalRecords > 0 ? now : null,
        finished_at: input.totalRecords > 0 ? null : now,
      })
      .execute()

    return this.getBatchById(input.tenantId, batchId)
  }

  async appendKnowledgeRecordsToBatch(input: {
    tenantId: string
    batchId: string
    knowledgeRecordIds: string[]
  }) {
    const batch = await this.db
      .selectFrom('ai_knowledge_embedding_batch')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.batchId)
      .executeTakeFirst()

    if (!batch) {
      throw new Error(`Embedding batch not found: ${input.batchId}`)
    }

    const ids = [...new Set(input.knowledgeRecordIds)].filter(Boolean)
    if (ids.length === 0) {
      return { appended_records: 0, eligible_records: 0, created_segments: 0 }
    }

    const records = await this.db
      .selectFrom('ai_knowledge_record as record')
      .select([
        'record.id',
        'record.title',
        'record.summary_short',
        'record.summary_long',
        'record.language',
        'record.is_current',
        'record.invalidated_at',
      ])
      .where('record.tenant_id', '=', input.tenantId)
      .where('record.id', 'in', ids)
      .where('record.is_current', '=', true)
      .where('record.invalidated_at', 'is', null)
      .where(tenantVisibleKnowledgeRecordSql('record', input.tenantId, batch.user_id))
      .execute()

    const eligible = records
      .map((record) => ({
        knowledgeRecordId: record.id,
        language: record.language,
        textProjection: lines(record.title, record.summary_short, record.summary_long),
      }))
      .filter((record) => record.textProjection.trim().length > 0)

    if (eligible.length === 0) {
      return { appended_records: ids.length, eligible_records: 0, created_segments: 0 }
    }

    const plan = this.getSegmentationPlan(Math.max(1, batch.total_records))
    const existingSegments = await this.db
      .selectFrom('ai_knowledge_embedding_batch_segment')
      .select(['segment_index'])
      .where('embedding_batch_id', '=', batch.id)
      .orderBy('segment_index', 'desc')
      .execute()

    const nextSegmentIndex = existingSegments.length > 0 ? existingSegments[0].segment_index + 1 : 0
    const now = new Date()
    let createdSegments = 0

    for (let offset = 0; offset < eligible.length; offset += plan.segmentSize || eligible.length) {
      const segmentRecords = eligible.slice(offset, offset + (plan.segmentSize || eligible.length))
      const segmentId = randomUUID()
      const segmentIndex = nextSegmentIndex + createdSegments

      await this.db
        .insertInto('ai_knowledge_embedding_batch_segment')
        .values({
          id: segmentId,
          embedding_batch_id: batch.id,
          segment_index: segmentIndex,
          status: 'pending',
          record_count: segmentRecords.length,
          processed_records: 0,
          embedded_records: 0,
          failed_records: 0,
          openai_input_file_id: null,
          openai_batch_id: null,
          openai_output_file_id: null,
          openai_error_file_id: null,
          error_message: null,
          metadata_json: toJson({ phase: 'queued' }),
          created_at: now,
          updated_at: now,
          submitted_at: null,
          finished_at: null,
        })
        .execute()

      await this.db
        .insertInto('ai_knowledge_embedding_batch_item')
        .values(
          segmentRecords.map((record) => ({
            id: randomUUID(),
            segment_id: segmentId,
            tenant_id: input.tenantId,
            knowledge_record_id: record.knowledgeRecordId,
            custom_id: record.knowledgeRecordId,
            language: record.language || null,
            text_projection: record.textProjection,
            text_projection_hash: sha256(record.textProjection),
            status: 'pending' as const,
            error_message: null,
            created_at: now,
            updated_at: now,
            embedded_at: null,
          }))
        )
        .execute()

      createdSegments += 1
    }

    await this.db
      .updateTable('ai_knowledge_embedding_batch')
      .set({
        status: 'running',
        eligible_records: batch.eligible_records + eligible.length,
        metadata_json: toJson({
          ...((batch.metadata_json as Record<string, unknown> | null) || {}),
          phase: 'submitting',
        }),
        updated_at: new Date(),
      })
      .where('id', '=', batch.id)
      .execute()

    await this.enqueuePoll(batch.id, 0)

    return {
      appended_records: ids.length,
      eligible_records: eligible.length,
      created_segments: createdSegments,
    }
  }

  async finalizeBatchPreparation(input: { tenantId: string; batchId: string }) {
    const batch = await this.db
      .selectFrom('ai_knowledge_embedding_batch')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.batchId)
      .executeTakeFirst()

    if (!batch) {
      throw new Error(`Embedding batch not found: ${input.batchId}`)
    }

    if (batch.eligible_records === 0) {
      await this.db
        .updateTable('ai_knowledge_embedding_batch')
        .set({
          status: 'completed',
          progress_percentage: 100,
          metadata_json: toJson({
            ...((batch.metadata_json as Record<string, unknown> | null) || {}),
            phase: 'completed',
          }),
          updated_at: new Date(),
          finished_at: new Date(),
        })
        .where('id', '=', batch.id)
        .execute()
      return this.getBatchById(input.tenantId, batch.id)
    }

    await this.db
      .updateTable('ai_knowledge_embedding_batch')
      .set({
        status: 'running',
        metadata_json: toJson({
          ...((batch.metadata_json as Record<string, unknown> | null) || {}),
          phase: 'processing',
        }),
        updated_at: new Date(),
      })
      .where('id', '=', batch.id)
      .execute()

    await this.enqueuePoll(batch.id, 0)
    return this.getBatchById(input.tenantId, batch.id)
  }

  async createBatchForKnowledgeRecords(input: {
    tenantId: string
    userId: string
    scope: string
    knowledgeJobId?: string | null
    knowledgeRecordIds: string[]
  }) {
    const batch = await this.createBatchRun({
      tenantId: input.tenantId,
      userId: input.userId,
      scope: input.scope,
      knowledgeJobId: input.knowledgeJobId,
      totalRecords: [...new Set(input.knowledgeRecordIds)].filter(Boolean).length,
    })
    if (!batch) return null

    await this.appendKnowledgeRecordsToBatch({
      tenantId: input.tenantId,
      batchId: batch.id,
      knowledgeRecordIds: input.knowledgeRecordIds,
    })
    await this.finalizeBatchPreparation({
      tenantId: input.tenantId,
      batchId: batch.id,
    })
    return this.getBatchById(input.tenantId, batch.id)
  }

  async processBatchById(embeddingBatchId: string, job?: Job<LearnerJobData>) {
    const batch = await this.db
      .selectFrom('ai_knowledge_embedding_batch')
      .selectAll()
      .where('id', '=', embeddingBatchId)
      .executeTakeFirst()

    if (!batch) {
      throw new Error(`Embedding batch not found: ${embeddingBatchId}`)
    }
    if (batch.status === 'cancelled') {
      return { status: 'cancelled' }
    }

    const runtime = batch.user_id
      ? await this.embeddingService.resolveEmbeddingRuntime({
          tenantId: batch.tenant_id,
          tier: 'primary',
        })
      : null
    if (!runtime?.supportsBatch) {
      await this.markBatchFailed(
        batch.id,
        'The active embedding runtime does not support OpenAI batch processing'
      )
      throw new Error('The active embedding runtime does not support OpenAI batch processing')
    }

    const client = new OpenAI({
      apiKey: runtime.auth.apiKey,
      baseURL: runtime.auth.baseURL,
      maxRetries: 0,
      fetch: createProtectedProviderFetch({
        tenantId: batch.tenant_id,
        timeoutMs: 120_000,
        maxBytes: 64 * 1024 * 1024,
        accounting: {
          actorUserId: batch.user_id,
          servicePrincipal: 'knowledge-embedding-batch',
          workload: 'knowledge.embedding.batch',
          runtimeKey: 'knowledge.embedding.batch',
          lane: 'embedding-batch',
          provider: runtime.provider,
          model: runtime.model,
          credentialId: runtime.auth.keyId,
          jobId: job?.id ? String(job.id) : null,
        },
      }),
    })
    const batchMeta = ((batch.metadata_json as Record<string, unknown> | null) || {}) as Record<
      string,
      unknown
    >
    await this.db
      .updateTable('ai_knowledge_embedding_batch')
      .set({
        status: 'running',
        metadata_json: toJson({
          ...batchMeta,
          phase: 'processing',
        }),
        updated_at: new Date(),
        started_at: batch.started_at || new Date(),
        error_message: null,
      })
      .where('id', '=', batch.id)
      .execute()

    const segments = await this.db
      .selectFrom('ai_knowledge_embedding_batch_segment')
      .selectAll()
      .where('embedding_batch_id', '=', batch.id)
      .orderBy('segment_index', 'asc')
      .execute()

    for (const segment of segments.filter((row) => row.status === 'pending')) {
      await this.submitSegment(client, batch, segment, runtime, job)
    }

    for (const segment of segments.filter((row) => ['submitted', 'running'].includes(row.status))) {
      await this.pollSegment(client, batch, segment)
    }

    const aggregate = await this.refreshBatchAggregate(batch.id)
    await job?.updateProgress(aggregate.progress_percentage)

    if (aggregate.status === 'running') {
      await this.enqueuePoll(batch.id, 15000)
    }

    return aggregate
  }

  async listBatches(tenantId: string, limit = 20) {
    return this.db
      .selectFrom('ai_knowledge_embedding_batch')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('created_at', 'desc')
      .limit(limit)
      .execute()
  }

  async getBatchById(tenantId: string, batchId: string) {
    return this.db
      .selectFrom('ai_knowledge_embedding_batch')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', batchId)
      .executeTakeFirst()
  }

  async getSegments(batchId: string) {
    return this.db
      .selectFrom('ai_knowledge_embedding_batch_segment')
      .selectAll()
      .where('embedding_batch_id', '=', batchId)
      .orderBy('segment_index', 'asc')
      .execute()
  }

  async cancelBatch(tenantId: string, batchId: string, reason = 'Cancelled by user') {
    const now = new Date()
    const activeSegments = await this.db
      .selectFrom('ai_knowledge_embedding_batch_segment')
      .select('id')
      .where('embedding_batch_id', '=', batchId)
      .where('status', 'in', ['pending', 'submitted', 'running'])
      .execute()
    for (const segment of activeSegments) {
      const items = await this.db
        .selectFrom('ai_knowledge_embedding_batch_item as item')
        .innerJoin('ai_provider_attempt as attempt', (join) =>
          join.onRef('attempt.id', '=', 'item.id').onRef('attempt.tenant_id', '=', 'item.tenant_id')
        )
        .select(['item.id', 'attempt.started_at as provider_attempt_started_at'])
        .where('item.tenant_id', '=', tenantId)
        .where('item.segment_id', '=', segment.id)
        .where('item.status', '=', 'pending')
        .execute()
      const handles = items.map((item) =>
        this.batchAccounting.handleForItem(
          { tenantId },
          { id: item.id, startedAt: item.provider_attempt_started_at }
        )
      )
      await this.batchAccounting.failAcceptedStateUnknown(
        handles,
        new AccountedProviderCallError(
          'PROVIDER_CANCELLED',
          'Provider batch item was cancelled after reservation; delivery state is unknown.'
        )
      )
    }

    await this.db
      .updateTable('ai_knowledge_embedding_batch')
      .set({
        status: 'cancelled',
        error_message: reason,
        metadata_json: toJson({
          phase: 'cancelled',
          reason,
        }),
        updated_at: now,
        finished_at: now,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', batchId)
      .where('status', 'in', ['pending', 'running'])
      .execute()

    await this.db
      .updateTable('ai_knowledge_embedding_batch_segment')
      .set({
        status: 'cancelled',
        error_message: reason,
        updated_at: now,
        finished_at: now,
      })
      .where('embedding_batch_id', '=', batchId)
      .where('status', 'in', ['pending', 'submitted', 'running'])
      .execute()

    return this.getBatchById(tenantId, batchId)
  }

  private async enqueuePoll(batchId: string, delayMs: number) {
    const queue = getLearnerQueue()
    await queue.add(
      'knowledge_embedding_batch_poll',
      {
        tenant_id: '',
        type: 'knowledge_embedding_batch_poll',
        entity_id: batchId,
        entity_type: 'ai_knowledge_embedding_batch',
        embedding_batch_id: batchId,
      } as LearnerJobData,
      {
        delay: delayMs,
        jobId: `knowledge-embedding-batch-${batchId}-${Date.now()}`,
      }
    )
  }

  private async submitSegment(
    client: OpenAI,
    batch: Database['ai_knowledge_embedding_batch'],
    segment: Database['ai_knowledge_embedding_batch_segment'],
    runtime: KnowledgeEmbeddingRuntime,
    job?: Job<LearnerJobData>
  ) {
    const allItems = await this.db
      .selectFrom('ai_knowledge_embedding_batch_item as item')
      .selectAll('item')
      .where('item.segment_id', '=', segment.id)
      .where('item.status', '=', 'pending')
      .orderBy('item.created_at', 'asc')
      .execute()
    const items = await this.db
      .selectFrom('ai_knowledge_embedding_batch_item as item')
      .innerJoin('ai_knowledge_record as record', (join) =>
        join
          .onRef('record.id', '=', 'item.knowledge_record_id')
          .onRef('record.tenant_id', '=', 'item.tenant_id')
      )
      .selectAll('item')
      .where('item.segment_id', '=', segment.id)
      .where('item.status', '=', 'pending')
      .where('record.tenant_id', '=', batch.tenant_id)
      .where('record.is_current', '=', true)
      .where('record.invalidated_at', 'is', null)
      .where(tenantVisibleKnowledgeRecordSql('record', batch.tenant_id, batch.user_id))
      .orderBy('item.created_at', 'asc')
      .execute()
    const eligibleIds = new Set(items.map((item) => item.id))
    const hiddenIds = allItems.filter((item) => !eligibleIds.has(item.id)).map((item) => item.id)
    if (hiddenIds.length > 0) {
      await this.db
        .updateTable('ai_knowledge_embedding_batch_item')
        .set({
          status: 'failed',
          error_message: 'Knowledge record is not eligible for tenant-wide embedding.',
          updated_at: new Date(),
        })
        .where('id', 'in', hiddenIds)
        .execute()
    }

    if (items.length === 0) {
      await this.db
        .updateTable('ai_knowledge_embedding_batch_segment')
        .set({
          status: 'completed',
          processed_records: hiddenIds.length,
          embedded_records: 0,
          failed_records: hiddenIds.length,
          finished_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', segment.id)
        .execute()
      return
    }

    const jsonl = items
      .map((item) => {
        return JSON.stringify({
          custom_id: item.custom_id,
          method: 'POST',
          url: '/v1/embeddings',
          body: {
            model: batch.embedding_model,
            input: item.text_projection,
          },
        })
      })
      .join('\n')

    const accountingContext = this.providerBatchAccountingContext(batch, segment, runtime, job)
    const attemptStartedAt = new Date()
    const handles = await this.batchAccounting.reserveItems(
      accountingContext,
      items.map((item) => ({
        id: item.id,
        startedAt: attemptStartedAt,
        serializedProviderRequest: JSON.stringify({
          model: batch.embedding_model,
          input: item.text_projection,
        }),
      }))
    )

    let file
    try {
      file = await unwrapAIBudgetExceededError(
        client.files.create(
          {
            file: new File([jsonl], `knowledge-embedding-segment-${segment.id}.jsonl`, {
              type: 'application/jsonl',
            }),
            purpose: 'batch',
          },
          { idempotencyKey: `embedding-batch-file:${segment.id}` }
        )
      )
    } catch (error) {
      let accountingError: unknown = null
      try {
        await this.batchAccounting.releaseBeforeTransport(
          handles,
          'Provider batch item execution did not start because its input file was not accepted.'
        )
      } catch (terminalError) {
        accountingError = terminalError
      }
      await this.markSegmentSubmissionFailed(segment.id)
      if (accountingError) {
        throw new AggregateError(
          [error, accountingError],
          'Provider batch file upload and item no-delivery accounting failed'
        )
      }
      throw error
    }

    let openaiBatch
    try {
      openaiBatch = await unwrapAIBudgetExceededError(
        client.batches.create(
          {
            input_file_id: file.id,
            endpoint: '/v1/embeddings',
            completion_window: '24h',
            metadata: {
              embedding_batch_id: batch.id,
              segment_id: segment.id,
            },
          },
          { idempotencyKey: `embedding-batch:${segment.id}` }
        )
      )
    } catch (error) {
      let accountingError: unknown = null
      try {
        if (error instanceof AIBudgetExceededError) {
          await this.batchAccounting.releaseBeforeTransport(
            handles,
            'Provider batch acceptance was denied before transport.'
          )
        } else {
          await this.batchAccounting.failAcceptedStateUnknown(handles, error)
        }
      } catch (terminalError) {
        accountingError = terminalError
      }
      await this.markSegmentSubmissionFailed(segment.id)
      if (accountingError) {
        throw new AggregateError(
          [error, accountingError],
          'Provider batch submission and item terminal accounting failed'
        )
      }
      throw error
    }

    await this.db
      .updateTable('ai_knowledge_embedding_batch_segment')
      .set({
        status: 'submitted',
        openai_input_file_id: file.id,
        openai_batch_id: openaiBatch.id,
        metadata_json: toJson({
          openai_status: openaiBatch.status,
        }),
        submitted_at: new Date(),
        updated_at: new Date(),
      })
      .where('id', '=', segment.id)
      .execute()
  }

  private providerBatchAccountingContext(
    batch: Database['ai_knowledge_embedding_batch'],
    segment: Database['ai_knowledge_embedding_batch_segment'],
    runtime: KnowledgeEmbeddingRuntime,
    job?: Job<LearnerJobData>
  ): ProviderManagedBatchContext {
    const baseURL = (runtime.auth.baseURL || 'https://api.openai.com/v1').replace(/\/+$/u, '')
    return {
      tenantId: batch.tenant_id,
      actorUserId: batch.user_id,
      servicePrincipal: 'knowledge-embedding-batch',
      logicalRequestId: `embedding-batch:${batch.id}:${segment.id}`,
      jobId: job?.id ? String(job.id) : null,
      workload: 'knowledge.embedding.batch',
      runtimeKey: 'knowledge.embedding.batch',
      lane: 'embedding-batch-item',
      provider: runtime.provider,
      model: runtime.model,
      credentialId: runtime.auth.keyId,
      protocol: 'openai_embeddings_batch_item',
      endpoint: `${baseURL}/embeddings`,
      timeoutMs: 24 * 60 * 60 * 1000,
    }
  }

  private async markSegmentSubmissionFailed(segmentId: string): Promise<void> {
    const now = new Date()
    await this.db
      .updateTable('ai_knowledge_embedding_batch_item')
      .set({
        status: 'failed',
        error_message: 'Provider batch submission failed before a recoverable batch ID was stored.',
        updated_at: now,
      })
      .where('segment_id', '=', segmentId)
      .where('status', '=', 'pending')
      .execute()
    await this.db
      .updateTable('ai_knowledge_embedding_batch_segment')
      .set({
        status: 'failed',
        error_message: 'Provider batch submission failed.',
        updated_at: now,
        finished_at: now,
      })
      .where('id', '=', segmentId)
      .execute()
  }

  private async pollSegment(
    client: OpenAI,
    batch: Database['ai_knowledge_embedding_batch'],
    segment: Database['ai_knowledge_embedding_batch_segment']
  ) {
    if (!segment.openai_batch_id) return
    const openaiBatch = await unwrapAIBudgetExceededError(
      client.batches.retrieve(segment.openai_batch_id)
    )
    const status = openaiBatch.status

    if (
      status === 'completed' ||
      status === 'failed' ||
      status === 'expired' ||
      status === 'cancelled'
    ) {
      await this.ingestTerminalSegment(client, batch, segment, openaiBatch)
      return
    }

    await this.db
      .updateTable('ai_knowledge_embedding_batch_segment')
      .set({
        status: 'running',
        openai_output_file_id: openaiBatch.output_file_id || null,
        openai_error_file_id: openaiBatch.error_file_id || null,
        metadata_json: toJson({
          openai_status: status,
          request_counts: openaiBatch.request_counts || null,
        }),
        updated_at: new Date(),
      })
      .where('id', '=', segment.id)
      .execute()
  }

  private async ingestTerminalSegment(
    client: OpenAI,
    batch: Database['ai_knowledge_embedding_batch'],
    segment: Database['ai_knowledge_embedding_batch_segment'],
    openaiBatch: any
  ) {
    const items = await this.db
      .selectFrom('ai_knowledge_embedding_batch_item as item')
      .innerJoin('ai_provider_attempt as attempt', (join) =>
        join.onRef('attempt.id', '=', 'item.id').onRef('attempt.tenant_id', '=', 'item.tenant_id')
      )
      .selectAll('item')
      .select('attempt.started_at as provider_attempt_started_at')
      .where('item.segment_id', '=', segment.id)
      .execute()
    const itemMap = new Map(items.map((item) => [item.custom_id, item]))

    const outputText = openaiBatch.output_file_id
      ? await (
          await unwrapAIBudgetExceededError(client.files.content(openaiBatch.output_file_id))
        ).text()
      : ''
    const errorText = openaiBatch.error_file_id
      ? await (
          await unwrapAIBudgetExceededError(client.files.content(openaiBatch.error_file_id))
        ).text()
      : ''

    const outputRows = parseJsonLines<any>(outputText)
    const errorRows = parseJsonLines<any>(errorText)
    const now = new Date()

    let embedded = 0
    let failed = 0

    for (const row of outputRows) {
      const customId = row.custom_id
      const item = itemMap.get(customId)
      if (!item) continue
      const handle = this.batchAccounting.handleForItem(
        { tenantId: batch.tenant_id },
        { id: item.id, startedAt: item.provider_attempt_started_at }
      )
      const statusCode =
        typeof row.response?.status_code === 'number' ? row.response.status_code : null
      const providerRequestId =
        typeof row.response?.request_id === 'string' ? row.response.request_id : null
      const responseBody = row.response?.body
      const vector = row.response?.body?.data?.[0]?.embedding
      if (!Array.isArray(vector) || statusCode === null || statusCode < 200 || statusCode >= 300) {
        await this.batchAccounting.failItem(handle, {
          providerRequestId,
          httpStatus: statusCode,
          providerErrorType:
            typeof row.error?.type === 'string' ? row.error.type : 'provider_batch_item',
          providerErrorCode:
            typeof row.error?.code === 'string'
              ? row.error.code
              : typeof row.response?.body?.error?.code === 'string'
                ? row.response.body.error.code
                : 'invalid_embedding_result',
        })
        await this.db
          .updateTable('ai_knowledge_embedding_batch_item')
          .set({
            status: 'failed',
            error_message: 'Provider batch item did not return a valid embedding.',
            updated_at: now,
          })
          .where('id', '=', item.id)
          .execute()
        failed += 1
        itemMap.delete(customId)
        continue
      }

      await this.batchAccounting.completeItem(handle, {
        providerRequestId,
        httpStatus: statusCode,
        reportedModel:
          typeof responseBody?.model === 'string' ? responseBody.model : batch.embedding_model,
        usagePayload: responseBody,
      })

      await this.embeddingService.storeBatchEmbeddingForRecord({
        tenantId: batch.tenant_id,
        knowledgeRecordId: item.knowledge_record_id,
        textProjection: item.text_projection,
        textProjectionHash: item.text_projection_hash,
        language: item.language,
        provider: batch.embedding_provider,
        model: batch.embedding_model,
        dimensions: vector.length,
        tier: 'primary',
        purpose: 'retrieval',
        vector,
      })

      await this.db
        .updateTable('ai_knowledge_embedding_batch_item')
        .set({
          status: 'embedded',
          error_message: null,
          embedded_at: now,
          updated_at: now,
        })
        .where('id', '=', item.id)
        .execute()
      embedded += 1
      itemMap.delete(customId)
    }

    for (const row of errorRows) {
      const customId = row.custom_id
      const item = itemMap.get(customId)
      if (!item) continue
      const handle = this.batchAccounting.handleForItem(
        { tenantId: batch.tenant_id },
        { id: item.id, startedAt: item.provider_attempt_started_at }
      )
      await this.batchAccounting.failItem(handle, {
        providerRequestId:
          typeof row.response?.request_id === 'string' ? row.response.request_id : null,
        httpStatus: typeof row.response?.status_code === 'number' ? row.response.status_code : null,
        providerErrorType: typeof row.error?.type === 'string' ? row.error.type : null,
        providerErrorCode:
          typeof row.error?.code === 'string'
            ? row.error.code
            : typeof row.response?.body?.error?.code === 'string'
              ? row.response.body.error.code
              : 'provider_batch_item_failed',
      })
      await this.db
        .updateTable('ai_knowledge_embedding_batch_item')
        .set({
          status: 'failed',
          error_message: 'Provider batch item failed.',
          updated_at: now,
        })
        .where('id', '=', item.id)
        .execute()
      failed += 1
      itemMap.delete(customId)
    }

    for (const item of itemMap.values()) {
      const handle = this.batchAccounting.handleForItem(
        { tenantId: batch.tenant_id },
        { id: item.id, startedAt: item.provider_attempt_started_at }
      )
      await this.batchAccounting.failItem(handle, {
        providerErrorType: 'provider_batch_item',
        providerErrorCode:
          openaiBatch.status === 'expired'
            ? 'batch_expired'
            : openaiBatch.status === 'cancelled'
              ? 'batch_cancelled'
              : 'batch_result_missing',
      })
      await this.db
        .updateTable('ai_knowledge_embedding_batch_item')
        .set({
          status: 'failed',
          error_message: 'Provider batch item has no successful output evidence.',
          updated_at: now,
        })
        .where('id', '=', item.id)
        .execute()
      failed += 1
    }

    await this.db
      .updateTable('ai_knowledge_embedding_batch_segment')
      .set({
        status:
          openaiBatch.status === 'cancelled'
            ? 'cancelled'
            : openaiBatch.status === 'completed' && failed === 0
              ? 'completed'
              : 'failed',
        processed_records: embedded + failed,
        embedded_records: embedded,
        failed_records: failed,
        openai_output_file_id: openaiBatch.output_file_id || null,
        openai_error_file_id: openaiBatch.error_file_id || null,
        metadata_json: toJson({
          openai_status: openaiBatch.status,
          request_counts: openaiBatch.request_counts || null,
          usage_accounting: 'provider_batch_item_terminal_v1',
        }),
        updated_at: now,
        finished_at: now,
      })
      .where('id', '=', segment.id)
      .execute()
  }

  private async refreshBatchAggregate(batchId: string) {
    const [segments, items, batch] = await Promise.all([
      this.db
        .selectFrom('ai_knowledge_embedding_batch_segment')
        .selectAll()
        .where('embedding_batch_id', '=', batchId)
        .execute(),
      this.db
        .selectFrom('ai_knowledge_embedding_batch_item as i')
        .innerJoin('ai_knowledge_embedding_batch_segment as s', 's.id', 'i.segment_id')
        .select(['i.status'])
        .where('s.embedding_batch_id', '=', batchId)
        .execute(),
      this.db
        .selectFrom('ai_knowledge_embedding_batch')
        .selectAll()
        .where('id', '=', batchId)
        .executeTakeFirstOrThrow(),
    ])

    const completedSegments = segments.filter((segment) => segment.status === 'completed').length
    const failedSegments = segments.filter((segment) => segment.status === 'failed').length
    const processedRecords = items.filter((item) => item.status !== 'pending').length
    const embeddedRecords = items.filter((item) => item.status === 'embedded').length
    const failedRecords = items.filter((item) => item.status === 'failed').length
    const progress =
      batch.eligible_records > 0
        ? Math.min(100, Math.round((processedRecords / batch.eligible_records) * 100))
        : 100
    const hasActive = segments.some((segment) =>
      ['pending', 'submitted', 'running'].includes(segment.status)
    )
    const status: BatchStatus = hasActive
      ? 'running'
      : failedSegments > 0 && completedSegments === 0
        ? 'failed'
        : 'completed'

    await this.db
      .updateTable('ai_knowledge_embedding_batch')
      .set({
        status,
        processed_records: processedRecords,
        embedded_records: embeddedRecords,
        failed_records: failedRecords,
        completed_segments: completedSegments,
        failed_segments: failedSegments,
        progress_percentage: progress,
        metadata_json: toJson({
          ...(((batch.metadata_json as Record<string, unknown> | null) || {}) as Record<
            string,
            unknown
          >),
          phase:
            status === 'completed'
              ? 'completed'
              : segments.some((segment) => segment.status === 'submitted')
                ? 'processing'
                : segments.some((segment) => segment.status === 'pending')
                  ? 'submitting'
                  : 'processing',
        }),
        updated_at: new Date(),
        finished_at: hasActive ? null : new Date(),
      })
      .where('id', '=', batchId)
      .execute()

    return {
      status,
      progress_percentage: progress,
      processed_records: processedRecords,
      embedded_records: embeddedRecords,
      failed_records: failedRecords,
    }
  }

  private async markBatchFailed(batchId: string, message: string) {
    await this.db
      .updateTable('ai_knowledge_embedding_batch')
      .set({
        status: 'failed',
        error_message: message,
        updated_at: new Date(),
        finished_at: new Date(),
      })
      .where('id', '=', batchId)
      .execute()
  }
}

let knowledgeEmbeddingBatchServiceInstance: KnowledgeEmbeddingBatchService | null = null

export function getKnowledgeEmbeddingBatchService() {
  if (!knowledgeEmbeddingBatchServiceInstance) {
    knowledgeEmbeddingBatchServiceInstance = new KnowledgeEmbeddingBatchService()
  }
  return knowledgeEmbeddingBatchServiceInstance
}
