import { listContactCorrectionReadStepsPage, agentSessionScope, readContactCorrectionReceipt, readContactCreationRun } from '../../../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { Database, ContactTable } from '../../../config/database'
import { OperationError } from '../../../utils/errors'

export interface ContactAgentSourceEvidence {
  source_url: string; title: string; tool: string; evidence_level: string | null
  run_id: string; write_step_id: string
}

/** Internal actor provenance, never accepted as arbitrary contact metadata. */
export interface ContactAgentCreateOrigin {
  agentId: string; runId: string; stepId: string; sessionId: string; turnId?: string | null
  sources?: ContactAgentSourceEvidence[]
}
const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
function decode(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') { try { return object(JSON.parse(value)) } catch { return null } }
  return object(value)
}
/** Only the exact successful create receipt is a historical origin proof. No recursive prose search. */
export function createdContactReceiptMatches(value: unknown, contactId: string): boolean {
  const envelope = decode(value)
  const result = decode(envelope?.tool_result)
  const state = object(result?.state_after)
  const contact = object(state?.contact)
  return result?.status === 'created' && result.contact_id === contactId &&
    result.record_ref === `contact:${contactId}` && contact?.id === contactId
}
function denied(): never {
  throw new OperationError('Contact agent provenance could not be verified from its producing run and create receipt.', 'FORBIDDEN', 403)
}
export async function readContactAgentCreationMetadata(db: Kysely<Database>, input: {
  tenantId: string; principalId: string; origin: ContactAgentCreateOrigin
}): Promise<NonNullable<ContactTable['metadata']>> {
  const o = input.origin
  const run = await readContactCreationRun(agentSessionScope(input.tenantId, db), input.origin)
  if (!run?.agent_id) denied()
  let chat: { turn_id: string; thread_id: string } | undefined
  if (run.chat_turn_id) {
    if (o.turnId !== run.chat_turn_id) denied()
    chat = await db.selectFrom('chat_turn as turn')
      .innerJoin('chat_threads as thread', join => join.onRef('thread.id', '=', 'turn.thread_id').onRef('thread.tenant_id', '=', 'turn.tenant_id'))
      .select(['turn.id as turn_id', 'thread.id as thread_id'])
      .where('turn.tenant_id', '=', input.tenantId).where('turn.id', '=', run.chat_turn_id)
      .where('turn.agent_session_id', '=', o.sessionId).where('turn.active_run_id', '=', o.runId)
      .where('turn.status', '=', 'running').where('turn.cancel_requested_at', 'is', null)
      .where('turn.requested_by_user_id', '=', input.principalId).where('thread.owner_user_id', '=', input.principalId)
      .executeTakeFirst()
    if (!chat) denied()
  }
  // Non-chat producers keep their existing executor/tenant permission checks; only their real
  // session/run/agent provenance is recorded, without manufacturing a chat source or owner turn.
  return { source: 'canonical-agent', agent_id: run.agent_id, run_id: o.runId, step_id: o.stepId,
    ...(chat ? { chat_turn_id: chat.turn_id, chat_thread_id: chat.thread_id } : {}),
    ...(o.sources?.length ? { source_evidence: o.sources } : {}) }
}

export async function correctedContactAgentMetadata(db: Kysely<Database>, input: {
  tenantId: string; principalId: string; contactId: string; metadata: ContactTable['metadata'];
  correction: { source_run_id: string; source_step_id: string }
}): Promise<NonNullable<ContactTable['metadata']>> {
  if (input.metadata?.source !== 'manual') denied()
  const row = await readContactCorrectionReceipt(agentSessionScope(input.tenantId, db), input.principalId, input.correction)
  if (!row?.agent_id || !createdContactReceiptMatches(row.result_json, input.contactId)) denied()
  const reads: { id: string; input_json: unknown; result_json: unknown }[] = []
  let after: string | null = null
  do {
    const page = await listContactCorrectionReadStepsPage(agentSessionScope(input.tenantId, db), input.correction.source_run_id, row.created_at, { after })
    reads.push(...page.rows)
    after = page.next
  } while (after)
  const sources = reads.flatMap(step => {
    const result = decode(decode(step.result_json)?.tool_result)
    const capability = object(result?.capability)
    const body = object(result?.result)
    if (capability?.id !== 'sara.web.research' || !Array.isArray(body?.records)) return []
    return body.records.flatMap(record => {
      const r = object(record)
      if (typeof r?.url !== 'string') return []
      try { const url = new URL(r.url); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return [] } catch { return [] }
      return [{ source_url: r.url, source_ref: typeof r.ref === 'string' ? r.ref : null,
        run_id: input.correction.source_run_id, step_id: step.id,
        evidence_level: (object(body.intent)?.mode ?? object(step.input_json)?.mode ?? object(object(step.input_json)?.arguments)?.mode) === 'page_read' ? 'page_content' : 'discovery' }]
    })
  })
  return { ...input.metadata, source: 'canonical-agent', agent_id: row.agent_id,
    run_id: input.correction.source_run_id, step_id: input.correction.source_step_id,
    chat_turn_id: row.turn_id, chat_thread_id: row.thread_id,
    source_evidence: sources,
    origin_correction: { previous_source: 'manual', basis: 'stored_agent_create_receipt' } }
}
