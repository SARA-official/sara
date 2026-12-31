import { getDatabase } from '../config/database'
import { getKnowledgeGenerationService } from '../services/KnowledgeGenerationService'

const DEFAULT_TENANT_ID = '00000000-0000-4000-8000-000000000001'

function getArg(name: string): string | null {
  const index = process.argv.indexOf(name)
  if (index === -1) return null
  return process.argv[index + 1] || null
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

async function main() {
  const db = getDatabase()
  const tenantId = getArg('--tenant-id') || DEFAULT_TENANT_ID
  const userId = getArg('--user-id') || (await autoDetectUserId(tenantId))
  const embeddingMode = (getArg('--embedding-mode') || 'skip') as 'inline' | 'defer' | 'skip'
  const service = getKnowledgeGenerationService()

  const contacts = await db
    .selectFrom('contact')
    .select(['id', 'first_name', 'last_name'])
    .where('tenant_id', '=', tenantId)
    .orderBy('created_at', 'asc')
    .execute()

  let processed = 0
  for (const contact of contacts) {
    await service.refreshContactKnowledgeVariants({
      tenantId,
      contactId: contact.id,
      userId,
      embeddingMode,
    })
    processed += 1
    if (processed % 10 === 0 || processed === contacts.length) {
      console.log(`processed ${processed}/${contacts.length}`)
    }
  }

  const counts = await db
    .selectFrom('ai_knowledge_record')
    .select((eb) => [
      'record_type',
      eb.fn.countAll<number>().as('count'),
    ])
    .where('tenant_id', '=', tenantId)
    .where('primary_entity_type', '=', 'contact')
    .where('is_current', '=', true)
    .where('invalidated_at', 'is', null)
    .where('record_type', 'in', ['contact_rollup', 'contact_latest_status'])
    .groupBy('record_type')
    .orderBy('record_type')
    .execute()

  console.log(JSON.stringify({ tenantId, userId, embeddingMode, contacts: contacts.length, counts }, null, 2))
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
