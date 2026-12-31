// The records an earlier answer named, from appointments to files. The gate that decides which records of a chat may be
// named decides here too, and for a file the gate of every file of a chat. A record keeps the title of that answer.
// Its present state is never taken from here. A reader can put more into a record than the record: the page of a person
// quotes mails, an appointment what belongs to it. The answer may repeat that and cite the record alone. So everything
// that stood in a cited record has to be readable as well, and a record whose page is not found is not readable. A record
// that stood inside another one is bound by its own entry there, not by the entries beside it.
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../../config/database'
import type { PriorRead } from '../../../db/operations/chatReadReceipts'
import type { ChatSourceKey } from '../../../db/operations/chatSource'
import type { DevelopmentEvidence } from '../../../db/operations/developmentEvidence'
import { readSearchOriginals } from '../../../db/operations/knowledgeOriginals'
import { TENANT_WORKSPACE_KEY } from '../../../services/atomic-units/AtomicUnitStoreDomain'
import { readOutsourcedResults, type OutsourcedResult } from '../../../toolbroker/outsourcedResults'
import type { ReplacedEntry } from '../runtime/knowledgePage'
import { isPlace, readablePlaces } from './previousPlaces'

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', kinds = 'task|calendar_event|company|contact|person|note|initiative|asset'
const record = new RegExp(`^(?:${kinds}|board|record_type|custom_entity_record):${uuid}$`)
export const isRecord = (ref: string) => record.test(ref) || isPlace(ref)

/** `receipt` is a page that showed the record, `inside` every reference that stood in it. A file that stood in the message
 * itself has no page, and nothing but itself stood in it. */
export type RecordContents = { external?: boolean; receipt?: string; inside: readonly string[] }

/**
 * What stood in each of these records on the pages of the answer, and for a record handed on from answer to answer on the
 * pages behind every receipt it was handed on with. Where only a field of another record names it, all of that record counts.
 */
export async function recordContents(db: Kysely<Database>, key: ChatSourceKey, stored: readonly StoredRecord[]): Promise<Map<string, RecordContents>> {
  const [contents] = await recordContentsOf(db, key.tenantId, [{ key, stored }])
  return contents!
}

type StoredRecord = Pick<PriorRead, 'ref' | 'run' | 'receipt' | 'cardReceipt' | 'sessions'>
/** The same for the answers of several chats at once. Each answer only gets what its own chat has shown, or the one it was copied from. */
export async function recordContentsOf(db: Kysely<Database>, tenantId: string, answers: readonly { key: Pick<ChatSourceKey, 'threadId' | 'sessionId'>; stored: readonly StoredRecord[] }[]): Promise<Map<string, RecordContents>[]> {
  const found = answers.map(() => new Map<string, RecordContents>())
  const asked = answers.flatMap(({ key, stored }, answer) => stored.filter(row => isRecord(row.ref)).map(row => ({ ...row, answer, sessions: [key.sessionId, ...row.sessions ?? []], thread: key.threadId })))
  if (!asked.length) return found
  // A page too large for its row lies in a file. The first look finds those, and only then a second one reads with them.
  const look = async (opened: readonly { page: string; result: unknown }[]) => (await sql<{ answer: number; ref: string; outsourced: OutsourcedResult | null } & RecordContents>`
    /* named_plan:chat_record_contents_v1 */
    WITH RECURSIVE asked AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(asked.map(({ answer, sessions, ref, run, receipt, cardReceipt }) => ({ answer, sessions, ref, run, receipts: [receipt, cardReceipt].filter(Boolean) })))}::jsonb) a(answer int, sessions uuid[], ref text, run uuid, receipts uuid[])
    ), runs AS (
      SELECT asked.answer, asked.sessions, asked.ref, r.id AS run FROM asked JOIN public.agent_session_run r ON r.tenant_id = ${tenantId}::uuid AND r.session_id = ANY(asked.sessions)
        AND (r.id = asked.run OR r.id IN (SELECT b.agent_session_run_id FROM public.tool_broker_run b WHERE b.tenant_id = r.tenant_id AND b.id = ANY(asked.receipts)))
      UNION
      -- The answer of that run can have been handed the record itself. OFFSET 0 keeps the one known run first: joined freely,
      -- every receipt was compared with all chat runs of the workspace.
      SELECT runs.answer, runs.sessions, runs.ref, handed.id FROM runs CROSS JOIN LATERAL (
        SELECT r.id FROM (
          SELECT mine.tenant_id, CASE WHEN card->>'read_receipt' ~ ${`^${uuid}$`} THEN (card->>'read_receipt')::uuid END AS receipt
          FROM public.agent_session_run mine
          JOIN public.chat_turn t ON t.id = mine.chat_turn_id AND t.tenant_id = mine.tenant_id
          JOIN public.chat_messages a ON a.id = t.final_message_id AND a.agent_session_run_id = mine.id
          CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(a.sources) = 'array' THEN a.sources ELSE '[]' END) card
          WHERE mine.id = runs.run AND card->>'entity_id' = runs.ref OFFSET 0
        ) carried
        JOIN public.tool_broker_run b ON b.tenant_id = carried.tenant_id AND b.id = carried.receipt
        JOIN public.agent_session_run r ON r.id = b.agent_session_run_id AND r.tenant_id = b.tenant_id AND r.session_id = ANY(runs.sessions)
      ) handed
    ), stored AS MATERIALIZED (
      SELECT b.id AS page, b.agent_session_run_id AS run, b.completed_at, b.requested_by, b.result_backing_asset_version_id IS NOT NULL AS outsourced,
        coalesce(opened.result, b.result_json->'result') AS result, b.result_json->'backing' AS backing
      FROM public.tool_broker_run b
      LEFT JOIN jsonb_to_recordset(${JSON.stringify(opened)}::jsonb) opened(page uuid, result jsonb) ON opened.page = b.id
      WHERE b.tenant_id = ${tenantId}::uuid AND b.agent_session_run_id IN (SELECT run FROM runs)
        AND b.capability_id = 'workspace.read' AND b.status IN ('completed', 'partial')
    ), pages AS MATERIALIZED (
      SELECT page, run, completed_at, item, item->>'ref' AS item_ref, item::text AS words FROM stored
      -- A calendar page prepared for the user lists the tasks that are due beside its events.
      CROSS JOIN LATERAL (SELECT jsonb_path_query(stored.result, '$.records[*]') AS item UNION ALL SELECT jsonb_path_query(stored.result, '$.read_adapter_meta.preparation.due_tasks[*]')) shown_item
    ), shown AS (
      SELECT runs.answer, runs.ref, page, completed_at, item, words, item_ref IS NOT DISTINCT FROM runs.ref AS own, bool_or(item_ref IS NOT DISTINCT FROM runs.ref) OVER (PARTITION BY runs.answer, runs.ref, runs.run) AS has_own
      FROM runs JOIN pages ON pages.run = runs.run AND position('"' || runs.ref || '"' IN pages.words) > 0
    )
    SELECT shown.answer, shown.ref, (array_agg(shown.page ORDER BY shown.completed_at DESC, shown.page))[1] AS receipt,
      coalesce(array_agg(DISTINCT found[1] ORDER BY found[1]) FILTER (WHERE found[1] <> shown.ref), '{}') AS inside, NULL::jsonb AS outsourced
    FROM shown CROSS JOIN LATERAL (SELECT CASE WHEN shown.own THEN shown.words ELSE coalesce((SELECT string_agg(entry::text, ' ')
      FROM jsonb_path_query(shown.item, 'strict $.** ? (@.ref == $ref)', jsonb_build_object('ref', shown.ref)) entry), shown.words) END AS words) bound
    LEFT JOIN LATERAL regexp_matches(bound.words, ${`"((?:${kinds}|email_message|atomic_unit|chat_thread|chat_message):${uuid})"`}, 'g') found ON true
    WHERE shown.own OR NOT shown.has_own
    GROUP BY shown.answer, shown.ref
    UNION ALL
    SELECT NULL, NULL, NULL, '{}', jsonb_build_object('run', page, 'requester', requested_by, 'backing', backing) FROM stored WHERE outsourced AND result IS NULL
  `.execute(db)).rows
  let rows = await look([])
  const backing = rows.flatMap(row => row.outsourced ?? [])
  if (backing.length) {
    const opened = await readOutsourcedResults(db, tenantId, backing)
    if (opened.size) rows = await look([...opened].map(([page, { result }]) => ({ page, result })))
  }
  for (const { answer, ref, receipt, inside, outsourced } of rows) if (!outsourced) found[answer]!.set(ref, { receipt, inside, ...(backing.length ? { external: true } : {}) })
  const unread = asked.filter(row => row.ref.startsWith('asset:') && !row.receipt && !row.cardReceipt && !found[row.answer]!.has(row.ref))
  if (unread.length) {
    const attached = await db.selectFrom('chat_message_attachments as file').innerJoin('chat_messages as message', 'message.id', 'file.message_id')
      .select(['file.ref_id', 'message.thread_id']).where('file.tenant_id', '=', tenantId).where('file.type', '=', 'asset').where('file.ref_id', 'in', unread.map(row => row.ref.slice(6)))
      .where('message.thread_id', 'in', unread.map(row => row.thread)).where('message.deleted_at', 'is', null).where('message.role', '=', 'user')
      .where('message.superseded_by_message_id', 'is', null).where('message.ai_context_enabled', '=', true).execute()
    for (const row of unread) if (attached.some(file => 'asset:' + file.ref_id === row.ref && file.thread_id === row.thread)) found[row.answer]!.set(row.ref, { inside: [] })
  }
  return found
}

/** Development entries that a newer one replaced since and that the reader may still see. What was true then stays part of
 * the answer of then. An entry whose newest version was withdrawn, hidden or closed is not among them. */
export async function readableReplaced(db: Kysely<Database>, actor: { tenantId: string; userId: string; workspace: string }, ids: readonly string[], found?: ReadonlyMap<string, DevelopmentEvidence>) {
  if (!ids.length) return new Map<string, ReplacedEntry>()
  const { readReplacedDevelopment } = await import('../runtime/knowledgePage')
  return new Map([...await readReplacedDevelopment(db, actor, ids, found)].filter(([, entry]) => !entry.gone))
}

/**
 * The one check of records and places, for this turn's sources and for those of earlier answers: which of these references
 * the reader may see now. The value is a title that has to stand in place of the stored one. Every kind is asked once.
 */
export async function readableRecords(db: Kysely<Database>, key: Pick<ChatSourceKey, 'tenantId' | 'actorId' | 'threadId'>, refs: readonly string[]): Promise<Map<string, string | undefined>> {
  // An identity in capital letters names the same record.
  const records = refs.filter(ref => (isRecord(ref.toLowerCase()) && !ref.startsWith('asset:') && !isPlace(ref)) || /^(chat_thread|chat_message):/.test(ref)), places = refs.filter(isPlace)
  const readable = records.length
    ? new Map(await (await import('../../../db/operations/chatRecordRights')).readNameableRecords(db, key, records, 'embedded'))
    : new Map<string, string | undefined>()
  if (places.length) for (const ref of await readablePlaces(db, key, places)) readable.set(ref, undefined)
  return readable
}

type Stored = { ref: string; title: string | null; contents?: RecordContents }
/** Of every record the references that are no longer readable, itself or something that stood in it. None: it may be used.
 * `known` are replaced entries this very check has already found readable. */
export async function unreadableIn(db: Kysely<Database>, key: ChatSourceKey, stored: readonly Stored[],
  readableMail: (refs: readonly string[]) => Promise<ReadonlySet<string>>, known: ReadonlySet<string> = new Set()): Promise<Map<string, string[]>> {
  const { lost: [lost] } = await unreadableInEach(db, key, [stored], readableMail, known)
  return lost!
}

/** The same for several answers of one reader, checked together. Each answer is judged by what stood in its own records. */
export async function unreadableInEach(db: Kysely<Database>, key: ChatSourceKey, answers: readonly (readonly Stored[])[],
  readableMail: (refs: readonly string[]) => Promise<ReadonlySet<string>>, known: ReadonlySet<string> = new Set(),
  page?: { messages: readonly string[]; units: ReadonlySet<string> }) {
  const partsOf = (row: Stored) => [row.ref, ...row.contents?.inside ?? []]
  const refs = [...new Set(answers.flat().flatMap(partsOf))]
  const of = (kind: string) => refs.filter(ref => ref.startsWith(kind + ':')), ids = (kind: string) => of(kind).map(ref => ref.slice(kind.length + 1))
  const mails = of('email_message'), units = ids('atomic_unit'), files = ids('asset')
  const readable = new Set<string>(), onlyAs = new Map<string, string>()
  const batch: { messages: string[]; checked?: ReadonlySet<string> } = { messages: [...new Set([...mails, ...page?.messages ?? []])] }
  const actor = { tenantId: key.tenantId, userId: key.actorId, workspace: TENANT_WORKSPACE_KEY }
  // Another title stands for an event that is private now. If the answer already read it under that title, it knew no
  // more than the time. Otherwise it may say what the event is, and stays closed.
  for (const [ref, title] of await readableRecords(db, key, refs)) title === undefined ? readable.add(ref) : onlyAs.set(ref, title)
  if (page) {
    for (const id of units) if (page.units.has(id)) readable.add('atomic_unit:' + id)
  } else if (units.length) {
    for (const area of ['knowledge', 'development'] as const)
      for (const id of (await readSearchOriginals(db as Transaction<Database>, { ...actor, area }, units))?.keys() ?? []) readable.add('atomic_unit:' + id)
    for (const id of units) if (known.has(id)) readable.add('atomic_unit:' + id)
    const older = units.filter(id => !readable.has('atomic_unit:' + id))
    for (const id of (await readableReplaced(db, actor, older)).keys()) readable.add('atomic_unit:' + id)
  }
  if (files.length) {
    const { readableAssets } = await import('../../../db/operations/chatFileRights')
    for (const file of await readableAssets(db, { tenantId: key.tenantId, threadId: key.threadId, userId: key.actorId }, files, page ? batch : undefined)) readable.add('asset:' + file.id)
  }
  const mail = batch.checked ?? (batch.messages.length ? await readableMail(batch.messages) : new Set<string>())
  for (const ref of mails) if (mail.has(ref)) readable.add(ref)
  const lost = answers.map(stored => {
    const titles = new Map(stored.map(row => [row.ref, row.title]))
    const open = (ref: string) => readable.has(ref) || onlyAs.has(ref) && onlyAs.get(ref) === titles.get(ref)
    return new Map(stored.map(row => [row.ref, partsOf(row).filter(ref => !open(ref))]))
  })
  return { lost, mail }
}

/** Of these records the ones this very turn deleted, merged or cancelled, by its own receipts. */
export async function removedByThisTurn(db: Kysely<Database>, key: ChatSourceKey, refs: readonly string[]): Promise<Set<string>> {
  const runs = await db.selectFrom('agent_session_run').select('id').where('tenant_id', '=', key.tenantId)
    .where('chat_turn_id', '=', key.turnId).where('session_id', '=', key.sessionId).execute()
  if (!runs.length) return new Set<string>()
  const { readOwnRemovedRecords } = await import('../../../db/operations/chatOwnRecords')
  // Task and contact receipts already cover the turn. Calendar receipts must keep the run that issued each key.
  return readOwnRemovedRecords(db, { tenantId: key.tenantId, userId: key.actorId, sessionId: key.sessionId,
    turnId: key.turnId, threadId: key.threadId, runId: runs.length === 1 ? runs[0]!.id : runs.map(run => run.id) }, refs)
}
