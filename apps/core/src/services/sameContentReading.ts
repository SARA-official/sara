// Was exactly this content read before? Then its text is taken over, with sections, page count and kind, and no tool and
// no model reads it again. Only the text is copied. The file stays its own, with its mail, rights and folder, and the
// text stays valid when the other file is blocked or deleted later, because it stands in this file as well.
import { setTimeout as delay } from 'node:timers/promises'
import { sql, type Kysely } from 'kysely'
import { parseChatModelSelection, resolveWireModelAlias } from '../ai-runtime/capabilities'
import { persistentAIWorkloadResolver } from '../ai-runtime/workloads'
import type { Database } from '../config/database'
import { FIRST_OF_THE_OTHERS } from './assetReadingPriority'
import { classifyQualityState, readingVersion, resolveAssetTextExtractionSupport, type AssetTextExtractionResult } from './assetTextExtraction'
import { PREPARED_ASSET_ALGORITHM_VERSIONS, PREPARED_ASSET_CONFIG_VERSIONS } from './prepared-work/PreparedAssetReadinessService'

/** `jobId`: the running job that asks. Without one somebody has just opened the file. */
export type Reading = { tenantId: string; assetVersionId: string; kind: 'text_extract' | 'ocr'; jobId?: string }

const WAIT_MS = 20_000

/** `own` and every version with the same bytes in files of the same owner, itself included. No checksum, no match. */
const sameContent = ({ tenantId, assetVersionId }: Reading) => sql`
  public.asset_versions own
  JOIN public.assets mine ON own.id = ${assetVersionId}::uuid AND own.checksum ~ '^[0-9a-f]{64}$' AND mine.id = own.asset_id
    AND mine.tenant_id = ${tenantId}::uuid AND mine.deleted_at IS NULL AND NOT mine.no_ai_usage
  JOIN public.asset_versions other ON other.checksum = own.checksum AND other.size_bytes = own.size_bytes AND other.deleted_at IS NULL
  JOIN public.assets theirs ON theirs.id = other.asset_id AND theirs.tenant_id = mine.tenant_id AND theirs.owner_id = mine.owner_id
    AND theirs.deleted_at IS NULL AND theirs.status <> 'deleted' AND NOT theirs.no_ai_usage`

type Found = Pick<AssetTextExtractionResult, 'text' | 'normalizedText' | 'source' | 'confidence' | 'pageCount' | 'metadata' | 'segments'> & {
  quality: AssetTextExtractionResult['qualityState'] | null; version: string; mime: string; filename: string; ownMime: string; ownFilename: string; owner: string }

/** Read by the tools of today and, when a model took part, by the model that would read it now. */
async function sameProcedure(tenantId: string, { metadata, ...found }: Found): Promise<boolean> {
  const { format } = resolveAssetTextExtractionSupport(found)
  if (!format || format !== resolveAssetTextExtractionSupport({ mime: found.ownMime, filename: found.ownFilename }).format) return false
  if ((metadata.reading_version ?? 1) !== readingVersion(format)) return false
  if (metadata.dual_reading !== true) return !found.mime.startsWith('image/')
  const { metadata: now } = await persistentAIWorkloadResolver.resolve({ workload: 'document.page_read', tenantId, userId: found.owner,
    credentialMode: 'metadata', allowEnvironmentFallback: false })
  // A reading records the model as its profile stores it: for a chosen credential a selection, and possibly an older
  // name. Both sides are compared by the id that goes to the provider.
  const read = String(metadata.image_model?.model ?? '')
  const wire = (model: string) => resolveWireModelAlias(now.provider_name, model)
  return metadata.image_model?.provider === now.provider_name &&
    wire(parseChatModelSelection(read)?.nativeModel ?? read) === wire(now.model)
}

async function find(db: Kysely<Database>, reading: Reading): Promise<AssetTextExtractionResult | null> {
  const ocr = reading.kind === 'ocr', requirement = ocr ? 'ocr' : 'native_text'
  const { rows } = await sql<Found>`
    SELECT other.id AS version, other.mime, other.filename, own.mime AS "ownMime", own.filename AS "ownFilename", mine.owner_id AS owner,
      t.text_plain AS text, t.text_search AS "normalizedText", t.text_source AS source, t.confidence, t.metadata_json AS metadata,
      attempt.page_count AS "pageCount", attempt.quality_state AS quality,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('kind', s.segment_kind, 'text', s.text_exact, 'charStart', s.char_start, 'charEnd', s.char_end,
        'pageNumber', s.page_number, 'sheetName', s.sheet_name, 'rowStart', s.row_start, 'rowEnd', s.row_end, 'metadata', s.metadata_json) ORDER BY s.segment_index), '[]'::jsonb)
        FROM public.asset_text_segment s WHERE s.tenant_id = mine.tenant_id AND s.asset_version_id = other.id) AS segments
    FROM ${sameContent(reading)}
    JOIN public.asset_text t ON t.asset_version_id = other.id AND t.text_plain ~ '\\S' AND t.coverage_status IN ('complete', 'complete_for_request')
      AND ${ocr ? sql`t.text_source = 'ocr'` : sql`t.text_source <> 'ocr'`}
      AND t.metadata_json->>'readiness_algorithm_version' = ${PREPARED_ASSET_ALGORITHM_VERSIONS[requirement]}
      AND t.metadata_json->>'readiness_config_version' = ${PREPARED_ASSET_CONFIG_VERSIONS[requirement]}
      -- Neither the text SARA wrote a document from, nor two readings joined into one.
      AND other.metadata->>'source' IS DISTINCT FROM 'artifact_render_worker' AND NOT t.metadata_json ? 'native_reading'
    LEFT JOIN LATERAL (SELECT a.page_count, a.quality_state FROM public.asset_text_extraction_attempt a WHERE a.tenant_id = mine.tenant_id
      AND a.asset_version_id = other.id AND a.status = 'completed' AND a.source = t.text_source ORDER BY a.created_at DESC LIMIT 1) attempt ON true
    WHERE other.id <> own.id ORDER BY t.updated_at DESC
  `.execute(db)
  for (const found of rows) {
    if (!await sameProcedure(reading.tenantId, found)) continue
    const { text, normalizedText, source, confidence, pageCount, segments, version } = found
    const { chat_read_completed: _read, upload_read_source_version: _opened, taken_over_from: _before, ...metadata } = found.metadata
    return { text, normalizedText, source, confidence, segments, pageCount: pageCount ?? segments?.at(-1)?.pageNumber ?? null,
      status: 'completed', qualityState: found.quality ?? classifyQualityState(source, normalizedText.length),
      charCount: text.length, normalizedCharCount: normalizedText.length, warnings: Array.isArray(metadata.warnings) ? metadata.warnings : [], errors: [],
      metadata: { ...metadata, taken_over_from: { asset_version_id: version, at: new Date().toISOString() } } }
  }
  return null
}

/** Somebody reads the same content right now and began before this job. The order decides, so two never wait for each
 * other. Only background work waits: not a chat upload and not a job a chat asked for. */
async function readNow(db: Kysely<Database>, reading: Reading & { jobId: string }): Promise<boolean> {
  const { rows } = await sql`SELECT FROM ${sameContent(reading)} JOIN public.asset_processing_jobs j ON j.asset_version_id = other.id
      AND j.tenant_id = mine.tenant_id AND j.job_type = ${reading.kind} AND j.status = 'running'
    WHERE (j.started_at, j.id) < (SELECT asks.started_at, asks.id FROM public.asset_processing_jobs asks WHERE asks.id = ${reading.jobId}::uuid
      AND asks.priority >= ${FIRST_OF_THE_OTHERS} AND asks.payload->>'requested_by_chat_read' IS NULL)
    LIMIT 1`.execute(db)
  return rows.length > 0
}

/** The reading of the same content, as if this file had been read, or null. A chat only takes what is finished and
 * otherwise reads itself at once. A background job waits a short while for a reading that runs right now. What takes
 * longer is read a second time rather than keeping a place of the worker busy. */
export async function readingOfSameContent(db: Kysely<Database>, reading: Reading, signal?: AbortSignal): Promise<AssetTextExtractionResult | null> {
  const until = Date.now() + WAIT_MS, { jobId } = reading
  let found = await find(db, reading)
  while (!found && jobId && Date.now() < until && await readNow(db, { ...reading, jobId })) {
    await delay(500, undefined, { signal })
    found = await find(db, reading)
  }
  // It can have ended between the two questions.
  return found ?? find(db, reading)
}
