import { knowledgeCalendarEventSql } from './KnowledgeMailScope'
import { randomUUID } from 'crypto'
import type { Job } from 'bullmq'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import type { LearnerJobData } from '../queues'
import { getLearnerQueue } from '../queues'
import {
  getKnowledgeGenerationService,
  type SupportedKnowledgeEntityType,
} from './KnowledgeGenerationService'
import { getKnowledgeEmbeddingBatchService } from './KnowledgeEmbeddingBatchService'
import { getKnowledgeEmbeddingService } from './KnowledgeEmbeddingService'
import { getKnowledgeRecordService } from './KnowledgeRecordService'

export type KnowledgeJobType = 'refresh_entity' | 'backfill_legacy'

// These jobs are private to the user who started them and are read through AudioPresentationService.
export const PRIVATE_AUDIO_KNOWLEDGE_JOB_TYPES = [
  'audio_presentation',
  'audio_presentation_trace',
] as const

export type KnowledgeBackfillScope =
  | 'all'
  | 'knowledge_fragment'
  | 'legacy_ai_summaries'
  | 'semantic_memory_seed'

interface EnqueueRefreshInput {
  tenantId: string
  userId?: string | null
  entityType: SupportedKnowledgeEntityType
  entityId: string
  source?: string
}

interface EnqueueBackfillInput {
  tenantId: string
  userId?: string | null
  scope?: KnowledgeBackfillScope
  processingMode?: 'batch' | 'single'
}

interface BackfillTarget {
  entityType: SupportedKnowledgeEntityType
  entityId: string
}

function toJson(value: unknown): string {
  return JSON.stringify(value ?? {})
}

/**
 * `KnowledgeRecordService.getCurrentByEntity` returns every record LINKED to the entity. By design
 * that set includes records whose own primary entity is a different one: a contact rollup fans out
 * links to the companies, threads, workstreams and cohorts it touches
 * (`docs/knowledge-process-developer-guide-current.md`). Taking the first of those as this
 * entity's semantic-memory seed would embed another entity's summary under this entity, so the
 * seed may only ever be a record whose own `primary_entity_*` is the target. When the target has
 * no such record, the honest seed is none at all.
 */
export function selectSemanticSeedRecordId(
  currentRecords: ReadonlyArray<{
    id: string
    primary_entity_type: string | null
    primary_entity_id: string | null
  }>,
  entityType: string,
  entityId: string
): string | null {
  const own = currentRecords.find(
    (candidate) =>
      candidate.primary_entity_type === entityType && candidate.primary_entity_id === entityId
  )
  return own?.id || null
}

export class KnowledgeJobService {
  private readonly db = getDatabase()

  async enqueueEntityRefresh(input: EnqueueRefreshInput) {
    // The historical refresh queue has no active consumer. Stop this producer only;
    // Contacts identity/merge own their separate producers and remain untouched.
    console.info('[KnowledgeJobService] Historical refresh_entity production stopped', {
      tenantId: input.tenantId, entityType: input.entityType, source: input.source || 'manual',
    })
    return { status: 'skipped' as const, job_type: 'refresh_entity' as const,
      reason: 'Historical refresh_entity production stopped: no active consumer; stored knowledge remains readable.' }
  }

  async enqueueBackfill(input: EnqueueBackfillInput) {
    const now = new Date()
    const scope = input.scope || 'all'
    const processingMode = input.processingMode || 'batch'
    const existingActive = await this.db
      .selectFrom('ai_knowledge_job')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('job_type', '=', 'backfill_legacy')
      .where('status', 'in', ['pending', 'running'])
      .where(sql<boolean>`coalesce(metadata_json->>'scope', 'all') = ${scope}`)
      .orderBy('created_at', 'desc')
      .executeTakeFirst()

    if (existingActive) {
      return existingActive
    }

    const id = randomUUID()

    await this.db
      .insertInto('ai_knowledge_job')
      .values({
        id,
        tenant_id: input.tenantId,
        user_id: input.userId || null,
        job_type: 'backfill_legacy',
        entity_type: null,
        entity_id: null,
        status: 'pending',
        progress_percentage: 0,
        processed_items: 0,
        total_items: 0,
        error_message: null,
        metadata_json: toJson({ scope, processing_mode: processingMode }),
        created_at: now,
        updated_at: now,
        started_at: null,
        finished_at: null,
      })
      .execute()

    const queue = getLearnerQueue()
    await queue.add(
      'knowledge_backfill',
      {
        tenant_id: input.tenantId,
        user_id: input.userId || null,
        type: 'knowledge_backfill',
        entity_id: id,
        entity_type: 'knowledge_record',
        knowledge_job_id: id,
        backfill_scope: scope,
      } as LearnerJobData,
      {
        jobId: `knowledge:backfill:${id}`,
      }
    )

    return this.getJobById(input.tenantId, id)
  }

  async processJobById(knowledgeJobId: string, job?: Job<LearnerJobData>) {
    const existing = await this.db
      .selectFrom('ai_knowledge_job')
      .selectAll()
      .where('id', '=', knowledgeJobId)
      .executeTakeFirst()

    if (!existing) {
      throw new Error(`Knowledge job not found: ${knowledgeJobId}`)
    }
    if (existing.status === 'cancelled') {
      return { status: 'cancelled' }
    }
    if (existing.status === 'completed' || existing.status === 'skipped') {
      return { status: existing.status }
    }

    const startedAt = new Date()
    await this.db
      .updateTable('ai_knowledge_job')
      .set({
        status: 'running',
        started_at: existing.started_at || startedAt,
        finished_at: null,
        error_message: null,
        updated_at: startedAt,
      })
      .where('id', '=', knowledgeJobId)
      .execute()

    try {
      if (existing.job_type === 'refresh_entity') {
        return await this.processRefresh(existing.id, job)
      }
      if (existing.job_type === 'backfill_legacy') {
        return await this.processBackfill(existing.id, job)
      }
      throw new Error(`Unsupported knowledge job type: ${existing.job_type}`)
    } catch (error) {
      await this.db
        .updateTable('ai_knowledge_job')
        .set({
          status: 'failed',
          error_message: error instanceof Error ? error.message : 'Knowledge job failed',
          finished_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', knowledgeJobId)
        .execute()
      throw error
    }
  }

  async listJobs(
    tenantId: string,
    options?: { entityType?: string; entityId?: string; limit?: number }
  ) {
    let query = this.db
      .selectFrom('ai_knowledge_job')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('job_type', 'not in', PRIVATE_AUDIO_KNOWLEDGE_JOB_TYPES)

    if (options?.entityType) query = query.where('entity_type', '=', options.entityType)
    if (options?.entityId) query = query.where('entity_id', '=', options.entityId)

    return query
      .orderBy('created_at', 'desc')
      .limit(options?.limit ?? 25)
      .execute()
  }

  async getJobById(tenantId: string, id: string) {
    return this.db
      .selectFrom('ai_knowledge_job')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .where('job_type', 'not in', PRIVATE_AUDIO_KNOWLEDGE_JOB_TYPES)
      .executeTakeFirst()
  }

  async cancelJob(tenantId: string, id: string) {
    const now = new Date()
    const existing = await this.getJobById(tenantId, id)
    await this.db
      .updateTable('ai_knowledge_job')
      .set({
        status: 'cancelled',
        error_message: 'Cancelled by user',
        finished_at: now,
        updated_at: now,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .where('status', 'in', ['pending', 'running'])
      .execute()

    const embeddingBatchId = (existing?.metadata_json as Record<string, unknown> | null)
      ?.embedding_batch_id
    if (typeof embeddingBatchId === 'string' && embeddingBatchId) {
      await getKnowledgeEmbeddingBatchService().cancelBatch(
        tenantId,
        embeddingBatchId,
        'Cancelled by user'
      )
    }

    return this.getJobById(tenantId, id)
  }

  private async processRefresh(knowledgeJobId: string, job?: Job<LearnerJobData>) {
    const record = await this.db
      .selectFrom('ai_knowledge_job')
      .selectAll()
      .where('id', '=', knowledgeJobId)
      .executeTakeFirstOrThrow()

    if (record.status === 'cancelled') {
      return { status: 'cancelled' }
    }

    await job?.updateProgress(15)
    const nextRecord = await getKnowledgeGenerationService().refreshEntity({
      tenantId: record.tenant_id,
      userId: record.user_id,
      entityType: record.entity_type as SupportedKnowledgeEntityType,
      entityId: record.entity_id || '',
      generationMode: 'auto',
    })

    const now = new Date()
    await this.db
      .updateTable('ai_knowledge_job')
      .set({
        status: nextRecord ? 'completed' : 'skipped',
        progress_percentage: 100,
        processed_items: 1,
        total_items: 1,
        metadata_json: toJson({
          ...(record.metadata_json || {}),
          skipped: !nextRecord,
          knowledge_record_id: nextRecord?.id || null,
        }),
        finished_at: now,
        updated_at: now,
      })
      .where('id', '=', knowledgeJobId)
      .execute()

    await job?.updateProgress(100)
    return { knowledge_record_id: nextRecord?.id || null, skipped: !nextRecord }
  }

  private async processBackfill(knowledgeJobId: string, job?: Job<LearnerJobData>) {
    const record = await this.db
      .selectFrom('ai_knowledge_job')
      .selectAll()
      .where('id', '=', knowledgeJobId)
      .executeTakeFirstOrThrow()

    if (record.status === 'cancelled') {
      return { status: 'cancelled' }
    }

    const metadata = (record.metadata_json || {}) as Record<string, unknown>
    const scope = (metadata.scope as KnowledgeBackfillScope | undefined) || 'all'
    const requestedProcessingMode =
      (metadata.processing_mode as 'batch' | 'single' | undefined) || 'batch'
    const embeddingRuntime = record.user_id
      ? await getKnowledgeEmbeddingService().resolveEmbeddingRuntime({
          tenantId: record.tenant_id,
        })
      : null
    const processingMode =
      requestedProcessingMode === 'batch' && !embeddingRuntime?.supportsBatch
        ? 'single'
        : requestedProcessingMode
    const targets = await this.collectBackfillTargets(record.tenant_id, scope, record.user_id)
    const totalsByType = targets.reduce<Record<string, number>>((acc, target) => {
      acc[target.entityType] = (acc[target.entityType] || 0) + 1
      return acc
    }, {})

    await this.db
      .updateTable('ai_knowledge_job')
      .set({
        total_items: targets.length,
        metadata_json: toJson({
          ...metadata,
          scope,
          processing_mode: processingMode,
          requested_processing_mode: requestedProcessingMode,
          totals_by_type: totalsByType,
        }),
        updated_at: new Date(),
      })
      .where('id', '=', knowledgeJobId)
      .execute()

    let processed = 0
    let generatedRecordCount = 0
    let embeddingBatchId: string | null = null
    let segmentSize = 0
    let totalSegments = 0
    let deferredEmbeddingBuffer: string[] = []
    let stagedEmbeddingRecords = 0
    let createdEmbeddingSegments = 0

    if (
      scope === 'semantic_memory_seed' &&
      processingMode === 'batch' &&
      record.user_id &&
      targets.length > 0
    ) {
      const existingEmbeddingBatchId =
        typeof metadata.embedding_batch_id === 'string' ? metadata.embedding_batch_id : null
      const existingEmbeddingBatch = existingEmbeddingBatchId
        ? await getKnowledgeEmbeddingBatchService().getBatchById(
            record.tenant_id,
            existingEmbeddingBatchId
          )
        : await this.db
            .selectFrom('ai_knowledge_embedding_batch')
            .selectAll()
            .where('tenant_id', '=', record.tenant_id)
            .where('knowledge_job_id', '=', knowledgeJobId)
            .where('status', 'in', ['pending', 'running'])
            .orderBy('created_at', 'asc')
            .executeTakeFirst()

      const embeddingBatch =
        existingEmbeddingBatch ||
        (await getKnowledgeEmbeddingBatchService().createBatchRun({
          tenantId: record.tenant_id,
          userId: record.user_id,
          scope,
          knowledgeJobId,
          totalRecords: targets.length,
        }))

      embeddingBatchId = embeddingBatch?.id || null
      totalSegments = targets.length > 1000 ? 100 : 10
      segmentSize = Math.max(1, Math.ceil(targets.length / totalSegments))

      await this.db
        .updateTable('ai_knowledge_job')
        .set({
          metadata_json: toJson({
            ...metadata,
            scope,
            processing_mode: processingMode,
            requested_processing_mode: requestedProcessingMode,
            totals_by_type: totalsByType,
            embedding_batch_id: embeddingBatchId,
            embedding_phase: 'preparing',
            embedding_segment_size: segmentSize,
            embedding_total_segments: totalSegments,
            embedding_buffered_records: 0,
            embedding_staged_records: 0,
            embedding_created_segments: 0,
          }),
          updated_at: new Date(),
        })
        .where('id', '=', knowledgeJobId)
        .execute()
    }

    for (const target of targets) {
      const current = await this.db
        .selectFrom('ai_knowledge_job')
        .select(['status'])
        .where('id', '=', knowledgeJobId)
        .executeTakeFirst()
      if (!current || current.status === 'cancelled') {
        return { status: 'cancelled', processed_items: processed }
      }

      const nextRecord = await getKnowledgeGenerationService().refreshEntity({
        tenantId: record.tenant_id,
        userId: record.user_id,
        entityType: target.entityType,
        entityId: target.entityId,
        embeddingMode:
          scope === 'semantic_memory_seed' && processingMode === 'batch' ? 'defer' : 'inline',
      })
      let knowledgeRecordId = nextRecord?.id || null
      if (!knowledgeRecordId && scope === 'semantic_memory_seed') {
        const currentRecords = await getKnowledgeRecordService().getCurrentByEntity(
          record.tenant_id,
          target.entityType,
          target.entityId,
          record.user_id
        )
        knowledgeRecordId = selectSemanticSeedRecordId(
          currentRecords,
          target.entityType,
          target.entityId
        )
      }

      if (knowledgeRecordId) {
        generatedRecordCount += 1
        if (scope === 'semantic_memory_seed' && embeddingBatchId) {
          deferredEmbeddingBuffer.push(knowledgeRecordId)
          if (deferredEmbeddingBuffer.length >= segmentSize) {
            const appendResult =
              await getKnowledgeEmbeddingBatchService().appendKnowledgeRecordsToBatch({
                tenantId: record.tenant_id,
                batchId: embeddingBatchId,
                knowledgeRecordIds: deferredEmbeddingBuffer,
              })
            stagedEmbeddingRecords += appendResult.eligible_records
            createdEmbeddingSegments += appendResult.created_segments
            deferredEmbeddingBuffer = []
          }
        }
      }
      processed += 1
      const progress =
        targets.length > 0 ? Math.min(100, Math.round((processed / targets.length) * 100)) : 100
      await this.db
        .updateTable('ai_knowledge_job')
        .set({
          processed_items: processed,
          total_items: targets.length,
          progress_percentage: progress,
          metadata_json: toJson({
            ...metadata,
            scope,
            processing_mode: processingMode,
            requested_processing_mode: requestedProcessingMode,
            totals_by_type: totalsByType,
            last_processed_entity_type: target.entityType,
            last_processed_entity_id: target.entityId,
            embedding_batch_id: embeddingBatchId,
            embedding_phase:
              scope === 'semantic_memory_seed' && processingMode === 'batch'
                ? generatedRecordCount > 0
                  ? 'submitting'
                  : 'preparing'
                : null,
            embedding_segment_size: segmentSize || null,
            embedding_total_segments: totalSegments || null,
            embedding_buffered_records:
              scope === 'semantic_memory_seed' && processingMode === 'batch'
                ? deferredEmbeddingBuffer.length
                : null,
            embedding_staged_records:
              scope === 'semantic_memory_seed' && processingMode === 'batch'
                ? stagedEmbeddingRecords
                : null,
            embedding_created_segments:
              scope === 'semantic_memory_seed' && processingMode === 'batch'
                ? createdEmbeddingSegments
                : null,
          }),
          updated_at: new Date(),
        })
        .where('id', '=', knowledgeJobId)
        .execute()
      await job?.updateProgress(progress)
    }

    const now = new Date()
    if (scope === 'semantic_memory_seed' && processingMode === 'batch' && embeddingBatchId) {
      if (deferredEmbeddingBuffer.length > 0) {
        const appendResult =
          await getKnowledgeEmbeddingBatchService().appendKnowledgeRecordsToBatch({
            tenantId: record.tenant_id,
            batchId: embeddingBatchId,
            knowledgeRecordIds: deferredEmbeddingBuffer,
          })
        stagedEmbeddingRecords += appendResult.eligible_records
        createdEmbeddingSegments += appendResult.created_segments
        deferredEmbeddingBuffer = []
      }
      await getKnowledgeEmbeddingBatchService().finalizeBatchPreparation({
        tenantId: record.tenant_id,
        batchId: embeddingBatchId,
      })
    }

    await this.db
      .updateTable('ai_knowledge_job')
      .set({
        status: 'completed',
        processed_items: targets.length,
        total_items: targets.length,
        progress_percentage: 100,
        metadata_json: toJson({
          ...metadata,
          scope,
          processing_mode: processingMode,
          requested_processing_mode: requestedProcessingMode,
          totals_by_type: totalsByType,
          completed: true,
          embedding_batch_id: embeddingBatchId,
          embedding_phase:
            scope === 'semantic_memory_seed' && processingMode === 'batch' ? 'processing' : null,
          embedding_segment_size: segmentSize || null,
          embedding_total_segments: totalSegments || null,
          embedding_buffered_records: 0,
          embedding_staged_records: stagedEmbeddingRecords,
          embedding_created_segments: createdEmbeddingSegments,
          generated_records: generatedRecordCount,
        }),
        finished_at: now,
        updated_at: now,
      })
      .where('id', '=', knowledgeJobId)
      .execute()

    await job?.updateProgress(100)
    return { processed_items: targets.length, totals_by_type: totalsByType }
  }

  private async collectBackfillTargets(
    tenantId: string,
    scope: KnowledgeBackfillScope,
    userId: string | null
  ): Promise<BackfillTarget[]> {
    const targets: BackfillTarget[] = []

    if (scope === 'all' || scope === 'knowledge_fragment') {
      const fragments = await this.db
        .selectFrom('knowledge_fragment')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .execute()
      targets.push(
        ...fragments.map((row) => ({ entityType: 'knowledge_fragment' as const, entityId: row.id }))
      )
    }

    // Mail messages and threads are not backfill targets: mail is owned by its mailbox's user and
    // ai_knowledge_record is tenant-wide, so generation refuses them (issue 1298).
    if (scope === 'all' || scope === 'legacy_ai_summaries') {
      const [externalContacts, calendarEvents] = await Promise.all([
        this.db
          .selectFrom('external_contact')
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .where('ai_summary', 'is not', null)
          .execute(),
        this.db
          .selectFrom('calendar_event')
          .where(knowledgeCalendarEventSql('calendar_event', tenantId, userId))
          .select(['id'])
          .where('ai_summary', 'is not', null)
          .execute(),
      ])

      targets.push(
        ...externalContacts.map((row) => ({
          entityType: 'external_contact' as const,
          entityId: row.id,
        }))
      )
      targets.push(
        ...calendarEvents.map((row) => ({
          entityType: 'calendar_event' as const,
          entityId: row.id,
        }))
      )
    }

    if (scope === 'semantic_memory_seed') {
      const [
        contacts,
        externalContacts,
        companies,
        hats,
        initiatives,
        tasks,
        calendarEvents,
        notes,
        assets,
      ] = await Promise.all([
        this.db.selectFrom('contact').select(['id']).where('tenant_id', '=', tenantId).execute(),
        this.db
          .selectFrom('external_contact')
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .execute(),
        this.db.selectFrom('company').select(['id']).where('tenant_id', '=', tenantId).execute(),
        this.db.selectFrom('hats').select(['id']).where('tenant_id', '=', tenantId).execute(),
        this.db
          .selectFrom('initiative')
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .where('archived_at', 'is', null)
          .execute(),
        this.db.selectFrom('task').select(['id']).where('tenant_id', '=', tenantId).execute(),
        this.db
          .selectFrom('calendar_event')
          .where(knowledgeCalendarEventSql('calendar_event', tenantId, userId))
          .select(['id'])
          .execute(),
        this.db.selectFrom('notes').select(['id']).where('tenant_id', '=', tenantId).execute(),
        this.db
          .selectFrom('assets')
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .where('deleted_at', 'is', null)
          .where('no_ai_usage', '=', false)
          .execute(),
      ])

      targets.push(...contacts.map((row) => ({ entityType: 'contact' as const, entityId: row.id })))
      targets.push(
        ...externalContacts.map((row) => ({
          entityType: 'external_contact' as const,
          entityId: row.id,
        }))
      )
      targets.push(
        ...companies.map((row) => ({ entityType: 'company' as const, entityId: row.id }))
      )
      targets.push(...hats.map((row) => ({ entityType: 'hat' as const, entityId: row.id })))
      targets.push(
        ...initiatives.map((row) => ({ entityType: 'initiative' as const, entityId: row.id }))
      )
      targets.push(...tasks.map((row) => ({ entityType: 'task' as const, entityId: row.id })))
      targets.push(
        ...calendarEvents.map((row) => ({
          entityType: 'calendar_event' as const,
          entityId: row.id,
        }))
      )
      targets.push(...notes.map((row) => ({ entityType: 'note' as const, entityId: row.id })))
      targets.push(...assets.map((row) => ({ entityType: 'asset' as const, entityId: row.id })))
    }

    const seen = new Set<string>()
    return targets.filter((target) => {
      const key = `${target.entityType}:${target.entityId}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  async invalidatePrimaryEntity(tenantId: string, entityType: string, entityId: string) {
    await getKnowledgeRecordService().invalidateByPrimaryEntity(tenantId, entityType, entityId)
  }
}

let knowledgeJobServiceInstance: KnowledgeJobService | null = null

export function getKnowledgeJobService() {
  if (!knowledgeJobServiceInstance) {
    knowledgeJobServiceInstance = new KnowledgeJobService()
  }
  return knowledgeJobServiceInstance
}
