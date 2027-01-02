import type { CanonicalAgentExecutorInput } from '../tools/executor/shared'
import { resolveRecordChangeReference } from '../tools/executor/recordChangeReferences'
import { assertDataChangeTaskSelfAssignment, DataChangeRefusal, decodeDataChange } from './dataChange'

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
/** The kind of record each reference field takes. */
export const recordFieldKinds: Record<string, string> = {parent_task_id:'task', user_profile_id:'user_profile', company_link_id:'contact_company', company_id:'company', contact_id:'contact', person_id:'contact', task_id:'task',
  initiative_id:'initiative', entity_type_id:'entity_type', board_id:'board', hat_id:'hat', assignee_user_profile_id:'user_profile',
  record_id:'custom_entity_record', entity_id:'custom_entity_record', mail_id:'email_message', asset_id:'asset'}
const refuse = (message: string): never => { throw new DataChangeRefusal('DATA_CHANGE_READ_REQUIRED', message) }
/** A stored statement or a calendar entry is a source, never a record to change, so it gets no handle. A source
 * annotation names it by its reference; whether a read of this turn returned it is checked with every other source. */
export const UNHELD_SOURCE = /^(?:atomic_unit|calendar_event):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** Resolve only actor/run/turn-bound references issued by a successful authorized read/write.
 * Aliases select identity; native authorization, source checks and OCC still decide admission. */
export function resolveDataChangeHandles(value: unknown, input: CanonicalAgentExecutorInput) {
  let raw = value
  if (typeof raw === 'string') { try { raw = JSON.parse(raw) } catch { /* Canonical parser reports syntax. */ } }
  if (!object(raw) || !object(raw.fields)) return {change:decodeDataChange(raw), sourceVersions:{}, contactVersion:undefined}
  const change = structuredClone(raw)
  const sourceVersions: Record<string, string> = {}
  let contactVersion: number | undefined
  const resolve = (selector: unknown, field: string, kind?: string) => {
    if (typeof selector !== 'string') return refuse('Use the heading sign or exact unique name shown by a read.')
    const binding = resolveRecordChangeReference(input, selector, kind)
    if (!binding) return refuse('Nothing was changed because the entry is missing or ambiguous, read it again and copy its unique sign into reference.' +
      ` Not found: ${field} "${selector}"${kind ? `, which takes a ${kind.replaceAll('_', ' ')}` : ''}.`)
    return binding
  }
  if (change.reference !== undefined) {
    const kind = change.entity === 'contact_company' ? 'contact' : String(change.entity)
    const binding = resolve(change.reference, 'reference', kind)
    change.reference = binding.canonical_ref
    if (kind === 'contact' || kind === 'custom_entity_record') {
      if (!binding.read || binding.version === undefined) refuse('A creation receipt does not supply a read version. Nothing was changed. Read it first, then change it.')
      if (kind === 'contact') {
        if (typeof binding.version !== 'number' || !Number.isSafeInteger(binding.version)) refuse('The version of this contact is missing. Nothing was changed. Read it first, then change it.')
        contactVersion = binding.version as number
      } else {
        if ('record_version' in (change.fields as Record<string, unknown>)) refuse('Do not type record_version; the broker holds the version from your read.')
        ;(change.fields as Record<string, unknown>).record_version = String(binding.version)
      }
    }
  }
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit)
    if (typeof node === 'string' && /^record_[a-z_]+_[1-9][0-9]*$/.test(node)) return resolve(node, 'a field').canonical_ref
    if (typeof node === 'string' && /^(?:[a-z_]+:)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(node))
      return refuse('Nothing was changed because this entry has no binding here, read it and use its displayed sign.')
    if (!object(node)) return node
    return Object.fromEntries(Object.entries(node).map(([key, child]) => {
      if (key === 'record_version') return refuse('Do not type versions; read the record and let the broker bind its version.')
      if (['notes','description','initial_markdown','markdown','quote','quote_or_reason','excerpt','proof','replace_quote','title','name','first_name','last_name','title_before','title_after'].includes(key)) return [key,child]
      if (change.entity === 'task' && change.reference === undefined && key === 'assigned_agent_id') {
        assertDataChangeTaskSelfAssignment(child, input.agentId)
        return [key, child]
      }
      if (recordFieldKinds[key] && child !== null) return [key, resolve(child, key, recordFieldKinds[key]).id]
      if (key === 'record_ref' && typeof child === 'string') return [key, resolve(child, key).canonical_ref]
      // Business text is literal. Never search/replace IDs inside prose, notes or quotes.
      return [key, visit(child)]
    }))
  }
  const fields = {...change.fields as Record<string, unknown>}
  const heldVersion = fields.record_version
  delete fields.record_version
  change.fields = visit(fields)
  // Only the value just obtained from the scoped read can enter canonical OCC arguments.
  if (heldVersion !== undefined) {
    if (object(raw.fields) && 'record_version' in raw.fields) refuse('Do not type record_version; the broker holds it.')
    ;(change.fields as Record<string, unknown>).record_version = heldVersion
  }
  if (object(change.evidence)) change.evidence = visit(change.evidence)
  if (object(change.field_provenance)) for (const [field, evidence] of Object.entries(change.field_provenance)) {
    if (!object(evidence)) continue
    // Public URLs are business source locations, not machine record identifiers. The existing
    // structured-read source validator still requires their exact admitted read evidence.
    if (typeof evidence.source_ref === 'string' && /^https?:\/\//i.test(evidence.source_ref)) continue
    if (typeof evidence.source_ref === 'string' && UNHELD_SOURCE.test(evidence.source_ref)) continue
    const binding = resolve(evidence.source_ref, `field_provenance.${field}.source_ref`)
    if (!binding.read || binding.source_version === undefined) refuse('Read the source before attaching field provenance.')
    evidence.source_ref = binding.canonical_ref
    sourceVersions[binding.canonical_ref] = String(binding.source_version)
  }
  return {change:decodeDataChange(change), sourceVersions, contactVersion}
}
