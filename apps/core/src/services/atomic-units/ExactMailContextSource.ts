import { listExactMailContextStepsPage, agentSessionScope, getExactMailContextTurn } from '../../db/repositories/agentSession'
import { readExactMailSubjectsPage } from '../../db/repositories/atomicUnitSmallLists'
import { exactMailUnitPredicate } from '../../db/repositories/atomicUnitExactMail'
import { parseContactRecordRef } from '../retrieval/ContactReadGatewayService'
import { parseCompanyRecordRef } from '../retrieval/CompanyReadGatewayService'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'

/** Select from canonical successful receipts, never from message words or candidate cardinality. */
export function selectedKnowledgeSubject(input: { toolName: string; payload: Record<string, unknown>; result: unknown; failed: boolean }): { objectType: 'contact' | 'company'; objectId: string } | null {
  if (input.failed || input.toolName !== 'workspace_read') return null
  const domain = input.payload.domain
  if (domain !== 'contact' && domain !== 'company' && domain !== 'knowledge') return null
  let output: any
  try { output = typeof input.result === 'string' ? JSON.parse(input.result) : input.result } catch { return null }
  const result = output?.result
  const records = result?.records
  if (!Array.isArray(records)) return null
  const resolution = result?.read_adapter_meta?.answerability?.resolution
  if (domain === 'knowledge') {
    const type = input.payload.object_type
    if (input.payload.read_mode !== 'object' || (type !== 'contact' && type !== 'company') || !result?.read_adapter_meta) return null
    const ref = typeof input.payload.record_ref === 'string' ? input.payload.record_ref :
      resolution?.outcome === 'unambiguous' && ['person_book', 'company_book'].includes(resolution?.method) ? resolution.resolved_ref : null
    if (typeof ref !== 'string') return null
    try { return { objectType: type, objectId: type === 'contact' ? parseContactRecordRef(ref) : parseCompanyRecordRef(ref) } }
    catch { return null }
  }
  const refs = result?.provenance?.source_refs
  if (!Array.isArray(refs)) return null
  const explicit = input.payload.read_mode === 'detail' && typeof input.payload.record_ref === 'string'
  if (!explicit && (domain !== 'contact' || resolution?.outcome !== 'unambiguous' ||
      !['person_book', 'verbatim_email', 'record_ref'].includes(resolution?.method))) return null
  // Explicit selection still requires the matching admitted record, not a successful empty read.
  const ref = explicit ? input.payload.record_ref : records.length === 1 ? records[0]?.ref : null
  if (typeof ref !== 'string' || !refs.includes(ref) || !records.some((r: any) => r?.ref === ref)) return null
  try { return { objectType: domain, objectId: domain === 'contact' ? parseContactRecordRef(ref) : parseCompanyRecordRef(ref) } }
  catch { return null }
}

export interface ExactMailSource { object_ref_id: string; source_version: string; source_hash: string }

/** This is a restriction on canonical lineage, never a new source authorization. */
export { exactMailUnitPredicate } from '../../db/repositories/atomicUnitExactMail'

/** Only canonical detail content actually returned by a successful executed read is eligible.
 * Partial detail remains eligible as exact source selection; its original continuation remains
 * the complete body access path. Lists/snippets/requested IDs are not content-read proof. */
function returnedMailDetail(result: any, expectedRef?: string) {
  const meta = result?.read_adapter_meta
  const receipt = meta?.disclosure_receipt
  if (meta?.query_shape !== 'email.message_detail' || !receipt || !Array.isArray(result?.records) || result.records.length !== 1) return null
  const record = result.records[0]
  if (typeof record?.ref !== 'string' || !/^email_message:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(record.ref) ||
      (expectedRef !== undefined && record.ref !== expectedRef) ||
      record.ref !== receipt.message_ref || record.message_id !== record.ref.slice(14) ||
      !result?.provenance?.source_refs?.includes(record.ref) || record.body_source !== 'body_clean_text' ||
      typeof record.body_preview !== 'string' || !record.body_preview.length ||
      !['source_revision', 'content_revision', 'attachment_graph_revision'].every(key => typeof receipt[key] === 'string' && receipt[key].length > 0)) return null
  return { record, receipt }
}

export function executedMailDetail(input: { toolName: string; payload: Record<string, unknown>; result: unknown; failed: boolean }) {
  if (input.failed || input.toolName !== 'workspace_read' || input.payload.domain !== 'email') return null
  let output: any
  try { output = typeof input.result === 'string' ? JSON.parse(input.result) : input.result } catch { return null }
  const result = output?.result
  if (input.payload.read_mode === 'detail') return returnedMailDetail(result)
  if (input.payload.include_latest_body !== true || input.payload.answer_contract !== 'fact' ||
      (input.payload.read_mode !== undefined && input.payload.read_mode !== 'list') ||
      input.payload.email_cursor !== undefined ||
      (input.payload.order_by !== undefined && input.payload.order_by !== 'newest_first') ||
      result?.read_adapter_meta?.query_shape !== 'email.sender_recency' ||
      result?.read_adapter_meta?.answerability?.resolution?.outcome !== 'unambiguous' ||
      !Array.isArray(result?.records)) return null
  const first = result.records[0]
  if (typeof first?.ref !== 'string' || !result?.provenance?.source_refs?.includes(first.ref)) return null
  // Exactly the first authorized recency result owns the nested body read. Metadata siblings,
  // snippets, requested references or a nested receipt for another message cannot authorize it.
  return returnedMailDetail(first.latest_message_detail, first.ref)
}

/** Recovery repeats this lookup: an old same-thread token cannot manufacture a current read. */
export async function readExactMailContextScope(db: Kysely<Database>, input: {
  tenantId: string; userId: string; threadId: string; runId: string;
}) {
  const turn = await getExactMailContextTurn(agentSessionScope(input.tenantId, db), input)
  if (!turn?.agent_session_id) return null
  const first=await listExactMailContextStepsPage(agentSessionScope(input.tenantId,db),turn.agent_session_id,input.runId)
  const steps=[...first.rows]
  let after=first.next
  while(after){const page=await listExactMailContextStepsPage(agentSessionScope(input.tenantId,db),turn.agent_session_id,input.runId,{after});steps.push(...page.rows);after=page.next}

  const [{ EmailRetrievalGatewayService }, { createAtomicContextSourceDisclosureSnapshotReader }] = await Promise.all([
    import('../retrieval/EmailRetrievalGatewayService'), import('./AtomicContextService'),
  ])
  const gateway = new EmailRetrievalGatewayService(db)
  const disclosure = createAtomicContextSourceDisclosureSnapshotReader(db)
  const normalSubjects = new Set<string>()
  for (const step of steps) {
    const selected = selectedKnowledgeSubject({ toolName: 'workspace_read', payload: step.normalized_input_json,
      result: step.result_json?.tool_result, failed: false })
    if (!selected) continue
    const { KyselyObjectWikiSubjectResolver } = await import('./ObjectWikiProjectionRuntime')
    const subject = await new KyselyObjectWikiSubjectResolver(db).resolve({ tenantId: input.tenantId,
      userId: input.userId, ...selected })
    if (subject) normalSubjects.add(subject.object_ref_id)
  }
  const sources = new Map<string, ExactMailSource>()
  const proofs: string[] = []
  for (const step of steps) {
    const detail = executedMailDetail({ toolName: 'workspace_read', payload: step.normalized_input_json,
      result: step.result_json?.tool_result, failed: false })
    if (!detail) continue
    const current = await gateway.readMessageDetailDisclosureSnapshot({ tenantId: input.tenantId, userId: input.userId,
      messageRef: detail.record.ref, issued: detail.record })
    if (!current || ['source_revision', 'content_revision', 'attachment_graph_revision'].some(key =>
        current[key as keyof typeof current] !== detail.receipt[key])) continue
    const ref = await db.selectFrom('object_ref').select('id').where('tenant_id', '=', input.tenantId)
      .where('object_type', '=', 'email_message').where('object_id', '=', detail.record.message_id).executeTakeFirst()
    if (!ref) continue
    const snapshot = await disclosure({ tenantId: input.tenantId, userId: input.userId, objectRefId: ref.id })
    if (!snapshot) continue
    sources.set(ref.id, { object_ref_id: ref.id, source_version: snapshot.source_version, source_hash: snapshot.source_hash })
    proofs.push(JSON.stringify([step.id, detail.receipt, snapshot]))
  }
  const exactSources = [...sources.values()].sort((a, b) => a.object_ref_id.localeCompare(b.object_ref_id))
  if (!exactSources.length) return null
  const subjects = await collectAtomicQueryPages(after => readExactMailSubjectsPage(db, input.tenantId, exactSources, after))
  return { sources: exactSources, subject_ids: subjects.map(row => row.subject_object_ref_id).sort(), normal_subject_ids: [...normalSubjects].sort(), proof: JSON.stringify([proofs, [...normalSubjects].sort()]) }
}

async function collectAtomicQueryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return rows
}
