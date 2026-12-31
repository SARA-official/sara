import { atomicUnitExists } from '../db/repositories/atomicUnitContext'
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { sql, type Kysely } from 'kysely'
import { requireAuth } from '../middleware/auth'
import {
  requireWorkspaceAiRuntimeManage,
  workspaceCapabilityGranted,
} from '../middleware/settingsCapabilities'
import { getDatabase } from '../config/database'
import { KnowledgeRecordService } from '../services/KnowledgeRecordService'
import {
  isMailKnowledgeEntityType,
  tenantVisibleKnowledgeRecordSql,
} from '../services/KnowledgeMailScope'
import {
  getKnowledgeGenerationService,
  KNOWLEDGE_GENERATION_PROMPT_VERSION,
  KNOWLEDGE_GENERATION_SYSTEM_PROMPT,
} from '../services/KnowledgeGenerationService'
import { getKnowledgeEmbeddingService } from '../services/KnowledgeEmbeddingService'
import { getKnowledgeRetrievalService } from '../services/KnowledgeRetrievalService'
import {
  getKnowledgeJobService,
  PRIVATE_AUDIO_KNOWLEDGE_JOB_TYPES,
} from '../services/KnowledgeJobService'
import {
  KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_PROJECTION_LIST_SCHEMA,
  KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT,
  presentKnowledgeRetrievalTrace,
  presentAtomicUnitRepresentationInspection,
  type KnowledgeReaderAuthority,
  type KnowledgeUnitRepresentationCapabilityProjection,
  type KnowledgeUnitRepresentationInspectionInput,
  type KnowledgeUnitRepresentationOmission,
} from '../services/KnowledgeRetrievalTracePresentationService'
import { ATOMIC_UNIT_AU5_CAPABILITIES } from '../services/atomic-units/AtomicUnitAu5Routing'
import { createAtomicUnitProductionRollout } from '../services/atomic-units/AtomicUnitProductionRollout'
import {
  inspectStoredUnitRepresentations,
  KyselyAtomicUnitRepresentationPersistence,
} from '../services/atomic-units/AtomicUnitRepresentationStore'
import { KyselyAtomicUnitCurrentProjectionProvider } from '../services/atomic-units/AtomicUnitCurrentProjectionStore'
import {
  AtomicUnitKnowledgeConsumerDualReadService,
  AtomicUnitKnowledgeShadowMetricLogger,
  MemoizedAtomicUnitProjectionWriterControlReader,
  type AtomicUnitKnowledgeDualReadRequest,
  type AtomicUnitKnowledgeShadowObserver,
  type AtomicUnitTelemetryLogger,
} from '../services/atomic-units/AtomicUnitKnowledgeConsumerDualReadService'
import type { AtomicUnitProjectionDatabase } from '../services/atomic-units/AtomicUnitProjectionSelectionStore'
import {
  KyselyAtomicUnitProjectionWriterControlReader,
  type AtomicUnitProjectionWriterControlReader,
} from '../services/atomic-units/AtomicUnitProjectionWriterControl'
import { AtomicUnitKnowledgeWriterFenceError } from '../services/atomic-units/AtomicUnitKnowledgeWriterOwnershipFence'

function parseJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value !== 'string') return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * One list item as a consumer can render it. Legacy Knowledge records store item lists as plain
 * strings (376 of 437 live owner-tenant `contact_rollup` fact elements) or as `{label, value}`
 * objects (the other 61); the Atomic-Unit compatibility writer emits `{label, value, unit_ids}`.
 * Every object with a string `value` therefore collapses to `"label: value"` so that no consumer
 * string-coerces an item into `[object Object]`, and the unit lineage stays where a consumer can
 * use it: `metadata_json.included_unit_ids`.
 */
function presentRecordItem(item: unknown): unknown {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item
  const { label, value } = item as { label?: unknown; value?: unknown }
  if (typeof value !== 'string' || !value.trim()) return item
  return typeof label === 'string' && label.trim() ? `${label}: ${value}` : value
}

/**
 * The single record shape both `/api/knowledge/entity/:entityType/:entityId` and
 * `/api/knowledge/records/:id` return, so that a legacy record and a unit-generated one are
 * compared through the code the panels actually consume (`knowledge.compatibility-parity.test.ts`).
 */
export function presentKnowledgeRecord<T extends Record<string, unknown>>(record: T) {
  const items = (value: unknown) => parseJsonArray(value).map(presentRecordItem)
  return {
    ...record,
    facts: items(record.facts_json),
    decisions: items(record.decisions_json),
    action_items: items(record.action_items_json),
    risks: items(record.risks_json),
    opportunities: items(record.opportunities_json),
    entity_refs: parseJsonArray(record.entity_refs_json),
  }
}

function buildTextProjection(values: Array<string | null | undefined>): string {
  return values
    .flatMap((value) => (value ? [value] : []))
    .map((value) => value.trim())
    .filter(Boolean)
    .join('\n')
}

/** Bounded page size for the redacted trace list; the cursor is a created_at instant, never an id. */
export const KNOWLEDGE_TRACE_LIST_DEFAULT_LIMIT = 10
export const KNOWLEDGE_TRACE_LIST_MAX_LIMIT = 50

const traceListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(KNOWLEDGE_TRACE_LIST_MAX_LIMIT).optional(),
  before: z.string().datetime().optional(),
})

const KNOWLEDGE_ORIGIN_PAGE_SIZE = 50
const knowledgeOriginPageQuerySchema = z.object({
  origin_family: z.string().trim().min(1).max(80),
  origin_cursor: z.string().min(1).max(512).optional(),
})
const knowledgeOriginCursorSchema = z.object({
  tenant_id: z.string().uuid(),
  family: z.string().min(1).max(80),
  after_id: z.string().uuid(),
})

function encodeKnowledgeOriginCursor(value: z.infer<typeof knowledgeOriginCursorSchema>): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function decodeKnowledgeOriginCursor(
  value: string,
  tenantId: string,
  family: string
): string | null {
  try {
    const decoded = Buffer.from(value, 'base64url').toString('utf8')
    if (Buffer.from(decoded, 'utf8').toString('base64url') !== value) return null
    const parsed = knowledgeOriginCursorSchema.safeParse(JSON.parse(decoded))
    if (!parsed.success) return null
    if (parsed.data.tenant_id !== tenantId || parsed.data.family !== family) return null
    return parsed.data.after_id
  } catch {
    return null
  }
}

type KnowledgeOverviewRecordGroup = {
  total_records: string
  current_records: string | null
  stale_current_records: string | null
  fresh_current_records: string | null
  invalidated_records: string | null
  latest_generated_at: Date | null
} & (
  | { grouping_id: 1; record_type: string; primary_entity_type: null }
  | { grouping_id: 2; record_type: null; primary_entity_type: string }
  | { grouping_id: 3; record_type: null; primary_entity_type: null }
)

const entityParamsSchema = z.object({
  entityType: z.string().min(1),
  entityId: z.string().min(1),
})

const unitParamsSchema = z.object({
  unitId: z.string().uuid(),
})

/**
 * The store is absent, not merely failing, when the binding table or the owner columns do not
 * exist: 42P01 (undefined_table) and 42703 (undefined_column) are exactly what an unapplied
 * representation migration produces. Anything else is a failed read of a store that is there.
 */
const REPRESENTATION_STORE_ABSENT_SQLSTATES = new Set(['42P01', '42703'])

function representationStoreFailure(error: unknown): {
  kind: 'absent' | 'unavailable'
  reason: string
} {
  const code = (error as { code?: unknown } | null)?.code
  const sqlstate = typeof code === 'string' ? code.trim().toUpperCase() : null
  if (sqlstate && REPRESENTATION_STORE_ABSENT_SQLSTATES.has(sqlstate)) {
    return {
      kind: 'absent',
      reason: `The representation schema is not applied on this database (SQLSTATE ${sqlstate}).`,
    }
  }
  const name = error instanceof Error ? error.name : typeof error
  return {
    kind: 'unavailable',
    reason: sqlstate
      ? `The representation store could not be read (SQLSTATE ${sqlstate}).`
      : `The representation store could not be read (${name}).`,
  }
}

/**
 * The trace list presents four numbers per row -- how many results each retrieval stage returned --
 * and nothing else from the stored stages. Counting them in the process meant node-postgres
 * materialising every stored array first: 299-388 KB of `jsonb` parsed per request to emit a
 * 7-12 KB answer, measured on dev-preview over 16 real rows (issue 0900).
 *
 * So the count is taken where the data already is. `jsonb_array_length` decides every row whose
 * stage is a JSON array, which is every row the retrieval service writes; for anything else the
 * count is `null` and the value itself is handed over, because only the projector can tell an
 * `invalid` stage from an `unavailable` one, and a value that is not an array holds no stage
 * results to be large with. The projected counts are therefore identical either way -- this is a
 * cost change, not a contract change.
 */
function stageResultCount(column: string) {
  return sql<
    number | null
  >`case when jsonb_typeof(${sql.ref(column)}) = 'array' then jsonb_array_length(${sql.ref(column)}) end`
}

/** The stored stage itself, but only when the database could not count it. */
function stageUncountedPayload(column: string) {
  return sql<unknown>`case when jsonb_typeof(${sql.ref(column)}) = 'array' then null else ${sql.ref(column)} end`
}

const stageResultCountColumns = [
  stageResultCount('lexical_results_json').as('lexical_result_count'),
  stageUncountedPayload('lexical_results_json').as('lexical_results_json'),
  stageResultCount('vector_results_json').as('vector_result_count'),
  stageUncountedPayload('vector_results_json').as('vector_results_json'),
  stageResultCount('fused_results_json').as('fused_result_count'),
  stageUncountedPayload('fused_results_json').as('fused_results_json'),
  stageResultCount('selected_knowledge_record_ids').as('selected_result_count'),
  stageUncountedPayload('selected_knowledge_record_ids').as('selected_knowledge_record_ids'),
] as const

function readerAuthorityOf(request: FastifyRequest): KnowledgeReaderAuthority {
  return workspaceCapabilityGranted(request, 'workspace.ai_runtime.manage')
    ? 'workspace_manager'
    : 'ordinary_member'
}

const refreshBodySchema = z.object({
  generation_mode: z.enum(['auto', 'signal_gated', 'manual', 'curated']).optional(),
  mode: z.enum(['async', 'sync']).optional().default('async'),
})

const jobsQuerySchema = z.object({
  entity_type: z.string().min(1).optional(),
  entity_id: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

const backfillBodySchema = z.object({
  scope: z
    .enum(['all', 'knowledge_fragment', 'legacy_ai_summaries', 'semantic_memory_seed'])
    .optional()
    .default('all'),
  processing_mode: z.enum(['batch', 'single']).optional().default('batch'),
})

const retrieveBodySchema = z.object({
  query: z.string().min(1),
  entity_filters: z
    .array(
      z.object({
        entity_type: z.string().min(1),
        entity_id: z.string().min(1),
      })
    )
    .optional(),
  record_types: z.array(z.string().min(1)).optional(),
  language: z.string().min(1).optional().nullable(),
  max_results: z.number().min(1).max(20).optional(),
  consumer_type: z
    .enum(['chat', 'ai_employee', 'semantic_search', 'workflow', 'builder_preview'])
    .optional(),
  consumer_id: z.string().optional().nullable(),
  embedding_tier: z.enum(['primary', 'detail']).optional(),
})

/**
 * AU6.consumer-migration, contact family, shadow only.
 *
 * The two record routes below keep returning the legacy record at every writer-control stage. When
 * a family's stage is `shadow` the observer additionally reads the current `knowledge_compatibility`
 * projection head and records how the two differ, so that the evidence a promotion decision needs
 * exists before anything is promoted. The gate lives in the service: a family outside its scope
 * costs one array check and issues no SQL, and `legacy_primary` reads the writer control and stops.
 * That control read is memoized per tenant and family for a few seconds and its two catalog probes
 * are remembered for the life of the process, so the steady-state cost of the gate on these two hot
 * routes is no round trip at all, not one per returned record.
 * Nothing here can change a response — the call is awaited but its result never reaches the reply,
 * and a failure is logged rather than raised.
 */
export function createAtomicUnitKnowledgeShadowObserver(
  logger: AtomicUnitTelemetryLogger
): AtomicUnitKnowledgeShadowObserver {
  const projectionDb = getDatabase() as unknown as Kysely<AtomicUnitProjectionDatabase>
  return new AtomicUnitKnowledgeConsumerDualReadService(
    new MemoizedAtomicUnitProjectionWriterControlReader(
      new KyselyAtomicUnitProjectionWriterControlReader(projectionDb)
    ),
    new KyselyAtomicUnitCurrentProjectionProvider(projectionDb),
    new AtomicUnitKnowledgeShadowMetricLogger(logger),
    presentKnowledgeRecord
  )
}

export interface KnowledgeRoutesOptions {
  /** Injected in tests; `null` disables the shadow observation entirely. */
  atomicUnitShadowObserver?: AtomicUnitKnowledgeShadowObserver | null
  /** Injected in tests; production reads the tenant-scoped current writer control. */
  atomicUnitProjectionWriterControlReader?: AtomicUnitProjectionWriterControlReader
}

async function observeAtomicUnitKnowledgeShadow(
  fastify: FastifyInstance,
  observer: AtomicUnitKnowledgeShadowObserver | null,
  request: Readonly<AtomicUnitKnowledgeDualReadRequest>
): Promise<void> {
  if (!observer) return
  try {
    await observer.observe(request)
  } catch (error) {
    fastify.log.warn({ error }, 'Atomic Unit knowledge shadow observation failed')
  }
}

export async function knowledgeRoutes(
  fastify: FastifyInstance,
  options: KnowledgeRoutesOptions = {}
): Promise<void> {
  let resolvedShadowObserver: AtomicUnitKnowledgeShadowObserver | null | undefined
  let resolvedWriterControlReader: AtomicUnitProjectionWriterControlReader | undefined
  const shadowObserver = (): AtomicUnitKnowledgeShadowObserver | null => {
    if (options.atomicUnitShadowObserver !== undefined) return options.atomicUnitShadowObserver
    resolvedShadowObserver ??= createAtomicUnitKnowledgeShadowObserver(fastify.log)
    return resolvedShadowObserver
  }
  const writerControlReader = (): AtomicUnitProjectionWriterControlReader => {
    resolvedWriterControlReader ??=
      options.atomicUnitProjectionWriterControlReader ??
      new KyselyAtomicUnitProjectionWriterControlReader(
        getDatabase() as unknown as Kysely<AtomicUnitProjectionDatabase>
      )
    return resolvedWriterControlReader
  }

  fastify.get(
    '/api/knowledge/overview',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })

        const db = getDatabase()
        const rawQuery = request.query as Record<string, unknown>
        if (rawQuery.origin_family !== undefined || rawQuery.origin_cursor !== undefined) {
          const parsedQuery = knowledgeOriginPageQuerySchema.safeParse(rawQuery)
          if (!parsedQuery.success) {
            return reply.status(400).send({
              error: 'Invalid knowledge origin page request',
              error_code: 'INVALID_KNOWLEDGE_ORIGIN_PAGE',
            })
          }
          const { origin_family: family, origin_cursor: cursor } = parsedQuery.data
          const afterId = cursor ? decodeKnowledgeOriginCursor(cursor, tenantId, family) : null
          if (cursor && !afterId) {
            return reply.status(400).send({
              error: 'Invalid knowledge origin cursor for this tenant and family',
              error_code: 'INVALID_KNOWLEDGE_ORIGIN_CURSOR',
            })
          }
          let originQuery = db
            .selectFrom('ai_knowledge_record as record')
            .select([
              'record.id',
              'record.record_type',
              'record.primary_entity_id',
              sql<string | null>`record.metadata_json ->> 'projection_origin'`.as(
                'projection_origin'
              ),
            ])
            .where('record.tenant_id', '=', tenantId)
            .where(sql<string>`coalesce(record.primary_entity_type, 'unscoped')`, '=', family)
            .where('record.is_current', '=', true)
            .where('record.invalidated_at', 'is', null)
            .where(tenantVisibleKnowledgeRecordSql('record', tenantId))
          if (afterId) originQuery = originQuery.where('record.id', '>', afterId)
          const rows = await originQuery
            .orderBy('record.id', 'asc')
            .limit(KNOWLEDGE_ORIGIN_PAGE_SIZE + 1)
            .execute()
          const hasMore = rows.length > KNOWLEDGE_ORIGIN_PAGE_SIZE
          const records = rows.slice(0, KNOWLEDGE_ORIGIN_PAGE_SIZE)
          const last = records.at(-1)
          return reply.status(200).send({
            record_origins: {
              family,
              records,
              observed_at: new Date().toISOString(),
              next_cursor:
                hasMore && last
                  ? encodeKnowledgeOriginCursor({ tenant_id: tenantId, family, after_id: last.id })
                  : null,
            },
          })
        }
        const now = new Date()
        const userId = request.user?.id || null
        const embeddingRuntime = userId
          ? await getKnowledgeEmbeddingService().resolveEmbeddingRuntime({ tenantId })
          : null

        const primaryEntityType = sql`coalesce(record.primary_entity_type, 'unscoped')`
        const { rows: recordGroups } = await sql<KnowledgeOverviewRecordGroup>`
          select
            grouping(record.record_type, ${primaryEntityType}) as grouping_id,
            record.record_type,
            ${primaryEntityType} as primary_entity_type,
            count(*) as total_records,
            sum(case when record.is_current = true and record.invalidated_at is null
              then 1 else 0 end) as current_records,
            sum(case when record.is_current = true and record.invalidated_at is null
              and record.stale_after is not null and record.stale_after < ${now}
              then 1 else 0 end) as stale_current_records,
            sum(case when record.is_current = true and record.invalidated_at is null
              and (record.stale_after is null or record.stale_after >= ${now})
              then 1 else 0 end) as fresh_current_records,
            sum(case when record.invalidated_at is not null
              then 1 else 0 end) as invalidated_records,
            max(record.generated_at) as latest_generated_at
          from ai_knowledge_record as record
          where record.tenant_id = ${tenantId}
            and ${tenantVisibleKnowledgeRecordSql('record', tenantId)}
          group by grouping sets ((), (record.record_type), (${primaryEntityType}))
          order by current_records desc
        `.execute(db)
        const totals = recordGroups.find((row) => row.grouping_id === 3)
        const byRecordTypeRows = recordGroups.filter((row) => row.grouping_id === 1)
        const byEntityTypeRows = recordGroups.filter((row) => row.grouping_id === 2)

        const embeddings = await db
          .selectFrom('ai_knowledge_embedding as embedding')
          .innerJoin('ai_knowledge_record as record', 'record.id', 'embedding.knowledge_record_id')
          .select((eb) => [
            eb.fn.countAll<number>().as('total_embeddings'),
            eb.fn
              .sum<number>(sql<number>`case when embedding.is_current = true then 1 else 0 end`)
              .as('current_embeddings'),
          ])
          .where('embedding.tenant_id', '=', tenantId)
          .where('record.tenant_id', '=', tenantId)
          .where(tenantVisibleKnowledgeRecordSql('record', tenantId))
          .executeTakeFirst()
        const traces = await db
          .selectFrom('ai_retrieval_trace')
          .select((eb) => eb.fn.countAll<number>().as('total_traces'))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst()
        const byEntityTypeWithWriterStages = await Promise.all(
          byEntityTypeRows.map(async (row) => {
            if (row.primary_entity_type === 'unscoped') {
              return { ...row, writer_control: { state: 'not_applicable' as const } }
            }
            try {
              const control = await writerControlReader().getControl(
                tenantId,
                row.primary_entity_type
              )
              return control
                ? { ...row, writer_control: { state: 'available' as const, stage: control.stage } }
                : {
                    ...row,
                    writer_control: {
                      state: 'unknown' as const,
                      reason: 'not_configured' as const,
                    },
                  }
            } catch (error) {
              return {
                ...row,
                writer_control:
                  error instanceof AtomicUnitKnowledgeWriterFenceError
                    ? { state: 'error' as const, code: error.code }
                    : { state: 'error' as const, code: 'WRITER_CONTROL_READ_FAILED' as const },
              }
            }
          })
        )
        const jobCounts = await db
          .selectFrom(
            sql<{ tenant_id: string; status: string; job_type: string }>`(
              select tenant_id, status, job_type from ai_knowledge_job
              union all
              select tenant_id, status, job_type from ai_knowledge_job_archive
            )`.as('jobs')
          )
          .select(['status', 'job_type'])
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .where('tenant_id', '=', tenantId)
          .where('job_type', 'not in', PRIVATE_AUDIO_KNOWLEDGE_JOB_TYPES)
          .groupBy(['status', 'job_type'])
          .execute()
        const embeddingBatchRows = await db
          .selectFrom('ai_knowledge_embedding_batch')
          .select(['status'])
          .where('tenant_id', '=', tenantId)
          .orderBy('created_at', 'desc')
          .limit(200)
          .execute()

        let totalJobs = 0
        const jobsByStatus = new Map<string, number>()
        const jobsByType = new Map<string, number>()
        for (const { status, job_type, count } of jobCounts) {
          const amount = Number(count)
          totalJobs += amount
          jobsByStatus.set(status, (jobsByStatus.get(status) ?? 0) + amount)
          jobsByType.set(job_type, (jobsByType.get(job_type) ?? 0) + amount)
        }
        const jobsSummary = {
          total: totalJobs,
          pending: jobsByStatus.get('pending') ?? 0,
          running: jobsByStatus.get('running') ?? 0,
          completed: jobsByStatus.get('completed') ?? 0,
          failed: jobsByStatus.get('failed') ?? 0,
          skipped: jobsByStatus.get('skipped') ?? 0,
          refresh_entity: jobsByType.get('refresh_entity') ?? 0,
          backfill_legacy: jobsByType.get('backfill_legacy') ?? 0,
        }
        const embeddingBatchesSummary = {
          total: embeddingBatchRows.length,
          pending: embeddingBatchRows.filter((row) => row.status === 'pending').length,
          running: embeddingBatchRows.filter((row) => row.status === 'running').length,
          completed: embeddingBatchRows.filter((row) => row.status === 'completed').length,
          failed: embeddingBatchRows.filter((row) => row.status === 'failed').length,
          cancelled: embeddingBatchRows.filter((row) => row.status === 'cancelled').length,
        }

        return reply.status(200).send({
          overview: {
            total_records: Number(totals?.total_records || 0),
            current_records: Number(totals?.current_records || 0),
            stale_current_records: Number(totals?.stale_current_records || 0),
            fresh_current_records: Number(totals?.fresh_current_records || 0),
            invalidated_records: Number(totals?.invalidated_records || 0),
            total_embeddings: Number(embeddings?.total_embeddings || 0),
            current_embeddings: Number(embeddings?.current_embeddings || 0),
            total_traces: Number(traces?.total_traces || 0),
            latest_generated_at: totals?.latest_generated_at || null,
            embedding_runtime: {
              ready: Boolean(embeddingRuntime),
              reason: userId
                ? embeddingRuntime
                  ? 'active_embedding_runtime'
                  : 'no_active_embedding_runtime'
                : 'no_user_context',
              provider: embeddingRuntime?.provider || null,
              model: embeddingRuntime?.model || null,
              policy: 'tenant_visible_records_with_contact_mail_aggregates_only',
            },
            generation_prompt: {
              version: KNOWLEDGE_GENERATION_PROMPT_VERSION,
              text: KNOWLEDGE_GENERATION_SYSTEM_PROMPT,
            },
            jobs: jobsSummary,
            embedding_batches: embeddingBatchesSummary,
            by_record_type: byRecordTypeRows.map((row) => ({
              key: row.record_type,
              total_records: Number(row.total_records || 0),
              current_records: Number(row.current_records || 0),
              stale_current_records: Number(row.stale_current_records || 0),
            })),
            by_primary_entity_type: byEntityTypeWithWriterStages.map((row) => ({
              key: row.primary_entity_type,
              total_records: Number(row.total_records || 0),
              current_records: Number(row.current_records || 0),
              stale_current_records: Number(row.stale_current_records || 0),
              writer_control: row.writer_control,
            })),
          },
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to load knowledge overview')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to load knowledge overview',
        })
      }
    }
  )

  fastify.get(
    '/api/knowledge/embedding-batches',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const limit = Math.min(Math.max(Number((request.query as any)?.limit || 20), 1), 50)
        const batches = await getDatabase()
          .selectFrom('ai_knowledge_embedding_batch')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .orderBy('created_at', 'desc')
          .limit(limit)
          .execute()
        return reply.status(200).send({ batches })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to load embedding batches')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to load embedding batches',
        })
      }
    }
  )

  fastify.get(
    '/api/knowledge/embedding-batches/:id',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const { id } = request.params as { id: string }
        const batch = await getDatabase()
          .selectFrom('ai_knowledge_embedding_batch')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('id', '=', id)
          .executeTakeFirst()
        if (!batch) return reply.status(404).send({ error: 'Embedding batch not found' })
        const segments = await getDatabase()
          .selectFrom('ai_knowledge_embedding_batch_segment')
          .selectAll()
          .where('embedding_batch_id', '=', id)
          .orderBy('segment_index', 'asc')
          .execute()
        return reply.status(200).send({ batch, segments })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to load embedding batch detail')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to load embedding batch detail',
        })
      }
    }
  )

  fastify.post(
    '/api/knowledge/jobs/:id/cancel',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const { id } = request.params as { id: string }
        const job = await getKnowledgeJobService().cancelJob(tenantId, id)
        if (!job) return reply.status(404).send({ error: 'Knowledge job not found' })
        return reply.status(200).send({ job })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to cancel knowledge job')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to cancel knowledge job',
        })
      }
    }
  )

  fastify.get(
    '/api/knowledge/entity/:entityType/:entityId',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = entityParamsSchema.parse(request.params)
        // Mail is owned by its mailbox's user and this read is tenant-wide (issue 1298): a mail
        // entity has no tenant knowledge, answered by type alone so it is no existence oracle.
        if (isMailKnowledgeEntityType(params.entityType)) {
          return reply.status(404).send({ error: 'Knowledge not found' })
        }
        const service = new KnowledgeRecordService()
        const records = await service.getCurrentByEntity(
          tenantId,
          params.entityType,
          params.entityId
        )
        const payload = await Promise.all(
          records.map(async (record) => ({
            record: presentKnowledgeRecord(record as unknown as Record<string, unknown>),
            links: await service.getLinks(tenantId, record.id),
            evidence: await service.getEvidence(tenantId, record.id),
          }))
        )
        const observer = shadowObserver()
        for (const entry of payload) {
          await observeAtomicUnitKnowledgeShadow(fastify, observer, {
            consumer: 'knowledge.entity',
            tenant_id: tenantId,
            object_family: params.entityType,
            primary_entity_id: params.entityId,
            legacy_record: entry.record,
          })
        }
        return reply.status(200).send({ records: payload })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to load entity knowledge')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to load knowledge' })
      }
    }
  )

  fastify.get(
    '/api/knowledge/records/:id',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const { id } = request.params as { id: string }
        const service = new KnowledgeRecordService()
        const record = await service.getById(tenantId, id)
        if (!record) return reply.status(404).send({ error: 'Knowledge record not found' })
        const presented = presentKnowledgeRecord(record as unknown as Record<string, unknown>)
        const payload = {
          record: presented,
          links: await service.getLinks(tenantId, id),
          evidence: await service.getEvidence(tenantId, id),
        }
        const objectFamily = presented.primary_entity_type
        const primaryEntityId = presented.primary_entity_id
        if (typeof objectFamily === 'string' && typeof primaryEntityId === 'string') {
          await observeAtomicUnitKnowledgeShadow(fastify, shadowObserver(), {
            consumer: 'knowledge.record',
            tenant_id: tenantId,
            object_family: objectFamily,
            primary_entity_id: primaryEntityId,
            legacy_record: presented,
          })
        }
        return reply.status(200).send(payload)
      } catch (error) {
        fastify.log.error({ error }, 'Failed to load knowledge record')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to load knowledge record',
        })
      }
    }
  )

  fastify.post(
    '/api/knowledge/entity/:entityType/:entityId/detail-embeddings',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id || null
        if (!tenantId || !userId) {
          return reply.status(401).send({ error: 'Unauthorized' })
        }

        const params = entityParamsSchema.parse(request.params)
        const records = await new KnowledgeRecordService().getCurrentByEntity(
          tenantId,
          params.entityType,
          params.entityId
        )

        let embeddedRecords = 0
        for (const record of records) {
          const textProjection = buildTextProjection([
            record.title,
            record.summary_short,
            record.summary_long,
          ])
          if (!textProjection) continue
          const result = await getKnowledgeEmbeddingService().generateAndStoreForRecord({
            tenantId,
            userId,
            knowledgeRecordId: record.id,
            textProjection,
            language: record.language,
            purpose: 'retrieval',
            tier: 'detail',
          })
          if (result && result.length > 0) embeddedRecords += 1
        }

        return reply.status(200).send({
          ok: true,
          record_count: records.length,
          embedded_record_count: embeddedRecords,
          tier: 'detail',
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to generate detail embeddings')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to generate detail embeddings',
        })
      }
    }
  )

  fastify.post(
    '/api/knowledge/entity/:entityType/:entityId/refresh',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id || null
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const params = entityParamsSchema.parse(request.params)
        const body = refreshBodySchema.parse(request.body || {})
        if (body.mode !== 'sync') {
          const queued = await getKnowledgeJobService().enqueueEntityRefresh({
            tenantId,
            userId,
            entityType: params.entityType as any,
            entityId: params.entityId,
            source: 'api_refresh',
          })
          return reply.status(202).send({ queued: true, job: queued })
        }
        const record = await getKnowledgeGenerationService().refreshEntity({
          tenantId,
          userId,
          entityType: params.entityType as any,
          entityId: params.entityId,
          generationMode: body.generation_mode,
        })
        if (!record) {
          return reply.status(200).send({
            skipped: true,
            reason: 'No eligible knowledge artifact generated for this entity.',
          })
        }
        const service = new KnowledgeRecordService()
        return reply.status(200).send({
          skipped: false,
          record,
          links: await service.getLinks(tenantId, record.id),
          evidence: await service.getEvidence(tenantId, record.id),
        })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to refresh entity knowledge')
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: 'Invalid request', details: error.issues })
        }
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to refresh knowledge' })
      }
    }
  )

  fastify.get(
    '/api/knowledge/jobs',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const query = jobsQuerySchema.parse(request.query || {})
        const jobs = await getKnowledgeJobService().listJobs(tenantId, {
          entityType: query.entity_type,
          entityId: query.entity_id,
          limit: query.limit,
        })
        return reply.status(200).send({ jobs })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to load knowledge jobs')
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: 'Invalid request', details: error.issues })
        }
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to load knowledge jobs' })
      }
    }
  )

  fastify.get(
    '/api/knowledge/jobs/:id',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const { id } = request.params as { id: string }
        const job = await getKnowledgeJobService().getJobById(tenantId, id)
        if (!job) return reply.status(404).send({ error: 'Knowledge job not found' })
        return reply.status(200).send(job)
      } catch (error) {
        fastify.log.error({ error }, 'Failed to load knowledge job')
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to load knowledge job' })
      }
    }
  )

  fastify.post(
    '/api/knowledge/backfill',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id || null
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const body = backfillBodySchema.parse(request.body || {})
        const job = await getKnowledgeJobService().enqueueBackfill({
          tenantId,
          userId,
          scope: body.scope,
          processingMode: body.processing_mode,
        })
        return reply.status(202).send({ queued: true, job })
      } catch (error) {
        fastify.log.error({ error }, 'Failed to enqueue knowledge backfill')
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: 'Invalid request', details: error.issues })
        }
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to enqueue knowledge backfill',
        })
      }
    }
  )

  fastify.post(
    '/api/knowledge/retrieve',
    { preHandler: [requireAuth] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        const userId = request.user?.id || null
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const body = retrieveBodySchema.parse(request.body)
        const result = await getKnowledgeRetrievalService().retrieve({
          tenantId,
          userId,
          query: body.query,
          entityFilters: body.entity_filters?.map((item) => ({
            entityType: item.entity_type,
            entityId: item.entity_id,
          })),
          recordTypes: body.record_types,
          language: body.language || null,
          maxResults: body.max_results,
          consumerType: body.consumer_type,
          consumerId: body.consumer_id || null,
          embeddingTier: body.embedding_tier,
        })
        return reply.status(200).send(result)
      } catch (error) {
        fastify.log.error({ error }, 'Failed to retrieve knowledge')
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: 'Invalid request', details: error.issues })
        }
        return reply
          .status(500)
          .send({ error: error instanceof Error ? error.message : 'Failed to retrieve knowledge' })
      }
    }
  )

  /**
   * The redacted retrieval-trace list. It exists so a product surface can show *which* stages ran
   * and how much each returned, without a single stored payload leaving the server: every row goes
   * through `presentKnowledgeRetrievalTrace`, the same whitelist projection the detail route uses.
   *
   * Guarded exactly like the detail route. `KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_ACCESS_CONTRACT`
   * pins `ordinary_member_access: 'deny'`, so an ordinary member is answered 403 here on purpose --
   * the legacy trace table has no actor binding to narrow the list by.
   */
  fastify.get(
    '/api/knowledge/traces',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const query = traceListQuerySchema.parse(request.query ?? {})
        const limit = query.limit ?? KNOWLEDGE_TRACE_LIST_DEFAULT_LIMIT

        // limit + 1 is the truthful way to know there is a next page without a second count query.
        let statement = getDatabase()
          .selectFrom('ai_retrieval_trace')
          .select([
            'id',
            'consumer_type',
            // The four stage payloads are counted at the database and left there (issue 0900):
            // the presented projection is four lengths, and fetching the arrays to measure them
            // cost 300-390 KB of jsonb parsed per request to emit 7-12 KB. `jsonb_array_length`
            // answers for the shape every real row has; anything that is *not* a JSON array is
            // still handed over verbatim, because only the projector can tell `invalid` from
            // `unavailable`, and a non-array carries no stage results to be large with.
            ...stageResultCountColumns,
            'token_estimate',
            'created_at',
          ])
          .where('tenant_id', '=', tenantId)
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(limit + 1)
        if (query.before) statement = statement.where('created_at', '<', new Date(query.before))
        const rows = await statement.execute()

        const page = rows.slice(0, limit)
        const hasMore = rows.length > limit
        const oldest = page.length > 0 ? page[page.length - 1]?.created_at : null

        return reply.status(200).send({
          schema: KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_PROJECTION_LIST_SCHEMA,
          traces: page.map((trace) => presentKnowledgeRetrievalTrace(trace)),
          returned_count: page.length,
          requested_limit: limit,
          // A bounded view says so out loud, and hands back the cursor that continues it.
          truncated: hasMore,
          continuation_ref:
            hasMore && oldest ? new Date(oldest as unknown as string).toISOString() : null,
        })
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: 'Invalid request', details: error.issues })
        }
        fastify.log.error({ error }, 'Failed to list retrieval traces')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to list retrieval traces',
        })
      }
    }
  )

  /**
   * Representation inspection for one stored Unit (AU5 C13-b2). Same guard and the same whitelist
   * boundary as the trace routes: every row leaves through
   * `presentAtomicUnitRepresentationInspection`. The store is read only when the governed
   * `au5.representations.v1` cell is enabled for the tenant -- with the cell off this route issues
   * no representation SQL, which is what keeps the default-off equivalence proof true -- and every
   * way the read can fall short is a named field on a 200, never a 404 or a 500 that hides why:
   * `empty_reason` says why the list is empty, `omissions` says what could not be read.
   *
   * An id that is not a Unit of this tenant answers `unit_status: 'unknown'` whether it belongs to
   * another tenant or to nobody; the two are indistinguishable on purpose.
   */
  fastify.get(
    '/api/knowledge/units/:unitId/representations',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const { unitId } = unitParamsSchema.parse(request.params ?? {})
        const reader = { authority: readerAuthorityOf(request) }
        const db = getDatabase()
        const omissions: KnowledgeUnitRepresentationOmission[] = []
        const cell = ATOMIC_UNIT_AU5_CAPABILITIES.representations

        let capability: KnowledgeUnitRepresentationCapabilityProjection
        try {
          const rollout = await createAtomicUnitProductionRollout(db).getEffectiveRollout({
            tenant_id: tenantId,
            capability_id: cell.id,
            capability_version: cell.version,
          })
          capability = {
            id: cell.id,
            version: cell.version,
            cell_id: cell.cellId,
            state: rollout.state,
            stage: rollout.stage,
            enabled: rollout.enabled,
            materialization_enabled: rollout.materialization_enabled,
            reason: rollout.reason,
          }
        } catch (error) {
          capability = {
            id: cell.id,
            version: cell.version,
            cell_id: cell.cellId,
            state: 'unreadable',
            stage: null,
            enabled: false,
            materialization_enabled: false,
            reason: 'The governed rollout decision could not be read; treated as disabled.',
          }
          omissions.push({
            code: 'rollout_unreadable',
            reason: `The governed rollout decision could not be read (${
              error instanceof Error ? error.name : typeof error
            }).`,
          })
        }

        let unitStatus: KnowledgeUnitRepresentationInspectionInput['unit_status']
        try {
          const unit = await atomicUnitExists(db, tenantId, unitId)
          unitStatus = unit ? 'found' : 'unknown'
        } catch (error) {
          unitStatus = 'unverified'
          omissions.push({
            code: 'unit_unverified',
            reason: `The Unit could not be looked up (${
              error instanceof Error ? error.name : typeof error
            }).`,
          })
        }

        let inspection: KnowledgeUnitRepresentationInspectionInput['inspection'] = null
        let storeFailure: KnowledgeUnitRepresentationInspectionInput['store_failure'] = null
        if (unitStatus === 'found' && capability.enabled) {
          try {
            inspection = await inspectStoredUnitRepresentations(
              new KyselyAtomicUnitRepresentationPersistence(db),
              {
                tenant_id: tenantId,
                atomic_unit_id: unitId,
                preview_max_chars:
                  KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT.artifact_preview_max_chars,
              }
            )
          } catch (error) {
            storeFailure = representationStoreFailure(error)
            fastify.log.warn(
              { error, unitId, kind: storeFailure.kind },
              'Representation store read disclosed as omission'
            )
          }
        }

        return reply.status(200).send(
          presentAtomicUnitRepresentationInspection({
            unit_id: unitId,
            unit_status: unitStatus,
            reader,
            capability,
            inspection,
            store_failure: storeFailure,
            omissions,
          })
        )
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: 'Invalid request', details: error.issues })
        }
        fastify.log.error({ error }, 'Failed to inspect unit representations')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to inspect unit representations',
        })
      }
    }
  )

  fastify.get(
    '/api/knowledge/traces/:id',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const tenantId = request.user?.tenant_id || request.tenantId
        if (!tenantId) return reply.status(401).send({ error: 'Unauthorized: No tenant ID' })
        const { id } = request.params as { id: string }
        const trace = await getDatabase()
          .selectFrom('ai_retrieval_trace')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('id', '=', id)
          .executeTakeFirst()
        if (!trace) return reply.status(404).send({ error: 'Retrieval trace not found' })
        return reply.status(200).send(presentKnowledgeRetrievalTrace(trace))
      } catch (error) {
        fastify.log.error({ error }, 'Failed to load retrieval trace')
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to load retrieval trace',
        })
      }
    }
  )
}
