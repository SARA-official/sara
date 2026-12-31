// The records of this chat: what SARA created, changed or named as a source earlier in it. "Delete it again" in the
// next message means one of these, also when the messages themselves are long out of sight. The stored receipts and
// source cards name them, never the text of an answer. A sign from here opens nothing by itself: every read and every
// action checks rights and version of the record as before.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { ChatSourceKey } from '../../../db/operations/chatSource'
import { readNameableRecords } from '../../../db/operations/chatRecordRights'
import { earlierTurns } from '../../../db/operations/chatSeenRecords'
import { writtenRecord } from '../runtime/receiptMarkdown'
import { recordMoment } from '../runtime/knowledgePresentation'
import { createRecordHandles, otherContactRef } from '../session/recordHandles'
import { literal } from './firstInputMarkdown'

export type Receipt = { operation: string; receipt: string | null; input: unknown; at: Date }
export type Named = { ref: string; title: string | null; at: Date }
export type ChatRecords = { authorized?: readonly string[]; displayed?: readonly string[]; refs: readonly string[]; markdown: string
  refresh?: (db: Kysely<Database>, key: ChatSourceKey) => Promise<string> }
export type StoredChatRecords = { receipts: readonly Receipt[]; named: readonly Named[]; nameable: ReadonlyMap<string, string | undefined> }

function parsed(text: string | null): unknown {
  try { return JSON.parse(text ?? '') } catch { return }
}

// Nine of ten chats name fewer than five records, but one long chat named 829. Everything SARA changed is always listed.
const NAMED_LINES = 30

/** How one read finds a record of this kind again by a word of its title. The entry is a complete request. */
export const FIND_AGAIN: Record<string, { many: string; read: Record<string, unknown> }> = {
  task: { many: 'tasks', read: { domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', task_filters: { query: '<word>', status: ['todo', 'in_progress', 'review', 'backlog', 'done', 'cancelled'] } } },
  email_message: { many: 'mails', read: { domain: 'email', answer_contract: 'research', topic_terms: ['<word>'] } },
  calendar_event: { many: 'appointments', read: { domain: 'calendar', read_mode: 'range', answer_contract: 'list', query: '<word>', time_range: { start: '<from>', end: '<to>' } } },
  note: { many: 'notes', read: { domain: 'note', read_mode: 'search', answer_contract: 'list', query: '<word>' } },
  asset: { many: 'files', read: { domain: 'document', read_mode: 'enumeration', answer_contract: 'list', selectors: [{ selector_type: 'filename_or_title', text: '<word>' }] } },
  company: { many: 'companies', read: { domain: 'company', read_mode: 'list', answer_contract: 'list', query: '<word>' } },
  person: { many: 'people', read: { domain: 'contact', read_mode: 'list', answer_contract: 'list', name: '<word>' } },
  initiative: { many: 'projects', read: { domain: 'initiative', read_mode: 'overview', answer_contract: 'list' } },
  board: { many: 'boards', read: { domain: 'board', read_mode: 'list', answer_contract: 'list' } },
}
const kindOf = (ref: string) => { const kind = ref.split(':')[0]!; return kind === 'contact' ? 'person' : kind }

function olderRecords(refs: readonly string[]): string {
  const counts = new Map<string, number>()
  for (const ref of refs) counts.set(kindOf(ref), (counts.get(kindOf(ref)) ?? 0) + 1)
  const kinds = [...counts].sort((a, b) => b[1] - a[1])
  return [refs.length + ' more records that older answers named are not listed: ' + kinds.map(([kind, count]) => count + ' ' + (FIND_AGAIN[kind]?.many ?? kind.replaceAll('_', ' ') + 's')).join(', ') + '.',
    'If the user means one of them, one workspace_read finds it by a word of its title. Put one entry into reads for every kind it can be:',
    ...kinds.flatMap(([kind]) => FIND_AGAIN[kind] ? ['  - ' + FIND_AGAIN[kind].many + ': ' + Object.entries(FIND_AGAIN[kind].read).map(([field, value]) => field + '=' + (typeof value === 'string' && !value.startsWith('<') ? value : JSON.stringify(value))).join(', ')] : []),
    ...kinds.some(([kind]) => !FIND_AGAIN[kind]) ? ['  - entries of a board or of a type of its own: list the boards, then read its page with a filter'] : [],
    'If neither a word nor a day is known, ask which one is meant.'].join('\n')
}

/** Every record of the chat in the order it first appeared. The signs follow this order. */
function collected(receipts: readonly Receipt[], named: readonly Named[]) {
  const records = new Map<string, { title?: string; removed: boolean; done: string[]; named?: Date }>()
  const events = [...receipts.map(receipt => ({ at: receipt.at, receipt, name: undefined })), ...named.map(name => ({ at: name.at, receipt: undefined, name }))]
    .sort((a, b) => a.at.getTime() - b.at.getTime())
  for (const { at, receipt, name } of events) {
    const written = receipt && writtenRecord(receipt.operation, parsed(receipt.receipt), receipt.input), found = written?.ref ?? name?.ref
    if (!found) continue
    const ref = records.has(otherContactRef(found)) ? otherContactRef(found) : found
    const known = records.get(ref)
    records.set(ref, { title: written?.title ?? known?.title ?? name?.title ?? undefined, removed: written ? written.removed : known?.removed ?? false,
      done: [...known?.done ?? [], ...written ? [receipt!.operation + ' ' + (recordMoment(at.toISOString()) ?? '')] : []], named: name ? at : known?.named })
  }
  return records
}

/** One line for every record that still stands, under the sign that the same order of references gives again.
 * Only what stands in `nameable` is named, under the title given there if there is one. `elsewhere` holds what this
 * start already lists under a number. */
export function chatRecordsMarkdown(receipts: readonly Receipt[], named: readonly Named[], nameable: ReadonlyMap<string, string | undefined>, elsewhere: ReadonlySet<string> = new Set(), linked: readonly string[] = []): ChatRecords {
  const records = collected(receipts, named)
  const { label } = createRecordHandles(() => undefined), refs = [...new Set([...linked, ...records.keys()])]
  // Allocate every historical link in first-use order before the changing list of receipts and titles.
  for (const ref of linked) label(ref)
  // Every record takes its sign, also one that is not shown. So a sign never moves to another record.
  const shown = [...records].map(([ref, record]) => ({ ref, record: { ...record, title: nameable.get(ref) ?? record.title }, sign: label(ref) }))
    .filter(({ ref, record }) => !record.removed && nameable.has(ref) && !elsewhere.has(ref) && !elsewhere.has(otherContactRef(ref)))
  const changed = shown.filter(({ record }) => record.done.length), mentioned = shown.filter(({ record }) => !record.done.length)
    .sort((a, b) => b.record.named!.getTime() - a.record.named!.getTime())
  const older = mentioned.slice(NAMED_LINES).map(({ ref }) => ref)
  const displayed = [...changed, ...mentioned.slice(0, NAMED_LINES)]
  const render = (allowed: ReadonlyMap<string, string | undefined>) => {
    const visible = displayed.filter(({ ref }) => allowed.has(ref))
    const lines = visible.map(({ ref, record, sign }) => {
      const title = allowed.get(ref) ?? record.title
      return '- ' + sign + (title ? ' ' + literal(title) : ', title unknown') + ' · ' +
        (record.done.length ? record.done.map(done => literal(done.trim())).join(', ') : 'named in the answer of ' + recordMoment(record.named!.toISOString()))
    })
    return [lines.length ? ['## Records of this chat, created, changed or named by SARA earlier',
      'Use the sign, for example "' + visible[0]!.sign + '", where a reference or ID is asked for. The titles are from then. Read a record before you say how it is now. Never show a sign to the user. ' +
        'What SARA only read and never named, and entries of a board, are not listed. Find them again with a read.',
      ...lines].join('\n') : '', ...older.length ? [olderRecords(older)] : []].filter(Boolean).join('\n')
  }
  // Ask only about titles in this request, without advancing another record into a newly vacant place.
  return { refs, displayed: displayed.map(item => item.ref), markdown: render(nameable), refresh: displayed.length
    ? async (db, key) => render(await nameableRecords(db, key, displayed.map(item => item.ref))) : undefined }
}

function nameableRecords(db: Kysely<Database>, key: ChatSourceKey, refs: string[]) {
  return readNameableRecords(db, key, refs)
}

const KINDS = ['task', 'note', 'contact', 'person', 'company', 'calendar_event', 'board', 'custom_entity_record', 'record_type', 'initiative', 'asset', 'email_message']

/** Reads and checks only. It needs nothing from the rest of the start, so it can run beside it. */
export async function readChatRecords(db: Kysely<Database>, key: ChatSourceKey): Promise<StoredChatRecords> {
  // Writes survive a withdrawn click, while its answer cards do not. Project
  // both from the same authorized turn set, retaining their individual order.
  const { rows } = await sql<(Receipt & { kind: 'write' }) | (Named & { kind: 'card' })>`
    WITH earlier AS MATERIALIZED (${earlierTurns(key, 'writes')})
    SELECT 'write' AS kind, operation, receipt, input, at, NULL::text AS ref, NULL::text AS title, id FROM (
    SELECT s.tool_key AS operation, s.result_json->>'tool_result' AS receipt, s.input_json AS input, s.completed_at AS at, s.id
    FROM earlier t
    JOIN public.agent_session_run r ON r.tenant_id = t.tenant_id AND r.chat_turn_id = t.id AND r.run_type = 'manual'
    JOIN public.agent_session_step s ON s.tenant_id = r.tenant_id AND s.run_id = r.id
    WHERE s.status = 'completed' AND s.result_status = 'success' AND s.completed_at IS NOT NULL
      AND s.tool_key ~ '(create|update|append|change|move|restore|merge|delete|trash|revise|replace|cancel|archive|complete|assign|set|add|remove|link|unlink|control)$'
      AND s.tool_key !~ '^(chat_message|knowledge|memory|my_topics)'
    ) writes
    UNION ALL SELECT 'card', NULL, NULL, NULL, at, ref, title, id FROM (
    SELECT s->>'entity_id' AS ref, min(s->>'title') AS title, t.created_at AS at, t.id
    FROM earlier t
    JOIN public.chat_messages a ON a.id = t.final_message_id AND a.role = 'assistant'
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(a.sources) = 'array' THEN a.sources ELSE '[]' END) s
    WHERE t.nameable AND s->>'tool' = 'workspace_read' AND s->>'entity_type' = ANY(${KINDS}::text[])
      AND s->>'entity_id' ~* ('^' || (s->>'entity_type') || ':[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
    GROUP BY t.id, t.created_at, s->>'entity_id') names
    ORDER BY kind DESC, at, id, ref
  `.execute(db)
  const receipts: Receipt[] = [], named: Named[] = []
  for (const row of rows) {
    if (row.kind === 'write') receipts.push({ operation: row.operation, receipt: row.receipt, input: row.input, at: row.at })
    else named.push({ ref: row.ref, title: row.title, at: row.at })
  }
  // A receipt or a source card of then is no right of now.
  const nameable = await nameableRecords(db, key, [...collected(receipts, named).keys()])
  return { receipts, named, nameable }
}
