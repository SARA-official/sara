// What an action did, as text. The record it created or changed carries the same kind of sign as a record that was
// read, so that it can be opened, changed and linked. The server works with the raw receipt, nothing here is read back.
import type { CitationHeading } from '../session/knowledgeCitations'
import { object } from '../sdk/returnedPages'
import { recordHref } from '../session/recordHref'
import { literal } from '../start/firstInputMarkdown'
import { adjusted, isLong, quoted, recordFields, recordValue, type Printer } from './recordMarkdown'
import { operationFailure, readable } from './resultMarkdown'

type Row = Record<string, unknown>
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const identity = (value: unknown) => typeof value === 'string' && UUID.test(value) ? value : undefined
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim() : undefined
/** The objects a receipt can hold the record in, and what kind of record that is. */
const HOLDERS = { task: 'task', note: 'note', event: 'calendar_event', board: 'board', initiative: 'initiative', contact: 'contact', company: 'company' } as const
const KINDS = new Set<string>([...Object.values(HOLDERS), 'person', 'board_record', 'custom_entity_record', 'asset', 'outbound_draft', 'record_type'])
const typed = (value: unknown) => {
  const [, kind, id] = typeof value === 'string' ? /^([a-z_]+):(.+)$/.exec(value) ?? [] : []
  return kind && KINDS.has(kind) && identity(id) ? value as string : undefined
}

function holder(receipt: Row): [string, Row] | undefined {
  const after = object(receipt.state_after) ? receipt.state_after : undefined
  for (const [key, kind] of Object.entries(HOLDERS)) {
    const inner = object(receipt[key]) ? receipt[key] : after && object(after[key]) ? after[key] : undefined
    if (inner) return [kind, inner]
  }
  return after && ['', after]
}

/** The one record a completed action created, changed or removed, from its own receipt. */
export function writtenRecord(operation: string, receipt: unknown, input: unknown = {}): { ref: string; title?: string; removed: boolean } | undefined {
  if (!object(receipt)) return
  const [kind, inner] = holder(receipt) ?? ['', {}], asked = object(input) ? object(input.arguments) ? input.arguments : input : {}
  const given = object(asked.fields) ? asked.fields : {}
  const merged = Array.isArray(receipt.groups) && receipt.groups.length === 1 && object(receipt.groups[0]) ? identity(receipt.groups[0].target_contact_id) : undefined
  const named = Object.values(HOLDERS).find(name => identity(receipt[name + '_id']))
  const file = object(receipt.receipt) && typeof receipt.receipt.artifact_ref === 'string' ? 'artifact:' + receipt.receipt.artifact_ref : undefined
  const ref = typed(receipt.record_ref) ?? typed(receipt.where) ?? typed(receipt.draft_ref) ?? (kind && identity(inner.id) ? kind + ':' + String(inner.id) : undefined) ??
    (merged ? 'contact:' + merged : named ? named + ':' + String(receipt[named + '_id']) : file)
  if (!ref) return
  const labels = object(receipt.display_labels) ? Object.values(receipt.display_labels).filter(object) : []
  const title = text(inner.title) ?? text(inner.name) ?? text([inner.first_name, inner.last_name].filter(part => text(part)).join(' ')) ??
    labels.map(label => text(label.name)).find(Boolean) ?? text(receipt.subject) ?? (object(receipt.mail_compose) ? text(receipt.mail_compose.subject) : undefined) ?? text(asked.title) ?? text(asked.name) ?? text(asked.subject) ?? text(given.title) ?? text(given.name) ??
    (ref.startsWith('contact:') && Array.isArray(receipt.changed_fields) ? receipt.changed_fields.filter(object).map(change => text(change.record)).find(Boolean) : undefined)
  return { ref, ...(title ? { title } : {}), removed: /(?:delete|trash|discard)$/.test(operation) || ['deleted', 'trashed'].includes(String(receipt.status)) }
}

const USE = 'To open or change it use '
/** The sign as a link target. A target cannot carry a space. */
export const linkTarget = (sign: string) => sign.replaceAll(' ', '_')

// Who ran it and for whom, versions the server compares and sets itself, storage, and copies of the reference.
const SERVER = new Set(['action_log_id', 'execution', 'execution_provenance', 'record_change_references', 'argument_repairs', 'display_labels', 'what', 'where', 'id', 'ref', 'record_ref', 'draft_ref',
  'transition', 'canonical_receipt', 'record_version', 'draft_version', 'version', 'version_total', 'versions', 'current_version_number', 'target_version', 'current_asset_id', 'current_asset_version_id',
  'composition', 'style_source', 'decision_options_storage', 'authoring_source', 'account_selection_guidance', 'message_part', 'provider', 'provider_event_id', 'provider_draft', 'selection_source', 'schema',
  'opened_by_type', 'opened_by_label', 'opened_by_subtitle', 'opened_by_avatar_url', 'agent_loop_version', 'ai_assignment_mode', 'ai_assignment_source', 'ai_assignment_version', 'ai_routing_keys', 'task_destination',
  'task_create_postconditions', 'field_observations', 'status_group', 'status_label', 'owner_id', 'hat_id', 'normalized_value', 'source', 'request_id', 'groups', 'operation_id', 'origin', 'storage_bucket', 'storage_path', 'row_schema', 'boundary', 'unknown_reason', 'artifact_ref', 'revision_ref', 'operation_ref', 'output_ref'])
const RELATED = new Set(['board_id', 'initiative_id', 'project_id', 'contact_id', 'person_id', 'company_id', 'parent_task_id', 'thread_id'])
const FINE = new Set(['success', 'ok', 'created', 'updated', 'deleted', 'trashed', 'executed', 'complete', 'completed', 'applied', 'committed'])

/** The values worth saying: nothing empty, no zero counts, no identity that names nothing the user has. */
function said(row: Row): Row {
  return Object.fromEntries(Object.entries(row).flatMap(([key, value]) => {
    if (value == null || value === '' || SERVER.has(key) || key.startsWith('expected_') || /(?:^|_)(?:count|total)$/.test(key) && value === 0 || Array.isArray(value) && !value.length) return []
    if ((key === 'status' || key === 'state' || key === 'outcome') && FINE.has(String(value)) || key === 'control_state' && value === 'active') return []
    if (identity(value) && !RELATED.has(key)) return []
    // Several records in one receipt keep a sign each.
    const each = HOLDERS[key.replace(/s$/, '') as keyof typeof HOLDERS]
    if (Array.isArray(value)) return [[key, value.map(item => object(item) ? { ...(each && identity(item.id) ? { ref: each + ':' + String(item.id) } : {}), ...said(item) } : item)]]
    if (!object(value)) return [[key, value]]
    const inner = said(value)
    return Object.keys(inner).length ? [[key, inner]] : []
  }))
}

/** One data.change that needed several actions, each as it reads alone. How to use the record is said once. */
export function combinedReceipt(receipt: unknown, cite?: CitationHeading): string | undefined {
  if (!object(receipt) || receipt.operation !== 'data.change' || !Array.isArray(receipt.saved) || !Array.isArray(receipt.not_saved) || !Array.isArray(receipt.results)) return
  const named = (names: readonly unknown[]) => names.map(name => literal(String(name))).join(', '), used = new Set<string>()
  const parts = receipt.results.filter(object).map(({ command, result }) => {
    let answer: unknown = result
    try { answer = JSON.parse(String(result)) } catch { /* Shown as it is. */ }
    return changeReceipt(String(command), answer, {}, cite) ?? operationFailure(String(command), answer, cite) ?? '## ' + literal(String(command)) + '\n' + String(result)
  })
  const once = parts.reverse().map(part => part.split('\n').filter(line => !line.startsWith(USE) || !used.has(line) && used.add(line)).join('\n')).reverse()
  return ['## `data.change` ' + (receipt.not_saved.length ? receipt.saved.length ? 'only partly saved · saved ' + named(receipt.saved) + ' · not saved ' + named(receipt.not_saved) : 'failed · nothing was saved' : 'done in ' + receipt.saved.length + ' steps'),
    ...once].join('\n\n')
}

/** Undefined for anything that is no receipt of a completed action. */
export function changeReceipt(operation: string, receipt: unknown, input: unknown, cite?: CitationHeading): string | undefined {
  if (!object(receipt) || typeof receipt.error_code === 'string') return
  // Asked for and shown to the user as a card. Until he decides nothing has happened.
  const waits = receipt.executed === false && (receipt.status === 'queued_for_approval' || receipt.state === 'pending')
  const written = writtenRecord(operation, receipt, input)
  const [kind, inner] = holder(receipt) ?? ['', {}]
  const print: Printer = { handle: ref => cite?.sign?.(ref) ?? cite?.handle?.(ref) ?? ref, zone: 'Europe/Vienna' }
  // The server read the record again before it changed it. What the action replaced stands beside what is there now.
  const value = (field: string, stored: unknown) => stored == null || stored === '' ? 'empty' : isLong(stored) ? '\n' + quoted(stored) : typeof stored === 'object' ? recordFields({ [field]: readable(stored) }, print).join('\n') : recordValue(field, stored, print) || 'empty'
  const several = Array.isArray(receipt.changed_fields) && new Set(receipt.changed_fields.filter(object).map(change => change.record)).size > 1
  const changes = Array.isArray(receipt.changed_fields) ? receipt.changed_fields.filter(object).flatMap(change => typeof change.field === 'string'
    ? ['- ' + ((several || !written?.title) && text(change.record) ? literal(text(change.record)!) + ' ' : '') + change.field.replaceAll('_', ' ') + ': ' + (change.from_not_shown ? '(old value not shown)' : value(change.field, change.from)) + ' → ' + value(change.field, change.to)] : []) : []
  // The state of a contact was compared as a whole. Its receipt says what differs, not the record once more.
  const compared = written?.ref.startsWith('contact:') === true && Array.isArray(receipt.changed_fields)
  const { changed_fields: _changed, state_after: _after, mail_compose: draft, status_message: _status, applied: _applied, ...rest } = receipt
  for (const key of Object.keys(HOLDERS)) if (object(rest[key])) delete rest[key]
  if (compared) for (const key of ['channel_result', 'company_link', 'postal_address_receipts']) delete rest[key]
  if (written) for (const name of Object.values(HOLDERS)) if (written.ref.endsWith(':' + String(rest[name + '_id']))) delete rest[name + '_id']
  delete rest.draft_id
  // A sentence of the server can carry the ID the heading already names.
  if (typeof rest.message === 'string') rest.message = rest.message.replace(/ [0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, '')
  if (written?.title && text(rest.subject) === written.title) delete rest.subject
  const mail = object(draft) ? { to_addrs: draft.to_addrs, cc_addrs: draft.cc_addrs, bcc_addrs: draft.bcc_addrs, body_text: draft.body_text } : {}
  const from = object(receipt.provider_draft) ? { from: receipt.provider_draft.account_email } : {}
  const checks = object(receipt.task_create_postconditions) ? Object.entries(receipt.task_create_postconditions).filter(([, held]) => held !== true).map(([name]) => name.replaceAll('_', ' ')) : []
  const observed = object(receipt.field_observations) && receipt.field_observations.status !== 'committed' ? { sources_of_the_fields: receipt.field_observations } : {}
  const bindings = object(receipt.record_change_references) && Array.isArray(receipt.record_change_references.bindings) ? receipt.record_change_references.bindings.filter(object) : []
  // Without a board the task list calls a task "not assigned". That is the board, never the person.
  const { assignee_user_profile_id: person, assigned_agent_id: agent, ...fields } = inner
  const task = kind === 'task' && 'assignee_user_profile_id' in inner ? [person ? 'assigned to ' + (bindings.some(binding => binding.actorId === person) ? 'the user' : 'another person') : agent ? 'assigned to an AI employee' : 'assigned to nobody', !inner.board_id && 'on no board'] : []
  const fieldsOf = (row: Row) => { const clean = readable(said(row)); return object(clean) ? recordFields(clean, print) : [] }
  const { title: _title, name: _name, ...shown } = fields
  // A changed field stands above with both values.
  if (changes.length && !several) for (const change of receipt.changed_fields as Row[]) delete shown[String(change.field)]
  const main = compared ? [] : fieldsOf(shown), line = [...task, main[0] && !main[0].includes('\n') && main.shift()].filter(Boolean).join(' · ')
  const repairs = Array.isArray(receipt.argument_repairs) ? receipt.argument_repairs.filter(repair => object(repair) && repair.kind !== 'record_handle_resolved') : []
  // A figure is placed by its file and the exact revision of it.
  const revision = object(receipt.receipt) && identity(receipt.receipt.revision_ref) ? print.handle('revision:' + String(receipt.receipt.revision_ref)) : ''
  const sign = written && !written.removed ? print.handle(written.ref) : '', target = written && !written.removed && recordHref(written.ref) ? linkTarget(sign) : ''
  return ['## ' + literal(operation) + (waits ? ' waits for the approval of the user, nothing is changed yet' : receipt.outcome === 'executed_no_effect' || receipt.executed === false ? ' changed nothing' : ' done') + (sign || written?.title ? ' · ' : '') + [sign, written?.title && literal(written.title)].filter(Boolean).join(' '),
    changes.length && 'Changed\n' + changes.join('\n'), compared && (changes.length ? 'Everything else on the contact is as before.' : 'No stored value of the contact has changed.'), line, ...main, ...fieldsOf({ ...rest, ...from, ...mail, ...observed }),
    checks.length && 'Not confirmed: ' + checks.join(', '), adjusted(repairs),
    sign && USE + '"' + sign + '" where its reference or ID is asked for' + (revision ? ', and "' + revision + '" as revision_ref' : '') + '.' +
      (sign.startsWith('[') ? ' In the answer cite it as ' + sign + '.' : target ? ' In the answer link it as [its title](' + target + '). The sign itself tells the user nothing.' : ' The sign tells the user nothing, name the title.')].filter(Boolean).join('\n')
}
