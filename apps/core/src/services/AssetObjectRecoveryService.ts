import { sql, type Kysely } from 'kysely'
import {
  getDatabase,
  type AssetProcessingJobStatus,
  type Database,
  type ObjectEnrichmentJobStatus,
} from '../config/database'

export const NON_TEXT_ASSET_RECOVERY_JOB_TYPES = [
  'attachment_ingest',
  'image_transform',
  'pdf_preview',
] as const

export type NonTextAssetRecoveryJobType = (typeof NON_TEXT_ASSET_RECOVERY_JOB_TYPES)[number]
export type RecoveryTenantScope =
  | 'single_tenant'
  | 'all_tenants'
  | 'rejected_unbounded'
  | 'rejected_invalid_tenant'
export type RecoveryMode = 'dry_run' | 'apply'

export const DEFAULT_ASSET_STALE_RUNNING_MINUTES = 30
export const MIN_ASSET_STALE_RUNNING_MINUTES = 5
export const MAX_ASSET_STALE_RUNNING_MINUTES = 24 * 60
export const DEFAULT_RECOVERY_LIMIT = 50
export const MAX_RECOVERY_LIMIT = 500

interface RecoveryBounds {
  runnable: boolean
  tenantId: string | null
  tenantScope: RecoveryTenantScope
  limit: number
  warnings: string[]
}

export interface AssetRecoveryQueryParams {
  tenantId: string | null
  limit: number
  now: Date
  cutoff: Date
}

export interface ObjectRecoveryQueryParams {
  tenantId: string | null
  limit: number
  now: Date
}

export interface AssetRecoveryRow {
  id: string
  tenant_id: string
  asset_id: string
  asset_version_id: string
  job_type: NonTextAssetRecoveryJobType
  status: 'running'
  attempts: number
  max_attempts: number
  locked_at: Date | string | null
  locked_by: string | null
  started_at: Date | string | null
  updated_at: Date | string | null
  recovery_status: Extract<AssetProcessingJobStatus, 'failed' | 'dead_letter'>
  recovery_reason: 'missing_running_lock' | 'stale_running_lock'
}

export interface ObjectRecoveryRow {
  id: string
  tenant_id: string
  workspace_id: string | null
  object_ref_id: string
  object_type: string | null
  object_id: string | null
  recipe_key: string | null
  job_kind: string
  status: 'running'
  attempt: number
  max_attempts: number
  run_after: Date | string
  lease_owner: string | null
  lease_until: Date | string | null
  started_at: Date | string | null
  updated_at: Date | string | null
  recovery_status: Extract<ObjectEnrichmentJobStatus, 'pending' | 'failed'>
  recovery_reason: 'expired_running_lease'
}

export interface AssetRecoveryCandidate {
  id: string
  tenant_id: string
  asset_id: string
  asset_version_id: string
  job_type: NonTextAssetRecoveryJobType
  status: 'running'
  attempts: number
  max_attempts: number
  locked_at: string | null
  locked_by: string | null
  started_at: string | null
  updated_at: string | null
  stale_age_ms: number | null
  recovery_status: Extract<AssetProcessingJobStatus, 'failed' | 'dead_letter'>
  recovery_reason: 'missing_running_lock' | 'stale_running_lock'
}

export interface ObjectRecoveryCandidate {
  id: string
  tenant_id: string
  workspace_id: string | null
  object_ref_id: string
  object_type: string | null
  object_id: string | null
  recipe_key: string | null
  job_kind: string
  status: 'running'
  attempt: number
  max_attempts: number
  run_after: string | null
  lease_owner: string | null
  lease_until: string | null
  started_at: string | null
  updated_at: string | null
  expired_by_ms: number | null
  recovery_status: Extract<ObjectEnrichmentJobStatus, 'pending' | 'failed'>
  recovery_reason: 'expired_running_lease'
}

export interface StaleAssetProcessingRecoveryInput {
  tenantId?: string | null
  allowAllTenants?: boolean
  force?: boolean
  limit?: number | null
  staleRunningMinutes?: number | null
  now?: Date
}

export interface ExpiredObjectEnrichmentRecoveryInput {
  tenantId?: string | null
  allowAllTenants?: boolean
  force?: boolean
  limit?: number | null
  now?: Date
}

interface RecoveryResultBase {
  generated_at: string
  mode: RecoveryMode
  dry_run: boolean
  tenant_id: string | null
  tenant_scope: RecoveryTenantScope
  limit: number
  candidate_count: number
  applied: number
  would_mutate: boolean
  approval_required: boolean
  evidence: Record<string, unknown>
  warnings: string[]
  stop_conditions: string[]
}

export interface StaleAssetProcessingRecoveryResult extends RecoveryResultBase {
  resource: 'asset_processing_jobs'
  job_types: readonly NonTextAssetRecoveryJobType[]
  stale_running_minutes: number
  stale_cutoff: string
  retryable_jobs: number
  dead_letter_jobs: number
  candidates: AssetRecoveryCandidate[]
}

export interface ExpiredObjectEnrichmentRecoveryResult extends RecoveryResultBase {
  resource: 'object_enrichment_job'
  requeued_jobs: number
  failed_jobs: number
  candidates: ObjectRecoveryCandidate[]
}

export interface AssetObjectRecoveryRepository {
  findStaleAssetProcessingJobs(params: AssetRecoveryQueryParams): Promise<AssetRecoveryRow[]>
  applyStaleAssetProcessingRecovery(params: AssetRecoveryQueryParams): Promise<AssetRecoveryRow[]>
  findExpiredObjectEnrichmentJobs(params: ObjectRecoveryQueryParams): Promise<ObjectRecoveryRow[]>
  applyExpiredObjectEnrichmentRecovery(
    params: ObjectRecoveryQueryParams
  ): Promise<ObjectRecoveryRow[]>
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function ageMs(now: Date, value: Date | string | null | undefined): number | null {
  const iso = toIso(value)
  if (!iso) return null
  return Math.max(0, now.getTime() - new Date(iso).getTime())
}

function expiredByMs(now: Date, value: Date | string | null | undefined): number | null {
  const iso = toIso(value)
  if (!iso) return null
  return Math.max(0, now.getTime() - new Date(iso).getTime())
}

function clampLimit(limit: number | null | undefined): number {
  const value = Number(limit ?? DEFAULT_RECOVERY_LIMIT)
  if (!Number.isFinite(value)) return DEFAULT_RECOVERY_LIMIT
  return Math.max(1, Math.min(Math.trunc(value), MAX_RECOVERY_LIMIT))
}

function clampStaleRunningMinutes(value: number | null | undefined): number {
  const minutes = Number(value ?? DEFAULT_ASSET_STALE_RUNNING_MINUTES)
  if (!Number.isFinite(minutes)) return DEFAULT_ASSET_STALE_RUNNING_MINUTES
  return Math.max(
    MIN_ASSET_STALE_RUNNING_MINUTES,
    Math.min(Math.trunc(minutes), MAX_ASSET_STALE_RUNNING_MINUTES)
  )
}

function normalizeTenantId(value: string | null | undefined): string | null {
  const normalized = typeof value === 'string' ? value.trim() : ''
  return normalized || null
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

function resolveBounds(input: {
  tenantId?: string | null
  allowAllTenants?: boolean
  limit?: number | null
}): RecoveryBounds {
  const tenantId = normalizeTenantId(input.tenantId)
  const limit = clampLimit(input.limit)

  if (tenantId && !isUuid(tenantId)) {
    return {
      runnable: false,
      tenantId,
      tenantScope: 'rejected_invalid_tenant',
      limit,
      warnings: ['tenant_id must be a valid UUID; no recovery query was run.'],
    }
  }

  if (!tenantId && input.allowAllTenants !== true) {
    return {
      runnable: false,
      tenantId: null,
      tenantScope: 'rejected_unbounded',
      limit,
      warnings: ['tenant_id is required unless allowAllTenants=true; no recovery query was run.'],
    }
  }

  return {
    runnable: true,
    tenantId,
    tenantScope: tenantId ? 'single_tenant' : 'all_tenants',
    limit,
    warnings: [],
  }
}

function stopConditions(): string[] {
  return [
    'Recovery is bounded by tenant_id unless allowAllTenants=true is passed explicitly.',
    'Apply queries only mutate rows that still match the stale/expired running predicate while row-locked.',
    'This service does not touch Redis, BullMQ jobs, provider APIs, PM2, Docker, or Caddy.',
  ]
}

function mapAssetCandidate(row: AssetRecoveryRow, now: Date): AssetRecoveryCandidate {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    asset_id: row.asset_id,
    asset_version_id: row.asset_version_id,
    job_type: row.job_type,
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    max_attempts: Number(row.max_attempts ?? 0),
    locked_at: toIso(row.locked_at),
    locked_by: row.locked_by ?? null,
    started_at: toIso(row.started_at),
    updated_at: toIso(row.updated_at),
    stale_age_ms: ageMs(now, row.locked_at ?? row.started_at ?? row.updated_at),
    recovery_status: row.recovery_status,
    recovery_reason: row.recovery_reason,
  }
}

function mapObjectCandidate(row: ObjectRecoveryRow, now: Date): ObjectRecoveryCandidate {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    workspace_id: row.workspace_id ?? null,
    object_ref_id: row.object_ref_id,
    object_type: row.object_type ?? null,
    object_id: row.object_id ?? null,
    recipe_key: row.recipe_key ?? null,
    job_kind: row.job_kind,
    status: row.status,
    attempt: Number(row.attempt ?? 0),
    max_attempts: Number(row.max_attempts ?? 0),
    run_after: toIso(row.run_after),
    lease_owner: row.lease_owner ?? null,
    lease_until: toIso(row.lease_until),
    started_at: toIso(row.started_at),
    updated_at: toIso(row.updated_at),
    expired_by_ms: expiredByMs(now, row.lease_until),
    recovery_status: row.recovery_status,
    recovery_reason: row.recovery_reason,
  }
}

function tenantClause(tenantId: string | null) {
  return tenantId ? sql`AND tenant_id = ${tenantId}::uuid` : sql``
}

function objectTenantClause(tenantId: string | null) {
  return tenantId ? sql`AND job.tenant_id = ${tenantId}::uuid` : sql``
}

export class KyselyAssetObjectRecoveryRepository implements AssetObjectRecoveryRepository {
  constructor(private readonly inputDb?: Kysely<Database>) {}

  private get db(): Kysely<Database> {
    return this.inputDb ?? getDatabase()
  }

  async findStaleAssetProcessingJobs(
    params: AssetRecoveryQueryParams
  ): Promise<AssetRecoveryRow[]> {
    const result = await sql<AssetRecoveryRow>`
      SELECT
        id::text,
        tenant_id::text,
        asset_id::text,
        asset_version_id::text,
        job_type::text,
        status::text,
        attempts,
        max_attempts,
        locked_at,
        locked_by,
        started_at,
        updated_at,
        CASE WHEN attempts >= max_attempts THEN 'dead_letter' ELSE 'failed' END AS recovery_status,
        CASE WHEN locked_at IS NULL THEN 'missing_running_lock' ELSE 'stale_running_lock' END AS recovery_reason
      FROM public.asset_processing_jobs
      WHERE status = 'running'
        AND job_type IN ('attachment_ingest', 'image_transform', 'pdf_preview')
        ${tenantClause(params.tenantId)}
        AND (locked_at IS NULL OR locked_at < ${params.cutoff})
      ORDER BY locked_at ASC NULLS FIRST, started_at ASC NULLS FIRST, updated_at ASC, id ASC
      LIMIT ${params.limit}
    `.execute(this.db)

    return result.rows
  }

  async applyStaleAssetProcessingRecovery(
    params: AssetRecoveryQueryParams
  ): Promise<AssetRecoveryRow[]> {
    const result = await sql<AssetRecoveryRow>`
      WITH candidate AS (
        SELECT
          id,
          tenant_id,
          asset_id,
          asset_version_id,
          job_type,
          status,
          attempts,
          max_attempts,
          locked_at,
          locked_by,
          started_at,
          updated_at,
          CASE WHEN attempts >= max_attempts THEN 'dead_letter' ELSE 'failed' END AS recovery_status,
          CASE WHEN locked_at IS NULL THEN 'missing_running_lock' ELSE 'stale_running_lock' END AS recovery_reason
        FROM public.asset_processing_jobs
        WHERE status = 'running'
          AND job_type IN ('attachment_ingest', 'image_transform', 'pdf_preview')
          ${tenantClause(params.tenantId)}
          AND (locked_at IS NULL OR locked_at < ${params.cutoff})
        ORDER BY locked_at ASC NULLS FIRST, started_at ASC NULLS FIRST, updated_at ASC, id ASC
        LIMIT ${params.limit}
        FOR UPDATE SKIP LOCKED
      ),
      updated AS (
        UPDATE public.asset_processing_jobs job
        SET
          status = candidate.recovery_status::text,
          locked_at = NULL,
          locked_by = NULL,
          not_before = ${params.now},
          finished_at = ${params.now},
          last_error = jsonb_build_object(
            'message', 'stale non-text asset processing job recovered',
            'recovered_at', ${params.now.toISOString()}::text,
            'stale_cutoff', ${params.cutoff.toISOString()}::text,
            'job_type', candidate.job_type::text,
            'previous_locked_at', candidate.locked_at,
            'previous_locked_by', candidate.locked_by,
            'recovery_status', candidate.recovery_status::text
          )
        FROM candidate
        WHERE job.id = candidate.id
        RETURNING
          candidate.id::text,
          candidate.tenant_id::text,
          candidate.asset_id::text,
          candidate.asset_version_id::text,
          candidate.job_type::text,
          candidate.status::text,
          candidate.attempts,
          candidate.max_attempts,
          candidate.locked_at,
          candidate.locked_by,
          candidate.started_at,
          candidate.updated_at,
          candidate.recovery_status::text,
          candidate.recovery_reason::text
      )
      SELECT * FROM updated
    `.execute(this.db)

    return result.rows
  }

  async findExpiredObjectEnrichmentJobs(
    params: ObjectRecoveryQueryParams
  ): Promise<ObjectRecoveryRow[]> {
    const result = await sql<ObjectRecoveryRow>`
      SELECT
        job.id::text,
        job.tenant_id::text,
        job.workspace_id::text,
        job.object_ref_id::text,
        ref.object_type::text,
        ref.object_id::text,
        recipe.recipe_key::text,
        job.job_kind::text,
        job.status::text,
        job.attempt,
        job.max_attempts,
        job.run_after,
        job.lease_owner,
        job.lease_until,
        job.started_at,
        job.updated_at,
        CASE WHEN job.attempt < job.max_attempts THEN 'pending' ELSE 'failed' END AS recovery_status,
        'expired_running_lease'::text AS recovery_reason
      FROM public.object_enrichment_job job
      LEFT JOIN public.object_ref ref ON ref.id = job.object_ref_id
      LEFT JOIN public.object_enrichment_recipe recipe ON recipe.id = job.recipe_id
      WHERE job.status = 'running'
        AND job.lease_until IS NOT NULL
        AND job.lease_until < ${params.now}
        ${objectTenantClause(params.tenantId)}
      ORDER BY job.lease_until ASC, job.started_at ASC NULLS FIRST, job.updated_at ASC, job.id ASC
      LIMIT ${params.limit}
    `.execute(this.db)

    return result.rows
  }

  async applyExpiredObjectEnrichmentRecovery(
    params: ObjectRecoveryQueryParams
  ): Promise<ObjectRecoveryRow[]> {
    const result = await sql<ObjectRecoveryRow>`
      WITH candidate AS (
        SELECT
          job.id,
          job.tenant_id,
          job.workspace_id,
          job.object_ref_id,
          ref.object_type,
          ref.object_id,
          recipe.recipe_key,
          job.job_kind,
          job.status,
          job.attempt,
          job.max_attempts,
          job.run_after,
          job.lease_owner,
          job.lease_until,
          job.started_at,
          job.updated_at,
          CASE WHEN job.attempt < job.max_attempts THEN 'pending' ELSE 'failed' END AS recovery_status,
          'expired_running_lease'::text AS recovery_reason
        FROM public.object_enrichment_job job
        LEFT JOIN public.object_ref ref ON ref.id = job.object_ref_id
        LEFT JOIN public.object_enrichment_recipe recipe ON recipe.id = job.recipe_id
        WHERE job.status = 'running'
          AND job.lease_until IS NOT NULL
          AND job.lease_until < ${params.now}
          ${objectTenantClause(params.tenantId)}
        ORDER BY job.lease_until ASC, job.started_at ASC NULLS FIRST, job.updated_at ASC, job.id ASC
        LIMIT ${params.limit}
        FOR UPDATE OF job SKIP LOCKED
      ),
      updated AS (
        UPDATE public.object_enrichment_job job
        SET
          status = candidate.recovery_status,
          lease_owner = NULL,
          lease_until = NULL,
          run_after = ${params.now},
          completed_at = CASE WHEN candidate.recovery_status = 'failed' THEN ${params.now} ELSE NULL END,
          error = jsonb_build_object(
            'message', 'expired object enrichment lease recovered',
            'recovered_at', ${params.now.toISOString()}::text,
            'previous_lease_until', candidate.lease_until,
            'previous_lease_owner', candidate.lease_owner,
            'recovery_status', candidate.recovery_status
          ),
          updated_at = ${params.now}
        FROM candidate
        WHERE job.id = candidate.id
        RETURNING
          candidate.id::text,
          candidate.tenant_id::text,
          candidate.workspace_id::text,
          candidate.object_ref_id::text,
          candidate.object_type::text,
          candidate.object_id::text,
          candidate.recipe_key::text,
          candidate.job_kind::text,
          candidate.status::text,
          candidate.attempt,
          candidate.max_attempts,
          candidate.run_after,
          candidate.lease_owner,
          candidate.lease_until,
          candidate.started_at,
          candidate.updated_at,
          candidate.recovery_status::text,
          candidate.recovery_reason::text
      )
      SELECT * FROM updated
    `.execute(this.db)

    return result.rows
  }
}

export class AssetObjectRecoveryService {
  constructor(
    private readonly repository: AssetObjectRecoveryRepository = new KyselyAssetObjectRecoveryRepository()
  ) {}

  async dryRunStaleAssetProcessingJobs(
    input: StaleAssetProcessingRecoveryInput
  ): Promise<StaleAssetProcessingRecoveryResult> {
    return this.recoverStaleAssetProcessingJobs('dry_run', input)
  }

  async applyStaleAssetProcessingJobs(
    input: StaleAssetProcessingRecoveryInput
  ): Promise<StaleAssetProcessingRecoveryResult> {
    return this.recoverStaleAssetProcessingJobs('apply', input)
  }

  async dryRunExpiredObjectEnrichmentJobs(
    input: ExpiredObjectEnrichmentRecoveryInput
  ): Promise<ExpiredObjectEnrichmentRecoveryResult> {
    return this.recoverExpiredObjectEnrichmentJobs('dry_run', input)
  }

  async applyExpiredObjectEnrichmentJobs(
    input: ExpiredObjectEnrichmentRecoveryInput
  ): Promise<ExpiredObjectEnrichmentRecoveryResult> {
    return this.recoverExpiredObjectEnrichmentJobs('apply', input)
  }

  private async recoverStaleAssetProcessingJobs(
    mode: RecoveryMode,
    input: StaleAssetProcessingRecoveryInput
  ): Promise<StaleAssetProcessingRecoveryResult> {
    const now = input.now ?? new Date()
    const staleRunningMinutes = clampStaleRunningMinutes(input.staleRunningMinutes)
    const cutoff = new Date(now.getTime() - staleRunningMinutes * 60_000)
    const bounds = resolveBounds(input)
    const applyRequested = mode === 'apply'
    const applyAllowed = !applyRequested || input.force === true
    const effectiveMode: RecoveryMode =
      applyRequested && applyAllowed && bounds.runnable ? 'apply' : 'dry_run'
    const rows = bounds.runnable
      ? effectiveMode === 'dry_run'
        ? await this.repository.findStaleAssetProcessingJobs({
            tenantId: bounds.tenantId,
            limit: bounds.limit,
            now,
            cutoff,
          })
        : await this.repository.applyStaleAssetProcessingRecovery({
            tenantId: bounds.tenantId,
            limit: bounds.limit,
            now,
            cutoff,
          })
      : []
    const candidates = rows.map((row) => mapAssetCandidate(row, now))
    const retryableJobs = candidates.filter(
      (candidate) => candidate.recovery_status === 'failed'
    ).length
    const deadLetterJobs = candidates.filter(
      (candidate) => candidate.recovery_status === 'dead_letter'
    ).length

    const applied = effectiveMode === 'apply' ? candidates.length : 0
    const wouldMutate = effectiveMode === 'dry_run' && candidates.length > 0
    const warnings = [...bounds.warnings]
    if (applyRequested && !applyAllowed) {
      warnings.push('Apply requires force=true; returned a dry-run instead.')
    }

    return {
      generated_at: now.toISOString(),
      mode: effectiveMode,
      dry_run: effectiveMode === 'dry_run',
      resource: 'asset_processing_jobs',
      job_types: NON_TEXT_ASSET_RECOVERY_JOB_TYPES,
      tenant_id: bounds.tenantId,
      tenant_scope: bounds.tenantScope,
      limit: bounds.limit,
      stale_running_minutes: staleRunningMinutes,
      stale_cutoff: cutoff.toISOString(),
      candidate_count: candidates.length,
      applied,
      would_mutate: wouldMutate,
      approval_required: effectiveMode === 'dry_run',
      retryable_jobs: retryableJobs,
      dead_letter_jobs: deadLetterJobs,
      candidates,
      evidence: {
        resource: 'asset_processing_jobs',
        tenant_id: bounds.tenantId,
        tenant_scope: bounds.tenantScope,
        limit: bounds.limit,
        stale_running_minutes: staleRunningMinutes,
        stale_cutoff: cutoff.toISOString(),
        candidate_count: candidates.length,
        applied,
        would_mutate: wouldMutate,
        retryable_jobs: retryableJobs,
        dead_letter_jobs: deadLetterJobs,
        sample: candidates,
      },
      warnings,
      stop_conditions: stopConditions(),
    }
  }

  private async recoverExpiredObjectEnrichmentJobs(
    mode: RecoveryMode,
    input: ExpiredObjectEnrichmentRecoveryInput
  ): Promise<ExpiredObjectEnrichmentRecoveryResult> {
    const now = input.now ?? new Date()
    const bounds = resolveBounds(input)
    const applyRequested = mode === 'apply'
    const applyAllowed = !applyRequested || input.force === true
    const effectiveMode: RecoveryMode =
      applyRequested && applyAllowed && bounds.runnable ? 'apply' : 'dry_run'
    const rows = bounds.runnable
      ? effectiveMode === 'dry_run'
        ? await this.repository.findExpiredObjectEnrichmentJobs({
            tenantId: bounds.tenantId,
            limit: bounds.limit,
            now,
          })
        : await this.repository.applyExpiredObjectEnrichmentRecovery({
            tenantId: bounds.tenantId,
            limit: bounds.limit,
            now,
          })
      : []
    const candidates = rows.map((row) => mapObjectCandidate(row, now))
    const requeuedJobs = candidates.filter(
      (candidate) => candidate.recovery_status === 'pending'
    ).length
    const failedJobs = candidates.filter(
      (candidate) => candidate.recovery_status === 'failed'
    ).length

    const applied = effectiveMode === 'apply' ? candidates.length : 0
    const wouldMutate = effectiveMode === 'dry_run' && candidates.length > 0
    const warnings = [...bounds.warnings]
    if (applyRequested && !applyAllowed) {
      warnings.push('Apply requires force=true; returned a dry-run instead.')
    }

    return {
      generated_at: now.toISOString(),
      mode: effectiveMode,
      dry_run: effectiveMode === 'dry_run',
      resource: 'object_enrichment_job',
      tenant_id: bounds.tenantId,
      tenant_scope: bounds.tenantScope,
      limit: bounds.limit,
      candidate_count: candidates.length,
      applied,
      would_mutate: wouldMutate,
      approval_required: effectiveMode === 'dry_run',
      requeued_jobs: requeuedJobs,
      failed_jobs: failedJobs,
      candidates,
      evidence: {
        resource: 'object_enrichment_job',
        tenant_id: bounds.tenantId,
        tenant_scope: bounds.tenantScope,
        limit: bounds.limit,
        candidate_count: candidates.length,
        applied,
        would_mutate: wouldMutate,
        requeued_jobs: requeuedJobs,
        failed_jobs: failedJobs,
        sample: candidates,
      },
      warnings,
      stop_conditions: stopConditions(),
    }
  }
}

export const assetObjectRecoveryService = new AssetObjectRecoveryService()
