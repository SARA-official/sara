import { createHash } from 'node:crypto'
import { sql } from 'kysely'
import { persistDataChangeObservations, type DataChangeObservationInput } from '../../../../services/data-change/fieldObservations'
import type { CanonicalAgentExecutorInput, Db } from './shared'
import type { DataChangeObservationContract } from '../../runtime/dataChangeProvenance'
import { parseCanonicalAgentToolError } from '../contracts/errors'

type ObservationWriter = typeof persistDataChangeObservations
const object = (v: unknown): Record<string, any> | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null
export function admittedDataChange(input: CanonicalAgentExecutorInput): DataChangeObservationContract | null {
  const carrier = input.runtime?.dataChangeContract
  return typeof carrier === 'object' && carrier.schema === 'sara.data-change-observations.v1' ? carrier : null
}

/** Check deployment/identity before the business effect, rather than discover a missing ledger afterwards. */
export async function preflightDataChangeObservations(db: Db, input: CanonicalAgentExecutorInput): Promise<void> {
  if (!admittedDataChange(input)) return
  const runtime = input.runtime!
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  if (!uuid.test(runtime.runId) || !runtime.stepId || !uuid.test(runtime.stepId) || !runtime.toolCallId)
    throw new Error('DATA_CHANGE_OBSERVATION_DURABLE_IDENTITY_REQUIRED')
  const table = await sql<{ ready: boolean }>`SELECT to_regclass('public.data_change_field_observation') IS NOT NULL AS ready`.execute(db)
  if (!table.rows[0]?.ready) throw new Error('DATA_CHANGE_OBSERVATION_MIGRATION_REQUIRED')
}

/** Split native commands retain only their own confirmed fields, never a later failed command. */
export function confirmedDataChangeFields(input: CanonicalAgentExecutorInput, result: Record<string, any>): Record<string, unknown> {
  const change = admittedDataChange(input)
  if (!change) return {}
  let keys = Object.keys(change.fields).filter(key => !['replace_quote', 'record_version', 'entity_type_id'].includes(key))
  const skipped = new Set(Array.isArray(result.skipped_fields) ? result.skipped_fields : [])
  keys = keys.filter(key => !skipped.has(key))
  if (Array.isArray(result.fields_changed)) keys = keys.filter(key => result.fields_changed.includes(key))
  if (input.toolName === 'task_status_move') keys = keys.filter(key => key === 'status')
  else if (input.toolName === 'task_update') keys = keys.filter(key => key !== 'status')
  else if (input.toolName === 'initiative_update') keys = keys.filter(key => Object.hasOwn(object(input.payload) ?? {}, key))
  else if (input.toolName === 'crm_contact_enrich_from_mail') {
    const filled = new Set((Array.isArray(result.filled) ? result.filled : []).map((item: any) => item?.field === 'formality' ? 'salutation' : item?.field))
    keys = keys.filter(key => filled.has(key))
  } else if (input.toolName === 'crm_contact_update') {
    if (change.entity === 'contact') keys = keys.filter(key => !['address', 'salutation', 'role', 'company'].includes(key))
  }
  return Object.fromEntries(keys.map(key => [key, input.toolName === 'crm_contact_enrich_from_mail'
    ? result.filled.find((item:any) => (item.field === 'formality' ? 'salutation' : item.field) === key).value : change.fields[key]]))
}

export async function finishDataChangeObservations(db: Db, input: CanonicalAgentExecutorInput, raw: string,
  write: ObservationWriter = persistDataChangeObservations): Promise<string> {
  const change = admittedDataChange(input)
  if (!change) return raw
  let result: Record<string, any> | null
  try { result = object(JSON.parse(raw)) } catch { return raw }
  if (!result) return raw
  const failure = parseCanonicalAgentToolError(raw)
  const partial = failure ? object(failure.detected?.committed_fields) ?? object(result.committed_fields) : null
  if (!partial && (result.error_code || result.execution?.status === 'error'
    || ['rejected','error','failed','pending','existing_contact','existing_contact_candidates','existing_company','preview'].includes(result.status)
    || ['rejected','executed_no_effect','not_executed'].includes(result.outcome))) return raw
  const confirmed = ['success','created','updated','completed','linked'].includes(result.status)
    || Boolean(partial && Object.keys(partial).length) || result.outcome === 'executed' || (result.status === 'formality_selection_pending' && Array.isArray(result.filled) && result.filled.length > 0)
  if (!confirmed) return raw
  const entityId = result.contact_id ?? result.contactId ?? result.task_id ?? result.initiative_id ?? result.company_id ?? result.company?.id ?? result.task?.id ?? result.initiative?.id ?? result.note?.id ?? result.id
  const recordRef = (partial ? (change.entity === 'company' ? failure?.detected?.company_ref : failure?.detected?.contact_ref) : null) ?? result.record_ref ?? result.where ?? change.reference
    ?? (typeof entityId === 'string' ? `${change.entity === 'contact_company' ? 'contact' : change.entity}:${entityId}` : null)
  const fields = partial ? Object.fromEntries(Object.entries(partial).filter(([field]) =>
    Object.hasOwn(change.fields,field) || (field === 'company_id' && Object.hasOwn(change.fields,'company_record'))))
    : confirmedDataChangeFields(input, result)
  const fieldProvenance = {...change.fieldProvenance}
  if (change.entity === 'contact' && Object.hasOwn(fields,'company_record') && typeof result.company_link?.company_id === 'string') {
    fields.company_id = result.company_link.company_id
    delete fields.company_record
  }
  if (Object.hasOwn(fields,'company_id') && !fieldProvenance.company_id && fieldProvenance.company_record)
    fieldProvenance.company_id = fieldProvenance.company_record
  const companyLinkId = result.company_link?.id ?? failure?.detected?.company_link_id
  if (['contact','contact_company'].includes(change.entity) && typeof companyLinkId === 'string') {
    for (const field of ['company_id','role_title','department','is_primary']) if (Object.hasOwn(fields,field)) {
      const path = `companies.${companyLinkId}.${field}`
      fields[path] = fields[field]
      delete fields[field]
      if (fieldProvenance[field]) fieldProvenance[path] = fieldProvenance[field]
    }
  }
  if (!Object.keys(fields).length) return raw
  // A business mutation already committed. Never turn a provenance failure into an automatic
  // retry of that mutation or claim that the source was saved. Preserve the actual write receipt.
  try {
    if (typeof recordRef !== 'string') throw new Error('DATA_CHANGE_OBSERVATION_RECORD_REFERENCE_MISSING')
    const runtime = input.runtime!
    const receipt = await write(db, {tenantId:input.tenantId,agentId:input.agentId,userId:input.userId ?? null,
      runId:runtime.runId,stepId:runtime.stepId!,toolCallId:partial ? `${runtime.toolCallId}:partial:${createHash('sha256').update(JSON.stringify(fields)).digest('hex')}` : runtime.toolCallId!,entity:change.entity,
      recordRef, fields, fieldProvenance} satisfies DataChangeObservationInput)
    return JSON.stringify({...result, field_observations:{status:'committed', ...receipt, ...(partial ? {partial_business_write:true} : {}),
      fields:Object.fromEntries(Object.keys(fields).map(field => [field, {source_status:fieldProvenance[field] ? 'sourced' : 'no_source'}]))}})
  } catch {
    return JSON.stringify({...result, field_observations:{status:'failed',reason:'DATA_CHANGE_OBSERVATION_PERSISTENCE_FAILED',
      business_write:partial ? 'partially_committed' : 'committed',automatic_retry:false,
      message:'The confirmed record changes committed, but their field observations did not. Do not repeat the record mutation or claim that provenance was saved.'}})
  }
}
