import { readAutomaticMemoryTransitionsPage } from '../../../db/repositories/atomicUnitMemoryReceipts'
import { type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { KnowledgeRetractionService } from '../../atomic-units/KnowledgeRetractionService'
import { memoryInspectionProvenance } from '../../atomic-units/AtomicUnitMemoryInspectionService'

/** Committed turn transitions also recover writes whose pass receipt could not be settled.
 * Turn transitions supply trash metadata. Values stay behind the existing AU4 reader. */
export async function readChatAutomaticMemoryReceipt(db: Kysely<Database>, scope: {
  tenantId: string; userId: string; turnId: string; threadId: string
}) {
  const rows = (await collectAtomicReceiptPages(after => readAutomaticMemoryTransitionsPage(db, scope, after))).rows
  const service = new KnowledgeRetractionService(db)
  const entries = []
  const unavailableSource = { source_message_id: null, thread_id: scope.threadId, source_quote: null }
  const assertions = await service.readReceiptUnits({ tenantId: scope.tenantId, userId: scope.userId },
    rows.filter(row => !row.withdrawn_at).map(row => row.unit_id)).catch(() => new Map<string, never>())
  for (const row of rows) {
    if (row.withdrawn_at) {
      entries.push({
        unit_id: row.unit_id, action: 'withdrawn', activated: false, kind: row.kind, value: null,
        source: unavailableSource,
        withdrawn_at: row.withdrawn_at.toISOString(),
        purge_at: row.purge_at?.toISOString(),
        withdrawn_by_viewer: row.withdrawn_by === scope.userId,
        derivation: row.pass ? 'memory_pass' : 'automatic_extraction',
      })
      continue
    }
    const assertion = assertions.get(row.unit_id) ?? null
    if (!assertion) {
      entries.push({ unit_id: row.unit_id, action: 'unconfirmed', activated: false, kind: null, value: null,
        source: unavailableSource,
        error_code: 'KNOWLEDGE_RECEIPT_DETAIL_UNAVAILABLE', derivation: row.pass ? 'memory_pass' : 'automatic_extraction' })
      continue
    }
    const source = row.activated ? await service.readReceiptChatSource(scope, assertion) : null
    entries.push({ unit_id: row.unit_id, action: row.scope_reinterpreted ? 'updated' : 'stored', activated: row.scope_reinterpreted ? assertion.activated && row.activated : row.activated,
      kind: assertion.label_key === 'sara.chat_note' ? 'chat_note' : assertion.unit_type,
      value: assertion.value, provenance: memoryInspectionProvenance(assertion, new Map()),
      source: source ?? unavailableSource,
      ...(row.scope_reinterpreted ? {scope:row.scope,limitations:[`CHAT_RULE_SCOPE_REINTERPRETATION_V1:${row.scope}`]} : {}),
      derivation: row.scope_reinterpreted ? 'scope_reinterpretation' : row.pass ? 'memory_pass' : 'automatic_extraction' })
  }
  return entries
}

async function collectAtomicReceiptPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return { rows }
}
