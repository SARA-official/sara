import { sql } from 'kysely'
import { setTimeout as pause } from 'node:timers/promises'
import { getDatabase, suppressDatabaseQueryLog } from '../config/database'
import { DEMO_ASSET_PROCESSING_TENANT_ID } from '../config/env-loader'
import { AssetService } from '../services/AssetService'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { TenantAccessService } from '../services/TenantAccessService'
import { extractArtifactSourceText } from '../artifacts/artifactSourceText'
import type { ArtifactType } from '../artifacts/types'

/** One-off Demo backfill. Execute only in the owner-approved night window, with
 * nice -n 10 ionice -c3 and the measured isolated Demo DATABASE_URL.
 * The page size bounds work/memory, never the total population. No jobs or provider
 * calls; uploaded files may use the existing local conversion/OCR path.
 * Resume by rerunning the same command: committed text is the checkpoint; all still-missing
 * versions are reconsidered, including failures before the previous in-memory cursor. */
export async function runArtifactSourceTextBackfill(argv = process.argv.slice(2)) {
  const argument = (name: string) => {
    const at = argv.indexOf(name)
    return at >= 0 ? argv[at + 1] : undefined
  }
  const tenantId = argument('--tenant') ?? ''
  const userId = argument('--owner') ?? ''
  const live = argv.includes('--execute')
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const selected = argument('--asset-ids')
  if (argv.includes('--asset-ids') && (!selected || selected.startsWith('--'))) {
    throw new Error('--asset-ids requires a comma-separated list of exact asset UUIDs')
  }
  const assetIds = selected ? [...new Set(selected.split(',').map(id => id.trim()))] : []
  if (!uuid.test(tenantId ?? '') || !uuid.test(userId ?? '') || assetIds.some(id => !uuid.test(id))) {
    throw new Error('Explicit tenant, owner and valid selected asset UUIDs required')
  }
  // The historical global 54 mixed three owners. Never scan the copied tenant's
  // whole stock merely to repair its explicitly requested presentation files.
  if (tenantId !== DEMO_ASSET_PROCESSING_TENANT_ID && !assetIds.length) {
    throw new Error('A different Demo tenant requires --asset-ids; a tenant-wide scan is not allowed')
  }
  const url = new URL(process.env.DATABASE_URL ?? '')
  const target = `${url.hostname}:${url.port || '5432'}${url.pathname}`
  if (target !== '127.0.0.1:55322/postgres') throw new Error('Only the isolated Demo database is allowed')
  if (live && argument('--expected-database') !== target) throw new Error('Demo database identity must match the measured runtime target')
  suppressDatabaseQueryLog()
  const db = getDatabase()
  let stopped = false
  const stop = () => { stopped = true }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    const identity = await sql<{ database: string }>`SELECT current_database() AS database`.execute(db)
    if (identity.rows[0]?.database !== decodeURIComponent(url.pathname.slice(1))) throw new Error('Database identity mismatch')
    await runWithDatabaseTenantContext({ tenantId, userId }, async () => {
      const access = await new TenantAccessService({ db }).resolveTenantContextFresh({ requestedTenantId: tenantId, userId: userId! })
      if (access.tenantId !== tenantId) throw new Error('Owner workspace access unavailable')
      const service = new AssetService(db)
      if (argv.includes('--uploads')) {
        await backfillUploadedText(db, service, tenantId!, userId!, live, () => stopped, assetIds)
        return
      }
      const kindCounts: Record<string, { examined: number; text_ensured: number }> = {}
      const result = { resume_strategy: 'rescan_missing_only', counts_by_kind: kindCounts,
        kind_count_unit: 'distinct asset versions per kind; shared bindings can overlap across kinds',
        population_scope: 'owner-visible current ready outputs; deleted and no_ai excluded',
        write_count_unit: 'text ensured by canonical writer; includes text concurrently committed by another reader',
        mode: live ? 'execute' : 'report', target, tenant_id: tenantId, owner_user_id: userId,
        requested_asset_ids: assetIds.length ? assetIds : null,
        examined_missing_versions: 0, readable_sources: 0, text_ensured: 0, consent_or_source_changed: 0,
        unreadable_source: 0, ambiguous_source: 0, failures: 0, complete_scan: false }
      const population = async () => (await sql<{
        outputs: number; slide_images: number; readable_primary: number; missing_primary: number;
        by_artifact_kind: Array<{ kind: string; artifacts: number; outputs: number;
          slide_images: number; readable_primary: number; missing_primary: number; text_present_primary: number }>
      }>`
        WITH scoped AS (
          SELECT instance.artifact_type AS kind, instance.id AS artifact_id, version.id AS version_id,
            output.role, COALESCE(btrim(text.text_plain), '') <> '' AS has_text
          FROM public.artifact_output output
          JOIN public.asset_versions version ON version.id = output.asset_version_id AND version.deleted_at IS NULL
          JOIN public.assets asset ON asset.id = version.asset_id AND asset.current_version = version.version_number
          JOIN public.artifact_revision revision ON revision.id = output.revision_id AND revision.tenant_id = output.tenant_id
          JOIN public.artifact_instance instance ON instance.id = revision.artifact_id AND instance.tenant_id = revision.tenant_id
          LEFT JOIN public.asset_text text ON text.asset_version_id = version.id
          WHERE output.tenant_id = ${tenantId}::uuid AND output.state = 'ready'
            AND asset.tenant_id = ${tenantId}::uuid AND asset.owner_id = ${userId}::uuid
            AND instance.owner_user_id = ${userId}::uuid AND instance.deleted_at IS NULL
            AND asset.deleted_at IS NULL AND asset.status <> 'deleted' AND asset.no_ai_usage = false
            AND (${assetIds.length === 0} OR asset.id = ANY(${assetIds}::uuid[]))
        ), kinds AS (
          SELECT kind, count(DISTINCT artifact_id)::int AS artifacts,
            count(DISTINCT version_id)::int AS outputs,
            count(DISTINCT version_id) FILTER (WHERE role LIKE 'slide-page-%')::int AS slide_images,
            count(DISTINCT version_id) FILTER (WHERE role = 'primary'
              AND kind IN ('document', 'presentation'))::int AS readable_primary,
            count(DISTINCT version_id) FILTER (WHERE role = 'primary'
              AND kind IN ('document', 'presentation') AND NOT has_text)::int AS missing_primary,
            count(DISTINCT version_id) FILTER (WHERE role = 'primary'
              AND kind IN ('document', 'presentation') AND has_text)::int AS text_present_primary
          FROM scoped GROUP BY kind
        )
        SELECT count(DISTINCT version_id)::int AS outputs,
          count(DISTINCT version_id) FILTER (WHERE role LIKE 'slide-page-%')::int AS slide_images,
          count(DISTINCT version_id) FILTER (WHERE role = 'primary'
            AND kind IN ('document', 'presentation'))::int AS readable_primary,
          count(DISTINCT version_id) FILTER (WHERE role = 'primary'
            AND kind IN ('document', 'presentation') AND NOT has_text)::int AS missing_primary,
          COALESCE((SELECT jsonb_agg(to_jsonb(kinds) ORDER BY kind) FROM kinds), '[]'::jsonb) AS by_artifact_kind
        FROM scoped
      `.execute(db)).rows[0]!
      const before = await population()
      if (assetIds.length && before.readable_primary !== assetIds.length) {
        process.stderr.write(`${JSON.stringify({ phase: 'selection_refused', mode: 'generated',
          requested_assets: assetIds.length, eligible_primary: before.readable_primary })}\n`)
        throw new Error('The exact selection is not entirely current readable primary outputs of this tenant and owner')
      }
      process.stdout.write(`${JSON.stringify({ phase: 'before', ...before, ...result })}\n`)
      let after: string | null = null
      while (!stopped) {
        const page = await sql<{ id: string }>`
          SELECT version.id FROM public.asset_versions version
          JOIN public.assets asset ON asset.id = version.asset_id AND asset.current_version = version.version_number
          LEFT JOIN public.asset_text text ON text.asset_version_id = version.id
          WHERE asset.tenant_id = ${tenantId}::uuid AND asset.owner_id = ${userId}::uuid
            AND (${assetIds.length === 0} OR asset.id = ANY(${assetIds}::uuid[]))
            AND asset.deleted_at IS NULL AND asset.status <> 'deleted' AND asset.no_ai_usage = false
            AND version.deleted_at IS NULL AND COALESCE(btrim(text.text_plain), '') = ''
            AND (${after}::uuid IS NULL OR version.id > ${after}::uuid)
            AND EXISTS (SELECT 1 FROM public.artifact_output output
              JOIN public.artifact_revision revision ON revision.id = output.revision_id AND revision.tenant_id = output.tenant_id
              JOIN public.artifact_instance instance ON instance.id = revision.artifact_id AND instance.tenant_id = revision.tenant_id
              WHERE output.asset_version_id = version.id AND output.tenant_id = ${tenantId}::uuid
                AND output.role = 'primary' AND output.state = 'ready'
                AND instance.owner_user_id = ${userId}::uuid AND instance.deleted_at IS NULL
                AND instance.artifact_type IN ('document', 'presentation'))
          ORDER BY version.id LIMIT 25
        `.execute(db)
        if (!page.rows.length) { result.complete_scan = true; break }
        for (const version of page.rows) {
          if (stopped) break
          after = version.id
          result.examined_missing_versions++
          try {
            const sources = await sql<{ type: ArtifactType; title: string; manifest: unknown }>`
              SELECT instance.artifact_type AS type, instance.title, revision.source_manifest AS manifest
              FROM public.artifact_output output
              JOIN public.artifact_revision revision ON revision.id = output.revision_id AND revision.tenant_id = output.tenant_id
              JOIN public.artifact_instance instance ON instance.id = revision.artifact_id AND instance.tenant_id = revision.tenant_id
              WHERE output.asset_version_id = ${version.id}::uuid AND output.tenant_id = ${tenantId}::uuid
                AND output.role = 'primary' AND output.state = 'ready'
                AND instance.owner_user_id = ${userId}::uuid AND instance.deleted_at IS NULL
              ORDER BY revision.revision_number
            `.execute(db)
            const kinds = [...new Set(sources.rows.map(source => source.type))]
            for (const kind of kinds) {
              kindCounts[kind] ??= { examined: 0, text_ensured: 0 }
              kindCounts[kind]!.examined++
            }
            const extracted = sources.rows.map(source => ({ source,
              text: extractArtifactSourceText(source.type, source.manifest, source.title) }))
            if (!extracted.length || extracted.some(source => !source.text?.text.trim())) { result.unreadable_source++; continue }
            // A reused byte version may have several source bindings. Never choose one silently.
            if (new Set(extracted.map(source => source.text!.text)).size !== 1) { result.ambiguous_source++; continue }
            result.readable_sources++
            if (!live) continue
            const source = extracted[0]!.source
            const filled = await service.persistGeneratedArtifactText({ tenantId, ownerUserId: userId!,
              assetVersionId: version.id, artifactType: source.type, sourceManifest: source.manifest, title: source.title })
            if (filled) {
              result.text_ensured++
              for (const kind of kinds) kindCounts[kind]!.text_ensured++
            }
            else result.consent_or_source_changed++
          } catch {
            result.failures++
            process.stderr.write(`${JSON.stringify({ phase: 'failed_version', asset_version_id: version.id })}\n`)
          }
        }
        process.stdout.write(`${JSON.stringify({ phase: 'batch', last_examined_version: after, ...result })}\n`)
        if (!stopped) await pause(500)
      }
      const remaining = await population()
      const selectionStillComplete = !assetIds.length || remaining.readable_primary === assetIds.length
      process.stdout.write(`${JSON.stringify({ phase: 'after', ...remaining, ...result, stopped, last_examined_version: after,
        selection_still_complete: selectionStillComplete,
        backfill_complete: live && result.complete_scan && selectionStillComplete && remaining.missing_primary === 0,
        notice: 'Slide images are backing only. Existing non-empty text is preserved. No jobs/OCR/provider work was started.' })}\n`)
      if (!result.complete_scan || !selectionStillComplete || result.failures || live && remaining.missing_primary > 0) process.exitCode = 1
    })
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    await db.destroy()
  }
}

/** Same owner context and writer as on-demand reads. A restart scans only still-missing text;
 * failed and incomplete-upload rows remain counted, never silently treated as completed. */
async function backfillUploadedText(db: ReturnType<typeof getDatabase>, service: AssetService,
  tenantId: string, userId: string, live: boolean, stopped: () => boolean, assetIds: string[]) {
  const kind = sql<string | null>`CASE
    WHEN COALESCE(version.mime, asset.mime) = 'application/pdf' THEN 'pdf'
    WHEN COALESCE(version.mime, asset.mime) = 'application/vnd.openxmlformats-officedocument.presentationml.presentation' THEN 'pptx'
    WHEN COALESCE(version.mime, asset.mime) = 'application/vnd.openxmlformats-officedocument.presentationml.template' THEN 'potx'
    WHEN COALESCE(version.mime, asset.mime) = 'application/vnd.openxmlformats-officedocument.presentationml.slideshow' THEN 'ppsx'
    WHEN lower(COALESCE(version.filename, asset.original_filename)) ~ '\.(pptx|ppt|pps|ppsx|potx|pdf)$'
      THEN lower(substring(COALESCE(version.filename, asset.original_filename) from '\.([^./]+)$'))
    WHEN COALESCE(version.mime, asset.mime) = 'application/vnd.ms-powerpoint' THEN 'ppt'
    ELSE NULL END`
  const scope = sql<boolean>`asset.tenant_id = ${tenantId}::uuid AND asset.owner_id = ${userId}::uuid
    AND (${assetIds.length === 0} OR asset.id = ANY(${assetIds}::uuid[]))
    AND asset.deleted_at IS NULL AND asset.status <> 'deleted' AND asset.no_ai_usage = false
    AND (asset.work_capture_id IS NULL OR asset.processing_authorized_at IS NOT NULL)
    AND version.deleted_at IS NULL AND asset.current_version = version.version_number
    AND COALESCE(version.metadata->>'source', '') <> 'artifact_render_worker'
    AND NOT EXISTS (SELECT 1 FROM public.artifact_output output
      WHERE output.tenant_id = ${tenantId}::uuid AND output.asset_version_id = version.id)
    AND ${kind} IS NOT NULL`
  const population = async () => (await sql<{
    kind: string; versions: number; with_text: number; missing_text: number;
    incomplete_upload: number; eligible_missing: number; partial_text: number
  }>`SELECT ${kind} AS kind, count(*)::int AS versions,
    count(*) FILTER (WHERE COALESCE(btrim(text.text_plain), '') <> '')::int AS with_text,
    count(*) FILTER (WHERE COALESCE(btrim(text.text_plain), '') = '')::int AS missing_text,
    count(*) FILTER (WHERE version.status = 'uploading')::int AS incomplete_upload,
    count(*) FILTER (WHERE version.status <> 'uploading' AND COALESCE(btrim(text.text_plain), '') = '')::int AS eligible_missing,
    count(*) FILTER (WHERE COALESCE(btrim(text.text_plain), '') <> '' AND text.coverage_status NOT IN ('complete', 'complete_for_request'))::int AS partial_text
    FROM public.assets asset JOIN public.asset_versions version ON version.asset_id = asset.id
    LEFT JOIN public.asset_text text ON text.asset_version_id = version.id WHERE ${scope}
    GROUP BY ${kind} ORDER BY kind`.execute(db)).rows
  const counts: Record<string, { examined: number; text_ensured: number; unavailable: number }> = {}
  let after: string | null = null
  let afterPriority = 0
  const priority = sql<number>`CASE WHEN ${kind} = 'pdf' THEN 1 ELSE 0 END`
  let completeScan = false
  const before = await population()
  const eligibleSelected = before.reduce((sum, row) => sum + row.versions, 0)
  if (assetIds.length && eligibleSelected !== assetIds.length) {
    process.stderr.write(`${JSON.stringify({ phase: 'selection_refused', mode: 'uploads',
      requested_assets: assetIds.length, eligible_uploads: eligibleSelected })}\n`)
    throw new Error('The exact selection is not entirely current consented uploads of this tenant and owner')
  }
  process.stdout.write(`${JSON.stringify({ phase: 'uploads_before', at: new Date().toISOString(),
    mode: live ? 'execute' : 'report', tenant_id: tenantId, owner_user_id: userId,
    requested_asset_ids: assetIds.length ? assetIds : null,
    resume_strategy: 'rescan_missing_only', by_kind: before })}\n`)
  while (!stopped()) {
    const page = await sql<{ id: string; asset_id: string; kind: string; filename: string; priority: number }>`
      SELECT version.id, asset.id AS asset_id, ${kind} AS kind, version.filename, ${priority} AS priority
      FROM public.assets asset JOIN public.asset_versions version ON version.asset_id = asset.id
      LEFT JOIN public.asset_text text ON text.asset_version_id = version.id
      WHERE ${scope} AND version.status <> 'uploading' AND COALESCE(btrim(text.text_plain), '') = ''
        AND (${after}::uuid IS NULL OR ${priority} > ${afterPriority}
          OR (${priority} = ${afterPriority} AND version.id > ${after}::uuid))
      ORDER BY ${priority}, version.id LIMIT 25`.execute(db)
    if (!page.rows.length) { completeScan = true; break }
    for (const version of page.rows) {
      if (stopped()) break
      after = version.id
      afterPriority = version.priority
      const counter = counts[version.kind] ??= { examined: 0, text_ensured: 0, unavailable: 0 }
      counter.examined++
      if (!live) continue
      const reading = await service.ensureDocumentTextForRead({ tenantId, userId,
        assetId: version.asset_id, assetVersionId: version.id })
      if (reading.available) counter.text_ensured++
      else {
        counter.unavailable++
        process.stdout.write(`${JSON.stringify({ phase: 'upload_unavailable', at: new Date().toISOString(),
          kind: version.kind, asset_version_id: version.id, filename: version.filename, reason: reading.reason })}\n`)
      }
    }
    process.stdout.write(`${JSON.stringify({ phase: 'uploads_batch', at: new Date().toISOString(),
      counts_by_kind: counts, last_examined_version: after })}\n`)
    if (!stopped()) await pause(500)
  }
  const remaining = await population()
  const missingText = remaining.reduce((sum, row) => sum + row.missing_text, 0)
  const selectionStillComplete = !assetIds.length || remaining.reduce((sum, row) => sum + row.versions, 0) === assetIds.length
  const unavailable = Object.values(counts).reduce((sum, row) => sum + row.unavailable, 0)
  process.stdout.write(`${JSON.stringify({ phase: 'uploads_after', at: new Date().toISOString(),
    by_kind: remaining, counts_by_kind: counts, complete_scan: completeScan, stopped: stopped(),
    selection_still_complete: selectionStillComplete,
    backfill_complete: live && completeScan && selectionStillComplete && missingText === 0 && unavailable === 0,
    completion_scope: 'text_presence_only; partial_text and image/visual coverage remain explicit',
    notice: 'Only current consented owner uploads; unfinished uploads are deferred. Existing text and original bytes retained. Local conversion/PDF/OCR; no provider image reader or new jobs.' })}\n`)
  if (!completeScan || !selectionStillComplete || unavailable || live && missingText > 0) process.exitCode = 1
}

if (/backfill-artifact-source-text\.(?:ts|js)$/.test(process.argv[1] ?? '')) {
  runArtifactSourceTextBackfill().catch(() => { process.stderr.write('ARTIFACT_SOURCE_TEXT_BACKFILL_FAILED\n'); process.exitCode = 1 })
}
