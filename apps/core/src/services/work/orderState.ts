import { sql, type RawBuilder } from 'kysely'
import type { WorkActor, WorkOrderState } from '@sara/contracts'

/**
 * What state an order is in, who accepts it, and whether the owner still has to release it: said
 * here once, as SQL over stored facts. Lists, Kanban, overview, tree, filters, the door and the
 * start rule all ask here, so they cannot disagree. Aliases: `t` task, `s` its board status, `w`
 * its main Thema, `checking` who accepts it right now.
 *
 * `checking` is a join and not a question inside ORDER_STATE: that expression stands several times
 * in one statement, and every copy would be planned again with the row rules of both tables. A
 * silent acceptance is ended by the sweep; then nobody checks.
 */
export const STATUS_JOIN = sql`LEFT JOIN task_board_status s
  ON s.tenant_id = t.tenant_id AND s.board_id = t.board_id AND s.id = t.status_id
  LEFT JOIN LATERAL (SELECT x.agent_id FROM agent_session x
    JOIN agent_session_run r ON r.session_id = x.id AND r.tenant_id = x.tenant_id
    WHERE x.tenant_id = t.tenant_id AND x.source_entity_type = 'task' AND x.source_entity_id = t.id
      AND r.run_purpose = 'acceptance' AND r.finished_at IS NULL
    ORDER BY r.started_at DESC LIMIT 1) checking ON t.status = 'review'`

/** `p`: alias of user_profiles. */
export const person = (p: string) => sql<WorkActor | null>`CASE WHEN ${sql.ref(`${p}.id`)} IS NULL THEN NULL ELSE
  jsonb_build_object('kind', 'person', 'id', ${sql.ref(`${p}.id`)}, 'name', coalesce(
    nullif(btrim(${sql.ref(`${p}.display_name`)}), ''), nullif(btrim(${sql.ref(`${p}.full_name`)}), ''),
    ${sql.ref(`${p}.email`)}, '')) END`
/** `a`: alias of agent. */
export const employee = (a: string) => sql<WorkActor | null>`CASE WHEN ${sql.ref(`${a}.id`)} IS NULL THEN NULL ELSE
  jsonb_build_object('kind', 'employee', 'id', ${sql.ref(`${a}.id`)}, 'name', coalesce(
    nullif(btrim(${sql.ref(`${a}.display_name`)}), ''), ${sql.ref(`${a}.name`)}),
    'harness', ${sql.ref(`${a}.harness`)}) END`

/** The runs of an order, as `x` (session) and `r` (run). */
const RUNS = sql`agent_session x JOIN agent_session_run r ON r.session_id = x.id AND r.tenant_id = x.tenant_id
  WHERE x.tenant_id = t.tenant_id AND x.source_entity_type = 'task' AND x.source_entity_id = t.id`

/** An acceptance that has neither ended with a verdict nor been taken back; also one that is silent or waits. */
export const ACCEPTANCE_GOES_ON = sql<boolean>`(r.run_purpose = 'acceptance'
  AND (r.stop_reason IS NULL OR r.stop_reason NOT IN ('verdict', 'withdrawn')))`

export const ORDER_STATE = sql<WorkOrderState>`CASE
  WHEN t.outcome = 'accepted' THEN CASE WHEN t.owner_release = 'pending' THEN 'accepted' ELSE 'finished' END
  WHEN t.outcome IS NOT NULL THEN t.outcome
  WHEN t.review_state = 'not_reviewed' THEN 'inbox'
  WHEN s.status_group = 'waiting' OR t.waiting_for_object_id IS NOT NULL THEN 'waiting'
  WHEN t.status = 'review' THEN CASE WHEN checking.agent_id IS NOT NULL THEN 'in_acceptance' ELSE 'in_review' END
  WHEN t.status = 'in_progress' THEN 'in_progress'
  ELSE 'open' END`

/** The answer of a Thema, else of its main parent, and so on up. `topic` has answered; null = nobody did. */
const nearestAnswer = (tenantId: RawBuilder<unknown>, topicId: RawBuilder<unknown>, answer: (topic: string) => RawBuilder<unknown>) => sql`(
  WITH RECURSIVE up AS (
    SELECT top.id, top.name, ${answer('top')} AS answer, 0 AS distance FROM work_topic top
    WHERE top.tenant_id = ${tenantId} AND top.id = ${topicId}
    UNION ALL
    SELECT above.id, above.name, ${answer('above')}, up.distance + 1
    FROM up JOIN work_topic_link place ON place.tenant_id = ${tenantId} AND place.child_topic_id = up.id AND place.is_main
    JOIN work_topic above ON above.id = place.parent_topic_id AND above.tenant_id = place.tenant_id
    WHERE up.answer IS NULL
  ) SELECT up.answer || jsonb_build_object('topic', jsonb_build_object('id', up.id, 'name', up.name))
    FROM up WHERE up.answer IS NOT NULL ORDER BY up.distance LIMIT 1)`

/** `agentId` null: the owner accepts himself, by his own word at `topic`, or because nobody is named (`topic` null). */
export interface AcceptorRule { agentId: string | null; topic: { id: string; name: string } | null }
export const acceptorRule = (tenantId: RawBuilder<unknown>, topicId: RawBuilder<unknown>) => sql<AcceptorRule>`coalesce(
  ${nearestAnswer(tenantId, topicId, (topic) => sql`CASE WHEN ${sql.ref(`${topic}.acceptor_agent_id`)} IS NOT NULL OR ${sql.ref(`${topic}.owner_accepts`)}
    THEN jsonb_build_object('agentId', ${sql.ref(`${topic}.acceptor_agent_id`)}) END`)}, '{"agentId": null, "topic": null}')`

/** The employee named to accept, at the order, at its main Thema or above it; NULL = the owner. */
export const NAMED_ACCEPTOR = sql<string | null>`CASE t.acceptance_by WHEN 'employee' THEN t.acceptor_agent_id
  WHEN 'inherit' THEN (${acceptorRule(sql`t.tenant_id`, sql`t.work_topic_id`)}->>'agentId')::uuid END`

/** Does this order hold back a successor? `p`: the predecessor, `l`: the link of kind `after`. */
export const HOLDS_BACK = sql<boolean>`(p.outcome IS DISTINCT FROM 'accepted'
  OR (l.after_owner_release AND p.owner_release IS NOT DISTINCT FROM 'pending'))`

export interface OwnerReleaseRule { required: boolean; topic: { id: string; name: string } | null }

/**
 * What a Thema says about the release by the owner: its own answer, else that of its main parent,
 * and so on up. `topic` is the Thema that answered; null = nobody did, and then it is needed.
 */
export const ownerReleaseRule = (tenantId: RawBuilder<unknown>, topicId: RawBuilder<unknown>) => sql<OwnerReleaseRule>`coalesce(
  ${nearestAnswer(tenantId, topicId, (topic) => sql`CASE WHEN ${sql.ref(`${topic}.owner_release_required`)} IS NOT NULL
    THEN jsonb_build_object('required', ${sql.ref(`${topic}.owner_release_required`)}) END`)}, '{"required": true, "topic": null}')`

/** Must the owner still look after an employee has accepted this order? */
export const OWNER_RELEASE_REQUIRED = sql<boolean>`coalesce(t.owner_release_required,
  (${ownerReleaseRule(sql`t.tenant_id`, sql`t.work_topic_id`)}->>'required')::boolean)`
