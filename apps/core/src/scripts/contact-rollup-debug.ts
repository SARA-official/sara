import { getDatabase } from '../config/database'
import { getKnowledgeGenerationService } from '../services/KnowledgeGenerationService'
import { KnowledgeRecordService } from '../services/KnowledgeRecordService'

type EmbeddingMode = 'inline' | 'defer' | 'skip'

interface CliOptions {
  tenantId: string
  contactId: string
  userId: string | null
  embeddingMode: EmbeddingMode
  refresh: boolean
  json: boolean
}

const DEFAULT_TENANT_ID = '00000000-0000-4000-8000-000000000001'
const DEFAULT_CONTACT_ID = '95f4f662-577b-426a-9040-1f2699605b28'

function parseArgs(argv: string[]): CliOptions {
  let tenantId = DEFAULT_TENANT_ID
  let contactId = DEFAULT_CONTACT_ID
  let userId: string | null = null
  let embeddingMode: EmbeddingMode = 'skip'
  let refresh = true
  let json = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--tenant-id' && next) {
      tenantId = next
      i += 1
      continue
    }
    if (arg === '--contact-id' && next) {
      contactId = next
      i += 1
      continue
    }
    if (arg === '--user-id' && next) {
      userId = next
      i += 1
      continue
    }
    if (arg === '--embedding-mode' && next && ['inline', 'defer', 'skip'].includes(next)) {
      embeddingMode = next as EmbeddingMode
      i += 1
      continue
    }
    if (arg === '--no-refresh') {
      refresh = false
      continue
    }
    if (arg === '--json') {
      json = true
    }
  }

  return {
    tenantId,
    contactId,
    userId,
    embeddingMode,
    refresh,
    json,
  }
}

async function autoDetectUserId(tenantId: string): Promise<string | null> {
  const db = getDatabase()
  const row = await db
    .selectFrom('user_settings')
    .select('user_id')
    .where('tenant_id', '=', tenantId)
    .orderBy('updated_at', 'desc')
    .executeTakeFirst()

  return row?.user_id || null
}

function normalizeRecord(row: Record<string, unknown> | null) {
  if (!row) return null
  return {
    id: row.id,
    record_type: row.record_type,
    title: row.title,
    summary_short: row.summary_short,
    summary_long: row.summary_long,
    status_text: row.status_text,
    language: row.language,
    source_hash: row.source_hash,
    generation_model_provider: row.generation_model_provider,
    generation_model_name: row.generation_model_name,
    generation_model_version: row.generation_model_version,
    generation_prompt_version: row.generation_prompt_version,
    generated_at: row.generated_at,
    stale_after: row.stale_after,
    metadata_json: row.metadata_json,
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (!options.userId) {
    options.userId = await autoDetectUserId(options.tenantId)
  }

  const db = getDatabase()
  const generationService = getKnowledgeGenerationService()
  const recordService = new KnowledgeRecordService(db)

  const rawContact = await db
    .selectFrom('contact')
    .selectAll()
    .where('tenant_id', '=', options.tenantId)
    .where('id', '=', options.contactId)
    .executeTakeFirst()

  if (!rawContact) {
    throw new Error(`Contact not found: ${options.contactId}`)
  }

  const currentBefore = (
    await recordService.getCurrentByEntity(options.tenantId, 'contact', options.contactId)
  ).find((record) => record.record_type === 'contact_rollup')

  const collectedContext = await (generationService as any).collectContactContext(
    options.tenantId,
    options.contactId
  )

  const generatedRecord = options.refresh
    ? await generationService.refreshEntity({
        tenantId: options.tenantId,
        entityType: 'contact',
        entityId: options.contactId,
        userId: options.userId,
        embeddingMode: options.embeddingMode,
      })
    : null

  const currentAfter = (
    await recordService.getCurrentByEntity(options.tenantId, 'contact', options.contactId)
  ).find((record) => record.record_type === 'contact_rollup')

  const links = currentAfter
    ? await db
        .selectFrom('ai_knowledge_link')
        .selectAll()
        .where('tenant_id', '=', options.tenantId)
        .where('knowledge_record_id', '=', currentAfter.id)
        .orderBy('is_primary', 'desc')
        .orderBy('relation_type', 'asc')
        .execute()
    : []

  const evidence = currentAfter
    ? await db
        .selectFrom('ai_knowledge_evidence')
        .selectAll()
        .where('tenant_id', '=', options.tenantId)
        .where('knowledge_record_id', '=', currentAfter.id)
        .orderBy('evidence_role', 'asc')
        .execute()
    : []

  const payload = {
    config: {
      tenant_id: options.tenantId,
      contact_id: options.contactId,
      user_id: options.userId,
      embedding_mode: options.embeddingMode,
      refreshed: options.refresh,
    },
    raw_contact: rawContact,
    current_record_before: normalizeRecord(
      currentBefore as unknown as Record<string, unknown> | null
    ),
    collected_context: collectedContext,
    refresh_result: normalizeRecord(generatedRecord as unknown as Record<string, unknown> | null),
    current_record_after: normalizeRecord(
      currentAfter as unknown as Record<string, unknown> | null
    ),
    links,
    evidence,
  }

  if (options.json) {
    console.log(JSON.stringify(payload, null, 2))
    return
  }

  console.log('\n== Contact Rollup Debug ==')
  console.log(JSON.stringify(payload.config, null, 2))
  console.log('\n== Raw Contact ==')
  console.log(JSON.stringify(payload.raw_contact, null, 2))
  console.log('\n== Current Record Before ==')
  console.log(JSON.stringify(payload.current_record_before, null, 2))
  console.log('\n== Collected Context ==')
  console.log(JSON.stringify(payload.collected_context, null, 2))
  console.log('\n== Refresh Result ==')
  console.log(JSON.stringify(payload.refresh_result, null, 2))
  console.log('\n== Current Record After ==')
  console.log(JSON.stringify(payload.current_record_after, null, 2))
  console.log('\n== Links ==')
  console.log(JSON.stringify(payload.links, null, 2))
  console.log('\n== Evidence ==')
  console.log(JSON.stringify(payload.evidence, null, 2))
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
