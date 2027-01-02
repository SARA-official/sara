// SARA never states the version of a record. The server binds a change to the state she last saw in this chat: from a
// read, or from her own change. A record somebody else changed since is refused, also on a second try without a read.
// A record this chat never showed is refused too, because its identity can only be guessed.
// Background runs have no chat to look into. They are bound to the version of now, as before.
// Two limits. updated_at often carries the start of a transaction, so a change that was still open during an earlier
// read can count as unchanged. And her own change is read back after it, so what somebody else wrote just between the
// two counts as seen.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import { COMPANY_LIST_NAMES } from '../../../../records/company/fields'
import { CHANGED_BY_OTHERS, readRecordsSeenInChat, recordsClosedToChat } from '../../../../db/operations/chatSeenRecords'
import {
  shouldInjectExpectedResultUpdatedAt, shouldInjectExpectedSubtaskUpdatedAt, shouldInjectExpectedTaskUpdatedAt,
  shouldInjectTaskStatusBatchOcc,
} from '../../runtime/occ'
import { normalizeLegacyToolName } from '../legacy-tool-names'
import { occError } from './errors'
import { getReferenceStore } from './references'
import type { CanonicalAgentExecutorInput } from './shared'

type Db = Kysely<Database>
type Payload = Record<string, unknown>
/** `version` is what a writer compares. A read that did not print it leaves only the time. */
export interface SeenRecordVersion { version?: string | number; at: number; scope: string }
export interface ChangedField { record: string; field: string; from?: unknown; from_not_shown?: true; to: unknown }
/** Which record a field belongs to. It stays here: a receipt names the record by its title. */
const ownerOf = new WeakMap<ChangedField, { kind: Kind; id: string }>()
/** Fields that are stored under another name. For the rest the receipt says that it does not show the old value. */
const storedAs: Record<string, (row: Payload) => unknown> = {
  'contact.email': row => object(row.contacts) ? row.contacts.email ?? null : null, 'contact.phone': row => object(row.contacts) ? row.contacts.phone ?? null : null,
  'task.contact_id': row => row.person_id ?? row.contact_id ?? null,
}

const tables = { task: 'task', contact: 'person', company: 'company', initiative: 'initiative' } as const
type Kind = keyof typeof tables
const isKind = (kind: string): kind is Kind => Object.hasOwn(tables, kind)
const object = (value: unknown): value is Payload => !!value && typeof value === 'object' && !Array.isArray(value)
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const uuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)
const list = (value: unknown) => (Array.isArray(value) ? value : [value]).filter(uuid)
const keyOf = (kind: string, id: string) => `${kind}:${id.toLowerCase()}`

/** What was seen counts only for the person, the run and the turn that saw it. */
function scopeOf({ tenantId, userId, runtime }: CanonicalAgentExecutorInput) {
  return runtime?.runId ? JSON.stringify([tenantId, userId ?? null, runtime.runId, runtime.chatTurnId ?? null]) : undefined
}
const inChat = ({ runtime }: CanonicalAgentExecutorInput) =>
  runtime?.readSurface === 'chat' || runtime?.readSurface === undefined && Boolean(runtime?.chatThreadId)

function moment(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !value) return undefined
  const at = new Date(value.replace(/^(\d{4}-\d\d-\d\d) /, '$1T').replace(/([+-]\d\d)$/, '$1:00'))
  return Number.isNaN(at.getTime()) ? undefined : at
}
/** The writers compare a task by milliseconds. Some reads print the microseconds of the database. */
const versionOf = (kind: string, row: Payload) => kind === 'task' ? moment(row.updated_at)?.toISOString()
  : kind === 'contact' && typeof row.record_version === 'number' ? row.record_version : undefined

/** `since`: when the read began. What was changed while it ran may not be in it. */
export function rememberSeenVersion(input: CanonicalAgentExecutorInput, kind: string, id: string, row: Payload, since: number) {
  const scope = scopeOf(input)
  if (scope && isKind(kind)) (getReferenceStore(input).seenVersions ??= new Map()).set(keyOf(kind, id), { version: versionOf(kind, row), at: since, scope })
}

async function current(db: Db, tenantId: string, kind: Kind, ids: readonly string[]): Promise<Map<string, Payload>> {
  if (!ids.length) return new Map()
  const { rows } = await sql<{ row: Payload }>`SELECT to_jsonb(record) AS row FROM ${sql.table(tables[kind])} record
    WHERE record.tenant_id = ${tenantId}::uuid AND record.id = ANY(${[...ids]}::uuid[]) AND to_jsonb(record)->>'deleted_at' IS NULL`.execute(db)
  return new Map(rows.map(({ row }) => [String(row.id).toLowerCase(), row]))
}

/** The change is not made. SARA reads the record and decides again. */
export class RecordNotSeenError extends Error {
  constructor(what: string, readonly changedSince = false) { super(occError(`${what} Nothing was changed. Read the record first, then change it.`)) }
}

/** `overwrites`: the fields whose old value is lost. Empty for an action that only adds something to the record. */
type Target = { kind: Kind; ids: string[]; overwrites: Payload; checkedByWriter: boolean }
const without = (payload: Payload, ...fields: string[]) => Object.fromEntries(Object.entries(payload).filter(([field]) => !fields.includes(field) && field !== 'status_message'))

function targetOf(tool: string, payload: Payload): Target | undefined {
  if (shouldInjectTaskStatusBatchOcc(tool)) return { kind: 'task', ids: list(payload.task_ids), overwrites: { status: payload.status }, checkedByWriter: true }
  if (shouldInjectExpectedTaskUpdatedAt(tool)) return { kind: 'task', ids: list(payload.task_id), overwrites: {}, checkedByWriter: true }
  if (tool === 'task_update') return { kind: 'task', ids: list(payload.task_id), overwrites: without(payload, 'task_id'), checkedByWriter: false }
  if (tool === 'task_delete') return { kind: 'task', ids: list(payload.task_id), overwrites: {}, checkedByWriter: false }
  if (tool === 'crm_contact_trash') return { kind: 'contact', ids: list(payload.contact_id), overwrites: {}, checkedByWriter: true }
  // A company link is checked by its own version, never by the one of the contact.
  if (tool === 'crm_contact_update') return { kind: 'contact', ids: list(payload.contact_id), checkedByWriter: payload.company_link === undefined,
    overwrites: payload.channel_add !== undefined ? {} : without(payload, 'contact_id', 'replacement_intent', 'record_version') }
  // A list of a company adds or names its entry itself, so there is no old value of the whole list to name.
  if (tool === 'company_update') return { kind: 'company', ids: list(payload.company_id), overwrites: without(payload, 'company_id', 'source_refs', ...COMPANY_LIST_NAMES), checkedByWriter: false }
  if (tool === 'initiative_update') return { kind: 'initiative', ids: list(payload.initiative_id), overwrites: without(payload, 'initiative_id', 'replace_quote'), checkedByWriter: false }
  return undefined
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** The version of every record this chat has seen and nobody changed since. Throws before anything is changed. */
async function seenVersions(input: CanonicalAgentExecutorInput, db: Db, { kind, ids, overwrites, checkedByWriter }: Target, isRead: (tool: string) => boolean) {
  const scope = scopeOf(input), store = getReferenceStore(input).seenVersions
  const versions = new Map<string, string | number>(), changed: ChangedField[] = []
  const now = new Map(ids.map(id => [id, store?.get(keyOf(kind, id))] as const).map(([id, seen]) => [id, seen?.scope === scope ? seen : undefined]))
  // Read in this turn: the writer compares the version itself, in its own transaction.
  const open = [...now].filter(([, seen]) => !(checkedByWriter && seen?.version !== undefined)).map(([id]) => id)
  for (const [id, seen] of now) if (seen?.version !== undefined) versions.set(id, seen.version)
  // What an action overwrites is read before it, also when the version is known: only so the receipt can name it.
  const lost = Object.keys(overwrites).length ? ids : open
  if (!lost.length) return { versions, changed }
  const { threadId, turnId } = { threadId: input.runtime?.chatThreadId, turnId: input.runtime?.chatTurnId }
  const asked = open.filter(id => !now.get(id))
  const earlier = asked.length && input.userId && threadId && turnId
    ? await readRecordsSeenInChat(db, { tenantId: input.tenantId, actorId: input.userId, agentId: input.agentId, threadId, turnId }, asked.map(id => id.toLowerCase()), isRead) : new Map<string, Date>()
  // Closed to AI, deleted or private to somebody else since: no other answer than for a record that was never shown.
  const closed = asked.length && input.userId ? await recordsClosedToChat(db, { tenantId: input.tenantId, actorId: input.userId }, asked.map(id => keyOf(kind, id))) : new Set<string>()
  const unknown = asked.filter(id => !earlier.has(id.toLowerCase()) || closed.has(keyOf(kind, id)))
  if (unknown.length) throw new RecordNotSeenError(ids.length === 1 ? `This chat has not shown this ${kind}.` : `This chat has not shown ${unknown.length} of these ${ids.length} records (${kind}).`)
  const rows = await current(db, input.tenantId, kind, lost)
  const last = (id: string) => now.get(id)?.at ?? earlier.get(id.toLowerCase())!.getTime()
  const moved = open.filter(id => {
    const row = rows.get(id.toLowerCase()), version = now.get(id)?.version
    return row && (version !== undefined ? versionOf(kind, row) !== version : (moment(row.updated_at)?.getTime() ?? Infinity) > last(id))
  })
  // No title here: the rights are checked later, and the record may have been closed to AI since.
  if (moved.length) throw new RecordNotSeenError(ids.length === 1 ? `This ${kind} was changed after this chat last showed it.`
    : `${moved.length} of these ${ids.length} records (${kind}) ${moved.length === 1 ? 'was' : 'were'} changed after this chat last showed them.`, true)
  for (const id of lost) {
    const row = rows.get(id.toLowerCase())
    // Gone since. The writer says so.
    if (!row) continue
    const name = String(row.title ?? row.name ?? ([row.first_name, row.last_name].filter(Boolean).join(' ') || kind)), version = versionOf(kind, row)
    if (version !== undefined && open.includes(id)) versions.set(id, version)
    // The receipt names what was replaced, whichever turn SARA had read it in.
    for (const [field, to] of Object.entries(overwrites)) {
      const stored = storedAs[`${kind}.${field}`]
      if (!stored && !Object.hasOwn(row, field)) changed.push({ record: name, field, from_not_shown: true, to })
      else {
        const from = stored ? stored(row) : row[field]
        if (!same(from, to)) changed.push({ record: name, field, from, to })
      }
    }
    for (const field of changed) if (!ownerOf.has(field)) ownerOf.set(field, { kind, id })
  }
  return { versions, changed }
}

/** Her own write touches a second record, such as the contact a new company is linked to. What she had seen of it then
 * still counts as seen, unless somebody else had changed it before her write. */
export async function carryingSeen<Result>(input: CanonicalAgentExecutorInput, db: Db, kind: Kind, id: string,
  isRead: (tool: string) => boolean, write: () => Promise<Result>): Promise<Result> {
  const scope = scopeOf(input)
  const unchanged = Boolean(scope) && inChat(input) && await seenVersions(input, db, { kind, ids: [id], overwrites: {}, checkedByWriter: false }, isRead)
    .then(() => true, () => false)
  const result = await write()
  const row = unchanged ? (await current(db, input.tenantId, kind, [id]).catch(() => undefined))?.get(id.toLowerCase()) : undefined
  if (row) (getReferenceStore(input).seenVersions ??= new Map()).set(keyOf(kind, id), { version: versionOf(kind, row), at: Math.max(Date.now(), moment(row.updated_at)?.getTime() ?? 0), scope: scope! })
  return result
}

/** The tool of the project management compares only the words it replaces. Did somebody else change the order since this
 * chat last showed it? Then this change of SARA's says nothing about how the order is. */
async function orderChangedByOthers(input: CanonicalAgentExecutorInput, db: Db, isRead: (tool: string) => boolean): Promise<boolean> {
  const { order } = input.payload as Payload
  if (typeof order !== 'string') return false
  const { pickOrder } = await import('../../../../services/work/SaraWorkReader')
  // An order that cannot be found is named by the tool itself.
  const id = await pickOrder(input.tenantId, order).catch(() => undefined)
  if (!id) return false
  try { await seenVersions(input, db, { kind: 'task', ids: [id], overwrites: {}, checkedByWriter: false }, isRead) } catch (error) {
    if (error instanceof RecordNotSeenError) return error.changedSince
    throw error
  }
  return false
}

/** The payload with every version its writer checks. In a background run a stated version is kept. */
export async function bindWriteVersions(input: CanonicalAgentExecutorInput, db: Db, isRead: (tool: string) => boolean = () => false):
  Promise<{ payload: CanonicalAgentExecutorInput['payload']; changed: ChangedField[]; changedByOthers?: boolean }> {
  const tool = normalizeLegacyToolName(String(input.toolName)), payload = input.payload
  if (tool === 'project_work_change' && inChat(input) && object(payload)) return { payload, changed: [], changedByOthers: await orderChangedByOthers(input, db, isRead) }
  const target = object(payload) ? targetOf(tool, payload) : undefined
  if (!target || !object(payload)) return { payload, changed: [] }
  const { kind, ids } = target, chat = inChat(input)
  const stated = object(payload.expected_task_updated_at_by_task_id) ? payload.expected_task_updated_at_by_task_id : {}
  const batch = shouldInjectTaskStatusBatchOcc(tool)
  // In chat no version comes from SARA, and one that a helper read right now is not the one she decided on.
  const open = chat ? ids : batch ? ids.filter(id => !stated[id])
    : payload[kind === 'contact' ? 'record_version' : 'expected_task_updated_at'] === undefined ? ids : []
  let versions = new Map<string, string | number>(), changed: ChangedField[] = []
  if (chat) ({ versions, changed } = await seenVersions(input, db, { ...target, ids: open }, isRead))
  else if (target.checkedByWriter) for (const [id, row] of await current(db, input.tenantId, kind, open)) {
    const version = versionOf(kind, row)
    if (version !== undefined) versions.set(open.find(asked => asked.toLowerCase() === id) ?? id, version)
  }
  const bound: Payload = {}
  // A task is checked here for what SARA saw, and once more by its writer: a model reads the new text for credentials in between.
  if ((target.checkedByWriter || tool === 'task_update') && versions.size) {
    if (batch) bound.expected_task_updated_at_by_task_id = chat ? Object.fromEntries(versions) : { ...Object.fromEntries(versions), ...stated }
    else bound[kind === 'contact' ? 'record_version' : 'expected_task_updated_at'] = versions.get(ids[0]!)
  }
  const taskId = payload.task_id
  if (uuid(taskId) && shouldInjectExpectedSubtaskUpdatedAt(tool) && payload.expected_subtask_updated_at === undefined && uuid(payload.subtask_id)) {
    const row = await db.selectFrom('task_subtask').select('updated_at').where('tenant_id', '=', input.tenantId)
      .where('task_id', '=', taskId).where('id', '=', payload.subtask_id).executeTakeFirst()
    if (row) bound.expected_subtask_updated_at = row.updated_at.toISOString()
  }
  if (uuid(taskId) && shouldInjectExpectedResultUpdatedAt(tool) && payload.expected_result_updated_at === undefined && uuid(payload.result_id)) {
    const row = await db.selectFrom('task_result').select('updated_at').where('tenant_id', '=', input.tenantId)
      .where('task_id', '=', taskId).where('id', '=', payload.result_id).where('deleted_at', 'is', null).executeTakeFirst()
    if (row) bound.expected_result_updated_at = row.updated_at.toISOString()
  }
  return { payload: Object.keys(bound).length ? { ...payload, ...bound } : payload, changed }
}

/** The receipt says so, and its stored step does not count as having shown the order, in this turn or a later one. */
export function withForeignChange(result: string): string {
  const receipt = receiptOf(result)
  return receipt ? JSON.stringify({ ...receipt, [CHANGED_BY_OTHERS]: 'Somebody else changed this order after this chat last showed it. Read it before you change its words.' }) : result
}

const orderIn = (text: unknown) => /[?&]task=([0-9a-f-]{36})/.exec(String(text))?.[1]
function forgetSeenOrder(input: CanonicalAgentExecutorInput, order: string) { getReferenceStore(input).seenVersions?.delete(keyOf('task', order)) }

/** A read of the order with the tool of the project management replaces what the chat knew of it. Its step says when. */
export function rememberOrderRead(input: CanonicalAgentExecutorInput, view: string, content: string) {
  const order = view === 'order' ? orderIn(/^Adresse: \S*/m.exec(content)) : undefined
  if (order) forgetSeenOrder(input, order)
}

function receiptOf(result: string): Payload | undefined {
  try {
    const receipt: unknown = JSON.parse(result)
    return object(receipt) && !receipt.error_code && receipt.ok !== false &&
      !['error', 'failed', 'denied', 'rejected', 'not_found'].includes(String(receipt.status ?? '')) ? receipt : undefined
  } catch { return undefined }
}

/** The receipt of a change names the old and the new value. The new one is what
 * is stored, never what was sent: the writer takes a password out of a text, and the receipt must not bring it back. */
export async function withChangedFields(input: CanonicalAgentExecutorInput, db: Db, result: string, changed: readonly ChangedField[]): Promise<string> {
  const receipt = changed.length ? receiptOf(result) : undefined
  if (!receipt) return result
  try {
    // One action changes records of one kind.
    const { kind } = ownerOf.get(changed[0]!)!, rows = await current(db, input.tenantId, kind, [...new Set(changed.map(field => ownerOf.get(field)!.id))])
    const changed_fields = changed.flatMap((change): ChangedField[] => {
      const row = rows.get(ownerOf.get(change)!.id.toLowerCase()), stored = storedAs[`${kind}.${change.field}`]
      // Without the row nothing is known of what was stored. A field stored elsewhere passes no writer that replaces text.
      return !row ? [] : stored || Object.hasOwn(row, change.field) ? [{ ...change, to: stored ? stored(row) : row[change.field] }] : [change]
    })
    return changed_fields.length ? JSON.stringify({ ...receipt, changed_fields }) : result
  } catch { return result } // The change is made. A value that cannot be read again only leaves the receipt.
}

/** After her own change SARA continues from the state it left, not from the one she read before it. A refused change
 * leaves the version she knows: after a conflict she has to read the record again. */
export async function rememberOwnChange(input: CanonicalAgentExecutorInput, db: Db, result: string): Promise<void> {
  const receipt = receiptOf(result), scope = scopeOf(input), payload = input.payload
  // The tool of the project management changes an order under a rule of its own. What was read before it no longer says
  // how the order is. The step of this change does, as in every later turn, unless somebody else had changed the order before it.
  const order = input.toolName === 'project_work_change' ? orderIn(receipt?.address) : undefined
  if (order) forgetSeenOrder(input, order)
  const kind = /^(?:task_|person_question_ask)/.test(String(input.toolName)) ? 'task' : /^(?:crm_(contact)|(company|initiative))_/.exec(String(input.toolName))?.slice(1).find(Boolean)
  if (!receipt || !scope || !object(payload) || !kind || !isKind(kind)) return
  // A record she has just created is known by its receipt.
  const made = receipt[kind]
  const ids = [...new Set([receipt.id, receipt[kind + '_id'], object(made) ? made.id : undefined,
    payload[kind + '_id'], payload['target_' + kind + '_id'], ...list(payload[kind + '_ids'])].filter(uuid))]
  // An action that does not compare the record, such as the evidence for a contact, says nothing about what somebody
  // else changed meanwhile. What SARA last saw stays what she saw.
  const compared = new Set(targetOf(normalizeLegacyToolName(String(input.toolName)), payload)?.ids)
  const given = new Set([payload[kind + '_id'], payload['target_' + kind + '_id'], ...list(payload[kind + '_ids'])])
  for (const id of [...ids]) if (given.has(id) && !compared.has(id)) ids.splice(ids.indexOf(id), 1)
  if (!ids.length) return
  const store = getReferenceStore(input), left = await current(db, input.tenantId, kind, ids)
  for (const id of ids) {
    const row = left.get(id.toLowerCase())
    if (row) (store.seenVersions ??= new Map()).set(keyOf(kind, id), { version: versionOf(kind, row), at: Math.max(Date.now(), moment(row.updated_at)?.getTime() ?? 0), scope })
    else store.seenVersions?.delete(keyOf(kind, id))
  }
}
