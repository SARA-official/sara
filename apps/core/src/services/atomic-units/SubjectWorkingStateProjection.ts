import { readKnowledge } from '../../db/repositories/knowledgeRead'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import type { ObjectWikiSubject } from '../semantic-memory/wiki/ObjectWikiProjectionContracts'
import { TENANT_WORKSPACE_KEY } from './AtomicUnitStoreDomain'

export type WorkingStateInput = {
  tenantId: string
  userId: string
  objectType: 'company' | 'contact' | 'initiative'
  objectId: string
  memoryThreadId: string
  memoryReceiver: 'owner' | 'test' | 'planner'
  isTest?: boolean
  signal?: AbortSignal
}

type Head = { ref: string; version: string; created_at: string }
type RecordFields = Record<string, unknown>

function statement(value: unknown): string {
  if (value == null) return ''
  if (Array.isArray(value)) return value.map(statement).join(' · ')
  if (typeof value !== 'object') return String(value).replace(/\r?\n/g, ' ↵ ')
  const fields = value as RecordFields
  if (fields.type === 'structured' && fields.fields) return statement(fields.fields)
  if (fields.type && 'value' in fields && Object.keys(fields).length === 2) return statement(fields.value)
  return Object.keys(fields).sort().map(key => key + ': ' + statement(fields[key])).join(' · ')
}

const vienna = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Vienna', dateStyle: 'short', timeStyle: 'medium',
})
const local = (at: string) => vienna.format(new Date(at)) + ' Vienna'

/** Only gateway-admitted originals, never the history or a different endpoint of a correction. */
export function projectWorkingState(subject: ObjectWikiSubject, builtAt: string, heads: Head[], records: RecordFields[]) {
  const versions = new Map(heads.map(head => [head.ref, head]))
  const rows = records.flatMap(record => {
    const head = versions.get(String(record.ref))
    const current = record.current as RecordFields | undefined
    if (!head || record.lifecycle_notice || record.status !== 'active' || record.source_state !== 'active'
      || current?.ref !== head.ref) return []
    const sources = [...new Set((record.sources as RecordFields[]).flatMap(source =>
      typeof source.source_ref === 'string' ? [source.source_ref] : []))].sort()
    if (!sources.length) throw new Error('WORKING_STATE_MISSING_LINEAGE')
    const text = [statement(record.value), statement(record.qualifiers)].filter(Boolean).join(' · ')
    return [{ ...head, observedAt: String(record.observed_at), label: String(record.label_key),
      authority: String(record.authority_class), text, sources }]
  }).sort((a, b) => b.observedAt.localeCompare(a.observedAt) || a.ref.localeCompare(b.ref))
  const read = {
    domain: 'knowledge', answer_contract: 'list', read_mode: 'object',
    subject: { type: subject.object_type, id: subject.object_id },
  }
  const markdown = [
    '## Working state of ' + subject.display_name,
    'Built ' + local(builtAt),
    `${rows.length} statements, ${rows.length} shown, read more with workspace_read(${JSON.stringify(read)})`,
    'Coverage includes only admitted, current assertions linked to this subject. Earlier SARA notes are leads, not evidence.',
    'Absence from this view does not establish nonexistence.',
    ...rows.map(row => '- ' + local(row.observedAt) + ' · ' + row.label + ' · ' + row.authority +
      ' · ' + row.text + ' · version ' + row.version + ' (' + row.ref + ') · sources: ' + row.sources.join(', ')),
  ].join('\n')
  return { subject, builtAt, rows, markdown }
}

export class SubjectWorkingStateProjection {
  constructor(private readonly db: Kysely<Database>) {}

  async read(input: WorkingStateInput) {
    const { resolveAdmittedWorkingSubject } = await import('./ObjectWikiProjectionRuntime')
    const { KnowledgeAtomicReadGateway } = await import('../read-adapters/KnowledgeAtomicReadGateway')
    const rebuild = async (trx: Transaction<Database>) => {
      const subject = await resolveAdmittedWorkingSubject(trx, input)
      if (!subject) return null
      // Read the direct subjects and additional object links together. UNION removes duplicate roles.
      // No payload is selected here. The gateway owns source versions, mailbox and actor admission,
      // decryption and the current endpoint of every assertion.
      const { rows: heads } = await sql<Head & { built_at: Date }>`
        WITH linked AS (
          SELECT current_unit_id AS id ${readKnowledge('head').from}
          WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
            AND subject_object_ref_id = ${subject.object_ref_id}::uuid AND exposure_state = 'active'
          UNION
          SELECT unit_id ${readKnowledge('link').from}
          WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
            AND object_ref_id = ${subject.object_ref_id}::uuid
        )
        SELECT 'atomic_unit:' || h.current_unit_id AS ref, max(h.head_version)::text AS version,
          u.created_at AS created_at, transaction_timestamp() AS built_at
        FROM linked ${readKnowledge('head').join} h ON h.current_unit_id = linked.id
        ${readKnowledge('unit').join} u ON u.tenant_id = h.tenant_id AND u.workspace_key = h.workspace_key AND u.id = linked.id
        WHERE h.tenant_id = ${input.tenantId}::uuid AND h.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
          AND h.exposure_state = 'active'
        GROUP BY h.current_unit_id, u.created_at
      `.execute(trx)
      if (!heads.length) return projectWorkingState(subject, new Date().toISOString(), [], [])
      const admitted = await new KnowledgeAtomicReadGateway(trx).readUnitVersions({
        tenantId: input.tenantId, userId: input.userId, memoryThreadId: input.memoryThreadId,
        memoryReceiver: input.memoryReceiver, signal: input.signal, questionPackage: true,
        unitRefs: heads.map(head => head.ref),
      })
      if (!admitted) return null
      return projectWorkingState(subject, new Date(heads[0]!.built_at).toISOString(),
        heads.map(({ ref, version, created_at }) => ({ ref, version, created_at: new Date(created_at).toISOString() })),
        admitted.records)
    }
    const readWithContact = async (trx: Transaction<Database>) => {
      const current = await rebuild(trx)
      if (!current) return null
      const previous = await trx.selectFrom('subject_last_contact as c')
        .innerJoin('chat_turn as t', j => j.onRef('t.id', '=', 'c.last_turn_id').onRef('t.tenant_id', '=', 'c.tenant_id'))
        .innerJoin('chat_messages as a', j => j.onRef('a.id', '=', 't.final_message_id')
          .onRef('a.thread_id', '=', 't.thread_id').onRef('a.chat_turn_id', '=', 't.id'))
        .innerJoin('chat_messages as q', j => j.onRef('q.id', '=', 't.user_message_id').onRef('q.thread_id', '=', 't.thread_id'))
        .select(['c.delivered_state', 'c.last_contact_at'])
        .where('a.role', '=', 'assistant').where('q.role', '=', 'user')
        .where(eb => eb.or([eb('q.chat_turn_id', 'is', null), eb('q.chat_turn_id', '=', eb.ref('t.id'))]))
        .where('c.tenant_id', '=', input.tenantId).where('c.user_id', '=', input.userId)
        .where('c.object_ref_id', '=', current.subject.object_ref_id).where('c.is_test', '=', !!input.isTest)
        .where('t.status', '=', 'completed').where('t.requested_by_user_id', '=', input.userId)
        .whereRef('t.completed_at', '=', 'c.last_contact_at')
        .where('a.deleted_at', 'is', null).where('a.superseded_by_message_id', 'is', null).where('a.ai_context_enabled', '=', true)
        .where('q.deleted_at', 'is', null).where('q.superseded_by_message_id', 'is', null).where('q.ai_context_enabled', '=', true)
        .executeTakeFirst()
      return workingStateForRecipient(current, input, previous)
    }
    return this.db.isTransaction ? readWithContact(this.db as Transaction<Database>)
      : executeReadOnlyDatabaseTransaction(this.db, readWithContact, 'repeatable read')
  }
}

export function typedSubjects(sources: unknown) {
  const subjects = new Map<string, Pick<WorkingStateInput, 'objectType' | 'objectId'>>()
  for (const source of Array.isArray(sources) ? sources : []) {
    if (typeof source?.entity_id !== 'string') continue
    const match = /^(person|contact|company|initiative):([\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12})$/.exec(source.entity_id)
    if (!match || match[1] !== source.entity_type) continue
    const objectType = match[1] === 'person' ? 'contact' : match[1] as WorkingStateInput['objectType']
    const objectId = match[2]!.toLowerCase()
    subjects.set(objectType + ':' + objectId, { objectType, objectId })
  }
  return [...subjects.values()]
}

export type DeliveredState = { built_at: string; versions: Record<string, string> }
export type SubjectDelivery = {
  tenantId: string; userId: string; threadId: string; isTest: boolean; objectRefId: string; state: DeliveredState
}

// Freeze exactly the versions rendered at read time. Changes arriving during generation belong to the next visit.
export function workingStateForRecipient(current: ReturnType<typeof projectWorkingState>, input: WorkingStateInput,
  previous?: { delivered_state: Partial<DeliveredState> & { delivered_at?: string }; last_contact_at: Date }) {
  const delivery: SubjectDelivery = {
    tenantId: input.tenantId, userId: input.userId, threadId: input.memoryThreadId, isTest: !!input.isTest,
    objectRefId: current.subject.object_ref_id,
    state: { built_at: current.builtAt, versions: Object.fromEntries(current.rows.map(row => [row.ref, row.version])) },
  }
  const seen = previous?.delivered_state.versions
  if (!previous || !seen) return { ...current, delivery,
    markdown: current.markdown + '\nNo previous delivered state is available for comparison.' }
  const changed = current.rows.filter(row => seen[row.ref] !== row.version)
  const baseline = previous.delivered_state.delivered_at
    ? 'state delivered ' + local(previous.delivered_state.delivered_at)
    : 'last contact ' + local(new Date(previous.last_contact_at).toISOString())
  const update = 'New since your last visit (' + baseline + '): ' +
    changed.length + ' of ' + current.rows.length + ' current readable statements are new or changed' +
    (changed.length ? ': ' + changed.map(row => row.ref).join(', ') : '') + '.'
  return { ...current, delivery, markdown: current.markdown + '\n' + update }
}

export async function subjectContactReceipts(db: Kysely<Database>, input: {
  tenantId: string; userId: string; threadId: string; turnId: string; requestId: string; answerId: string
  sources: unknown; deliveries: SubjectDelivery[]
  focus?: { subject: string | null; user_id: string; thread_id: string; branch: string; turn_id: string; request_id: string; answer_id: string }
}) {
  const subjects = typedSubjects(input.sources)
  if (!subjects.length) return []
  const { chatMessageSender, isOwnerSenderClass } = await import('../chat/ChatMessageSender')
  const { resolveAdmittedWorkingSubject } = await import('./ObjectWikiProjectionRuntime')
  const request = await db.selectFrom('chat_messages as q')
    .innerJoin('chat_threads as t', 't.id', 'q.thread_id')
    .select(['q.role', 'q.created_at', 'q.message_params', 'q.chat_turn_id', 't.answer_variant_root_message_id',
      sql<boolean>`coalesce(t.title, '') ~ '^TEST([[:space:]]|$)'`.as('is_test')])
    .where('t.tenant_id', '=', input.tenantId).where('t.id', '=', input.threadId)
    .where('q.id', '=', input.requestId).where('q.role', '=', 'user').where('q.semantic_type', '=', 'plain')
    .where('q.ai_context_enabled', '=', true).where('q.deleted_at', 'is', null)
    .where('q.superseded_by_message_id', 'is', null).executeTakeFirst()
  if (!request || (request.chat_turn_id && request.chat_turn_id !== input.turnId) ||
      request.message_params?.proactive_wake_id != null) return []
  const sender = await chatMessageSender(db, { ...request, tenant_id: input.tenantId })
  if (!isOwnerSenderClass(sender) && !(sender === 'owner_delegate' && request.is_test)) return []
  const f = input.focus
  const subject = f && f.user_id === input.userId && f.thread_id === input.threadId &&
    f.branch === (request.answer_variant_root_message_id ?? input.threadId) && f.turn_id === input.turnId &&
    f.request_id === input.requestId && f.answer_id === input.answerId ? f.subject?.trim() : undefined
  const contacts = []
  for (const candidate of subjects) {
    const admitted = await resolveAdmittedWorkingSubject(db, { tenantId: input.tenantId, userId: input.userId, ...candidate })
    if (!admitted) continue
    const delivery = input.deliveries.find(d => d.userId === input.userId &&
      d.isTest === request.is_test && d.objectRefId === admitted.object_ref_id)
    const focused = subject && admitted.display_name.trim().toLowerCase() === subject.toLowerCase()
    if (!delivery && !focused) continue
    const receipt = { tenant_id: input.tenantId, user_id: input.userId, turn_id: input.turnId,
      answer_id: input.answerId, object_ref_id: admitted.object_ref_id, admitted: true, is_test: request.is_test }
    if (focused) contacts.push({ ...receipt, kind: 'focus' })
    if (delivery) contacts.push({ ...receipt, kind: 'working_state' })
  }
  // The same display name can denote more than one object. Only a delivered,
  // identity-bound state is evidence in that case.
  const ambiguous = contacts.filter(contact => contact.kind === 'focus').length > 1
  return contacts.filter(contact => !ambiguous || contact.kind !== 'focus')
    .sort((a, b) => a.object_ref_id.localeCompare(b.object_ref_id))
}
