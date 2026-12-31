import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { readFile, stat } from 'node:fs/promises'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { MAIL_ATTACHMENT_BACKFILL_DEFAULTS as BACKFILL_DEFAULTS } from '../settings/paretoRegistry'

export const BACKFILL_OWNER = '00000000-0000-4000-8000-000000000001'
export const BACKFILL_ORIGIN = 'mail_attachment_backfill.v1'

export class BackfillRefusal extends Error {
  constructor(message: string, readonly exitCode = 2) { super(message) }
}

export function assertBackfillStart(tenantId: string, load1: number) {
  if (tenantId !== BACKFILL_OWNER) throw new BackfillRefusal('Only the owner tenant is permitted.')
  if (!Number.isFinite(load1) || load1 > 24) throw new BackfillRefusal('n.v.: Last (load1 > 24).')
}

export function backfillSettings(value: unknown) {
  const v = value as Partial<typeof BACKFILL_DEFAULTS> | null
  const rate = v?.fetches_per_second ?? 1
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || rate > 1) {
    throw new BackfillRefusal('fetches_per_second must be > 0 and <= 1.')
  }
  if (v?.old_image_read_exception !== undefined && typeof v.old_image_read_exception !== 'boolean') {
    throw new BackfillRefusal('old_image_read_exception must be boolean.')
  }
  return { fetches_per_second: rate, old_image_read_exception: v?.old_image_read_exception ?? false }
}

export async function validateBackfillGo(path: string, started: Date, head: string) {
  const name = basename(path)
  const match = /^devmaster-to-session-workspace-(\d{8}T\d{6}Z)-833-GO-ALTBESTAND\.md$/.exec(name)
  if (!match) throw new BackfillRefusal('Expected the Dev Master 833 GO note.')
  const stamp = match[1]!.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z')
  const info = await stat(path)
  if (!info.isFile() || new Date(stamp).getTime() >= started.getTime() || info.mtimeMs >= started.getTime()) {
    throw new BackfillRefusal('GO note must exist before the run starts.')
  }
  const text = await readFile(path, 'utf8')
  for (const line of ['FOKUS: FOKUS-3', 'KARTE: 8.33', 'GO: Abnahme Schritt 2']) {
    if (!text.split(/\r?\n/).includes(line)) throw new BackfillRefusal(`GO note is missing ${line}.`)
  }
  if (!/^[a-f0-9]{40}$/.test(head) || !text.includes(head)) throw new BackfillRefusal('GO note must name the exact code head.')
  return name
}

export interface BackfillCandidate {
  id: string; tenant_id: string; user_id: string; email_message_id: string
  source_provider: string; source_account_id: string; source_object_id: string
  filename: string | null; mime_type: string | null; size_bytes: number | null
  asset_id: string | null; asset_version_id: string | null
  provider_message_id: string | null; provider_attachment_id: string | null
  month: string | null; mail_at: string; pre_cutoff: boolean; old_image: boolean; bytes: number
  has_object: boolean; real_reason: boolean; draft_reason: boolean
  deferred: string | null
}

// Same candidate predicate as 833-altbestand-je-monat.sql. Additional holds do NOT
// disappear from the count: they are listed separately until #62/#64 are decided.
export function backfillInventoryQuery(tenantId: string, cutoff: Date) {
  return sql<BackfillCandidate>`
    WITH r AS (
      SELECT e.*, COALESCE(em.received_at, em.sent_at) AS mail_at, to_char(COALESCE(em.received_at, em.sent_at) AT TIME ZONE 'UTC','YYYY-MM') AS month,
        COALESCE(em.received_at, em.sent_at) < ${cutoff} AS pre_cutoff,
        COALESCE(em.received_at, em.sent_at) < ${cutoff} AND e.mime_type ILIKE 'image/%' AS old_image,
        COALESCE(e.size_bytes, 0)::float8 AS bytes,
        s.provider_message_id, s.provider_attachment_id,
        (e.asset_id IS NOT NULL AND EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id='assets'
          AND o.name LIKE 'tenant/'||e.tenant_id||'/asset/'||e.asset_id||'/%'
          AND o.name NOT LIKE '%/derived/%')) AS has_object,
        COALESCE(e.dam_error::text,'') AS err,
        CASE WHEN em.message_kind IN ('draft','sara_draft') OR em.provider_state IN ('draft','deleted')
                    OR em.folder_role IN ('drafts','trash') THEN 'draft_or_deleted_mail'
             WHEN a.provider = 'imap' AND a.enabled_products->>'mail' = 'false' THEN 'imap_mail_disabled'
             WHEN a.id IS NULL OR s.id IS NULL OR a.user_id IS NULL THEN 'missing_source_or_account'
             WHEN e.asset_id IS NOT NULL AND e.asset_version_id IS NULL THEN 'missing_asset_version'
             WHEN e.source_provider NOT IN ('google','microsoft','imap') THEN 'unsupported_provider'
             ELSE NULL END AS deferred
      FROM email_attachment e
      JOIN email_message em ON em.id=e.email_message_id AND em.tenant_id=e.tenant_id AND em.deleted_at IS NULL
      LEFT JOIN email_attachment_source s ON s.email_attachment_id=e.id AND s.tenant_id=e.tenant_id
        AND s.source_account_id=e.source_account_id AND s.source_provider=e.source_provider
      LEFT JOIN integration_account a ON a.id=e.source_account_id AND a.tenant_id=e.tenant_id
      WHERE e.tenant_id=${tenantId}::uuid AND e.deleted_at IS NULL AND e.is_inline=false
    )
    SELECT *, (err ~* '(ATTACHMENT_DELETED_AT_PROVIDER|ATTACHMENT_ACCESS_DENIED|not found|contentBytes missing|deleted at the provider|access .* denied)'
      OR EXISTS (SELECT 1 FROM asset_processing_jobs j WHERE j.tenant_id=${tenantId}::uuid
        AND j.payload->>'email_attachment_id'=r.id::text AND j.payload ? 'backfill'
        AND j.status::text IN ('dead_letter','failed') AND j.attempts>=j.max_attempts AND j.last_error IS NOT NULL)) AS real_reason,
      err ~* 'Entw.rfe und gel.schte' AS draft_reason
    FROM r WHERE NOT has_object ORDER BY COALESCE(month,''), id
  `
}

export function summarizeInventory(rows: BackfillCandidate[]) {
  const groups = new Map<string, { month: string | null; provider: string; candidates: number; metadata_only: number; old_images: number; bytes: number; deferred: number }>()
  for (const row of rows) {
    const key = `${row.month}:${row.source_provider}`
    const group = groups.get(key) ?? { month: row.month, provider: row.source_provider, candidates: 0, metadata_only: 0, old_images: 0, bytes: 0, deferred: 0 }
    groups.set(key, group)
    if (row.real_reason || row.draft_reason) continue
    group.candidates++
    group.metadata_only += Number(!row.asset_id)
    group.old_images += Number(row.old_image === true)
    group.bytes += Number(row.bytes)
    group.deferred += Number(Boolean(row.deferred))
  }
  return [...groups.values()]
}

export class MailAttachmentBackfillService {
  constructor(private readonly db: Kysely<Database>) {}

  async dryRun(tenantId: string, cutoff: Date, load1: number) {
    assertBackfillStart(tenantId, load1)
    if (!Number.isFinite(cutoff.getTime())) throw new BackfillRefusal('A real mail processing cutoff is required.')
    return this.db.transaction().setIsolationLevel('repeatable read').execute(async trx => {
      await sql`SET TRANSACTION READ ONLY`.execute(trx)
      const { EffectiveSettingsService } = await import('../settings/EffectiveSettingsService')
      const setting = await new EffectiveSettingsService(trx).resolve({ tenantId, key: 'mail_attachment_backfill' })
      const settings = backfillSettings(setting.value)
      const { RuntimeProfileResolver } = await import('../ai-runtime/profiles/RuntimeProfileResolver')
      // Resolving must never seed defaults during a dry run.
      const resolved = await new RuntimeProfileResolver(trx, { initializeDefaults: false }).resolve({ tenantId, runtimeKey: 'document.page_read' })
      const rows = (await backfillInventoryQuery(tenantId, cutoff).execute(trx)).rows
      const groups = summarizeInventory(rows)
      return {
        tenant_id: tenantId, cutoff: cutoff.toISOString(), settings, setting_source: setting.source,
        document_page_read: { provider: resolved.profile.provider, model: resolved.profile.model, source: resolved.source },
        groups, candidates: groups.reduce((n, g) => n + g.candidates, 0),
        deferred: rows.filter(r => r.draft_reason || (!r.real_reason && r.deferred)).map(r => ({ id: r.id, month: r.month, provider: r.source_provider, reason: r.draft_reason ? 'draft_or_deleted_mail' : r.deferred })),
        cost_estimate: { old_mail_background_model_calls: 0, old_mail_background_model_usd: 0,
          old_mail_candidates: rows.filter(r => !r.real_reason && !r.draft_reason && r.pre_cutoff).length,
          newer_or_undated_candidates: rows.filter(r => !r.real_reason && !r.draft_reason && !r.pre_cutoff).length,
          newer_mail_model_usd: null, image_exception_implemented: false,
          download_bytes_known: groups.reduce((n, g) => n + g.bytes, 0),
          unknown_sizes: rows.filter(r => !r.real_reason && !r.draft_reason && r.size_bytes === null).length,
          note: 'Old mail: download and local extraction only, no image exception activated. Newer mail follows the regular worker; model cost cannot be determined before content/page inspection. Storage/network charges depend on the existing tariff.' },
        jobs_created: 0, provider_fetches: 0,
        rows,
      }
    })
  }

  async imageReadViolations(since: Date) {
    // Deliberately read all tenants: any attempt outside the owner is a stop.
    return (await sql<{ tenant_id: string; attempts: number }>`SELECT tenant_id, count(*)::integer AS attempts
      FROM ai_provider_attempt WHERE workload='document.page_read' AND created_at >= ${since}
      GROUP BY tenant_id`.execute(this.db)).rows
  }

  async stopOnImageRead(since: Date, runId: string) {
    const attempts = await this.imageReadViolations(since)
    // Until #61 the exception is read-only, so every image model call stops this run.
    if (!attempts.some(r => Number(r.attempts) > 0)) return
    await sql`UPDATE asset_processing_jobs SET status='skipped',
      last_error=to_jsonb('Beendet, Grund: Nachholen gestoppt (Bildlesung außerhalb der Ausnahme).'::text), updated_at=now()
      WHERE tenant_id=${BACKFILL_OWNER}::uuid AND payload->'backfill'->>'run_id'=${runId}
        AND status IN ('pending','failed') AND started_at IS NULL AND not_before > now()`.execute(this.db)
    throw new BackfillRefusal('URGENT: Nachholen gestoppt (Bildlesung außerhalb der Ausnahme).', 3)
  }

  async enqueue(candidate: BackfillCandidate, runId: string, goNote: string, notBefore: Date) {
    assertBackfillStart(candidate.tenant_id, 0)
    if (candidate.deferred || candidate.real_reason || candidate.draft_reason) return null
    if (!candidate.provider_message_id || !candidate.provider_attachment_id) throw new BackfillRefusal('Missing provider attachment identity.')
    return this.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${BACKFILL_OWNER}:mail_attachment_backfill`},0))`.execute(trx)
      // Re-read after the lock: a sync, chat repair or previous run may already have stored it.
      const current = (await backfillInventoryQuery(BACKFILL_OWNER, new Date(0)).execute(trx)).rows.find(r => r.id === candidate.id)
      if (!current || current.real_reason || current.draft_reason || current.deferred) return null
      const active = await trx.selectFrom('asset_processing_jobs').select('id')
        .where('tenant_id', '=', BACKFILL_OWNER).where('job_type', '=', 'attachment_ingest')
        .where(sql<boolean>`payload->>'email_attachment_id'=${candidate.id}`)
        .where('status', 'in', ['pending','running','failed']).whereRef('attempts','<','max_attempts').executeTakeFirst()
      if (active) throw new BackfillRefusal(`Attachment already has an active ingest job: ${candidate.id}`)
      let assetId = current.asset_id
      let versionId = current.asset_version_id
      if (!assetId) {
        const { AssetService } = await import('./AssetService')
        const { runWithDatabaseTenantContext } = await import('./DatabaseTenantContext')
        const ids = await runWithDatabaseTenantContext({ tenantId: BACKFILL_OWNER, userId: current.user_id, tenantRole: 'worker', isPlatformAdmin: false }, () =>
          new AssetService(trx).prepareEmailAttachmentIngest({
            tenant_id: BACKFILL_OWNER, user_id: current.user_id, email_attachment_id: current.id,
            email_message_id: current.email_message_id, filename: current.filename,
            mime: current.mime_type, size_bytes: current.size_bytes,
            source_provider: current.source_provider as 'google' | 'microsoft' | 'imap',
            source_account_id: current.source_account_id, source_object_id: current.source_object_id,
            provider_message_id: current.provider_message_id!, provider_attachment_id: current.provider_attachment_id!,
          }))
        assetId = ids.asset_id; versionId = ids.asset_version_id
      }
      const payload = { email_attachment_id: current.id, source_provider: current.source_provider,
        source_account_id: current.source_account_id, provider_message_id: current.provider_message_id,
        provider_attachment_id: current.provider_attachment_id,
        backfill: { origin: BACKFILL_ORIGIN, run_id: runId, go_note: goNote } }
      // prepareEmailAttachmentIngest creates its regular job in this same transaction:
      // attach provenance and schedule before a worker can observe that job.
      const prepared = !current.asset_id ? await trx.selectFrom('asset_processing_jobs').select('id')
        .where('tenant_id','=',BACKFILL_OWNER).where('asset_version_id','=',versionId!)
        .where('job_type','=','attachment_ingest').where('status','=','pending').executeTakeFirst() : null
      if (prepared) {
        await trx.updateTable('asset_processing_jobs').set({ payload, not_before: notBefore })
          .where('id','=',prepared.id).where('tenant_id','=',BACKFILL_OWNER).execute()
        return prepared.id
      }
      const job = await trx.insertInto('asset_processing_jobs').values({ tenant_id: BACKFILL_OWNER,
        asset_id: assetId!, asset_version_id: versionId!, job_type: 'attachment_ingest', status: 'pending', priority: 20,
        not_before: notBefore, payload }).returning('id').executeTakeFirstOrThrow()
      return job.id
    })
  }

  async waitForJob(id: string, runId: string, started: Date, intervalMs: number, pause: (ms: number) => Promise<void>) {
    // not_before alone can burst after worker downtime. Keep only one outstanding
    // backfill job, and wait one full interval after its final completion/retry.
    while (true) {
      await this.stopOnImageRead(started, runId)
      const job = await this.db.selectFrom('asset_processing_jobs').select(['status','attempts','max_attempts'])
        .where('tenant_id','=',BACKFILL_OWNER).where('id','=',id).executeTakeFirstOrThrow()
      if (['completed','dead_letter','skipped','cancelled'].includes(job.status) ||
          (job.status === 'failed' && job.attempts >= job.max_attempts)) break
      await pause(1000)
    }
    await pause(intervalMs)
    await this.stopOnImageRead(started, runId)
  }
}

export const newBackfillRunId = () => randomUUID()
