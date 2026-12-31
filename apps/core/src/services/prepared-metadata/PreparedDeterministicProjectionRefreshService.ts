import { Kysely, sql } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { PreparedObjectMetadataService } from './PreparedObjectMetadataService'
import type {
  PreparedDeterministicProjectionRefreshInput,
  PreparedDeterministicProjectionRefreshObjectTypeSummary,
  PreparedDeterministicProjectionRefreshResult,
} from './types'

const DETERMINISTIC_RECIPE_KEY = 'deterministic.object_ref_v1'
const DEFAULT_REFRESH_KEY = 'deterministic_projection_coverage_v1'
const DEFAULT_LIMIT = 1000
const MAX_LIMIT = 50000
const OBJECT_TYPE_ORDER = [
  'task',
  'note',
  'contact',
  'company',
  'initiative',
  'initiative_goal',
  'initiative_deliverable',
  'ai_proposal',
  'agent_todo',
  'calendar_event',
  'email_message',
  'email_thread',
  'asset',
] as const

type RefreshObjectType = (typeof OBJECT_TYPE_ORDER)[number]

interface RefreshCandidate {
  tenantId: string
  objectRefId: string
  objectType: RefreshObjectType
  objectId: string
  sourceKind: string
  hasProjection: boolean
}

function normalizeLimit(value: number | null | undefined): number {
  const numberValue = Number(value ?? DEFAULT_LIMIT)
  if (!Number.isFinite(numberValue)) return DEFAULT_LIMIT
  return Math.max(1, Math.min(Math.trunc(numberValue), MAX_LIMIT))
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isHighIntentObjectType(objectType: string): boolean {
  return !['email_message', 'email_thread', 'asset'].includes(objectType)
}

export class PreparedDeterministicProjectionRefreshService {
  private readonly metadataService: PreparedObjectMetadataService

  constructor(private db: Kysely<Database> = getDatabase()) {
    this.metadataService = new PreparedObjectMetadataService(db)
  }

  async refresh(
    input: PreparedDeterministicProjectionRefreshInput
  ): Promise<PreparedDeterministicProjectionRefreshResult> {
    const dryRun = input.dryRun !== false
    const execute = Boolean(input.execute)
    const forceRefresh = input.forceRefresh !== false
    const refreshKey = forceRefresh ? normalizeText(input.refreshKey) || DEFAULT_REFRESH_KEY : null
    const missingOnly = input.missingOnly !== false
    const limit = normalizeLimit(input.limit)
    const tenantId = normalizeText(input.tenantId)
    const tenantScope = input.allowAllTenants && !tenantId ? 'all_tenants' : 'authenticated_tenant'
    const objectTypes = this.resolveObjectTypes(input.objectType)

    if (!input.allowAllTenants && !tenantId) {
      throw new Error('tenantId is required for API-scoped deterministic projection refresh')
    }

    const result: PreparedDeterministicProjectionRefreshResult = {
      status: 'ok',
      dry_run: dryRun,
      force_refresh: forceRefresh,
      refresh_key: refreshKey,
      execute,
      missing_only: missingOnly,
      tenant_scope: tenantScope,
      limit,
      scanned: 0,
      missing_projection: 0,
      created_jobs: 0,
      existing_jobs: 0,
      completed: 0,
      pending: 0,
      failed: 0,
      by_object_type: [],
    }

    for (const objectType of objectTypes) {
      const remaining = limit - result.scanned
      if (remaining <= 0) break

      const candidates = await this.fetchCandidates({
        objectType,
        tenantId,
        limit: remaining,
        missingOnly,
      })
      const summary = await this.processCandidates({
        objectType,
        candidates,
        dryRun,
        execute,
        forceRefresh,
        refreshKey,
      })

      result.by_object_type.push(summary)
      result.scanned += summary.scanned
      result.missing_projection += summary.missing_projection
      result.created_jobs += summary.created_jobs
      result.existing_jobs += summary.existing_jobs
      result.completed += summary.completed
      result.pending += summary.pending
      result.failed += summary.failed
    }

    return result
  }

  private resolveObjectTypes(objectType: string | null | undefined): RefreshObjectType[] {
    const normalized = normalizeText(objectType)
    if (!normalized) return [...OBJECT_TYPE_ORDER]
    if (!OBJECT_TYPE_ORDER.includes(normalized as RefreshObjectType)) {
      throw new Error(`Unsupported deterministic projection refresh objectType: ${normalized}`)
    }
    return [normalized as RefreshObjectType]
  }

  private async processCandidates(input: {
    objectType: RefreshObjectType
    candidates: RefreshCandidate[]
    dryRun: boolean
    execute: boolean
    forceRefresh: boolean
    refreshKey: string | null
  }): Promise<PreparedDeterministicProjectionRefreshObjectTypeSummary> {
    const summary: PreparedDeterministicProjectionRefreshObjectTypeSummary = {
      object_type: input.objectType,
      scanned: input.candidates.length,
      missing_projection: input.candidates.filter((candidate) => !candidate.hasProjection).length,
      created_jobs: 0,
      existing_jobs: 0,
      completed: 0,
      pending: 0,
      failed: 0,
    }

    for (const candidate of input.candidates) {
      if (input.dryRun) continue

      const enqueue = await this.metadataService.enqueueObjectEnrichmentDetailed({
        tenantId: candidate.tenantId,
        objectRefId: candidate.objectRefId,
        recipeKey: DETERMINISTIC_RECIPE_KEY,
        jobKind: 'refresh',
        priority: 60,
        fullEnrichmentEligible: isHighIntentObjectType(candidate.objectType),
        forceRefresh: input.forceRefresh,
        refreshKey: input.refreshKey,
      })

      if (!enqueue.jobId) {
        summary.failed += 1
        continue
      }

      if (enqueue.created) summary.created_jobs += 1
      else summary.existing_jobs += 1

      const shouldExecute =
        input.execute &&
        (enqueue.created ||
          enqueue.existingStatus === 'pending' ||
          (input.forceRefresh && enqueue.existingStatus === 'completed'))

      if (!shouldExecute) {
        if (enqueue.existingStatus === 'completed') summary.completed += 1
        else if (enqueue.existingStatus === 'failed') summary.failed += 1
        else summary.pending += 1
        continue
      }

      try {
        const executed = await this.metadataService.executeJob(enqueue.jobId)
        if (executed.status === 'completed') summary.completed += 1
        else if (executed.status === 'failed') summary.failed += 1
        else summary.pending += 1
      } catch (error) {
        summary.failed += 1
        await this.metadataService.markJobFailure({
          jobId: enqueue.jobId,
          error: error instanceof Error ? error : new Error(String(error)),
        })
      }
    }

    return summary
  }

  private async fetchCandidates(input: {
    objectType: RefreshObjectType
    tenantId: string | null
    limit: number
    missingOnly: boolean
  }): Promise<RefreshCandidate[]> {
    const tenantClause = input.tenantId ? sql`AND ref.tenant_id = ${input.tenantId}::uuid` : sql``
    const missingClause = input.missingOnly ? sql`AND projection.object_ref_id IS NULL` : sql``
    const directSourceAvailabilityClause = input.missingOnly
      ? sql`AND source_object.id IS NOT NULL`
      : sql`AND (source_object.id IS NOT NULL OR projection.object_ref_id IS NOT NULL)`
    const agentTodoAvailabilityClause = input.missingOnly
      ? sql`AND source_object.id IS NOT NULL AND source_run.id IS NOT NULL`
      : sql`AND ((source_object.id IS NOT NULL AND source_run.id IS NOT NULL) OR projection.object_ref_id IS NOT NULL)`
    const sourceAvailabilityClause =
      input.objectType === 'agent_todo'
        ? agentTodoAvailabilityClause
        : directSourceAvailabilityClause
    const sourceJoin =
      input.objectType === 'task'
        ? sql`LEFT JOIN task source_object ON source_object.id = ref.object_id AND source_object.tenant_id = ref.tenant_id AND source_object.deleted_at IS NULL`
        : input.objectType === 'note'
          ? sql`LEFT JOIN notes source_object ON source_object.id = ref.object_id AND source_object.tenant_id = ref.tenant_id AND source_object.deleted_at IS NULL`
          : input.objectType === 'contact'
            ? sql`LEFT JOIN contact source_object ON source_object.id = ref.object_id AND source_object.tenant_id = ref.tenant_id`
            : input.objectType === 'company'
              ? sql`LEFT JOIN company source_object ON source_object.id = ref.object_id AND source_object.tenant_id = ref.tenant_id`
              : input.objectType === 'initiative'
                ? sql`LEFT JOIN initiative source_object ON source_object.id = ref.object_id AND source_object.tenant_id = ref.tenant_id AND source_object.archived_at IS NULL`
                : input.objectType === 'initiative_goal'
                  ? sql`LEFT JOIN initiative_goal source_object ON source_object.id = ref.object_id AND source_object.tenant_id = ref.tenant_id AND source_object.archived_at IS NULL`
                  : input.objectType === 'initiative_deliverable'
                    ? sql`LEFT JOIN initiative_deliverable source_object ON source_object.id = ref.object_id AND source_object.tenant_id = ref.tenant_id`
                    : input.objectType === 'ai_proposal'
                      ? sql`LEFT JOIN ai_proposal source_object ON source_object.id = ref.object_id AND source_object.tenant_id = ref.tenant_id`
                      : input.objectType === 'agent_todo'
                        ? sql`LEFT JOIN agent_todos source_object ON source_object.id = ref.object_id LEFT JOIN agent_runs source_run ON source_run.id = source_object.run_id AND source_run.tenant_id = ref.tenant_id`
                        : input.objectType === 'calendar_event'
                          ? sql`LEFT JOIN calendar_event source_object ON source_object.id = ref.object_id AND source_object.tenant_id = ref.tenant_id AND source_object.deleted_at IS NULL`
                          : input.objectType === 'email_message'
                            ? sql`LEFT JOIN email_message source_object ON source_object.id = ref.object_id AND source_object.tenant_id = ref.tenant_id AND source_object.deleted_at IS NULL`
                            : input.objectType === 'email_thread'
                              ? sql`LEFT JOIN email_thread source_object ON source_object.id = ref.object_id AND source_object.tenant_id = ref.tenant_id AND source_object.deleted_at IS NULL`
                              : sql`LEFT JOIN assets source_object ON source_object.id = ref.object_id AND source_object.tenant_id = ref.tenant_id AND source_object.deleted_at IS NULL`

    const result = await sql<any>`
      SELECT
        ref.tenant_id,
        ref.id AS object_ref_id,
        ref.object_type,
        ref.object_id,
        ref.source_kind,
        projection.object_ref_id IS NOT NULL AS has_projection
      FROM object_ref ref
      ${sourceJoin}
      LEFT JOIN prepared_object_projection projection
        ON projection.tenant_id = ref.tenant_id
       AND projection.object_ref_id = ref.id
       AND projection.projection_key = 'agent_context_v1'
       AND projection.status = 'active'
      WHERE ref.deleted_at IS NULL
        AND ref.no_ai_usage = false
        AND ref.object_type = ${input.objectType}
        ${tenantClause}
        ${missingClause}
        ${sourceAvailabilityClause}
      ORDER BY ref.updated_at ASC, ref.id ASC
      LIMIT ${input.limit}
    `.execute(this.db)

    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      objectRefId: row.object_ref_id,
      objectType: row.object_type,
      objectId: row.object_id,
      sourceKind: row.source_kind,
      hasProjection: Boolean(row.has_projection),
    }))
  }
}

export const preparedDeterministicProjectionRefreshService =
  new PreparedDeterministicProjectionRefreshService()
