import { Kysely, sql } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { preparedObjectRegistrationService } from './prepared-metadata'
import {
  PreparedAssetReadinessService,
  shouldEnqueuePreparedAssetWork,
} from './prepared-work/PreparedAssetReadinessService'

const DEFAULT_STALE_RUNNING_MINUTES = 30
const WEAK_PDF_TEXT_THRESHOLD = 80

export interface AssetTextBackfillInput {
  tenantId?: string | null
  limit?: number
  execute?: boolean
  recoverStale?: boolean
  staleRunningMinutes?: number
}

export interface AssetTextBackfillResult {
  mode: 'dry_run' | 'execute'
  tenant_id: string | null
  scanned: number
  registered: number
  native_jobs_created: number
  ocr_jobs_created: number
  stale_jobs_recovered: number
  stale_jobs_dead_lettered: number
}

interface CandidateRow {
  tenant_id: string
  asset_id: string
  asset_version_id: string
  mime: string
  text_normalized_char_count: number
  native_terminal_attempt: boolean
  ocr_terminal_attempt: boolean
  native_active_job: boolean
  ocr_active_job: boolean
}

/** Text, OCR and the download of a mail attachment share the lock. Old mail only gets its file and local text back:
 * the download itself keeps every model away from mail before the cutoff. */
export async function recoverStaleAssetTextExtractionJobs(
  db: Kysely<Database> = getDatabase(),
  input: { staleRunningMinutes?: number; now?: Date; tenantId?: string | null } = {}
): Promise<{ recovered: number; dead_lettered: number }> {
  const now = input.now ?? new Date()
  const staleRunningMinutes = Math.max(
    5,
    Math.min(input.staleRunningMinutes ?? DEFAULT_STALE_RUNNING_MINUTES, 24 * 60)
  )
  const cutoff = new Date(now.getTime() - staleRunningMinutes * 60_000)
  const tenantClause = input.tenantId ? sql`AND tenant_id = ${input.tenantId}::uuid` : sql``

  const recovered = await sql<{ id: string }>`
    UPDATE public.asset_processing_jobs
    SET
      status = 'failed'::text,
      locked_at = NULL,
      locked_by = NULL,
      not_before = ${now},
      finished_at = ${now},
      last_error = jsonb_build_object(
        'message', 'stale text extraction/OCR job lock recovered for retry',
        'recovered_at', ${now.toISOString()}::text,
        'stale_cutoff', ${cutoff.toISOString()}::text,
        'previous_locked_at', locked_at,
        'previous_locked_by', locked_by
      )
    WHERE job_type IN ('text_extract', 'ocr', 'attachment_ingest')
      AND status = 'running'
      ${tenantClause}
      AND (locked_at IS NULL OR locked_at < ${cutoff})
      AND attempts < max_attempts
    RETURNING id
  `.execute(db)

  const deadLettered = await sql<{ id: string }>`
    UPDATE public.asset_processing_jobs
    SET
      status = 'dead_letter'::text,
      locked_at = NULL,
      locked_by = NULL,
      not_before = ${now},
      finished_at = ${now},
      last_error = jsonb_build_object(
        'message', 'stale text extraction/OCR job lock recovered after max attempts',
        'recovered_at', ${now.toISOString()}::text,
        'stale_cutoff', ${cutoff.toISOString()}::text,
        'previous_locked_at', locked_at,
        'previous_locked_by', locked_by
      )
    WHERE job_type IN ('text_extract', 'ocr', 'attachment_ingest')
      AND status = 'running'
      ${tenantClause}
      AND (locked_at IS NULL OR locked_at < ${cutoff})
      AND attempts >= max_attempts
    RETURNING id
  `.execute(db)

  // The attachment must not go on saying that its download is under way.
  const stopped = deadLettered.rows.map((job) => job.id)
  if (stopped.length) {
    await sql`
      UPDATE public.email_attachment AS attachment
      SET dam_ingest_status = 'failed', updated_at = ${now},
        dam_error = jsonb_build_object('code', 'ATTACHMENT_DOWNLOAD_STALLED', 'message', 'The download stopped without a result.')
      FROM public.asset_processing_jobs AS job
      WHERE job.id IN (${sql.join(stopped.map((id) => sql`${id}::uuid`))}) AND job.job_type = 'attachment_ingest'
        AND attachment.tenant_id = job.tenant_id AND attachment.asset_id = job.asset_id
        AND attachment.asset_version_id = job.asset_version_id AND attachment.dam_ingest_status = 'ingesting'
    `.execute(db)
  }

  return {
    recovered: recovered.rows.length,
    dead_lettered: deadLettered.rows.length,
  }
}

export async function runAssetTextBackfill(
  input: AssetTextBackfillInput,
  db: Kysely<Database> = getDatabase()
): Promise<AssetTextBackfillResult> {
  const tenantId = input.tenantId ?? null
  const execute = input.execute === true
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 500), 10_000))
  const tenantClause = tenantId ? sql`AND a.tenant_id = ${tenantId}::uuid` : sql``
  const staleRecovery =
    execute && input.recoverStale !== false
      ? await recoverStaleAssetTextExtractionJobs(db, {
          tenantId,
          staleRunningMinutes: input.staleRunningMinutes,
        })
      : { recovered: 0, dead_lettered: 0 }

  const result = await sql<CandidateRow>`
    SELECT
      a.tenant_id,
      a.id AS asset_id,
      av.id AS asset_version_id,
      av.mime,
      COALESCE(length(btrim(text.text_plain)), 0)::integer AS text_normalized_char_count,
      EXISTS (
        SELECT 1
        FROM asset_text_extraction_attempt attempt
        WHERE attempt.asset_version_id = av.id
          AND attempt.source = 'pdf_native'
      ) AS native_terminal_attempt,
      EXISTS (
        SELECT 1
        FROM asset_text_extraction_attempt attempt
        WHERE attempt.asset_version_id = av.id
          AND attempt.source = 'ocr'
      ) AS ocr_terminal_attempt,
      EXISTS (
        SELECT 1
        FROM asset_processing_jobs job
        WHERE job.asset_version_id = av.id
          AND job.job_type = 'text_extract'
          AND job.status IN ('pending', 'running', 'failed')
          AND job.attempts < job.max_attempts
      ) AS native_active_job,
      EXISTS (
        SELECT 1
        FROM asset_processing_jobs job
        WHERE job.asset_version_id = av.id
          AND job.job_type = 'ocr'
          AND job.status IN ('pending', 'running', 'failed')
          AND job.attempts < job.max_attempts
      ) AS ocr_active_job
    FROM assets a
    JOIN asset_versions av
      ON av.asset_id = a.id
     AND av.version_number = a.current_version
     AND av.deleted_at IS NULL
    LEFT JOIN asset_text text ON text.asset_version_id = av.id
    WHERE a.deleted_at IS NULL
      AND a.no_ai_usage = false
      AND a.work_capture_id IS NULL
      AND a.status IN ('uploaded', 'processing', 'ready')
      AND av.status IN ('uploaded', 'processing', 'ready')
      AND av.mime = 'application/pdf'
      ${tenantClause}
    ORDER BY a.created_at ASC, a.id ASC
    LIMIT ${limit}
  `.execute(db)

  let registered = 0
  let nativeJobsCreated = 0
  let ocrJobsCreated = 0
  const readiness = new PreparedAssetReadinessService(db)

  for (const row of result.rows) {
    const [nativeState, ocrState] = await Promise.all([
      readiness.resolve({
        tenantId: row.tenant_id,
        assetId: row.asset_id,
        assetVersionId: row.asset_version_id,
        requirement: 'native_text',
      }),
      readiness.resolve({
        tenantId: row.tenant_id,
        assetId: row.asset_id,
        assetVersionId: row.asset_version_id,
        requirement: 'ocr',
        explicitOcr: false,
      }),
    ])
    const shouldCreateNative = shouldEnqueuePreparedAssetWork(nativeState) && !row.native_active_job
    const shouldCreateOcr =
      row.text_normalized_char_count < WEAK_PDF_TEXT_THRESHOLD &&
      shouldEnqueuePreparedAssetWork(ocrState) &&
      !row.ocr_active_job

    if (!execute) {
      if (shouldCreateNative) nativeJobsCreated++
      if (shouldCreateOcr) ocrJobsCreated++
      registered++
      continue
    }

    await preparedObjectRegistrationService.registerAssetById(row.tenant_id, row.asset_id)
    registered++

    if (shouldCreateNative) {
      await db
        .insertInto('asset_processing_jobs')
        .values({
          tenant_id: row.tenant_id,
          asset_id: row.asset_id,
          asset_version_id: row.asset_version_id,
          job_type: 'text_extract',
          status: 'pending',
          priority: 60,
          payload: { source: 'pdf_native', backfill: true },
        })
        .execute()
      nativeJobsCreated++
    }

    if (shouldCreateOcr) {
      await db
        .insertInto('asset_processing_jobs')
        .values({
          tenant_id: row.tenant_id,
          asset_id: row.asset_id,
          asset_version_id: row.asset_version_id,
          job_type: 'ocr',
          status: 'pending',
          priority: 70,
          payload: { languages: ['de', 'en'], backfill: true },
        })
        .execute()
      ocrJobsCreated++
    }
  }

  return {
    mode: execute ? 'execute' : 'dry_run',
    tenant_id: tenantId,
    scanned: result.rows.length,
    registered,
    native_jobs_created: nativeJobsCreated,
    ocr_jobs_created: ocrJobsCreated,
    stale_jobs_recovered: staleRecovery.recovered,
    stale_jobs_dead_lettered: staleRecovery.dead_lettered,
  }
}
