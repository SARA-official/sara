import * as agentSessionRepository from '../db/repositories/agentSession'
import { sql, type Transaction } from 'kysely'
import type { Database } from '../config/database'
import { OperationError } from '../utils/errors'

/** Structured business facts use the existing metadata storage, never names or notes. */
export interface CompanyStructuredFields {
  vat_id?: string | null
  services?: string[]
  source_refs?: { ref: string; run_id: string; step_id: string }[]
}

/** The title of the empty note that is created with every company. */
export const companyMasterPlanTitle = (companyName: string) => `${companyName} — Master plan`

export function companyStructuredMetadata(existing: Record<string, any>, fields: CompanyStructuredFields) {
  const result = { ...existing }
  if (fields.vat_id !== undefined) result.vat_id = fields.vat_id === null ? null : fields.vat_id.trim().toUpperCase()
  if (fields.services !== undefined) result.services = [...fields.services]
  if (fields.source_refs !== undefined) {
    const prior = Array.isArray(existing.source_refs) ? existing.source_refs : []
    result.source_refs = [...new Map([...prior, ...fields.source_refs].map(ref => [JSON.stringify(ref), ref])).values()]
  }
  return result
}

export function companySourceReadContainsUrl(source: { input_json: unknown; result_json: unknown }, url: string): boolean {
  const input = source.input_json as Record<string, unknown> | null
  if (input?.capability_id !== 'sara.web.research' || input.mode !== 'page_read') return false
  const persisted = source.result_json as Record<string, unknown> | null
  let envelope = persisted?.tool_result
  if (typeof envelope === 'string') {
    try { envelope = JSON.parse(envelope) } catch { return false }
  }
  const result = (envelope as { result?: { status?: string; records?: { url?: string; text?: string }[] } } | null)?.result
  return result?.status === 'success' && Array.isArray(result.records) && result.records.some(record =>
    typeof record.text === 'string' && record.text.trim().length > 0 && (record.url === url || input.url === url))
}

/** A URL/step is provenance, not authority: only the current principal's stored successful reads. */
export async function verifyCompanySourceRefs(trx: Transaction<Database>, tenantId: string,
  principalId: string, refs: NonNullable<CompanyStructuredFields['source_refs']>) {
  for (const ref of refs) {
    const source = await agentSessionRepository.readCompanyStructuredFieldStep(agentSessionRepository.agentSessionScope(tenantId, trx), { stepId: ref.step_id, runId: ref.run_id, principalId })
    if (!source || !companySourceReadContainsUrl(source, ref.ref))
      throw new OperationError('Company provenance must name an accessible successful source read containing this URL.', 'COMPANY_SOURCE_UNVERIFIED', 403)
  }
}
