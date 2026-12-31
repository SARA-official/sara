import { createHash } from 'node:crypto'
import { metadataMap } from '../tools/metadata'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import { decodeDataChange, DataChangeRefusal } from './dataChange'

export interface DataChangeObservationContract {
  schema: 'sara.data-change-observations.v1'
  entity: ReturnType<typeof decodeDataChange>['entity']
  reference?: string
  fields: Record<string, unknown>
  fieldProvenance?: Record<string, { source_ref: string; quote_or_reason: string; sourceVersion?: string }>
}

/** Server-owned carrier, never an authorization bit accepted from model arguments. */
export function isDataChangeContract(value: boolean | DataChangeObservationContract | undefined): boolean {
  return value === true || (typeof value === 'object' && value?.schema === 'sara.data-change-observations.v1')
}

export function dataChangeObservationContract(value: unknown): DataChangeObservationContract {
  const change = decodeDataChange(value)
  return {schema: 'sara.data-change-observations.v1', entity: change.entity,
    ...(change.reference ? {reference:change.reference} : {}), fields: change.fields,
    ...(change.field_provenance ? {fieldProvenance:change.field_provenance} : {})}
}

const decode = (value: unknown): any => {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return null }
}
function resultBodies(messages: readonly ChatMessage[]): unknown[] {
  return messages.flatMap(message => {
    const marker = message.content.indexOf('Result payload:')
    const carrier = decode(message.content) ?? (marker < 0 ? null : decode(message.content.slice(marker + 15).trim()))
    const results = carrier?.type === 'tool_result' ? [carrier]
      : carrier?.type === 'tool_results' && Array.isArray(carrier.tool_results) ? carrier.tool_results : []
    // Call arguments, user prose and failed tool output cannot lend provenance to a write.
    return results.filter((result: any) => {
      if (result.status !== 'success') return false
      const metadata = (metadataMap as Record<string, {side_effects:boolean}>)[result.tool]
      if (metadata?.side_effects === false) return true
      // Connector reads have technical persistence effects; only their explicit read action is evidence.
      const body = decode(result.result)
      return result.tool === 'uconnector_connection_action' && ['execute_read_operation','execute_read_traversal','query_records','query_records_all','lookup_record','resolve_reference','preview_resource'].includes(body?.action)
    }).flatMap((result: any) => {
      const body = decode(result.result)
      // The canonical grouped reader carries each successful child as its own result envelope.
      const children = result.tool === 'workspace_read' && Array.isArray(body?.reads)
        ? body.reads.filter((read:any) => read?.status === 'success').map((read:any) => decode(read.result)) : []
      return [body,...children]
    })
  })
}
const SOURCE_IDENTITY_KEYS = new Set(['source_ref','ref','record_ref','url','source_url','uri','id','object_ref'])
function containsReference(value: unknown, reference: string): boolean {
  if (Array.isArray(value)) return value.some(item => containsReference(item, reference))
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  if (typeof record.object_type === 'string' && typeof record.object_id === 'string'
    && `${record.object_type}:${record.object_id}` === reference) return true
  return Object.entries(record).some(([key, item]) =>
    ((SOURCE_IDENTITY_KEYS.has(key) || key.endsWith('_ref') || key.endsWith('_refs'))
      && (item === reference || (Array.isArray(item) && item.includes(reference))))
      || containsReference(item, reference))
}
/** A source annotation is an observation, not an evidence/permission shortcut. The source must
 * already occur in one admitted structured tool result; native source/NoAI checks stay intact. */
export function assertDataChangeProvenanceSources(value: unknown, trustedResults: readonly ChatMessage[], issuedSources?: Readonly<Record<string,string>>): void {
  const change = decodeDataChange(value)
  if (!change.field_provenance) return
  const bodies = resultBodies(trustedResults)
  for (const [field, evidence] of Object.entries(change.field_provenance)) {
    if (!(issuedSources && Object.hasOwn(issuedSources, evidence.source_ref)) && !bodies.some(body => containsReference(body, evidence.source_ref)))
      throw new DataChangeRefusal('DATA_CHANGE_SOURCE_NOT_READ',
        `Read the source for ${field} first and use its exact returned source_ref. A provenance annotation grants no source access or permission.`)
  }
}

/** Pin the actual returned source envelope. This is a capture hash, never a fabricated native revision. */
export function bindDataChangeObservationContract(value: unknown, trustedResults: readonly ChatMessage[], issuedSources?: Readonly<Record<string,string>>): DataChangeObservationContract {
  assertDataChangeProvenanceSources(value, trustedResults, issuedSources)
  const contract = dataChangeObservationContract(value)
  const bodies = resultBodies(trustedResults)
  if (contract.fieldProvenance) for (const evidence of Object.values(contract.fieldProvenance)) {
    const body = [...bodies].reverse().find(item => containsReference(item, evidence.source_ref))
    evidence.sourceVersion = (issuedSources && Object.hasOwn(issuedSources, evidence.source_ref) ? issuedSources[evidence.source_ref] : undefined) ?? `observed_capture:${createHash('sha256').update(JSON.stringify(body) ?? 'null').digest('hex')}`
  }
  return contract
}
