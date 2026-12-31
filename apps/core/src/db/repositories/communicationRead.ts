import { sql, type Kysely, type RawBuilder, type Selectable, type SqlBool } from 'kysely'
import { mailboxReadSourcePredicate } from '../../services/MailboxReadAccess'
import type { Database } from '../../config/database'
import {
  emailMessageAiUsablePredicate,
  mailboxReadSetPredicate,
  resolveMailboxReadScope,
  type MailboxReadScope,
} from '../../services/MailIdentityService'
import {
  relationshipStrength,
  cohortBusinessStage,
  deriveTopic,
  inferBusinessStage,
  toTopicSeed,
  workstreamActiveState,
} from '../../services/communicationGrouping'

/**
 * Reads behind /api/communication/*. Mail belongs to its mailbox, and so does everything derived
 * from it: threads, their participants, cohorts, workstreams, graph edges and all counts. Every
 * query here and the two message reads in emailMessage.ts take their right from one reader.
 */
export interface CommunicationReader {
  tenantId: string
  userId: string
  mailbox: MailboxReadScope
}

export async function resolveCommunicationReader(
  db: Kysely<Database>,
  input: { tenantId: string; userId: string }
): Promise<CommunicationReader> {
  const mailbox = await resolveMailboxReadScope(db, input)
  return { ...input, mailbox }
}

/** For a row of email_thread or email_message: does its mailbox belong to what the reader reads? */
export function readerMailPredicate(reader: CommunicationReader, alias: string) {
  return reader.mailbox.readable
    ? mailboxReadSetPredicate(reader.mailbox, alias)
    : sql<boolean>`FALSE`
}

export async function listReaderThreads(
  db: Kysely<Database>,
  reader: CommunicationReader,
  input: { limit: number; threadKind?: 'single_message' | 'multi_message' }
) {
  let query = db
    .selectFrom('email_thread')
    .selectAll()
    .where('tenant_id', '=', reader.tenantId)
    .where('deleted_at', 'is', null)
    .where(readerMailPredicate(reader, 'email_thread'))
  if (input.threadKind) query = query.where('thread_kind', '=', input.threadKind)
  return query.orderBy('last_message_at', 'desc').limit(input.limit).execute()
}

export async function readReaderThread(
  db: Kysely<Database>,
  reader: CommunicationReader,
  threadId: string
) {
  return db
    .selectFrom('email_thread')
    .selectAll()
    .where('tenant_id', '=', reader.tenantId)
    .where('id', '=', threadId)
    .where(readerMailPredicate(reader, 'email_thread'))
    .executeTakeFirst()
}

export async function listReaderThreadParticipants(
  db: Kysely<Database>,
  reader: CommunicationReader,
  threadId: string
) {
  return db
    .selectFrom('thread_participant as tp')
    .innerJoin('email_thread as et', 'et.id', 'tp.thread_id')
    .selectAll('tp')
    .where('et.tenant_id', '=', reader.tenantId)
    .where('et.id', '=', threadId)
    .where(readerMailPredicate(reader, 'et'))
    .orderBy('tp.is_primary', 'desc')
    .orderBy('tp.direct_message_count', 'desc')
    .execute()
}

type GroupTable = 'communication_cohort' | 'communication_workstream'

/** One key lookup per named thread; OFFSET 0 keeps the planner from reading a whole mailbox instead. */
function memberThread(threadId: RawBuilder<unknown>) {
  return sql`CROSS JOIN LATERAL (
    SELECT named_thread.id, named_thread.tenant_id, named_thread.user_id, named_thread.source_account_id
    FROM public.email_thread named_thread WHERE named_thread.id = ${threadId} OFFSET 0
  ) et`
}

/** A cohort or workstream is the reader's when at least one of its threads is. */
function readerGroupPredicate(reader: CommunicationReader, table: GroupTable): RawBuilder<SqlBool> {
  if (!reader.mailbox.readable) return sql<SqlBool>`FALSE`
  return sql<SqlBool>`EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(${sql.ref(`${table}.thread_ids`)}) AS member(thread_id)
    ${memberThread(sql`member.thread_id::uuid`)}
    WHERE et.tenant_id = ${reader.tenantId}::uuid AND ${readerMailPredicate(reader, 'et')}
  )`
}

/** Groups are kept per workspace. Those that also hold threads the reader may not read come back
 * with the reader's threads only. */
async function readableThreadsOfMixedGroups(
  db: Kysely<Database>,
  reader: CommunicationReader,
  table: GroupTable,
  groupIds: string[]
) {
  const mixed = new Map<string, ReaderGroupThread[]>()
  if (groupIds.length === 0 || !reader.mailbox.readable) return mixed
  const { rows } = await sql<ReaderGroupThread & { group_id: string }>`
    WITH member AS MATERIALIZED (
      SELECT g.id AS group_id, m.thread_id::uuid AS thread_id
      FROM ${sql.table(table)} g CROSS JOIN LATERAL jsonb_array_elements_text(g.thread_ids) AS m(thread_id)
      WHERE g.tenant_id = ${reader.tenantId}::uuid AND g.id = ANY(${groupIds}::uuid[])
    ), readable AS MATERIALIZED (
      SELECT member.group_id, et.id FROM member ${memberThread(sql`member.thread_id`)}
      WHERE et.tenant_id = ${reader.tenantId}::uuid AND ${readerMailPredicate(reader, 'et')}
    ), mixed AS (
      SELECT DISTINCT member.group_id FROM member
      LEFT JOIN readable ON readable.group_id = member.group_id AND readable.id = member.thread_id
      WHERE readable.id IS NULL
    )
    SELECT readable.group_id, et.id, et.message_count, et.outbound_ratio,
      et.response_latency_avg_seconds, et.first_message_at, et.last_message_at, et.last_direction,
      et.waiting_on, et.subject_canonical, et.ai_summary,
      ARRAY(SELECT DISTINCT tp.contact_id::text FROM public.thread_participant tp
        WHERE tp.thread_id = et.id AND tp.contact_id IS NOT NULL) AS contact_ids
    FROM mixed JOIN readable ON readable.group_id = mixed.group_id
    JOIN public.email_thread et ON et.id = readable.id
    ORDER BY et.last_message_at DESC, et.id
  `.execute(db)
  for (const row of rows) mixed.set(row.group_id, [...(mixed.get(row.group_id) ?? []), row])
  return mixed
}

type ReaderGroupThread = Pick<
  Selectable<Database['email_thread']>,
  | 'id'
  | 'message_count'
  | 'outbound_ratio'
  | 'response_latency_avg_seconds'
  | 'first_message_at'
  | 'last_message_at'
  | 'last_direction'
  | 'waiting_on'
  | 'subject_canonical'
  | 'ai_summary'
> & { contact_ids: string[] }

function groupFacts(threads: ReaderGroupThread[]) {
  const average = (values: unknown[], digits: number) =>
    Number((values.reduce<number>((sum, v) => sum + Number(v || 0), 0) / values.length).toFixed(digits))
  const firstTimes = threads.flatMap((t) => (t.first_message_at ? [t.first_message_at.getTime()] : []))
  const latest = threads[0]!
  return {
    latest,
    threadIds: threads.map((t) => t.id),
    contactIds: [...new Set(threads.flatMap((t) => t.contact_ids))],
    messageCount: threads.reduce((sum, t) => sum + (t.message_count || 0), 0),
    firstAt: firstTimes.length > 0 ? new Date(Math.min(...firstTimes)) : latest.last_message_at,
    outboundRatio: average(threads.map((t) => t.outbound_ratio), 4),
    averageLatency: average(threads.map((t) => t.response_latency_avg_seconds), 2),
  }
}

type Cohort = Selectable<Database['communication_cohort']>
type Workstream = Selectable<Database['communication_workstream']>

function readerCohort(cohort: Cohort, threads: ReaderGroupThread[]) {
  const facts = groupFacts(threads)
  const topic = deriveTopic(facts.latest.ai_summary)
  return {
    ...cohort,
    contact_ids: facts.contactIds,
    thread_ids: facts.threadIds,
    first_seen_at: facts.firstAt,
    last_seen_at: facts.latest.last_message_at,
    thread_count: threads.length,
    message_count: facts.messageCount,
    outbound_ratio: facts.outboundRatio,
    avg_response_latency: facts.averageLatency,
    // The stored strength mixes in the other members' mail and has no per-reader value.
    relationship_strength: null,
    dominant_topics: topic ? [topic] : [],
    dominant_hat: null,
    dominant_business_stage: cohortBusinessStage(facts.outboundRatio),
  }
}

function readerWorkstream(workstream: Workstream, threads: ReaderGroupThread[]) {
  const facts = groupFacts(threads)
  const { latest } = facts
  const stage = inferBusinessStage({
    subject: latest.subject_canonical,
    summary: latest.ai_summary,
    waitingOn: latest.waiting_on,
    messageCount: facts.messageCount,
    threadCount: threads.length,
  })
  return {
    ...workstream,
    workstream_key: `${workstream.cohort_id || 'uncategorized'}:${toTopicSeed(latest.subject_canonical, latest.ai_summary)}`,
    title: latest.subject_canonical,
    purpose_label: latest.subject_canonical,
    participant_ids: facts.contactIds,
    thread_ids: facts.threadIds,
    business_stage: stage.stage,
    stage_confidence: stage.confidence,
    first_thread_at: facts.firstAt,
    last_thread_at: latest.last_message_at,
    thread_count: threads.length,
    message_count: facts.messageCount,
    active_state: workstreamActiveState(latest.last_message_at, stage.activeState),
    last_activity_at: latest.last_message_at,
    last_sender_contact_id: latest.contact_ids[0] ?? null,
    last_direction: latest.last_direction,
    waiting_on: latest.waiting_on,
  }
}

export async function listReaderCohorts(
  db: Kysely<Database>,
  reader: CommunicationReader,
  input: { limit: number; id?: string }
) {
  let query = db
    .selectFrom('communication_cohort')
    .selectAll()
    .where('tenant_id', '=', reader.tenantId)
    .where(readerGroupPredicate(reader, 'communication_cohort'))
  if (input.id) query = query.where('id', '=', input.id)
  const rows = await query.orderBy('last_seen_at', 'desc').limit(input.limit).execute()
  const ids = rows.map((row) => row.id)
  const mixed = await readableThreadsOfMixedGroups(db, reader, 'communication_cohort', ids)
  return rows.map((row) => {
    const threads = mixed.get(row.id)
    return threads ? readerCohort(row, threads) : row
  })
}

export async function listReaderWorkstreams(
  db: Kysely<Database>,
  reader: CommunicationReader,
  input: { limit: number; id?: string }
) {
  let query = db
    .selectFrom('communication_workstream')
    .selectAll()
    .where('tenant_id', '=', reader.tenantId)
    .where(readerGroupPredicate(reader, 'communication_workstream'))
  if (input.id) query = query.where('id', '=', input.id)
  const rows = await query.orderBy('last_activity_at', 'desc').limit(input.limit).execute()
  const ids = rows.map((row) => row.id)
  const mixed = await readableThreadsOfMixedGroups(db, reader, 'communication_workstream', ids)
  return rows.map((row) => {
    const threads = mixed.get(row.id)
    return threads ? readerWorkstream(row, threads) : row
  })
}

export async function listReaderGroupThreads(
  db: Kysely<Database>,
  reader: CommunicationReader,
  threadIds: unknown
) {
  const ids = Array.isArray(threadIds) ? threadIds.map(String).filter(Boolean) : []
  if (ids.length === 0) return []
  return db
    .selectFrom('email_thread')
    .selectAll()
    .where('tenant_id', '=', reader.tenantId)
    .where(sql<boolean>`id = ANY(${ids}::uuid[])`)
    .where(readerMailPredicate(reader, 'email_thread'))
    .orderBy('last_message_at', 'desc')
    .limit(20)
    .execute()
}

/**
 * ParticipantGraphService records a pair for participants in the same thread, including the
 * mailbox owner. Only the identity of that pair survives across readers. Rebuild its dates and
 * measures from this reader's correspondence, never from the workspace extrema or topic.
 * For a contact look up only that contact's thread ids (idx_thread_participant_contact).
 */
export function readerGraphEdges(
  input: { tenantId: string; userId: string; contactId?: string },
  mailbox?: MailboxReadScope
) {
  const { tenantId, userId, contactId } = input
  const allowed = mailbox
    ? readerMailPredicate({ tenantId, userId, mailbox }, 'et')
    : mailboxReadSourcePredicate({
        tenantId: 'et.tenant_id', ownerUserId: 'et.user_id', sourceAccountId: 'et.source_account_id',
      }, userId)
  const contactThreads = contactId
    ? sql`AND et.id IN (SELECT anchor.thread_id FROM public.thread_participant anchor
          WHERE anchor.contact_id = ${contactId}::uuid)`
    : sql``
  // An endpoint can occur only in a hidden message of an otherwise readable thread. For mixed
  // threads the participant must be attested by a visible message, including middle occurrences.
  return sql`
    WITH threads AS MATERIALIZED (
      SELECT et.id, et.user_id, et.source_account_id, et.tenant_id
      FROM public.email_thread et
      WHERE et.tenant_id = ${tenantId}::uuid AND et.deleted_at IS NULL ${contactThreads}
        AND ${allowed}
        AND NOT EXISTS (SELECT 1 FROM public.object_ref tr
          WHERE tr.tenant_id=et.tenant_id AND tr.object_type='email_thread' AND tr.object_id=et.id
            AND (tr.no_ai_usage OR tr.deleted_at IS NOT NULL))
    ), mail AS MATERIALIZED (
      SELECT t.id AS thread_id, t.user_id, m.id, coalesce(m.sent_at, m.received_at, m.ingested_at) AS at,
        m.direction, (m.user_id=t.user_id AND m.source_account_id=t.source_account_id
          AND ${emailMessageAiUsablePredicate('m')}) AS readable
      FROM threads t JOIN public.email_message m ON m.tenant_id=t.tenant_id AND m.thread_id=t.id
    ), conversation AS MATERIALIZED (
      SELECT thread_id, user_id, bool_and(readable IS TRUE) AS whole,
        min(at) FILTER (WHERE readable) AS first_at, max(at) FILTER (WHERE readable) AS last_at,
        count(*) FILTER (WHERE readable)::int AS messages,
        count(*) FILTER (WHERE readable AND direction='outbound')::int AS outbound,
        (array_agg(id ORDER BY at, id) FILTER (WHERE readable))[1] AS first_id
      FROM mail GROUP BY thread_id, user_id HAVING bool_or(readable)
    ), attested AS (
      SELECT v.thread_id, v.id, link.address
      FROM conversation partial JOIN mail v ON v.thread_id=partial.thread_id
      LEFT JOIN public.email_message_correspondent_v1 link ON link.message_id=v.id
        AND link.tenant_id=${tenantId}::uuid AND link.user_id=v.user_id
      WHERE NOT partial.whole AND v.readable
    ), nodes AS MATERIALIZED (
      SELECT DISTINCT c.thread_id, CASE WHEN p.contact_id IS NULL THEN 'email' ELSE 'contact' END AS kind,
        coalesce(p.contact_id::text, p.email_norm) AS node_id
      FROM conversation c JOIN public.thread_participant p ON p.thread_id=c.thread_id
      LEFT JOIN attested v ON NOT c.whole AND v.thread_id=p.thread_id
        AND (v.address=p.email_norm OR v.id IN (p.first_seen_message_id,p.last_seen_message_id))
      WHERE ${contactId ? sql`p.contact_id IS NOT NULL AND` : sql``} (c.whole OR v.id IS NOT NULL)
      ${contactId ? sql`` : sql`UNION ALL SELECT thread_id, 'internal_user', user_id::text FROM conversation`}
    )
    SELECT e.id, e.tenant_id, e.node_a_type, e.node_a_id, e.node_b_type, e.node_b_id,
      min(c.first_at) AS first_interaction_at, max(c.last_at) AS last_interaction_at
      ${contactId ? sql`` : sql`, sum(c.messages)::int AS message_count, count(*)::int AS thread_count,
        round(sum(c.outbound)::numeric / sum(c.messages), 4) AS directionality_ratio,
        (array_agg(c.first_id ORDER BY c.last_at DESC, c.thread_id))[1] AS topic_message_id`}
    FROM public.participant_graph_edge e
    JOIN nodes a ON e.node_a_type=a.kind AND e.node_a_id=a.node_id
    JOIN nodes b ON e.node_b_type=b.kind AND e.node_b_id=b.node_id AND b.thread_id=a.thread_id
    JOIN conversation c ON c.thread_id=a.thread_id
    WHERE e.tenant_id=${tenantId}::uuid
      ${contactId ? sql`AND e.node_a_type='contact' AND e.node_b_type='contact'
        AND (e.node_a_id=${contactId} OR e.node_b_id=${contactId})` : sql``}
    GROUP BY e.id`
}

export async function listReaderGraphEdges(
  db: Kysely<Database>,
  reader: CommunicationReader,
  limit: number
) {
  if (!reader.mailbox.readable) return []
  const { rows } = await sql<Selectable<Database['participant_graph_edge']>>`
    SELECT page.id, page.tenant_id, page.node_a_type, page.node_a_id, page.node_b_type, page.node_b_id,
      page.first_interaction_at, page.last_interaction_at, page.message_count, page.thread_count,
      page.directionality_ratio, NULL::numeric AS avg_response_time, topic.subject_normalized AS last_topic_vector_ref,
      NULL::uuid AS dominant_hat, page.first_interaction_at AS created_at, page.last_interaction_at AS updated_at
    FROM (
      ${readerGraphEdges(reader, reader.mailbox)} ORDER BY last_interaction_at DESC, e.id DESC LIMIT ${limit}
    ) page JOIN public.email_message topic ON topic.tenant_id=page.tenant_id AND topic.id=page.topic_message_id
    ORDER BY page.last_interaction_at DESC, page.id DESC
  `.execute(db)
  return rows.map(row => ({ ...row, relationship_strength_score: relationshipStrength({
    messageCount: row.message_count, outboundRatio: row.directionality_ratio, avgResponseTime: row.avg_response_time,
  }) }))
}

export async function readReaderCommunicationCounts(
  db: Kysely<Database>,
  reader: CommunicationReader
) {
  const none = {
    threads: 0,
    single_message_threads: 0,
    multi_message_threads: 0,
    participants: 0,
    unique_participant_emails: 0,
    graph_edges: 0,
    cohorts: 0,
    workstreams: 0,
  }
  if (!reader.mailbox.readable) return none
  const { rows } = await sql<Record<keyof typeof none, string>>`
    WITH thread AS MATERIALIZED (
      SELECT et.id, et.thread_kind FROM public.email_thread et
      WHERE et.tenant_id = ${reader.tenantId}::uuid AND et.deleted_at IS NULL
        AND ${readerMailPredicate(reader, 'et')}
    ), participant AS (
      SELECT count(*) AS total, count(DISTINCT tp.email_norm) AS addresses
      FROM public.thread_participant tp WHERE tp.thread_id IN (SELECT id FROM thread)
    )
    SELECT
      (SELECT count(*) FROM thread) AS threads,
      (SELECT count(*) FROM thread WHERE thread_kind = 'single_message') AS single_message_threads,
      (SELECT count(*) FROM thread WHERE thread_kind = 'multi_message') AS multi_message_threads,
      participant.total AS participants,
      participant.addresses AS unique_participant_emails,
      (SELECT count(*) FROM (${readerGraphEdges(reader, reader.mailbox)}) edge) AS graph_edges,
      (SELECT count(*) FROM public.communication_cohort
        WHERE tenant_id = ${reader.tenantId}::uuid
          AND ${readerGroupPredicate(reader, 'communication_cohort')}) AS cohorts,
      (SELECT count(*) FROM public.communication_workstream
        WHERE tenant_id = ${reader.tenantId}::uuid
          AND ${readerGroupPredicate(reader, 'communication_workstream')}) AS workstreams
    FROM participant
  `.execute(db)
  const row = rows[0]
  if (!row) return none
  return Object.fromEntries(
    Object.keys(none).map((key) => [key, Number(row[key as keyof typeof none] || 0)])
  ) as typeof none
}
