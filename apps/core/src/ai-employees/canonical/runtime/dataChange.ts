import type { z } from 'zod'
import { companyRefusal } from '../../../records/company/refusals'
import { shapeDataChange } from '../../../records/dataChangeShapes'
import { splitContactFields } from '../../../records/contact/shapes'
import { toolArgumentExpectedForm } from '../../../ai-runtime/tools/ToolCallNormalizer'
import { redactSensitiveText } from '../../../services/logging/SensitiveLogRedaction'
import { DEFAULT_TIME_ZONE, isValidTimeZone } from '@sara/contracts'
import { dayStartInstant } from '../../../services/contacts/attention/rules/workingDays'
import type { ChatMessage, NativeToolCall } from '../../../ai-runtime/messages/chatTurnTypes'
import { dataChangeFieldNames, dataChangeSchema, exposedToolSchemas } from '../tools/schemas'
import { ARCHIVE_NEEDS_WORDS } from '../tools/executor/initiativeUpdate'
import { mapDataChangeContactEvidence } from '../tools/executor/dataChangeContactEvidence'

export interface DataChangeNativeCall { name: keyof typeof exposedToolSchemas; arguments: Record<string, unknown> }
export class DataChangeRefusal extends Error {
  constructor(public readonly code: string, message: string) { super(message) }
}
const EVIDENCE_FIELDS = ['address', 'salutation', 'role', 'company']
const IDENTITY_FIELDS = ['first_name', 'last_name', 'title_before', 'title_after', 'linkedin_url', 'email', 'phone', 'notes', 'nickname', 'tags', 'postal_addresses', 'source_urls', 'gender', 'preferred_language', 'company_id', 'company_record', 'role_title']
const object = (v: unknown): Record<string, any> | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null
const without = ({ status_message: _status, ...rest }: Record<string, any>) => rest
export function decodeDataChange(value: unknown): ReturnType<typeof dataChangeSchema.parse> {
  let args = value
  if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = null } }
  // The other commands ask for a status line. Here it is no field of the record.
  const asked = object(args)
  if (asked) args = shapeDataChange({ ...without(asked), ...(object(asked.fields) ? { fields: without(asked.fields) } : {}) })
  const parsed = dataChangeSchema.safeParse(args)
  if (!parsed.success) {
    const input = object(args)
    const sendLikeKey = (value: unknown, path: string[] = []): boolean => {
      if (Array.isArray(value)) return value.some(child => sendLikeKey(child, path))
      const record = object(value)
      return record ? Object.entries(record).some(([key, child]) =>
        !(path.length === 1 && path[0] === 'evidence' && key === 'mail_id') &&
        (/^(to($|_)|send($|_)|recipient|mail($|_|box)|invite|invitation|connector|operation)/i.test(key)
          || sendLikeKey(child, [...path, key]))) : false
    }
    const external = !['task','contact','contact_company','company','initiative','note','custom_entity_record'].includes(String(input?.entity)) || sendLikeKey(input)
    throw new DataChangeRefusal(external ? 'DATA_CHANGE_APPROVAL_REQUIRED' : 'DATA_CHANGE_FIELD_NOT_ALLOWED',
      external ? 'Use the existing approval card for sending, invitations or external changes.'
        : changeRefusal(input!, parsed.error.issues))
  }
  return parsed.data
}

/** Preserve the validator's reason and the corrective form without echoing field values or union dumps. */
function changeRefusal(input: Record<string, any>, issues: z.ZodIssue[]) {
  const change = input.reference !== undefined
  const allowed = dataChangeFieldNames(input.entity, change)
  const reasons = issues.map(issue => {
    const field = issue.path.join('.') || 'arguments'
    if (issue.message === ARCHIVE_NEEDS_WORDS) return ARCHIVE_NEEDS_WORDS
    const ofCompany = input.entity === 'company' ? companyRefusal(issue) : undefined
    if (ofCompany) return ofCompany
    if (issue.code === 'unrecognized_keys') {
      const keys = issue.keys.map(key => JSON.stringify(key)).join(', ')
      if (field === 'fields' && input.entity === 'task' && issue.keys.includes('due'))
        return `the task does not accept ${keys} (use due_date for the deadline)`
      const names = field === 'fields' ? allowed : field === 'arguments' ? Object.keys(dataChangeSchema.shape)
        : field === 'evidence' ? ['mail_id', 'excerpt', 'proof'] : undefined
      return `${keys} ${issue.keys.length === 1 ? 'is' : 'are'} unknown in ${field}` +
        (names ? ` (choose from ${names.join(', ')})` : ' (remove the unsupported keys)')
    }
    if (field === 'reference') {
      const kind = input.entity === 'contact_company' ? 'contact' : input.entity
      return issue.message === 'Reference type does not match the entity.'
        ? `reference has the wrong type, copy the exact sign from a ${kind} read`
        : `reference needs the exact sign of a single ${kind} from this chat`
    }
    if (field === 'fields' && object(input.fields) && !Object.keys(input.fields).length)
      return 'fields is empty, supply the fields to change' + (allowed ? ' from ' + allowed.join(', ') : '')
    if (field === 'evidence') return 'evidence requires an object containing mail_id, excerpt and proof from the source mail'
    if (field === 'fields.due_date' && input.entity === 'task')
      return 'fields.due_date requires a date such as 2026-03-01 or an exact UTC time such as 2026-03-01T00:00:00Z'
    if (issue.code === 'custom') {
      const reason = issue.message.replace(/\.$/u, '').replace(/\brecord\b/gu, 'entry')
      if (field === 'fields' && allowed) return reason + ' (choose from ' + allowed.join(', ') + ')'
      return reason
    }
    if (issue.code === 'too_small' || issue.code === 'too_big')
      return field + ' ' + issue.message.replace(/^Too (small|big): expected [^ ]+ to have /u, 'must have ').replace(/\.$/u, '')
    return field + ' requires ' + toolArgumentExpectedForm(issue, input)
  })
  const distinct = [...new Set(reasons)]
  if (distinct.length === 1 && distinct[0] === ARCHIVE_NEEDS_WORDS) return ARCHIVE_NEEDS_WORDS
  return redactSensitiveText('Nothing was changed because ' + distinct.map(reason => reason.replace(/\.$/u, '')).join(' and ') + '.')
}

/** Only runtime-provenanced read messages may supply a version. Never refresh an OCC token at write time. */
export function observedContactVersion(trustedResults: readonly ChatMessage[], contactId: string): number | null {
  const decode = (v: unknown): any => { if (typeof v !== 'string') return v; try { return JSON.parse(v) } catch { return null } }
  const visit = (v: unknown): number | null => {
    if (Array.isArray(v)) { for (const item of v) { const found = visit(item); if (found !== null) return found } return null }
    const record = object(v)
    if (!record) return null
    if ((record.id === contactId || record.contact_id === contactId || record.ref === `person:${contactId}` || record.person_ref === `person:${contactId}` || record.record_ref === `person:${contactId}`
        || record.record_ref === `contact:${contactId}`) && Number.isInteger(record.record_version) && record.record_version >= 0)
      return record.record_version
    for (const [key, child] of Object.entries(record)) {
      const found = visit(key === 'result' && record.status === 'success' ? decode(child) : child)
      if (found !== null) return found
    }
    return null
  }
  for (const message of [...trustedResults].reverse()) {
    let envelope = decode(message.content)
    if (!object(envelope)) {
      const marker = message.content.indexOf('Result payload:')
      if (marker >= 0) envelope = decode(message.content.slice(marker + 15).trim())
    }
    const results = envelope?.type === 'tool_result' ? [envelope]
      : envelope?.type === 'tool_results' && Array.isArray(envelope.tool_results) ? envelope.tool_results : []
    for (const result of [...results].reverse()) {
      if (result.status !== 'success' || !['workspace_read','crm_contact_lookup_one'].includes(result.tool)) continue
      const body = decode(result.result)
      if (result.tool === 'workspace_read' && result.payload?.domain !== 'contact') {
        const reads = result.payload?.reads
        if (!Array.isArray(reads) || !reads.length) continue
        if (!reads.every((read: any) => read?.domain === 'contact')) {
          // A mixed read group cannot lend an OCC token from mail or another domain.
          if (!Array.isArray(body?.reads) || body.reads.length !== reads.length) continue
          for (let index = reads.length - 1; index >= 0; index--) {
            if (reads[index]?.domain !== 'contact' || body.reads[index]?.status !== 'success') continue
            const found = visit(decode(body.reads[index].result))
            if (found !== null) return found
          }
          continue
        }
      }
      const found = visit(body)
      if (found !== null) return found
    }
  }
  return null
}

/** Task creation may self-assign; other employees require governed delegation. */
export function assertDataChangeTaskSelfAssignment(assignedAgentId: unknown, agentId?: string): void {
  if (assignedAgentId != null && assignedAgentId !== agentId)
    throw new DataChangeRefusal('DATA_CHANGE_DELEGATION_REQUIRED',
      'Task creation may assign only the current AI employee. Use task_delegate_employee to delegate to another employee.')
}

/** Explicit field routing only. Every resulting command goes through native admission and executor. */
export async function dataChangeNativeCalls(value: unknown, options: {
  trustedResults: readonly ChatMessage[]
  agentId?: string
  timeZone?: string
  contactVersion?: number
  authorize: (name: string) => boolean
  executeNative: (name: 'crm_contact_enrich_from_mail', args: Record<string, unknown>) => Promise<string>
}): Promise<DataChangeNativeCall[]> {
  const input = decodeDataChange(value)
  const id = input.reference?.replace(/^[a-z_]+:/, '')
  const fields = { ...input.fields }
  const calls: DataChangeNativeCall[] = []
  const add = (name: DataChangeNativeCall['name'], args: Record<string, unknown>) => {
    if (!options.authorize(name)) throw new DataChangeRefusal('CAPABILITY_NOT_LOADED_OR_AUTHORIZED',
      'This change is unavailable in this run, check the operation with get_my_capabilities.')
    calls.push({ name, arguments: args })
  }
  switch (input.entity) {
    case 'task':
      if (!id) {
        assertDataChangeTaskSelfAssignment(fields.assigned_agent_id, options.agentId)
        add('task_create', fields)
      } else {
        const {status, ...update} = fields
        if (Object.keys(update).length) {
          for (const key of ['due_date', 'start_date']) {
            const day = update[key]
            if (typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day))
              update[key] = dayStartInstant(day, isValidTimeZone(options.timeZone) ? options.timeZone : DEFAULT_TIME_ZONE)
          }
          add('task_update', {task_id: id, ...update})
        }
        if (status !== undefined) add('task_status_move', {task_ids: [id], status})
      }
      break
    case 'contact': {
      if (!id) {
        const {fields: own, profile} = splitContactFields(fields)
        // On a new contact every address is a new one.
        add('crm_contact_create', {...own, ...(fields.postal_addresses !== undefined ? {postal_addresses: fields.postal_addresses} : {}),
          ...(profile ? {profile_change: profile} : {})})
        break
      }
      if (fields.add_channel !== undefined) {
        const channel = fields.add_channel as {type: string; value: string}
        add('crm_contact_update', {contact_id: id, channel_add: {type: channel.type, value_raw: channel.value}})
      } else {
        const {fields: own, profile} = splitContactFields(fields)
        const identity = Object.fromEntries(IDENTITY_FIELDS.filter(key => key in own).map(key => [key, own[key]]))
        if (Object.keys(identity).length || profile) add('crm_contact_update', {contact_id: id, ...identity, ...(profile ? {profile_change: profile} : {}),
          ...(typeof fields.replace_quote === 'string' && Object.keys(identity).length ? {replacement_intent: Object.keys(identity).map(field => ({field, user_quote: fields.replace_quote}))} : {})})
        if (EVIDENCE_FIELDS.some(key => key in fields)) {
          if (!options.authorize('crm_contact_enrich_from_mail')) throw new DataChangeRefusal('CAPABILITY_NOT_LOADED_OR_AUTHORIZED', 'This contact change is unavailable in this run, check the operation with get_my_capabilities.')
          const mapped = await mapDataChangeContactEvidence({contactId: id,
            fields: Object.fromEntries(EVIDENCE_FIELDS.filter(key => key in fields).map(key => [key, fields[key]])), evidence: input.evidence!}, options.executeNative)
          if ('refusal' in mapped) throw new DataChangeRefusal('DATA_CHANGE_EVIDENCE_UNAVAILABLE', mapped.refusal)
          add('crm_contact_enrich_from_mail', mapped.arguments)
        }
      }
      for (const call of calls) if (call.name === 'crm_contact_update') {
        const version = options.contactVersion ?? observedContactVersion(options.trustedResults, id)
        if (version === null) throw new DataChangeRefusal('DATA_CHANGE_READ_REQUIRED', 'The version of this contact is missing. Nothing was changed. Read it first, then change it.')
        call.arguments.record_version = version
      }
      break
    }
    case 'contact_company': add('crm_contact_update', {contact_id: id, company_link: {action: 'link', ...fields}}); break
    case 'company': add(id ? 'company_update' : 'company_create', id ? {company_id:id,...fields} : fields); break
    case 'initiative': {
      if (!id) { add('initiative_create', fields); break }
      // Archiving is a step of its own, with the words of the user. What else he asked for is saved before it.
      const {status, replace_quote, ...rest} = fields, archive = status === 'archived'
      const update = {...rest, ...(status !== undefined && !archive ? {status} : {})}
      if (Object.keys(update).length || !archive) add('initiative_update', {initiative_id: id, ...update})
      if (archive) add('initiative_update', {initiative_id: id, status, replace_quote})
      break
    }
    case 'note': add(id ? 'note_append' : 'note_create', id ? {record_ref: `note:${id}`, ...fields} : fields); break
  }
  // Reuse each actual native schema, never a parallel validation contract for the write.
  for (const call of calls) {
    const check = exposedToolSchemas[call.name].safeParse(call.arguments)
    if (!check.success)
      throw new DataChangeRefusal('DATA_CHANGE_NATIVE_SCHEMA_REJECTED', check.error.message)
  }
  return calls
}

export function dataChangeRejectedCall(call: NativeToolCall, error: unknown): NativeToolCall {
  const failure = error instanceof DataChangeRefusal ? error : new DataChangeRefusal('DATA_CHANGE_FIELD_NOT_ALLOWED', String(error))
  return { ...call, arguments: {}, validationError: {code: failure.code, message: failure.message} }
}
