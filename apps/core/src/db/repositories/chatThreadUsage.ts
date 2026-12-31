import type { ChatThreadUsage } from '@sara/contracts'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../config/database'
import { copiedIn } from '../operations/copiedMessages'
import { chatThreadReadableBy } from '../../services/ProactivePrivacy'
import { chatNoteHeadCountQuery } from './atomicUnitSmallLists'

export interface ThreadAttempt {
  run_id: string | null
  workload: string
  runtime_key: string
  resolved_provider: string
  protocol: string
  resolved_model: string
  reported_model: string | null
  started_at: string
  ended_at: string | null
  latency_ms: number | null
  retry_number: number
  terminal_status: string | null
  usage_quality: 'provider_reported' | 'estimated' | 'unknown' | null
  input_tokens: number | null
  cached_input_tokens: number | null
  cache_write_input_tokens: number | null
  output_tokens: number | null
  reasoning_tokens: number | null
  total_tokens: number | null
  audio_input_tokens: number | null
  audio_output_tokens: number | null
  prices: ChatThreadUsage['breakdown'][number]['price_tiers'] | null
}

type Run = {
  id: string
  model_id: string | null
  context_budget: unknown
  started_at: string
  finished_at: string | null
}
export interface OverviewRow {
  links_from_start: boolean
  copied_history: boolean
  recording_started_after_creation: Date | null
  first_run_at: Date | null
  last_run_at: Date | null
  latest: (Run & { answered_by: unknown }) | null
  current_run: Run | null
  attempts: ThreadAttempt[] | null
  turns: ChatThreadUsage['turns']
  compacts: ChatThreadUsage['compacts']['events'] | null
  tools: ChatThreadUsage['tools']
  files: number
  notebook_count: number
}

/** Both reply details and the menu prefer the recorded final answer in this exact session. */
type AnswerKey = string | RawBuilder<string>
export function runAnswerQuery(db: Kysely<Database>, tenantId: string, run: {
  id: AnswerKey; session_id: AnswerKey; source_entity_id: AnswerKey
}) {
  return db.selectFrom('chat_messages as answer')
    .leftJoin('chat_turn as turn', join => join.on('turn.tenant_id', '=', tenantId)
      .onRef('turn.id', '=', 'answer.chat_turn_id').onRef('turn.thread_id', '=', 'answer.thread_id'))
    .where('answer.thread_id', '=', run.source_entity_id).where('answer.agent_session_run_id', '=', run.id)
    .where('answer.agent_session_id', '=', run.session_id)
    .where('answer.role', '=', 'assistant').where('answer.semantic_type', '=', 'plain')
    .where('answer.deleted_at', 'is', null)
    .orderBy(sql<boolean>`(turn.final_message_id IS NOT DISTINCT FROM answer.id)`, 'desc')
    .orderBy('answer.created_at', 'desc').orderBy('answer.id', 'desc').limit(1)
}

/** One authorized snapshot. Copied messages never import the original session or its charges.
 * A thread ID takes precedence over a message ID. Only unbound attempts need the run index. */
export function threadUsageQuery(db: Kysely<Database>, tenantId: string, threadId: string, userId: string, member: boolean) {
  const answer = runAnswerQuery(db, tenantId, {
    id: sql<string>`r.id`, session_id: sql<string>`r.session_id`, source_entity_id: sql<string>`t.id`,
  }).select(sql<unknown>`answer.message_params->'answered_by'`.as('receipt'))
  const notebook = chatNoteHeadCountQuery(db, tenantId, sql<string>`subject.id`)
  return sql<OverviewRow>`
    WITH readable AS MATERIALIZED (
      SELECT t.id, t.tenant_id, t.owner_user_id, t.is_archived, t.created_at, t.usage_links_from_start FROM chat_threads t
      WHERE t.id = ${threadId}::uuid AND t.tenant_id = ${tenantId}::uuid AND ${chatThreadReadableBy('t', userId)}
    ), messages AS MATERIALIZED (
      SELECT m.id, m.deleted_at, m.created_at, m.role, m.semantic_type, m.superseded_by_message_id, m.agent_session_run_id,
        ${copiedIn(sql`m`, sql`t.created_at`)} AS copied
      FROM readable t JOIN chat_messages m ON m.thread_id = t.id
    ), runs AS MATERIALIZED (
      SELECT r.id, r.session_id, r.started_at, r.finished_at,
        r.agent_loop_version <> 'chat-memory-pass.s2f.v1' AND r.execution_mode <> 'shadow' AS main
      FROM readable t JOIN agent_session s ON s.tenant_id = t.tenant_id
        AND s.source_entity_type = 'chat_thread' AND s.source_entity_id = t.id
      JOIN agent_session_run r ON r.tenant_id = t.tenant_id AND r.session_id = s.id
    ), candidates AS MATERIALIZED (
      SELECT a.id, coalesce(a.run_id, a.chat_origin_run_id) AS run_id, a.workload, a.runtime_key, a.resolved_provider, a.protocol,
        a.resolved_model, a.started_at, a.retry_number
      FROM ai_provider_attempt a
      WHERE a.tenant_id = ${tenantId}::uuid AND a.protocol <> 'provider_control_plane'
        AND coalesce(a.thread_id, a.message_id) IS NOT NULL
        AND coalesce(a.thread_id, a.message_id) = ANY(ARRAY(
          SELECT id::text FROM readable UNION ALL SELECT id::text FROM messages))
        AND CASE WHEN a.thread_id IS NULL THEN a.message_id IN (SELECT id::text FROM messages)
          ELSE a.thread_id = (SELECT id::text FROM readable) END
      UNION ALL
      SELECT a.id, a.run_id, a.workload, a.runtime_key, a.resolved_provider, a.protocol,
        a.resolved_model, a.started_at, a.retry_number
      FROM runs r CROSS JOIN LATERAL (
        SELECT id, coalesce(run_id, chat_origin_run_id) AS run_id, workload, runtime_key, resolved_provider, protocol, resolved_model, started_at,
          retry_number, message_id FROM ai_provider_attempt
        WHERE tenant_id = ${tenantId}::uuid AND (run_id = r.id::text OR chat_origin_run_id = r.id::text) AND thread_id IS NULL
          AND protocol <> 'provider_control_plane' OFFSET 0
      ) a
      WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.id::text = a.message_id)
    ), last_answer AS (
      SELECT r.id FROM runs r WHERE r.id = (
        SELECT m.agent_session_run_id FROM messages m
        WHERE m.deleted_at IS NULL AND m.role = 'assistant' AND m.semantic_type = 'plain' AND m.superseded_by_message_id IS NULL
          AND m.agent_session_run_id IS NOT NULL
        ORDER BY m.created_at DESC, m.id DESC LIMIT 1
      )
    ), last_request AS (
      SELECT r.id FROM runs r WHERE r.main AND r.id::text = (
        SELECT a.run_id FROM candidates a
        WHERE a.runtime_key = 'canonical_agent.chat' AND a.workload <> 'chat.memory_pass'
          AND a.run_id = ANY(ARRAY(SELECT id::text FROM runs WHERE main))
        ORDER BY a.started_at DESC, a.id DESC LIMIT 1
      )
    )
    SELECT
      t.usage_links_from_start IS TRUE AS links_from_start,
      EXISTS (SELECT 1 FROM messages WHERE copied) AS copied_history,
      CASE WHEN t.usage_links_from_start IS NOT TRUE THEN (
        SELECT min(a.started_at) FROM ai_provider_attempt a
        WHERE a.tenant_id = t.tenant_id HAVING min(a.started_at) > t.created_at
      ) END AS recording_started_after_creation,
      (SELECT min(started_at) FROM runs WHERE main) AS first_run_at,
      (SELECT max(started_at) FROM runs WHERE main) AS last_run_at,
      (SELECT json_build_object('id', r.id, 'model_id', r.model_id,
        'context_budget', r.tool_scope_snapshot_json->'context_budget',
        'started_at', r.started_at, 'finished_at', r.finished_at,
        'answered_by', (${answer}))
        FROM last_answer l JOIN agent_session_run r ON r.id = l.id AND r.tenant_id = t.tenant_id) AS latest,
      (SELECT json_build_object('id', r.id, 'model_id', r.model_id,
        'context_budget', r.tool_scope_snapshot_json->'context_budget',
        'started_at', r.started_at, 'finished_at', r.finished_at)
        FROM last_request l JOIN agent_session_run r ON r.id = l.id AND r.tenant_id = t.tenant_id) AS current_run,
      (SELECT json_agg(detail ORDER BY detail.started_at, detail.id) FROM (
        SELECT a.*, o.reported_model, o.terminal_status, o.usage_quality, o.ended_at, o.latency_ms, o.input_tokens,
          o.cached_input_tokens, o.cache_write_input_tokens, o.output_tokens, o.reasoning_tokens,
          o.audio_input_tokens, o.audio_output_tokens, o.total_tokens,
          (SELECT json_agg(price ORDER BY price.sku, price.unit, price.event_type, price.price_version_id)
            FROM (SELECT e.sku, e.unit, e.currency, e.event_type, e.quantity::text, e.price_version_id,
                p.rate_micros::text, e.amount_micros::text,
                p.prompt_tokens_min::text, p.prompt_tokens_max::text, p.unit_quantity::text
              FROM ai_usage_cost_event e LEFT JOIN ai_pricing_version p ON p.id = e.price_version_id
                AND (p.tenant_id IS NULL OR p.tenant_id = t.tenant_id)
              WHERE e.tenant_id = t.tenant_id AND e.attempt_id = a.id) price) AS prices
        FROM candidates a LEFT JOIN ai_provider_attempt_outcome o ON o.attempt_id = a.id AND o.tenant_id = t.tenant_id
      ) detail) AS attempts,
      (SELECT json_build_object('total', count(*), 'answered', count(*) FILTER (WHERE status = 'completed'),
        'failed', count(*) FILTER (WHERE status = 'failed'), 'stopped', count(*) FILTER (WHERE status = 'cancelled'),
        'ongoing', count(*) FILTER (WHERE status NOT IN ('completed','failed','cancelled')),
        'first_start', min(created_at), 'last_end', max(completed_at))
        FROM chat_turn WHERE tenant_id = t.tenant_id AND thread_id = t.id) AS turns,
      (SELECT json_agg(json_build_object('occurred_at', coalesce(e.occurred_at, e.created_at),
          'tokens_before', CASE WHEN e.event_payload->>'size_unit' = 'estimated_tokens'
            AND e.event_payload->>'size_before' ~ '^[0-9]+$' THEN (e.event_payload->>'size_before')::bigint END,
          'tokens_after', CASE WHEN e.event_payload->>'size_unit' = 'estimated_tokens'
            AND e.event_payload->>'size_after' ~ '^[0-9]+$' THEN (e.event_payload->>'size_after')::bigint END,
          'size_counting_source', CASE WHEN e.event_payload->>'size_unit' = 'estimated_tokens' THEN 'estimate' END)
          ORDER BY e.created_at, e.id)
        FROM runs r JOIN agent_session_event e ON e.tenant_id = t.tenant_id AND e.session_id = r.session_id
          AND e.run_id = r.id AND e.event_type = 'harness.intervention'
        WHERE e.event_payload->>'kind' = 'compaction') AS compacts,
      (SELECT json_build_object('calls', count(*),
        'failed', count(*) FILTER (WHERE s.status = 'failed' OR s.result_status = 'error'))
        FROM runs r JOIN agent_session_step s ON s.run_id = r.id AND s.tenant_id = t.tenant_id
        WHERE s.handler_kind <> 'runtime_meta') AS tools,
      (SELECT count(*)::int FROM messages m JOIN chat_message_attachments f
        ON f.tenant_id = t.tenant_id AND f.message_id = m.id AND f.type = 'asset' WHERE m.deleted_at IS NULL) AS files,
      coalesce((SELECT (${notebook}) FROM object_ref subject
        WHERE ${member} AND t.owner_user_id = ${userId}::uuid AND NOT t.is_archived
          AND subject.tenant_id = t.tenant_id AND subject.object_type = 'chat_thread' AND subject.object_id = t.id
          AND subject.deleted_at IS NULL AND NOT subject.no_ai_usage), 0)::int AS notebook_count
    FROM readable t
  `
}
