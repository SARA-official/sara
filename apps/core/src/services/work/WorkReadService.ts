import { sql, type Kysely, type RawBuilder } from 'kysely'
import {
  WORK_ORDER_CLOSED_STATES,
  type WorkActor,
  type WorkCounts,
  type WorkFreeLink,
  type WorkMilestone,
  type WorkNeedsYouItem,
  type WorkOrderBrief,
  type WorkOrderAttempt,
  type WorkOrderCheck,
  type WorkOrderDetail,
  type WorkOrderLink,
  type WorkOrderPage,
  type WorkOrderQuery,
  type WorkOrderRow,
  type WorkOrderRun,
  type WorkOrderState,
  type WorkOrderVerdict,
  type WorkOverview,
  type WorkProject,
  type WorkRef,
  type WorkRunningItem,
  type WorkStand,
  type WorkTopicDetail,
  type WorkTopicNode,
  type WorkTopicPlace,
} from '@sara/contracts'

import { getDatabase, type Database } from '../../config/database'
import {
  HOLDS_BACK, NAMED_ACCEPTOR, ORDER_STATE, STATUS_JOIN, acceptorRule, employee, ownerReleaseRule, person, type AcceptorRule,
  type OwnerReleaseRule,
} from './orderState'
import { NAMED_BY_ITSELF } from './sessionOrders'
import { assertReadableHere, isLockedForAi, readsAsAi, wordsFor } from './aiLock'
import { SESSION_REPORT_KEY, SESSION_STALE } from './WorkSessionService'
import { readTopicRules } from './topicRules'
import { WorkError } from './workErrors'
import { ANSWER_AGREED, ANSWER_OWN, HOLDS_ORDERED_WORDS, ORDERED_IN_CHAT, QUESTION } from './WorkOrderService'

/**
 * Read side of the project management screens. The SQL follows the reference queries of
 * `scripts/test-db/work-orders/queries.mjs`; every screen is a fixed number of statements, however
 * many Themen or orders there are. An order is a task with an order number.
 */

const PAGE_SIZE = 200

const ref = (o: string, name = 'name') => sql<WorkRef | null>`CASE WHEN ${sql.ref(`${o}.id`)} IS NULL THEN NULL ELSE
  jsonb_build_object('id', ${sql.ref(`${o}.id`)}, 'name', ${sql.ref(`${o}.${name}`)}) END`

const COUNT_KEYS = ['inbox', 'open', 'inProgress', 'waiting', 'inReview', 'accepted', 'closed'] as const
const countState = {
  inbox: sql`= 'inbox'`,
  open: sql`= 'open'`,
  inProgress: sql`= 'in_progress'`,
  waiting: sql`= 'waiting'`,
  inReview: sql`IN ('in_review', 'in_acceptance')`,
  accepted: sql`= 'accepted'`,
  closed: sql`IN (${sql.join(WORK_ORDER_CLOSED_STATES.map((state) => sql.lit(state)))})`,
} satisfies Record<(typeof COUNT_KEYS)[number], RawBuilder<unknown>>

/** One jsonb with the seven counts over the column `state` of the grouped rows. */
const COUNTS = sql<WorkCounts>`jsonb_build_object(${sql.join(
  COUNT_KEYS.flatMap((key) => [sql.lit(key), sql`count(*) FILTER (WHERE state ${countState[key]})`])
)})`
const NO_COUNTS: WorkCounts = { inbox: 0, open: 0, inProgress: 0, waiting: 0, inReview: 0, accepted: 0, closed: 0 }

/** Every place of every Thema; see `queries.mjs`. The main places form the tree. */
const places = (tenantId: string) => sql`
  topic AS (
    SELECT * FROM work_topic WHERE tenant_id = ${tenantId}::uuid
  ), link AS (
    SELECT l.parent_topic_id, l.child_topic_id, l.is_main, l.sort_order
    FROM work_topic_link l JOIN topic p ON p.id = l.parent_topic_id AND p.archived_at IS NULL
    WHERE l.tenant_id = ${tenantId}::uuid
  ), place AS (
    SELECT t.id, NULL::uuid AS parent_id, true AS is_main_place, ARRAY[t.id] AS path, ARRAY[t.sort_order] AS sort_path
    FROM topic t WHERE NOT EXISTS (SELECT 1 FROM link l WHERE l.child_topic_id = t.id AND l.is_main)
    UNION ALL
    SELECT l.child_topic_id, p.id, l.is_main, p.path || l.child_topic_id, p.sort_path || l.sort_order
    FROM place p JOIN link l ON l.parent_topic_id = p.id JOIN topic c ON c.id = l.child_topic_id
    WHERE p.is_main_place
  )`

/** Was this verdict the owner's own word? A guest who decides for him is an employee, so the author alone does not tell. */
const byOwner = (v: string) => sql<boolean>`coalesce(${sql.ref(`${v}.order_verdict`)}->>'result' = 'released', ${sql.ref(`${v}.decided_by_user_profile_id`)} IS NOT NULL)`

/** Who judged the order `task` and how, one row per verdict: `by`, and whether it was the owner's own word. */
const verdictsOf = (tenantId: RawBuilder<unknown>, taskId: RawBuilder<unknown>) => sql`
  SELECT v.id, v.decision, v.decided_at, v.reason, v.order_verdict, v.agent_session_run_id,
    coalesce(${person('vu')}, ${employee('va')}) AS by,
    ${byOwner('v')} AS releases
  FROM delivery_acceptance_decision v
  LEFT JOIN user_profiles vu ON vu.id = v.decided_by_user_profile_id AND vu.tenant_id = v.tenant_id
  LEFT JOIN agent va ON va.id = v.decided_by_agent_id AND va.tenant_id = v.tenant_id
  WHERE v.tenant_id = ${tenantId} AND v.task_id = ${taskId}`

const iso = (value: Date | string | null | undefined): string | null =>
  value ? new Date(value).toISOString() : null
const isoRequired = (value: Date | string): string => new Date(value).toISOString()

interface OrderRecord extends Omit<WorkOrderRow, 'updatedAt'> {
  updatedAt: Date
  cursor: [number, string, string]
}

function toOrderRow({ cursor: _cursor, updatedAt, ...row }: OrderRecord): WorkOrderRow {
  return { ...row, updatedAt: isoRequired(updatedAt) }
}

function encodeCursor(cursor: OrderRecord['cursor']): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url')
}

function decodeCursor(cursor: string): OrderRecord['cursor'] {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (Array.isArray(value) && value.length === 3 && value.every((part) => /^\d+$/u.test(String(part)))) {
      return [Number(value[0]), String(value[1]), String(value[2])]
    }
  } catch { /* handled below */ }
  throw new WorkError('There is no such page. Send page exactly as the previous answer printed it, or leave it out to begin again.', 'WORK_INVALID_REQUEST', 400)
}

/** Incidents first, then the order of work, then the number. */
const ORDER_SORT = sql`(NOT t.is_incident)::int, coalesce(t.order_rank, 9223372036854775807), t.order_no`

/** Where an order of the old cards or a proposal comes from. `t`: the task. */
const ORIGIN_NOTE = sql<string | null>`CASE WHEN t.origin_kind = 'other' THEN t.origin_ref END`
const ORIGIN_CARDS = sql<{ id: string; title: string | null }[]>`(
  SELECT coalesce(jsonb_agg(jsonb_build_object('id', o.source_external_id, 'title', r.metadata->>'title')
    ORDER BY r.created_at, o.source_external_id), '[]')
  FROM object_relationships r JOIN object_ref o
    ON o.tenant_id = r.tenant_id AND o.object_type = 'dev_card' AND o.object_id = r.source_object_id
  WHERE r.tenant_id = t.tenant_id AND r.workspace_id = t.tenant_id AND r.deleted_at IS NULL
    AND r.source_object_type = 'dev_card' AND r.relationship_type = 'converted_to'
    AND r.target_object_type = 'task' AND r.target_object_id = t.id)`

/** The owner's last answer, as `answer`. `t`: the task, `i`: its project. */
const ownerAnswer = () => sql`LEFT JOIN LATERAL (SELECT c.body, c.created_at FROM task_comment c
  WHERE c.tenant_id = t.tenant_id AND c.task_id = t.id AND c.deleted_at IS NULL
    AND c.author_user_profile_id = i.owner_user_profile_id
    AND (starts_with(c.body, ${ANSWER_OWN}) OR starts_with(c.body, ${ANSWER_AGREED}))
    -- A newer question of an employee has no answer yet.
    AND NOT EXISTS (SELECT 1 FROM task_comment q WHERE q.tenant_id = c.tenant_id AND q.task_id = c.task_id
      AND q.deleted_at IS NULL AND q.author_agent_id IS NOT NULL AND starts_with(q.body, ${QUESTION}) AND q.created_at > c.created_at)
  ORDER BY c.created_at DESC LIMIT 1) answer ON true`

function toAnswer(body: string | null, at: Date | null): WorkOrderDetail['order']['answer'] {
  if (!body || !at) return null
  const accepted = body.startsWith(ANSWER_AGREED)
  return { text: body.slice((accepted ? ANSWER_AGREED : ANSWER_OWN).length), acceptedRecommendation: accepted, at: isoRequired(at) }
}

/** What SARA asks for besides the filters of the screens. */
export interface OrderListOptions {
  /** A person (profile id) or an employee. */
  assigneeId?: string
  closedSince?: Date
  pageSize?: number
}

export class WorkReadService {
  constructor(private readonly injectedDb?: Kysely<Database>) {}

  private get db(): Kysely<Database> {
    return this.injectedDb ?? getDatabase()
  }

  private async rows<T>(query: RawBuilder<T>): Promise<T[]> {
    return (await query.execute(this.db)).rows
  }

  async listProjects(tenantId: string, projectId?: string): Promise<WorkProject[]> {
    return this.rows(sql<WorkProject>`
      SELECT i.id, i.name, i.order_prefix AS prefix, ${person('u')} AS owner, i.automatic_acceptance AS "automaticAcceptance",
        coalesce(u.user_id = app_current_user_id(), false) AS mine,
        (SELECT b.id FROM task_board b WHERE b.tenant_id = i.tenant_id AND b.initiative_id = i.id
          AND b.archived_at IS NULL ORDER BY b.created_at, b.id LIMIT 1) AS "boardId"
      FROM initiative i JOIN user_profiles u ON u.id = i.owner_user_profile_id AND u.tenant_id = i.tenant_id
      WHERE i.tenant_id = ${tenantId}::uuid AND i.order_rules AND i.archived_at IS NULL
        ${projectId ? sql`AND i.id = ${projectId}::uuid` : sql``}
      ORDER BY i.name, i.id`)
  }

  async requireProject(tenantId: string, projectId: string): Promise<WorkProject> {
    const [project] = await this.listProjects(tenantId, projectId)
    if (!project) throw new WorkError('Project not found', 'WORK_PROJECT_NOT_FOUND', 404)
    return project
  }

  /** The tree. With a project, the counts are those of its orders; Themen belong to no project. */
  async topicNodes(tenantId: string, projectId?: string): Promise<WorkTopicNode[]> {
    const rows = await this.rows(sql<WorkTopicNode>`
      WITH RECURSIVE ${places(tenantId)}, orders AS (
        SELECT t.work_topic_id AS id, ${ORDER_STATE} AS state FROM task t ${STATUS_JOIN}
        WHERE t.tenant_id = ${tenantId}::uuid AND t.work_topic_id IS NOT NULL AND t.order_no IS NOT NULL
          AND t.deleted_at IS NULL ${projectId ? sql`AND t.initiative_id = ${projectId}::uuid` : sql``}
      ), own AS (
        SELECT id, ${COUNTS} AS counts FROM orders GROUP BY id
      ), below AS (
        SELECT up.id, ${COUNTS} AS counts
        FROM place CROSS JOIN LATERAL unnest(place.path) AS up(id) JOIN orders ON orders.id = place.id
        WHERE place.is_main_place GROUP BY up.id
      )
      SELECT place.id, topic.name, topic.label, place.parent_id AS "parentId", place.is_main_place AS "isMainPlace",
        cardinality(place.path) AS level, topic.state, topic.released_at IS NOT NULL AS released,
        topic.archived_at IS NOT NULL AS archived, coalesce(${person('u')}, ${employee('a')}) AS responsible,
        own.counts, below.counts AS totals
      FROM place JOIN topic USING (id) LEFT JOIN own USING (id) LEFT JOIN below USING (id)
      LEFT JOIN user_profiles u ON u.id = topic.responsible_user_profile_id AND u.tenant_id = topic.tenant_id
      LEFT JOIN agent a ON a.id = topic.responsible_agent_id AND a.tenant_id = topic.tenant_id
      ORDER BY place.sort_path, topic.name, place.id`)
    return rows.map((row) => ({ ...row, counts: row.counts ?? NO_COUNTS, totals: row.totals ?? NO_COUNTS }))
  }

  private async orderRecords(
    tenantId: string,
    where: RawBuilder<unknown>,
    options: { limit?: number; after?: OrderRecord['cursor']; sort?: RawBuilder<unknown> } = {}
  ): Promise<OrderRecord[]> {
    const sort = options.sort ?? ORDER_SORT
    return this.rows(sql<OrderRecord>`
      WITH page AS MATERIALIZED (
        SELECT t.id, ${ORDER_STATE} AS state, checking.agent_id AS checking FROM task t ${STATUS_JOIN}
        WHERE t.tenant_id = ${tenantId}::uuid AND t.order_no IS NOT NULL AND t.deleted_at IS NULL AND (${where})
          ${options.after ? sql`AND (${ORDER_SORT}) > (${options.after[0]}::int, ${options.after[1]}::bigint,
            ${options.after[2]}::bigint)` : sql``}
        ORDER BY ${sort} ${options.limit ? sql`LIMIT ${options.limit}` : sql``}
      )
      SELECT t.id, i.order_prefix || '-' || t.order_no AS number, ${wordsFor('t', sql`t.title`)} AS title, page.state,
        t.is_incident AS incident, t.outcome IS NULL AND t.control_state <> 'active' AS held, ${ref('w')} AS topic, ${ref('d', 'title')} AS milestone,
        coalesce(${person('u')}, ${employee('a')}) AS assignee,
        CASE WHEN page.state = 'waiting' THEN coalesce(${wordsFor('t', sql`nullif(btrim(t.waiting_reason), '')`)},
          nullif(btrim(t.waiting_for_person_name), ''), names.of->(t.waiting_for_object_id::text)->>'name') END AS "waitingOn",
        CASE WHEN page.state = 'waiting' THEN names.of->(t.waiting_for_object_id::text) END AS "waitingFor",
        said.run, names.of->(page.checking::text) AS "checkedBy",
        CASE WHEN t.outcome = 'accepted' THEN coalesce(t.owner_release, 'released') END AS "ownerRelease",
        names.of->(said.accepted::text) AS "acceptedBy", names.of->(said.released::text) AS "releasedBy",
        checks.value AS checks, tags.value AS tags, blocked.value AS "blockedBy", t.updated_at AS "updatedAt",
        -- Only the author's withdrawal ends a proposal that nobody has reviewed.
        coalesce(t.outcome IN ('replaced', 'retired') AND t.review_state = 'not_reviewed', false) AS withdrawn,
        CASE WHEN t.outcome = 'replaced' THEN (SELECT jsonb_build_object('id', p.id, 'title', ${wordsFor('p', sql`p.title`)},
            'number', pi.order_prefix || '-' || p.order_no)
          FROM task_link l JOIN task p ON p.id = l.other_task_id AND p.tenant_id = l.tenant_id
          JOIN initiative pi ON pi.id = p.initiative_id AND pi.tenant_id = p.tenant_id
          WHERE l.tenant_id = t.tenant_id AND l.task_id = t.id AND l.kind = 'replaced_by'
          ORDER BY l.created_at DESC LIMIT 1) END AS successor,
        jsonb_build_array((NOT t.is_incident)::int, coalesce(t.order_rank, 9223372036854775807)::text,
          t.order_no::text) AS cursor
      FROM page JOIN task t ON t.id = page.id
      JOIN initiative i ON i.id = t.initiative_id AND i.tenant_id = t.tenant_id
      LEFT JOIN work_topic w ON w.id = t.work_topic_id AND w.tenant_id = t.tenant_id
      LEFT JOIN initiative_deliverable d ON d.id = t.milestone_id AND d.tenant_id = t.tenant_id
      LEFT JOIN user_profiles u ON u.id = t.assignee_user_profile_id AND u.tenant_id = t.tenant_id
      LEFT JOIN agent a ON a.id = t.assigned_agent_id AND a.tenant_id = t.tenant_id
      -- Every verdict that did not accept began the next run; "faulty" does so once the order is opened again.
      CROSS JOIN LATERAL (
        SELECT greatest(1, 1 + count(*) FILTER (WHERE v.decision <> 'accepted')
            - (t.outcome IS NOT DISTINCT FROM 'faulty' AND t.fields_locked_at IS NOT NULL)::int)::int AS run,
          CASE WHEN t.outcome = 'accepted' THEN (array_agg(v.decided_by_agent_id ORDER BY v.decided_at DESC)
            FILTER (WHERE v.decision <> 'accepted' OR NOT ${byOwner('v')}))[1] END AS accepted,
          CASE WHEN t.outcome = 'accepted' THEN (array_agg(coalesce(v.decided_by_user_profile_id, v.decided_by_agent_id) ORDER BY v.decided_at DESC)
            FILTER (WHERE v.decision <> 'accepted' OR ${byOwner('v')}))[1] END AS released
        FROM (SELECT d.decision, d.decided_at, d.order_verdict,
            CASE WHEN d.decision = 'accepted' THEN d.decided_by_agent_id END AS decided_by_agent_id,
            CASE WHEN d.decision = 'accepted' THEN d.decided_by_user_profile_id END AS decided_by_user_profile_id
          FROM delivery_acceptance_decision d
          -- A proposal has none; asked first, so an Eingang of hundreds looks nothing up.
          WHERE t.review_state IS DISTINCT FROM 'not_reviewed' AND d.tenant_id = t.tenant_id AND d.task_id = t.id) v) said
      -- Everybody the row names besides its assignee, looked up once.
      CROSS JOIN LATERAL (SELECT jsonb_object_agg(n.id, n.actor) AS of FROM (
        SELECT p.id, ${person('p')} AS actor FROM user_profiles p
        WHERE p.tenant_id = t.tenant_id AND p.id IN (t.waiting_for_object_id, said.released)
        UNION ALL
        SELECT g.id, ${employee('g')} FROM agent g
        WHERE g.tenant_id = t.tenant_id AND g.id IN (t.waiting_for_object_id, page.checking, said.accepted, said.released)) n) names
      CROSS JOIN LATERAL (
        SELECT jsonb_build_object('met', count(*) FILTER (WHERE c.met), 'total', count(*)) AS value
        FROM task_acceptance_criterion c WHERE c.tenant_id = t.tenant_id AND c.task_id = t.id) checks
      CROSS JOIN LATERAL (
        SELECT coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name) ORDER BY g.name), '[]') AS value
        FROM task_tag x JOIN tag g ON g.id = x.tag_id AND g.tenant_id = x.tenant_id
        WHERE x.tenant_id = t.tenant_id AND x.task_id = t.id) tags
      CROSS JOIN LATERAL (
        SELECT coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'number', pi.order_prefix || '-' || p.order_no,
          'title', ${wordsFor('p', sql`p.title`)}, 'afterRelease', p.outcome IS NOT DISTINCT FROM 'accepted') ORDER BY p.order_no), '[]') AS value
        FROM task_link l JOIN task p ON p.id = l.other_task_id AND p.tenant_id = l.tenant_id
        JOIN initiative pi ON pi.id = p.initiative_id AND pi.tenant_id = p.tenant_id
        WHERE l.tenant_id = t.tenant_id AND l.task_id = t.id AND l.kind = 'after' AND t.outcome IS NULL
          AND ${HOLDS_BACK}) blocked
      ORDER BY ${sort}`)
  }

  /** The id behind a number people use, for example `SARA-57`; null = there is none in this tenant. */
  async findOrderId(tenantId: string, number: string): Promise<string | null> {
    const [, prefix, no] = /^([A-Z][A-Z0-9]*)-(\d{1,15})$/u.exec(number.trim().toUpperCase()) ?? []
    if (!prefix || !no) return null
    const [order] = await this.rows(sql<{ id: string }>`SELECT t.id FROM task t
      JOIN initiative i ON i.id = t.initiative_id AND i.tenant_id = t.tenant_id
      WHERE t.tenant_id = ${tenantId}::uuid AND i.order_prefix = ${prefix} AND t.order_no = ${no}::bigint AND t.deleted_at IS NULL`)
    return order?.id ?? null
  }

  /**
   * Orders that a text names by their number, with one query. Only numbers of a project of this tenant
   * are answered (`COVID-19` is none); `title` null: locked for the present reader; `state` null: there is no such order.
   */
  async namedOrders(tenantId: string, words: string): Promise<Array<{ number: string; title: string | null; state: WorkOrderState | null }>> {
    const named = [...words.matchAll(/(?<![-\w])([a-z][a-z0-9]*)-([1-9]\d{0,14})(?![-\w])/giu)].map(([, prefix, no]) => ({ prefix: prefix!.toUpperCase(), no: no! }))
    if (!named.length) return []
    return this.rows(sql<{ number: string; title: string | null; state: WorkOrderState | null }>`
      SELECT DISTINCT named.prefix || '-' || named.no AS number, ${wordsFor('t', sql`t.title`, null)} AS title, CASE WHEN t.id IS NOT NULL THEN ${ORDER_STATE} END AS state
      FROM jsonb_to_recordset(${JSON.stringify(named)}::jsonb) AS named(prefix text, no bigint)
      JOIN initiative i ON i.tenant_id = ${tenantId}::uuid AND i.order_rules AND i.order_prefix = named.prefix
      LEFT JOIN task t ON t.tenant_id = i.tenant_id AND t.initiative_id = i.id AND t.order_no = named.no AND t.deleted_at IS NULL
      ${STATUS_JOIN} ORDER BY number`)
  }

  async listOrders(tenantId: string, projectId: string, query: WorkOrderQuery & OrderListOptions): Promise<WorkOrderPage> {
    await this.requireProject(tenantId, projectId)
    const pageSize = query.pageSize ?? PAGE_SIZE
    const filters: RawBuilder<unknown>[] = [sql`t.initiative_id = ${projectId}::uuid`]
    if (query.assigneeId) filters.push(sql`${query.assigneeId}::uuid IN (t.assigned_agent_id, t.assignee_user_profile_id)`)
    if (query.closedSince) filters.push(sql`t.closed_at >= ${query.closedSince}`)
    if (query.topic === 'none') filters.push(sql`t.work_topic_id IS NULL`)
    else if (query.topic && query.below === '1') {
      filters.push(sql`t.work_topic_id IN (
        WITH RECURSIVE ${places(tenantId)}
        SELECT place.id FROM place WHERE place.is_main_place AND ${query.topic}::uuid = ANY (place.path))`)
    } else if (query.topic) filters.push(sql`t.work_topic_id = ${query.topic}::uuid`)
    if (query.milestone === 'none') filters.push(sql`t.milestone_id IS NULL`)
    else if (query.milestone) filters.push(sql`t.milestone_id = ${query.milestone}::uuid`)
    if (query.state?.length) {
      const states = query.state.flatMap((state) => (state === 'closed' ? [...WORK_ORDER_CLOSED_STATES] : [state]))
      filters.push(sql`${ORDER_STATE} = ANY (${states}::text[])`)
    }
    if (query.tag) {
      filters.push(sql`EXISTS (SELECT 1 FROM task_tag x
        WHERE x.tenant_id = t.tenant_id AND x.task_id = t.id AND x.tag_id = ${query.tag}::uuid)`)
    }
    if (query.q) {
      const like = `%${query.q.replace(/[\\%_]/gu, (character) => `\\${character}`)}%`
      // Words an AI must not read do not answer its search either.
      const words = sql`(t.title ILIKE ${like} OR t.why ILIKE ${like} OR t.description ILIKE ${like} OR t.how ILIKE ${like})`
      filters.push(sql`(${readsAsAi() ? sql`(${words} AND NOT ${isLockedForAi('t')})` : words}
        OR (SELECT i.order_prefix FROM initiative i WHERE i.id = t.initiative_id AND i.tenant_id = t.tenant_id)
          || '-' || t.order_no ILIKE ${like})`)
    }
    const where = sql.join(filters, sql` AND `)
    const after = query.cursor ? decodeCursor(query.cursor) : undefined
    const [records, totals] = await Promise.all([
      this.orderRecords(tenantId, where, { limit: pageSize + 1, after }),
      this.rows(sql<{ total: number }>`SELECT count(*)::int AS total FROM task t ${STATUS_JOIN}
        WHERE t.tenant_id = ${tenantId}::uuid AND t.order_no IS NOT NULL AND t.deleted_at IS NULL AND (${where})`),
    ])
    const page = records.slice(0, pageSize)
    const briefs = query.texts && page.length ? await this.briefs(tenantId, page.map((record) => record.id)) : null
    return {
      items: page.map((record) => ({ ...toOrderRow(record), ...(briefs ? { brief: briefs.get(record.id)! } : {}) })),
      total: totals[0]!.total,
      nextCursor: records.length > pageSize ? encodeCursor(page.at(-1)!.cursor) : null,
    }
  }

  /** One statement for a whole page: what the cards of the Eingang show. */
  private async briefs(tenantId: string, orderIds: string[]): Promise<Map<string, WorkOrderBrief>> {
    const rows = await this.rows(sql<{ id: string; why: string | null; what: string | null; how: string | null; note: string | null
      cards: WorkOrderBrief['origin']['cards']; answerBody: string | null; answerAt: Date | null; checks: WorkOrderBrief['checks'] }>`
      SELECT t.id, t.why, t.description AS what, t.how, ${ORIGIN_NOTE} AS note, ${ORIGIN_CARDS} AS cards,
        answer.body AS "answerBody", answer.created_at AS "answerAt",
        (SELECT coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'text', c.text) ORDER BY c.sort_order, c.created_at, c.id), '[]')
          FROM task_acceptance_criterion c WHERE c.tenant_id = t.tenant_id AND c.task_id = t.id) AS checks
      FROM task t JOIN initiative i ON i.id = t.initiative_id AND i.tenant_id = t.tenant_id
      ${ownerAnswer()}
      WHERE t.tenant_id = ${tenantId}::uuid AND t.id = ANY (${orderIds}::uuid[])`)
    return new Map(rows.map(({ id, why, what, how, note, cards, answerBody, answerAt, checks }) =>
      [id, { why, what, how, origin: { note, cards }, answer: toAnswer(answerBody, answerAt), checks }]))
  }

  /** Everything open that is assigned to an employee, and the orders whose acceptance is his (`acceptanceTurns`). */
  async listEmployeeOrders(tenantId: string, employeeId: string, toAccept: readonly string[]): Promise<WorkOrderRow[]> {
    return (await this.orderRecords(tenantId, sql`t.outcome IS NULL
      AND (t.assigned_agent_id = ${employeeId}::uuid OR t.id = ANY (${[...toAccept]}::uuid[]))`)).map(toOrderRow)
  }

  async overview(tenantId: string, projectId: string, userId: string): Promise<WorkOverview> {
    const project = await this.requireProject(tenantId, projectId)
    const [viewer] = await this.rows(sql<{ id: string }>`SELECT id FROM user_profiles
      WHERE tenant_id = ${tenantId}::uuid AND user_id = ${userId}::uuid`)
    const [needsYou, running, known, topics, withoutTopic] = await Promise.all([
      viewer ? this.needsPerson(tenantId, project, viewer.id) : [],
      this.runsNow(tenantId, projectId),
      this.rows(sql<{ known: boolean; hidden: number }>`SELECT report.value IS NOT NULL OR EXISTS (
          SELECT 1 FROM agent_harness_session WHERE tenant_id = ${tenantId}::uuid AND raw_state IS DISTINCT FROM ${NAMED_BY_ITSELF}) AS known,
        coalesce((report.value->>'hidden')::int, 0) AS hidden
        FROM (SELECT 1) one LEFT JOIN tenant_settings report
          ON report.tenant_id = ${tenantId}::uuid AND report.key = ${SESSION_REPORT_KEY}`),
      this.topicNodes(tenantId, projectId),
      this.rows(sql<{ counts: WorkCounts }>`SELECT ${COUNTS} AS counts FROM (
        SELECT ${ORDER_STATE} AS state FROM task t ${STATUS_JOIN}
        WHERE t.tenant_id = ${tenantId}::uuid AND t.initiative_id = ${projectId}::uuid AND t.work_topic_id IS NULL
          AND t.order_no IS NOT NULL AND t.deleted_at IS NULL) orders`),
    ])
    return {
      project,
      needsYou,
      running,
      runningKnown: known[0]!.known,
      runningHidden: known[0]!.hidden,
      topics,
      withoutTopic: withoutTopic[0]!.counts,
    }
  }

  /** What waits for this person. Everything but "waiting for me" is a matter of the owner. */
  async needsPerson(tenantId: string, project: WorkProject, profileId: string): Promise<WorkNeedsYouItem[]> {
    const owner = sql.lit(project.owner.id === profileId)
    const rows = await this.rows(sql<Omit<WorkNeedsYouItem, 'since' | 'count'> & { since: Date | null; count: number | null }>`
      WITH orders AS (
        SELECT t.*, ${project.prefix}::text || '-' || t.order_no AS number, ${wordsFor('t', sql`t.title`)} AS words FROM task t
        WHERE t.tenant_id = ${tenantId}::uuid AND t.initiative_id = ${project.id}::uuid AND t.order_no IS NOT NULL
          AND t.closed_at IS NULL AND t.deleted_at IS NULL AND t.review_state IS DISTINCT FROM 'not_reviewed'
      ), found AS (
        SELECT 'accept' AS reason, 'order' AS kind, o.id, o.number, o.words AS title, o.updated_at AS since, NULL::int AS count
        FROM orders o
        WHERE ${owner} AND o.status = 'review' AND (SELECT ${NAMED_ACCEPTOR} FROM (SELECT o.*) t) IS NULL
        UNION ALL
        SELECT 'approve', 'project', ${project.id}::uuid, NULL, ${project.name}::text, min(t.closed_at), count(*)::int
        FROM task t WHERE ${owner} AND t.tenant_id = ${tenantId}::uuid AND t.initiative_id = ${project.id}::uuid
          AND t.order_no IS NOT NULL AND t.deleted_at IS NULL AND t.outcome = 'accepted' AND t.owner_release = 'pending'
        HAVING count(*) > 0
        UNION ALL
        SELECT 'waiting', 'order', o.id, o.number, o.words, o.waiting_since, NULL
        FROM orders o WHERE o.waiting_for_object_type = 'user_profile' AND o.waiting_for_object_id = ${profileId}::uuid
        UNION ALL
        SELECT 'question', 'order', o.id, o.number, o.words, min(a.created_at), count(*)::int
        FROM orders o
        JOIN agent_session s ON s.tenant_id = o.tenant_id AND s.source_entity_type = 'task' AND s.source_entity_id = o.id
        JOIN agent_session_ask a ON a.session_id = s.id AND a.tenant_id = o.tenant_id AND a.status = 'open'
        WHERE ${owner} GROUP BY o.id, o.number, o.words
        UNION ALL
        SELECT 'predecessor', 'order', o.id, o.number, o.words, min(p.closed_at), count(*)::int
        FROM orders o JOIN task_link l ON l.tenant_id = o.tenant_id AND l.task_id = o.id AND l.kind = 'after'
        JOIN task p ON p.id = l.other_task_id AND p.tenant_id = o.tenant_id
          AND p.outcome IS DISTINCT FROM 'accepted' AND (p.outcome IS NOT NULL OR p.deleted_at IS NOT NULL)
        WHERE ${owner} GROUP BY o.id, o.number, o.words
        UNION ALL
        SELECT 'release', 'milestone', d.id, NULL, d.title, min(o.created_at), count(*)::int
        FROM initiative_deliverable d JOIN orders o ON o.milestone_id = d.id
        WHERE ${owner} AND d.tenant_id = ${tenantId}::uuid AND d.released_at IS NULL AND d.status <> 'done'
        GROUP BY d.id, d.title
        UNION ALL
        SELECT 'release', 'topic', w.id, NULL, w.name, min(o.created_at), count(*)::int
        FROM work_topic w JOIN orders o ON o.work_topic_id = w.id
        WHERE ${owner} AND w.tenant_id = ${tenantId}::uuid AND w.released_at IS NULL AND w.archived_at IS NULL
          AND o.milestone_id IS NULL AND NOT o.is_incident
        GROUP BY w.id, w.name
        UNION ALL
        SELECT 'release', 'order', o.id, o.number, o.words, o.paused_at, NULL
        FROM orders o WHERE ${owner} AND o.control_state = 'paused' AND o.origin_kind = 'conversation' AND o.status IN ('backlog', 'todo')
        UNION ALL
        SELECT 'command', 'command', c.id, o.number, coalesce(o.words, c.body, c.kind), c.state_changed_at, NULL
        FROM agent_harness_command c LEFT JOIN orders o ON o.id = c.task_id
        WHERE ${owner} AND c.tenant_id = ${tenantId}::uuid AND c.state IN ('failed', 'unclear') AND c.settled_at IS NULL
          AND (c.task_id IS NULL OR o.id IS NOT NULL)
        UNION ALL
        SELECT 'session', 'session', h.id, o.number,
          concat_ws(': ', coalesce(a.display_name, a.name), coalesce(${wordsFor('o', sql`coalesce(h.activity_text, h.waiting_for)`)}, o.words)),
          h.state_changed_at, NULL
        FROM agent_harness_session h JOIN agent a ON a.id = h.agent_id AND a.tenant_id = h.tenant_id
        LEFT JOIN orders o ON o.id = h.current_task_id
        WHERE ${owner} AND h.tenant_id = ${tenantId}::uuid AND h.state = 'waiting_for_person' AND NOT ${SESSION_STALE}
          AND (h.current_task_id IS NULL OR o.id IS NOT NULL)
        UNION ALL
        SELECT 'inbox', 'project', ${project.id}::uuid, NULL, ${project.name}::text, min(t.created_at), count(*)::int
        FROM task t WHERE ${owner} AND t.tenant_id = ${tenantId}::uuid AND t.initiative_id = ${project.id}::uuid
          AND t.order_no IS NOT NULL AND t.closed_at IS NULL AND t.deleted_at IS NULL AND t.review_state = 'not_reviewed'
        HAVING count(*) > 0
      ) SELECT * FROM found ORDER BY (reason = 'inbox'), since NULLS LAST, id`)
    return rows.map(({ since, count, ...row }) => ({
      ...row,
      since: iso(since),
      ...(count === null ? {} : { count }),
    }))
  }

  /** Sessions that live or ended a moment ago. If nobody confirms them any more, none of them "runs". */
  private async runsNow(tenantId: string, projectId: string): Promise<WorkRunningItem[]> {
    const order = sql`CASE WHEN t.id IS NULL THEN NULL ELSE jsonb_build_object('id', t.id,
      'number', i.order_prefix || '-' || t.order_no, 'title', ${wordsFor('t', sql`t.title`)}) END`
    const rows = await this.rows(sql<Omit<WorkRunningItem, 'activityAt' | 'observedAt'> & {
      activityAt: Date | null
      observedAt: Date
    }>`SELECT * FROM (
      SELECT h.id, ${employee('a')} AS employee, ${order} AS "order", ${ref('w')} AS topic, ${wordsFor('t', sql`h.activity_text`, null)} AS activity,
        h.activity_at AS "activityAt", CASE WHEN ${SESSION_STALE} THEN 'unreachable' ELSE h.state END AS state,
        h.observed_at AS "observedAt"
      FROM agent_harness_session h JOIN agent a ON a.id = h.agent_id AND a.tenant_id = h.tenant_id
      LEFT JOIN task t ON t.id = h.current_task_id AND t.tenant_id = h.tenant_id AND t.order_no IS NOT NULL
      LEFT JOIN initiative i ON i.id = t.initiative_id AND i.tenant_id = t.tenant_id
      LEFT JOIN work_topic w ON w.id = coalesce(t.work_topic_id, h.work_topic_id) AND w.tenant_id = h.tenant_id
      WHERE h.tenant_id = ${tenantId}::uuid AND h.raw_state IS DISTINCT FROM ${NAMED_BY_ITSELF}
        AND (h.state <> 'ended' OR h.state_changed_at > now() - interval '3 hours')
        AND (t.id IS NULL OR t.initiative_id = ${projectId}::uuid)
      UNION ALL
      SELECT r.id, ${employee('a')}, ${order}, ${ref('w')}, NULL, NULL, 'running', r.updated_at
      FROM agent_session_run r JOIN agent_session x ON x.id = r.session_id AND x.tenant_id = r.tenant_id
      JOIN task t ON t.id = x.source_entity_id AND t.tenant_id = r.tenant_id AND t.order_no IS NOT NULL
      JOIN initiative i ON i.id = t.initiative_id AND i.tenant_id = t.tenant_id
      JOIN agent a ON a.id = x.agent_id AND a.tenant_id = r.tenant_id
      LEFT JOIN work_topic w ON w.id = t.work_topic_id AND w.tenant_id = r.tenant_id
      WHERE r.tenant_id = ${tenantId}::uuid AND r.finished_at IS NULL
        AND x.source_entity_type = 'task' AND t.initiative_id = ${projectId}::uuid
        -- Its session stands above with this order, or is gone. Another order of the same session (its subagents) is named here.
        AND NOT EXISTS (SELECT 1 FROM agent_harness_session h WHERE h.id = r.agent_harness_session_id AND h.tenant_id = r.tenant_id
          AND h.raw_state IS DISTINCT FROM ${NAMED_BY_ITSELF} AND (h.state = 'ended' OR h.current_task_id = t.id))
      ) sessions ORDER BY array_position(
        ARRAY['waiting_for_person', 'running', 'unreachable', 'unknown', 'idle', 'ended'], state),
        coalesce("activityAt", "observedAt") DESC, id`)
    return rows.map((row) => ({ ...row, activityAt: iso(row.activityAt), observedAt: isoRequired(row.observedAt) }))
  }

  private milestones(tenantId: string, where: RawBuilder<unknown>): Promise<WorkMilestone[]> {
    return this.rows(sql<Omit<WorkMilestone, 'currentAt'> & { currentAt: Date | null }>`
      SELECT d.id, d.title, d.description, ${ref('w')} AS topic, d.target_text AS target, d.current_text AS current,
        d.current_at AS "currentAt", coalesce(${person('u')}, ${employee('a')}) AS "currentBy",
        d.released_at IS NOT NULL AS released, d.status, d.due_date::text AS "dueDate", counts.value AS counts
      FROM initiative_deliverable d
      LEFT JOIN work_topic w ON w.id = d.work_topic_id AND w.tenant_id = d.tenant_id
      LEFT JOIN user_profiles u ON u.id = d.current_by_user_profile_id AND u.tenant_id = d.tenant_id
      LEFT JOIN agent a ON a.id = d.current_by_agent_id AND a.tenant_id = d.tenant_id
      CROSS JOIN LATERAL (SELECT ${COUNTS} AS value FROM (
        SELECT ${ORDER_STATE} AS state FROM task t ${STATUS_JOIN}
        WHERE t.tenant_id = d.tenant_id AND t.milestone_id = d.id AND t.order_no IS NOT NULL AND t.deleted_at IS NULL
      ) orders) counts
      WHERE d.tenant_id = ${tenantId}::uuid AND (${where})
      ORDER BY d.sort_order, d.created_at, d.id`).then((rows) =>
      rows.map((row) => ({ ...row, currentAt: iso(row.currentAt) })))
  }

  async getMilestone(tenantId: string, milestoneId: string): Promise<WorkMilestone> {
    const [milestone] = await this.milestones(tenantId, sql`d.id = ${milestoneId}::uuid`)
    if (!milestone) throw new WorkError('Milestone not found', 'WORK_MILESTONE_NOT_FOUND', 404)
    return milestone
  }

  async listMilestones(tenantId: string, projectId: string): Promise<WorkMilestone[]> {
    await this.requireProject(tenantId, projectId)
    return this.milestones(tenantId, sql`d.initiative_id = ${projectId}::uuid`)
  }

  async listStand(tenantId: string, topicId: string, latestOnly = false): Promise<WorkStand[]> {
    const rows = await this.rows(sql<Omit<WorkStand, 'at'> & { at: Date }>`
      SELECT s.version, s.body, coalesce(${person('u')}, ${employee('a')}) AS by, s.created_at AS at
      FROM work_topic_stand s
      LEFT JOIN user_profiles u ON u.id = s.written_by_user_profile_id AND u.tenant_id = s.tenant_id
      LEFT JOIN agent a ON a.id = s.written_by_agent_id AND a.tenant_id = s.tenant_id
      WHERE s.tenant_id = ${tenantId}::uuid AND s.work_topic_id = ${topicId}::uuid
      ORDER BY s.version DESC ${latestOnly ? sql`LIMIT 1` : sql``}`)
    return rows.map((row) => ({ ...row, at: isoRequired(row.at) }))
  }

  async requireTopic(tenantId: string, topicId: string): Promise<void> {
    const found = await this.rows(sql`SELECT 1 FROM work_topic
      WHERE tenant_id = ${tenantId}::uuid AND id = ${topicId}::uuid`)
    if (!found.length) throw new WorkError('Thema not found', 'WORK_TOPIC_NOT_FOUND', 404)
  }

  async getTopic(tenantId: string, topicId: string): Promise<WorkTopicDetail> {
    const [found] = await this.rows(sql<{
      description: string | null
      goal: string | null
      acceptor: WorkActor | null
      acceptorRule: AcceptorRule
      namesAcceptor: boolean
      ownRule: boolean | null
      topicRule: OwnerReleaseRule
      rowVersion: string
      tags: WorkRef[]
    }>`
      SELECT w.description, w.goal, ${employee('a')} AS acceptor, w.row_version AS "rowVersion",
        w.owner_release_required AS "ownRule", ${ownerReleaseRule(sql`w.tenant_id`, sql`w.id`)} AS "topicRule",
        rule.value AS "acceptorRule", w.acceptor_agent_id IS NOT NULL OR w.owner_accepts AS "namesAcceptor",
        (SELECT coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name) ORDER BY g.name), '[]')
          FROM work_topic_tag x JOIN tag g ON g.id = x.tag_id AND g.tenant_id = x.tenant_id
          WHERE x.tenant_id = w.tenant_id AND x.work_topic_id = w.id) AS tags
      FROM work_topic w CROSS JOIN LATERAL (SELECT ${acceptorRule(sql`w.tenant_id`, sql`w.id`)} AS value OFFSET 0) rule
      LEFT JOIN agent a ON a.id = (rule.value->>'agentId')::uuid AND a.tenant_id = w.tenant_id
      WHERE w.tenant_id = ${tenantId}::uuid AND w.id = ${topicId}::uuid`)
    if (!found) throw new WorkError('Thema not found', 'WORK_TOPIC_NOT_FOUND', 404)
    const { ownRule, topicRule, acceptorRule: accepts, namesAcceptor, ...head } = found
    const [nodes, topicPlaces, stand, milestones, orders, links, rules, knowledge] = await Promise.all([
      this.topicNodes(tenantId),
      this.topicPlaces(tenantId, topicId),
      this.listStand(tenantId, topicId, true),
      this.milestones(tenantId, sql`d.work_topic_id = ${topicId}::uuid`),
      this.orderRecords(tenantId, sql`t.work_topic_id = ${topicId}::uuid`, {
        sort: sql`(t.closed_at IS NOT NULL), (NOT t.is_incident), t.milestone_id NULLS FIRST, t.order_rank NULLS LAST, t.order_no`,
      }),
      this.freeLinks(tenantId, 'work_topic', topicId),
      readTopicRules(tenantId, topicId),
      this.knowledgeCount(tenantId, topicId),
    ])
    return {
      topic: {
        ...nodes.find((node) => node.id === topicId && node.isMainPlace)!,
        ...head,
        acceptorRule: { own: !namesAcceptor ? 'inherit' : accepts.agentId ? 'employee' : 'owner', topic: namesAcceptor ? null : accepts.topic },
        releaseRule: { own: ownRule, required: topicRule.required, topic: ownRule === null ? topicRule.topic : null },
        rowVersion: Number(head.rowVersion),
      },
      places: topicPlaces,
      stand: stand[0] ?? null,
      children: nodes.filter((node) => node.parentId === topicId),
      milestones,
      orders: orders.map(toOrderRow),
      links,
      rules,
      knowledge: { count: knowledge },
    }
  }

  private async topicPlaces(tenantId: string, topicId: string): Promise<WorkTopicPlace[]> {
    return this.rows(sql<WorkTopicPlace>`
      SELECT ${ref('p')} AS parent, l.is_main AS "isMain", (
        WITH RECURSIVE up AS (
          SELECT l.parent_topic_id AS id, 0 AS distance
          UNION ALL
          SELECT x.parent_topic_id, up.distance + 1 FROM up JOIN work_topic_link x
            ON x.tenant_id = ${tenantId}::uuid AND x.child_topic_id = up.id AND x.is_main
        ) SELECT array_agg(n.name ORDER BY up.distance DESC) FROM up
          JOIN work_topic n ON n.id = up.id AND n.tenant_id = ${tenantId}::uuid) AS path
      FROM work_topic_link l JOIN work_topic p ON p.id = l.parent_topic_id AND p.tenant_id = l.tenant_id
      WHERE l.tenant_id = ${tenantId}::uuid AND l.child_topic_id = ${topicId}::uuid
      ORDER BY l.is_main DESC, p.name, p.id`)
  }

  /** Free links of a Thema, an order (`task`) or a Meilenstein (`milestone`). Linked rules are read by `readTopicRules`. */
  async freeLinks(tenantId: string, objectType: string, objectId: string): Promise<WorkFreeLink[]> {
    // Titles only for objects every member of the tenant may read; the rest stays without a title.
    return this.rows(sql<WorkFreeLink>`
      SELECT x.id, x.type, x.direction, jsonb_build_object('type', x.object_type, 'id', x.object_id, 'title',
        CASE x.object_type
          WHEN 'work_topic' THEN (SELECT w.name FROM work_topic w WHERE w.tenant_id = ${tenantId}::uuid AND w.id = x.object_id)
          WHEN 'task' THEN (SELECT coalesce(i.order_prefix || '-' || t.order_no || ' ', '') || ${wordsFor('t', sql`t.title`)} FROM task t
            LEFT JOIN initiative i ON i.id = t.initiative_id AND i.tenant_id = t.tenant_id AND t.order_no IS NOT NULL
            WHERE t.tenant_id = ${tenantId}::uuid AND t.id = x.object_id AND t.deleted_at IS NULL)
          WHEN 'milestone' THEN (SELECT d.title FROM initiative_deliverable d
            WHERE d.tenant_id = ${tenantId}::uuid AND d.id = x.object_id)
          WHEN 'initiative' THEN (SELECT i.name FROM initiative i WHERE i.tenant_id = ${tenantId}::uuid AND i.id = x.object_id)
          WHEN 'dev_card' THEN (SELECT concat_ws(' ', o.source_external_id, x.metadata->>'title') FROM object_ref o
            WHERE o.tenant_id = ${tenantId}::uuid AND o.object_type = 'dev_card' AND o.object_id = x.object_id)
        END) AS object
      FROM (
        SELECT r.id, r.relationship_type AS type, r.metadata, r.created_at, 'out' AS direction,
          r.target_object_type AS object_type, r.target_object_id AS object_id
        FROM object_relationships r WHERE r.tenant_id = ${tenantId}::uuid AND r.workspace_id = ${tenantId}::uuid
          AND r.deleted_at IS NULL AND r.source_object_type = ${objectType} AND r.source_object_id = ${objectId}::uuid
          AND r.target_object_type <> 'atomic_unit'
        UNION ALL
        SELECT r.id, r.relationship_type, r.metadata, r.created_at, 'in', r.source_object_type, r.source_object_id
        FROM object_relationships r WHERE r.tenant_id = ${tenantId}::uuid AND r.workspace_id = ${tenantId}::uuid
          AND r.deleted_at IS NULL AND r.target_object_type = ${objectType} AND r.target_object_id = ${objectId}::uuid
      ) x ORDER BY x.created_at, x.id`)
  }

  /** Units about the Thema, its milestones and orders, and about old cards mapped to one of them. */
  private async knowledgeCount(tenantId: string, topicId: string): Promise<number> {
    const [row] = await this.rows(sql<{ count: number }>`
      WITH object AS (
        SELECT 'work_topic' AS object_type, ${topicId}::uuid AS object_id
        UNION ALL
        SELECT 'task', id FROM task WHERE tenant_id = ${tenantId}::uuid AND work_topic_id = ${topicId}::uuid
          AND order_no IS NOT NULL
        UNION ALL
        SELECT 'milestone', id FROM initiative_deliverable
        WHERE tenant_id = ${tenantId}::uuid AND work_topic_id = ${topicId}::uuid
      ), card AS (
        SELECT r.source_object_type AS object_type, r.source_object_id AS object_id FROM object
        JOIN object_relationships r ON r.tenant_id = ${tenantId}::uuid AND r.workspace_id = ${tenantId}::uuid
          AND r.deleted_at IS NULL AND r.source_object_type = 'dev_card' AND r.relationship_type = 'converted_to'
          AND r.target_object_type = object.object_type AND r.target_object_id = object.object_id
      ), found AS (
        SELECT o.id FROM (SELECT * FROM object UNION SELECT * FROM card) x
        JOIN object_ref o ON o.tenant_id = ${tenantId}::uuid AND o.object_id = x.object_id
          AND o.object_type = CASE x.object_type WHEN 'milestone' THEN 'initiative_deliverable' ELSE x.object_type END
      )
      SELECT count(*)::int AS count FROM (
        SELECT u.id FROM found JOIN atomic_unit u ON u.tenant_id = ${tenantId}::uuid AND u.subject_object_ref_id = found.id
        UNION
        SELECT l.unit_id FROM found JOIN atomic_unit_object_link l
          ON l.tenant_id = ${tenantId}::uuid AND l.object_ref_id = found.id
      ) unit`)
    return row!.count
  }

  async getOrder(tenantId: string, orderId: string): Promise<WorkOrderDetail> {
    await assertReadableHere(this.injectedDb ?? getDatabase(), tenantId, orderId)
    const [record] = await this.orderRecords(tenantId, sql`t.id = ${orderId}::uuid`)
    if (!record) throw new WorkError('Order not found', 'WORK_ORDER_NOT_FOUND', 404)
    const [[head], checks, links, attempts, events] = await Promise.all([
      this.rows(sql<Omit<WorkOrderDetail['order'], keyof WorkOrderRow | 'closedAt' | 'createdAt' | 'answer' | 'releaseRule'> & {
        ownRule: boolean | null
        topicRule: OwnerReleaseRule
        closedAt: Date | null
        createdAt: Date
        answerBody: string | null
        answerAt: Date | null
      }>`
        SELECT ${ref('i')} AS project, t.board_id AS "boardId", t.why, t.description AS what, t.how,
          t.session_mode AS "sessionMode", t.acceptance_by AS "acceptanceBy", t.acceptor_agent_id AS "acceptorAgentId",
          -- Who accepts in the end: the employee named here or at the Thema, else the owner. Never who builds it.
          CASE WHEN acceptor.id IS NULL THEN ${person('ou')} ELSE ${employee('acceptor')} END AS acceptor,
          t.owner_release_required AS "ownRule", ${ownerReleaseRule(sql`t.tenant_id`, sql`t.work_topic_id`)} AS "topicRule",
          t.fields_locked_at IS NOT NULL AS "fieldsLocked", t.closed_reason AS "closedReason", t.closed_at AS "closedAt",
          coalesce(${person('cu')}, ${employee('ca')}) AS "createdBy", t.created_at AS "createdAt",
          jsonb_build_object('note', ${ORIGIN_NOTE}, 'cards', ${ORIGIN_CARDS},
            'chat', CASE WHEN t.origin_kind = 'conversation' AND t.origin_ref IS NOT NULL THEN jsonb_build_object('id', t.origin_ref, 'words', (
              SELECT substr(c.body, length(${ORDERED_IN_CHAT}) + 1) FROM task_comment c
              WHERE ${HOLDS_ORDERED_WORDS} LIMIT 1)) END) AS origin,
          answer.body AS "answerBody", answer.created_at AS "answerAt"
        FROM task t JOIN initiative i ON i.id = t.initiative_id AND i.tenant_id = t.tenant_id
        LEFT JOIN agent acceptor ON acceptor.id = ${NAMED_ACCEPTOR} AND acceptor.tenant_id = t.tenant_id
        LEFT JOIN user_profiles ou ON ou.id = i.owner_user_profile_id AND ou.tenant_id = t.tenant_id
        LEFT JOIN user_profiles cu ON cu.id = t.created_by_user_profile_id AND cu.tenant_id = t.tenant_id
        LEFT JOIN agent ca ON ca.id = t.created_by_agent_id AND ca.tenant_id = t.tenant_id
        ${ownerAnswer()}
        WHERE t.tenant_id = ${tenantId}::uuid AND t.id = ${orderId}::uuid`),
      this.rows(sql<Omit<WorkOrderCheck, 'evidence'> & {
        evidenceText: string | null
        evidenceUrl: string | null
        by: WorkActor | null
        at: Date | null
      }>`
        SELECT c.id, c.text, c.met, c.unmet_state AS "unmetState", c.verdict_note AS note, c.evidence_text AS "evidenceText",
          c.evidence_url AS "evidenceUrl", coalesce(${person('u')}, ${employee('a')}) AS by, c.evidence_at AS at
        FROM task_acceptance_criterion c
        LEFT JOIN user_profiles u ON u.id = c.evidence_by_user_profile_id AND u.tenant_id = c.tenant_id
        LEFT JOIN agent a ON a.id = c.evidence_by_agent_id AND a.tenant_id = c.tenant_id
        WHERE c.tenant_id = ${tenantId}::uuid AND c.task_id = ${orderId}::uuid
        ORDER BY c.sort_order, c.created_at, c.id`),
      this.rows(sql<WorkOrderLink>`
        SELECT x.direction || ':' || x.kind || ':' || t.id AS id, x.kind, x.direction, x."afterRelease", jsonb_build_object('id', t.id,
          'number', i.order_prefix || '-' || t.order_no, 'title', ${wordsFor('t', sql`t.title`)}, 'state', ${ORDER_STATE}) AS "order"
        FROM (
          SELECT 'out' AS direction, kind, other_task_id AS id, created_at, after_owner_release AS "afterRelease" FROM task_link
          WHERE tenant_id = ${tenantId}::uuid AND task_id = ${orderId}::uuid
          UNION ALL
          SELECT 'in', kind, task_id, created_at, after_owner_release FROM task_link
          WHERE tenant_id = ${tenantId}::uuid AND other_task_id = ${orderId}::uuid
        ) x JOIN task t ON t.id = x.id AND t.tenant_id = ${tenantId}::uuid AND t.order_no IS NOT NULL
        JOIN initiative i ON i.id = t.initiative_id AND i.tenant_id = t.tenant_id ${STATUS_JOIN}
        ORDER BY x.created_at, t.order_no`),
      this.rows(sql<Omit<WorkOrderAttempt, 'startedAt' | 'finishedAt'> & { startedAt: Date; finishedAt: Date | null }>`
        SELECT r.id, r.run_purpose AS purpose, ${employee('a')} AS employee, r.session_decision AS decision,
          r.session_reason AS reason, r.started_at AS "startedAt", r.finished_at AS "finishedAt",
          CASE WHEN r.finished_at IS NULL THEN 'running' WHEN r.error_json IS NOT NULL THEN 'failed' ELSE 'finished' END AS state
        FROM agent_session x JOIN agent_session_run r ON r.session_id = x.id AND r.tenant_id = x.tenant_id
        JOIN agent a ON a.id = x.agent_id AND a.tenant_id = x.tenant_id
        WHERE x.tenant_id = ${tenantId}::uuid AND x.source_entity_type = 'task' AND x.source_entity_id = ${orderId}::uuid
        ORDER BY r.started_at DESC, r.id`),
      this.rows(sql<RunEvent>`
        SELECT v.order_verdict->>'result' AS result, v.decision, v.releases, v.by, v.decided_at AS at, v.reason,
          coalesce(v.order_verdict->'checks', '[]') AS checks, v.agent_session_run_id AS "runId"
        FROM (${verdictsOf(sql`${tenantId}::uuid`, sql`${orderId}::uuid`)}) v
        UNION ALL
        SELECT 'handed_over', NULL, false, coalesce(${employee('a')}, ${person('u')}), h.created_at, NULL, '[]', h.agent_session_run_id
        FROM task_result h LEFT JOIN agent a ON a.id = h.created_by_agent_id AND a.tenant_id = h.tenant_id
        LEFT JOIN user_profiles u ON u.id = h.created_by_user_profile_id AND u.tenant_id = h.tenant_id
        WHERE h.tenant_id = ${tenantId}::uuid AND h.task_id = ${orderId}::uuid AND h.status = 'final' AND h.deleted_at IS NULL
        ORDER BY at`),
    ])
    const { answerBody, answerAt, ownRule, topicRule, ...fields } = head!
    return {
      order: {
        ...toOrderRow(record),
        ...fields,
        releaseRule: { own: ownRule, required: ownRule ?? topicRule.required, topic: ownRule === null ? topicRule.topic : null },
        closedAt: iso(fields.closedAt),
        createdAt: isoRequired(fields.createdAt),
        answer: toAnswer(answerBody, answerAt),
      },
      checks: checks.map(({ evidenceText, evidenceUrl, by, at, ...check }) => ({
        ...check,
        evidence: evidenceText || evidenceUrl ? { text: evidenceText, url: evidenceUrl, by, at: iso(at) } : null,
      })),
      links,
      attempts: attempts.map((attempt) => ({
        ...attempt,
        startedAt: isoRequired(attempt.startedAt),
        finishedAt: iso(attempt.finishedAt),
      })),
      runs: orderRuns(events, attempts, record.run),
    }
  }
}

interface RunEvent {
  result: WorkOrderVerdict['result'] | 'handed_over' | null
  decision: 'accepted' | 'rejected' | 'revoked' | null
  releases: boolean
  by: WorkActor | null
  at: Date
  reason: string | null
  checks: WorkOrderVerdict['checks']
  runId: string | null
}

/** Verdicts and hand-overs in the order they happened, put together to one entry per run, newest first. */
function orderRuns(events: RunEvent[], attempts: ReadonlyArray<Pick<WorkOrderAttempt, 'id' | 'purpose' | 'employee'>>, current: number): WorkOrderRun[] {
  const builderOf = (runId: string | null) => attempts.find((attempt) => attempt.id === runId)?.employee ?? null
  const empty = (number: number): WorkOrderRun => ({ number, builtBy: null, handedOverAt: null, verdict: null, release: null })
  const runs = [empty(1)]
  for (const event of events) {
    const run = runs.at(-1)!
    if (event.result === 'handed_over') {
      Object.assign(run, { builtBy: event.by ?? builderOf(event.runId), handedOverAt: isoRequired(event.at) })
      continue
    }
    const verdict: WorkOrderVerdict = {
      // Without its own word (accepted before 24.12.2026) the decision and its author say it.
      result: event.result ?? (event.decision === 'rejected' ? 'returned' : event.releases ? 'released' : 'accepted'),
      by: event.by, at: isoRequired(event.at), reason: event.reason, checks: event.checks,
    }
    run.builtBy ??= builderOf(event.runId)
    // After an acceptance comes the word of the owner; without one his word is the verdict.
    if (run.verdict) run.release = verdict
    else run.verdict = verdict
    if (event.decision !== 'accepted') runs.push(empty(run.number + 1))
  }
  // A faulty order has ended; its next run begins only when somebody opens it again.
  if (runs.at(-1)!.number > current) runs.pop()
  const last = runs.at(-1)!
  // The run that goes on: whoever works on it now, as soon as somebody does.
  if (!last.verdict && !last.builtBy) last.builtBy = attempts.find((attempt) => attempt.purpose !== 'acceptance')?.employee ?? null
  return runs.filter((run) => run.builtBy || run.verdict || run.number > 1).reverse()
}

export const workReadService = new WorkReadService()
