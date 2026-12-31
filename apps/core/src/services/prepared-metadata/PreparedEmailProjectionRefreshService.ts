import { Kysely, sql } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { PreparedObjectMetadataService } from './PreparedObjectMetadataService'
import type {
  PreparedEmailProjectionRefreshInput,
  PreparedEmailProjectionRefreshObjectTypeSummary,
  PreparedEmailProjectionRefreshResult,
} from './types'

const DETERMINISTIC_RECIPE_KEY = 'deterministic.object_ref_v1'
const DEFAULT_REFRESH_KEY = 'email_lane_bridge_v1'
const DEFAULT_LIMIT = 500
const MAX_LIMIT = 50000
const OBJECT_TYPE_ORDER = ['email_message', 'email_thread', 'asset'] as const

type RefreshObjectType = (typeof OBJECT_TYPE_ORDER)[number]

interface RefreshCandidate {
  tenantId: string
  objectRefId: string
  objectType: RefreshObjectType
  objectId: string
  fullEnrichmentEligible: boolean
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

function qualifiedEmailPredicate(qAlias = 'q', dAlias = 'd') {
  return sql`
    (
      ${sql.ref(`${qAlias}.gate_decision`)} IN ('keep_high', 'keep_normal')
      OR (
        ${sql.ref(`${qAlias}.gate_decision`)} = 'keep_low'
        AND (
          ${sql.ref(`${dAlias}.importance_band`)} = 'high'
          OR ${sql.ref(`${dAlias}.urgency_band`)} = 'high'
        )
      )
    )
  `
}

export class PreparedEmailProjectionRefreshService {
  private readonly metadataService: PreparedObjectMetadataService

  constructor(private db: Kysely<Database> = getDatabase()) {
    this.metadataService = new PreparedObjectMetadataService(db)
  }

  async refresh(
    input: PreparedEmailProjectionRefreshInput
  ): Promise<PreparedEmailProjectionRefreshResult> {
    const dryRun = input.dryRun !== false
    const execute = Boolean(input.execute)
    const forceRefresh = input.forceRefresh !== false
    const refreshKey = forceRefresh ? normalizeText(input.refreshKey) || DEFAULT_REFRESH_KEY : null
    const limit = normalizeLimit(input.limit)
    const tenantId = normalizeText(input.tenantId)
    const tenantScope = input.allowAllTenants && !tenantId ? 'all_tenants' : 'authenticated_tenant'
    const objectTypes = this.resolveObjectTypes(input.objectType)

    if (!input.allowAllTenants && !tenantId) {
      throw new Error('tenantId is required for API-scoped deterministic email projection refresh')
    }

    const result: PreparedEmailProjectionRefreshResult = {
      status: 'ok',
      dry_run: dryRun,
      force_refresh: forceRefresh,
      refresh_key: refreshKey,
      execute,
      tenant_scope: tenantScope,
      limit,
      scanned: 0,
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
      throw new Error(`Unsupported deterministic email refresh objectType: ${normalized}`)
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
  }): Promise<PreparedEmailProjectionRefreshObjectTypeSummary> {
    const summary: PreparedEmailProjectionRefreshObjectTypeSummary = {
      object_type: input.objectType,
      scanned: input.candidates.length,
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
        priority: 55,
        fullEnrichmentEligible: candidate.fullEnrichmentEligible,
        forceRefresh: input.forceRefresh,
        refreshKey: input.refreshKey,
      })

      if (!enqueue.jobId) {
        summary.failed += 1
        continue
      }

      if (enqueue.created) {
        summary.created_jobs += 1
      } else {
        summary.existing_jobs += 1
      }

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
  }): Promise<RefreshCandidate[]> {
    switch (input.objectType) {
      case 'email_message':
        return this.fetchEmailMessageRefs(input)
      case 'email_thread':
        return this.fetchEmailThreadRefs(input)
      case 'asset':
        return this.fetchQualifiedEmailAssetRefs(input)
      default:
        return []
    }
  }

  private async fetchEmailMessageRefs(input: {
    tenantId: string | null
    limit: number
  }): Promise<RefreshCandidate[]> {
    const tenantClause = input.tenantId ? sql`AND ref.tenant_id = ${input.tenantId}::uuid` : sql``
    const result = await sql<any>`
      WITH latest_q AS (
        SELECT DISTINCT ON (tenant_id, email_id)
          tenant_id, email_id, gate_decision, processed_at, created_at
        FROM email_qualification
        ORDER BY tenant_id, email_id, processed_at DESC NULLS LAST, created_at DESC
      ),
      latest_d AS (
        SELECT DISTINCT ON (tenant_id, email_id)
          tenant_id, email_id, importance_band, urgency_band, processed_at, created_at
        FROM email_lane_d_result
        ORDER BY tenant_id, email_id, processed_at DESC NULLS LAST, created_at DESC
      )
      SELECT
        ref.id AS object_ref_id,
        ref.tenant_id,
        ref.object_type,
        ref.object_id,
        q.gate_decision,
        d.importance_band,
        d.urgency_band
      FROM object_ref ref
      JOIN email_message em
        ON em.id = ref.object_id
       AND em.tenant_id = ref.tenant_id
       AND em.deleted_at IS NULL
      JOIN latest_q q
        ON q.tenant_id = em.tenant_id
       AND q.email_id = em.id
      LEFT JOIN latest_d d
        ON d.tenant_id = em.tenant_id
       AND d.email_id = em.id
      WHERE ref.deleted_at IS NULL
        AND ref.object_type = 'email_message'
        ${tenantClause}
        AND ${qualifiedEmailPredicate('q', 'd')}
      ORDER BY ref.updated_at ASC, ref.id ASC
      LIMIT ${input.limit}
    `.execute(this.db)

    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      objectRefId: row.object_ref_id,
      objectType: 'email_message',
      objectId: row.object_id,
      fullEnrichmentEligible:
        row.gate_decision === 'keep_high' ||
        row.gate_decision === 'keep_normal' ||
        row.importance_band === 'high' ||
        row.urgency_band === 'high',
    }))
  }

  private async fetchEmailThreadRefs(input: {
    tenantId: string | null
    limit: number
  }): Promise<RefreshCandidate[]> {
    const tenantClause = input.tenantId ? sql`AND ref.tenant_id = ${input.tenantId}::uuid` : sql``
    const result = await sql<any>`
      WITH latest_q AS (
        SELECT DISTINCT ON (tenant_id, email_id)
          tenant_id, email_id, gate_decision, processed_at, created_at
        FROM email_qualification
        ORDER BY tenant_id, email_id, processed_at DESC NULLS LAST, created_at DESC
      ),
      latest_d AS (
        SELECT DISTINCT ON (tenant_id, email_id)
          tenant_id, email_id, importance_band, urgency_band, processed_at, created_at
        FROM email_lane_d_result
        ORDER BY tenant_id, email_id, processed_at DESC NULLS LAST, created_at DESC
      ),
      qualified_threads AS (
        SELECT
          em.tenant_id,
          em.thread_id,
          bool_or(q.gate_decision IN ('keep_high', 'keep_normal') OR d.importance_band = 'high' OR d.urgency_band = 'high') AS full_enrichment_eligible
        FROM email_message em
        JOIN latest_q q
          ON q.tenant_id = em.tenant_id
         AND q.email_id = em.id
        LEFT JOIN latest_d d
          ON d.tenant_id = em.tenant_id
         AND d.email_id = em.id
        WHERE em.deleted_at IS NULL
          AND em.thread_id IS NOT NULL
          AND ${qualifiedEmailPredicate('q', 'd')}
        GROUP BY em.tenant_id, em.thread_id
      )
      SELECT
        ref.id AS object_ref_id,
        ref.tenant_id,
        ref.object_type,
        ref.object_id,
        qt.full_enrichment_eligible
      FROM object_ref ref
      JOIN email_thread thread
        ON thread.id = ref.object_id
       AND thread.tenant_id = ref.tenant_id
       AND thread.deleted_at IS NULL
      JOIN qualified_threads qt
        ON qt.tenant_id = ref.tenant_id
       AND qt.thread_id = ref.object_id
      WHERE ref.deleted_at IS NULL
        AND ref.object_type = 'email_thread'
        ${tenantClause}
      ORDER BY ref.updated_at ASC, ref.id ASC
      LIMIT ${input.limit}
    `.execute(this.db)

    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      objectRefId: row.object_ref_id,
      objectType: 'email_thread',
      objectId: row.object_id,
      fullEnrichmentEligible: Boolean(row.full_enrichment_eligible),
    }))
  }

  private async fetchQualifiedEmailAssetRefs(input: {
    tenantId: string | null
    limit: number
  }): Promise<RefreshCandidate[]> {
    const tenantClause = input.tenantId ? sql`AND ref.tenant_id = ${input.tenantId}::uuid` : sql``
    const result = await sql<any>`
      WITH latest_q AS (
        SELECT DISTINCT ON (tenant_id, email_id)
          tenant_id, email_id, gate_decision, processed_at, created_at
        FROM email_qualification
        ORDER BY tenant_id, email_id, processed_at DESC NULLS LAST, created_at DESC
      ),
      latest_d AS (
        SELECT DISTINCT ON (tenant_id, email_id)
          tenant_id, email_id, importance_band, urgency_band, processed_at, created_at
        FROM email_lane_d_result
        ORDER BY tenant_id, email_id, processed_at DESC NULLS LAST, created_at DESC
      )
      SELECT DISTINCT ON (ref.id)
        ref.id AS object_ref_id,
        ref.tenant_id,
        ref.object_type,
        ref.object_id,
        q.gate_decision,
        d.importance_band,
        d.urgency_band,
        asset.status AS asset_status,
        attachment.dam_ingest_status
      FROM object_ref ref
      JOIN assets asset
        ON asset.id = ref.object_id
       AND asset.tenant_id = ref.tenant_id
       AND asset.deleted_at IS NULL
       AND asset.no_ai_usage = false
      JOIN email_attachment attachment
        ON attachment.asset_id = asset.id
       AND attachment.tenant_id = asset.tenant_id
       AND attachment.deleted_at IS NULL
       AND COALESCE(attachment.is_inline, false) = false
       AND (attachment.disposition IS NULL OR attachment.disposition <> 'inline')
       AND attachment.dam_ingest_status NOT IN ('failed', 'skipped')
      JOIN email_message em
        ON em.id = attachment.email_message_id
       AND em.tenant_id = attachment.tenant_id
       AND em.deleted_at IS NULL
      JOIN latest_q q
        ON q.tenant_id = em.tenant_id
       AND q.email_id = em.id
      LEFT JOIN latest_d d
        ON d.tenant_id = em.tenant_id
       AND d.email_id = em.id
      WHERE ref.deleted_at IS NULL
        AND ref.object_type = 'asset'
        ${tenantClause}
        AND ${qualifiedEmailPredicate('q', 'd')}
      ORDER BY ref.id, ref.updated_at ASC
      LIMIT ${input.limit}
    `.execute(this.db)

    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      objectRefId: row.object_ref_id,
      objectType: 'asset',
      objectId: row.object_id,
      fullEnrichmentEligible: row.asset_status === 'ready' && row.dam_ingest_status === 'ready',
    }))
  }
}

export const preparedEmailProjectionRefreshService = new PreparedEmailProjectionRefreshService()
