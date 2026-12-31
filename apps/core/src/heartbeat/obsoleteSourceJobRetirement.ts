import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { mailFileModelWindowExpired, waitingForMailFileAdmission } from '../services/prepared-work/MailFileModelAdmission'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'

/** File ingestion and readable text need a source outcome, never an age-only retirement. */
export const PRESERVED_ASSET_JOB_TYPES = ['attachment_ingest', 'text_extract', 'ocr'] as const

export const ATTACHMENT_HISTORY_ONLY_CODE = 'ATTACHMENT_PROCESSING_HISTORY_ONLY'
export const ATTACHMENT_HISTORY_ONLY_MESSAGE =
  'Attachment processing remains pending after an earlier job was retired by the former age rule.'

// The historical sweep is complete for this worker's database instance after an empty page.
const attachmentHistoryRepairs = new WeakMap<Kysely<Database>, Map<string, 'running' | 'complete'>>()

type RetirementSweep = { lastId: string | null; startedAt: number; batches: number; retired: number; running: boolean }
const retirementSweeps = new WeakMap<Kysely<Database>, Map<string, RetirementSweep>>()

const historicalAttachmentJob = sql<boolean>`
  job.job_type = 'attachment_ingest' AND job.status = 'skipped'
  AND job.last_error->>'code' = 'OBSOLETE_WORK_RETIRED'
  AND job.last_error->>'reason' LIKE '%Altersgrenze%'
  AND job.finished_at IS NOT NULL
`

const attachmentMissingHistoryReason = sql<boolean>`
  attachment.is_inline IS NOT TRUE AND attachment.deleted_at IS NULL
  AND attachment.dam_ingest_status = 'pending'
  AND (attachment.dam_error IS NULL OR jsonb_typeof(attachment.dam_error) IN ('object', 'null'))
  AND NULLIF(btrim(attachment.dam_error->>'message'), '') IS NULL
  AND NULLIF(btrim(attachment.dam_error->>'code'), '') IS NULL
`

/** Recover a recorded historical outcome without retiring attachment work or claiming a source error. */
export async function repairMissingAttachmentHistoryReasons(input: {
  db: Kysely<Database>; tenantId: string; limit: number
}): Promise<number> {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== input.tenantId || actor.isPlatformAdmin || actor.userId || actor.tenantRole !== 'tenant_worker')
    throw new Error('SOURCE_JOB_RETIREMENT_TENANT_WORKER_REQUIRED')
  if (!Number.isSafeInteger(input.limit) || input.limit < 1)
    throw new Error('INVALID_RETIREMENT_BUDGET')
  const { db, tenantId } = input
  let repairs = attachmentHistoryRepairs.get(db)
  if (!repairs) {
    repairs = new Map()
    attachmentHistoryRepairs.set(db, repairs)
  }
  if (repairs.has(tenantId)) return 0

  repairs.set(tenantId, 'running')
  try {
    const batch = await repairAttachmentHistoryBatch(db, tenantId, Math.min(input.limit, 500))
    if (batch.exhausted) repairs.set(tenantId, 'complete')
    return batch.repaired
  } finally {
    if (repairs.get(tenantId) === 'running') repairs.delete(tenantId)
  }
}

async function repairAttachmentHistoryBatch(db: Kysely<Database>, tenantId: string, limit: number) {
  const result = await sql<{ repaired: number; exhausted: boolean }>`
    /* repair_missing_attachment_history_reasons_v2 */
    WITH candidates AS MATERIALIZED (
      SELECT attachment.id, attachment.tenant_id, attachment.asset_id, attachment.asset_version_id,
        attachment.updated_at, history.id AS source_job_id, history.job_type,
        history.status AS source_job_status, history.created_at AS source_created_at, history.finished_at, history.last_error
      FROM public.email_attachment attachment
      CROSS JOIN LATERAL (
        SELECT job.id, job.job_type, job.status, job.created_at, job.finished_at, job.last_error
        FROM public.asset_processing_jobs job
        WHERE job.tenant_id = attachment.tenant_id AND job.asset_id = attachment.asset_id
          AND job.asset_version_id = attachment.asset_version_id
          AND ${historicalAttachmentJob}
          AND (job.payload->>'email_attachment_id' IS NULL
            OR job.payload->>'email_attachment_id' = attachment.id::text)
        ORDER BY job.finished_at DESC, job.created_at DESC, job.id DESC LIMIT 1
      ) history
      WHERE attachment.tenant_id = ${tenantId}::uuid
        AND attachment.asset_id = ANY(ARRAY(
          SELECT DISTINCT job.asset_id FROM public.asset_processing_jobs job
          WHERE job.tenant_id = ${tenantId}::uuid AND ${historicalAttachmentJob}
        ))
        AND ${attachmentMissingHistoryReason}
        AND attachment.created_at <= history.created_at AND attachment.updated_at <= history.finished_at
        AND EXISTS (SELECT 1 FROM public.assets asset
          JOIN public.asset_versions version ON version.asset_id = asset.id
          WHERE asset.tenant_id = attachment.tenant_id AND asset.id = attachment.asset_id
            AND version.id = attachment.asset_version_id
            AND asset.deleted_at IS NULL AND version.deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM public.asset_text text
          WHERE text.asset_version_id = attachment.asset_version_id AND text.char_count > 0)
        AND NOT EXISTS (SELECT 1 FROM public.asset_processing_jobs active
          WHERE active.tenant_id = attachment.tenant_id
            AND active.job_type IN ('attachment_ingest', 'text_extract', 'ocr')
            AND active.status IN ('pending', 'running', 'failed')
            AND ((active.asset_id = attachment.asset_id AND active.asset_version_id = attachment.asset_version_id)
              OR active.payload->>'email_attachment_id' = attachment.id::text))
      ORDER BY attachment.id LIMIT ${limit}
    ), locked AS MATERIALIZED (
      SELECT candidates.*
      FROM candidates
      JOIN public.email_attachment attachment ON attachment.id = candidates.id
        AND attachment.tenant_id = candidates.tenant_id
        AND attachment.asset_id = candidates.asset_id AND attachment.asset_version_id = candidates.asset_version_id
        AND attachment.updated_at = candidates.updated_at
      WHERE ${attachmentMissingHistoryReason} AND attachment.created_at <= candidates.source_created_at
      FOR UPDATE OF attachment SKIP LOCKED
    ), repaired AS (
      UPDATE public.email_attachment attachment
      SET dam_error = COALESCE(NULLIF(attachment.dam_error, 'null'::jsonb), '{}'::jsonb)
        || jsonb_build_object('code', ${ATTACHMENT_HISTORY_ONLY_CODE}::text, 'message', ${ATTACHMENT_HISTORY_ONLY_MESSAGE}::text,
          'previous_error', jsonb_build_object('source_job_id', locked.source_job_id,
            'source_job_type', locked.job_type, 'source_job_status', locked.source_job_status,
            'source_finished_at', locked.finished_at, 'source_error', locked.last_error)),
        updated_at = now()
      FROM locked WHERE attachment.tenant_id = locked.tenant_id AND attachment.id = locked.id
        AND attachment.asset_id = locked.asset_id AND attachment.asset_version_id = locked.asset_version_id
        AND attachment.updated_at = locked.updated_at AND attachment.dam_ingest_status = 'pending'
        AND NULLIF(btrim(attachment.dam_error->>'message'), '') IS NULL
        AND NULLIF(btrim(attachment.dam_error->>'code'), '') IS NULL
      RETURNING 1
    )
    -- A locked or concurrently changed candidate can yield zero updates without exhausting the sweep.
    SELECT (SELECT count(*)::int FROM repaired) AS repaired,
      NOT EXISTS (SELECT 1 FROM candidates) AS exhausted
  `.execute(db)
  return result.rows[0]!
}

/** The existing housekeeping tick retires metadata; it never claims source work. */
export async function retireObsoleteSourceJobs(input: {
  db: Kysely<Database>; tenantId: string; maxAgeDays: number; limit: number
}): Promise<{ retired: number; hasMore: boolean; counts: Record<string, number> }> {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== input.tenantId || actor.isPlatformAdmin || actor.userId || actor.tenantRole !== 'tenant_worker')
    throw new Error('SOURCE_JOB_RETIREMENT_TENANT_WORKER_REQUIRED')
  if (!Number.isInteger(input.limit) || input.limit < 1 || !Number.isFinite(input.maxAgeDays) || input.maxAgeDays <= 0)
    throw new Error('INVALID_RETIREMENT_BUDGET')
  const oldest = new Date(Date.now() - input.maxAgeDays * 86400000)
  const ageReason = `Übersprungen, Grund: Altersgrenze von ${input.maxAgeDays} Tagen überschritten.`
  const counts: Record<string, number> = {}
  const preservedAssetJob = sql<boolean>`job.job_type IN (${sql.join(PRESERVED_ASSET_JOB_TYPES)})`

  let sweeps = retirementSweeps.get(input.db)
  if (!sweeps) { sweeps = new Map(); retirementSweeps.set(input.db, sweeps) }
  let sweep = sweeps.get(input.tenantId)
  if (!sweep) {
    sweep = { lastId: null, startedAt: Date.now(), batches: 0, retired: 0, running: false }
    sweeps.set(input.tenantId, sweep)
  }
  // Concurrent ticks must not advance the same tenant's cursor twice.
  if (sweep.running) return { retired: 0, hasMore: true, counts }
  sweep.running = true
  const pageLimit = Math.min(input.limit, 150)
  let assets: { rows: Array<{ retired: number; scanned: number; last_id: string | null }> }
  try {
    assets = await sql<{ retired: number; scanned: number; last_id: string | null }>`
    /* named_plan:obsolete_source_retirement_v1 */
    WITH page AS MATERIALIZED (
      SELECT job.id FROM public.asset_processing_jobs job
      WHERE job.tenant_id=${input.tenantId}::uuid
        AND (${sweep.lastId}::uuid IS NULL OR job.id > ${sweep.lastId}::uuid)
        AND job.status IN ('pending', 'failed', 'running')
      ORDER BY job.id LIMIT ${pageLimit}
    ), locked AS MATERIALIZED (
      SELECT job.id, classified.reason
      FROM page JOIN public.asset_processing_jobs job ON job.id=page.id AND job.tenant_id=${input.tenantId}::uuid
      LEFT JOIN public.assets source ON source.tenant_id=job.tenant_id AND source.id=job.asset_id
      LEFT JOIN public.asset_versions version ON version.id=job.asset_version_id AND version.asset_id=job.asset_id
      LEFT JOIN public.prepared_job work ON work.tenant_id=job.tenant_id AND work.id=job.prepared_job_id
        AND work.source_job_table='asset_processing_jobs' AND work.source_job_id=job.id::text
      CROSS JOIN LATERAL (SELECT CASE
        WHEN ${preservedAssetJob} AND job.last_error->>'code'='ASSET_JOB_CANCELLED_BY_USER'
          THEN 'Cancelled by user (ASSET_JOB_CANCELLED_BY_USER).'
        WHEN source.deleted_at IS NOT NULL OR version.deleted_at IS NOT NULL
          THEN 'Übersprungen, Grund: Die Quelle wurde gelöscht.'
        WHEN job.job_type = 'ocr' AND job.status IN ('pending', 'failed') AND ${waitingForMailFileAdmission('job')}
          AND ${mailFileModelWindowExpired({ tenantId: sql`job.tenant_id`, assetId: sql`job.asset_id` })}
          THEN 'mail_model_window_expired'
        WHEN NOT ${preservedAssetJob} AND source.current_version>0 AND version.version_number IS NOT NULL
          AND source.current_version<>version.version_number
          THEN 'Übersprungen, Grund: Die Dateifassung ist nicht mehr aktuell.'
        WHEN NOT ${preservedAssetJob} AND work.status IN ('skipped','cancelled','permanent_error')
          THEN 'Übersprungen, Grund: Die Anforderung wurde bereits beendet.'
        WHEN ${preservedAssetJob} AND job.attempts>=job.max_attempts
          AND (job.last_error IS NULL OR job.last_error IN ('null'::jsonb, '{}'::jsonb, '[]'::jsonb, '""'::jsonb))
          THEN 'Attempts exhausted; no error recorded.'
        WHEN job.attempts>=job.max_attempts THEN 'Übersprungen, Grund: Alle Versuche sind aufgebraucht.'
        WHEN NOT ${preservedAssetJob} AND job.created_at<${oldest} THEN ${ageReason}
        WHEN ${preservedAssetJob} AND job.status<>'running' AND EXISTS (
          SELECT 1 FROM public.asset_processing_jobs keeper
          WHERE keeper.tenant_id=job.tenant_id AND keeper.asset_id=job.asset_id
            AND keeper.asset_version_id IS NOT DISTINCT FROM job.asset_version_id
            AND keeper.job_type=job.job_type AND keeper.payload=job.payload
            AND keeper.work_capture_owner_id IS NOT DISTINCT FROM job.work_capture_owner_id
            AND keeper.id<>job.id
            AND keeper.last_error->>'code' IS DISTINCT FROM 'ASSET_JOB_CANCELLED_BY_USER'
            AND (keeper.status='completed'
              OR (keeper.status='running' AND keeper.locked_at IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM public.prepared_job ended
                  WHERE ended.tenant_id=keeper.tenant_id AND ended.id=keeper.prepared_job_id
                    AND ended.status IN ('skipped','cancelled','permanent_error')))
              OR (keeper.status='pending' AND keeper.attempts<keeper.max_attempts
                AND (job.status='failed' OR (keeper.created_at,keeper.id)<(job.created_at,job.id)))))
          THEN 'Duplicate: equivalent work for this asset is already open or completed.'
        WHEN NOT ${preservedAssetJob} AND job.status<>'running' AND EXISTS (SELECT 1 FROM public.asset_processing_jobs keeper
          WHERE keeper.tenant_id=job.tenant_id AND keeper.asset_version_id=job.asset_version_id
            AND keeper.job_type=job.job_type AND keeper.payload=job.payload
            AND keeper.work_capture_owner_id IS NOT DISTINCT FROM job.work_capture_owner_id
            AND keeper.prepared_job_id IS NOT DISTINCT FROM job.prepared_job_id
            AND keeper.status IN ('pending','running')
            AND (keeper.status='running' OR (keeper.created_at,keeper.id)<(job.created_at,job.id)))
          THEN 'Übersprungen, Grund: Für dieselbe Quelle und Fassung ist bereits ein Auftrag offen.'
      END AS reason) classified
      WHERE job.tenant_id=${input.tenantId}::uuid
        AND ((job.status IN ('pending','failed') AND job.locked_at IS NULL)
          OR (job.status='running' AND work.status IN ('skipped','cancelled','permanent_error')
            AND work.lease_until IS NULL))
        AND (work.lease_until IS NULL OR work.lease_until<=now())
        AND classified.reason IS NOT NULL
      FOR UPDATE OF job SKIP LOCKED
    ), changed AS (
    UPDATE public.asset_processing_jobs job
    SET status='skipped', finished_at=now(), updated_at=now(), locked_at=NULL, locked_by=NULL,
      last_error=jsonb_build_object('code',CASE
        WHEN ${preservedAssetJob} AND job.last_error->>'code'='ASSET_JOB_CANCELLED_BY_USER'
          THEN 'ASSET_JOB_CANCELLED_BY_USER' ELSE 'OBSOLETE_WORK_RETIRED' END,
        'reason',locked.reason,'previous_error',job.last_error)
    FROM locked WHERE job.tenant_id=${input.tenantId}::uuid AND job.id=locked.id
    RETURNING job.id
    )
    SELECT (SELECT count(*)::int FROM changed) AS retired,
      (SELECT count(*)::int FROM page) AS scanned,
      (SELECT id::text FROM page ORDER BY id DESC LIMIT 1) AS last_id
  `.execute(input.db)
    const page = assets.rows[0]!
    sweep.batches++
    sweep.retired += page.retired
    if (page.scanned < pageLimit) {
      console.info('[prepared.advance] source_retirement_cycle', {
        tenantId: input.tenantId, durationMs: Date.now() - sweep.startedAt,
        batches: sweep.batches, retired: sweep.retired,
      })
      sweeps.delete(input.tenantId)
    } else {
      sweep.lastId = page.last_id
    }
  } finally {
    sweep.running = false
  }
  counts.asset_processing_jobs = assets.rows[0]!.retired

  const enrichment = await sql<{ id: string }>`
    WITH locked AS MATERIALIZED (
      SELECT job.id, classified.reason
      FROM public.object_enrichment_job job
      LEFT JOIN public.object_ref source ON source.tenant_id=job.tenant_id AND source.id=job.object_ref_id
      LEFT JOIN public.prepared_job work ON work.tenant_id=job.tenant_id AND work.id=job.prepared_job_id
        AND work.source_job_table='object_enrichment_job' AND work.source_job_id=job.id::text
        AND work.object_ref_id=job.object_ref_id
      CROSS JOIN LATERAL (SELECT CASE
        WHEN source.deleted_at IS NOT NULL THEN 'Übersprungen, Grund: Die Quelle wurde gelöscht.'
        WHEN work.status IN ('skipped','cancelled','permanent_error')
          THEN 'Übersprungen, Grund: Die Anforderung wurde bereits beendet.'
        WHEN source.id IS NOT NULL AND work.source_hash IS NOT NULL
          AND source.source_hash IS DISTINCT FROM work.source_hash
          THEN 'Übersprungen, Grund: Die Quellfassung ist nicht mehr aktuell.'
        WHEN job.attempt>=job.max_attempts THEN 'Übersprungen, Grund: Alle Versuche sind aufgebraucht.'
        WHEN job.created_at<${oldest} THEN ${ageReason}
        WHEN job.status<>'running' AND EXISTS (SELECT 1 FROM public.object_enrichment_job keeper
          WHERE keeper.tenant_id=job.tenant_id AND keeper.object_ref_id=job.object_ref_id
            AND keeper.recipe_id IS NOT DISTINCT FROM job.recipe_id AND keeper.input_hash=job.input_hash
            AND keeper.job_kind=job.job_kind AND keeper.prompt_version IS NOT DISTINCT FROM job.prompt_version
            AND keeper.model_profile_key IS NOT DISTINCT FROM job.model_profile_key
            AND keeper.prepared_job_id IS NOT DISTINCT FROM job.prepared_job_id
            AND keeper.status IN ('pending','running')
            AND (keeper.status='running' OR (keeper.created_at,keeper.id)<(job.created_at,job.id)))
          THEN 'Übersprungen, Grund: Für dieselbe Quelle und Fassung ist bereits ein Auftrag offen.'
      END AS reason) classified
      WHERE job.tenant_id=${input.tenantId}::uuid
        AND (job.status='pending' OR (job.status='running' AND job.lease_until<now()))
        AND (work.lease_until IS NULL OR work.lease_until<=now())
        AND (job.lease_until IS NULL OR job.lease_until<=now()) AND classified.reason IS NOT NULL
      ORDER BY job.created_at,job.id LIMIT ${input.limit} FOR UPDATE OF job SKIP LOCKED
    )
    UPDATE public.object_enrichment_job job
    SET status='skipped', skip_reason=locked.reason, completed_at=now(), updated_at=now(),
      lease_owner=NULL, lease_until=NULL,
      error=jsonb_build_object('code','OBSOLETE_WORK_RETIRED','reason',locked.reason,'previous_error',job.error)
    FROM locked WHERE job.tenant_id=${input.tenantId}::uuid AND job.id=locked.id
    RETURNING job.id::text
  `.execute(input.db)
  counts.object_enrichment_job = enrichment.rows.length

  const intents = await sql<{ id: string }>`
    WITH locked AS MATERIALIZED (
      SELECT job.id, classified.reason
      FROM public.workplanner_queue_intent job
      CROSS JOIN LATERAL (SELECT CASE
        WHEN job.last_error_code='WORKPLANNER_LEGACY_QUEUE_PROVENANCE_INVALID'
          THEN 'Beendet, Grund: Der alte Zustellweg passt nicht mehr zur Herkunft des Auftrags.'
        WHEN job.last_error_code='WORKPLANNER_QUEUE_INTENT_PROVENANCE_INVALID'
          THEN 'Beendet, Grund: Die Herkunft des Auftrags ist für diese Warteschlange ungültig.'
        WHEN job.delivery_attempts>=job.max_delivery_attempts
          THEN 'Beendet, Grund: Die zulässigen Zustellversuche sind aufgebraucht.'
        WHEN job.created_at<${oldest}
          THEN ${`Beendet, Grund: Altersgrenze von ${input.maxAgeDays} Tagen überschritten.`}
      END AS reason) classified
      WHERE job.tenant_id=${input.tenantId}::uuid
        AND (job.status IN ('pending','pending_dependency')
          OR (job.status='delivering' AND job.delivery_lease_until<=now()))
        AND classified.reason IS NOT NULL
      ORDER BY job.created_at,job.id LIMIT ${input.limit} FOR UPDATE OF job SKIP LOCKED
    )
    UPDATE public.workplanner_queue_intent job
    SET status='skipped', terminal_reason=locked.reason, finished_at=now(), updated_at=now(),
      delivery_lease_token=NULL, delivery_lease_until=NULL
    FROM locked WHERE job.tenant_id=${input.tenantId}::uuid AND job.id=locked.id
    RETURNING job.id::text
  `.execute(input.db)
  counts.workplanner_queue_intent = intents.rows.length
  return { retired: Object.values(counts).reduce((sum, count) => sum + count, 0),
    hasMore: assets.rows[0]!.scanned === pageLimit || Object.values(counts).some(count => count === input.limit), counts }
}
