// Where stored knowledge comes from, for a list that is about something else. The rule itself lives with the
// chat memory: a statement from test material is not the user's, and an earlier SARA answer is not evidence.
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../config/database'
import { readKnowledge, withPointVisibility } from '../../db/repositories/knowledgeRead'
import { readableChatMemoryMessages } from '../../db/repositories/atomicUnitContext'
import { chatSenderCutoffQuery } from '../chat/ChatMessageSender'
import { TENANT_WORKSPACE_KEY } from '../atomic-units/AtomicUnitStoreDomain'

export type KnowledgeOrigin = { test: boolean; saraNote: boolean; /** The guest who said it. */ guest?: string }

type Scope = { tenantId: string; userId: string }
export type KnowledgeOriginData = {
  runs: { run_id: string; message_id: string }[]
  messages: {
    id: string; tenant_id: string; owner_user_id: string | null; title: string | null; category: string | null
    role: string; semantic_type: string | null; created_at: Date; message_params: unknown; confirmation_text: null
  }[]
  cutoff: string | null
}

export function originRunMessages(tenantId: string, ids: RawBuilder<unknown>) {
  return sql<{ run_id: string; message_id: string }>`
    SELECT run.id AS run_id, message.id AS message_id
    FROM public.agent_session_run run
    JOIN public.chat_turn turn ON turn.tenant_id = run.tenant_id AND turn.id = run.chat_turn_id
    JOIN public.chat_messages message ON message.id = turn.user_message_id AND message.thread_id = turn.thread_id
    WHERE run.tenant_id = ${tenantId}::uuid AND run.id = ANY(${ids})
      AND NOT EXISTS (
        SELECT 1 FROM public.object_ref withheld
        WHERE withheld.tenant_id = turn.tenant_id AND (withheld.no_ai_usage OR withheld.deleted_at IS NOT NULL)
          AND ((withheld.object_type = 'chat_message' AND withheld.object_id = message.id)
            OR (withheld.object_type = 'chat_thread' AND withheld.object_id = turn.thread_id))
      )
  `
}

// Project only sender metadata from the same authorized lineage as the personal original.
// A run contributes its initiating message, never a new claim of direct authorship.
export function knowledgeOriginProjection(db: Kysely<Database>, scope: Scope) {
  const messages = readableChatMemoryMessages(db, scope, sql<string>`(
    SELECT object_id FROM refs WHERE object_type = 'chat_message'
    UNION SELECT message_id FROM run_messages)`)
    .select(['message.id', 'message.role', 'message.semantic_type', 'message.created_at',
      'thread.tenant_id', 'thread.owner_user_id', 'thread.title', 'thread.category'])
    .select(sql`jsonb_build_object('sender', message.message_params->'sender', 'origin', message.message_params->'origin')`.as('message_params'))
  return sql<KnowledgeOriginData>`(
    WITH run_messages AS MATERIALIZED (
      ${originRunMessages(scope.tenantId, sql`ARRAY(SELECT object_id FROM refs WHERE object_type = 'chat_run')`)}
    )
    SELECT jsonb_build_object(
      'runs', ARRAY(SELECT to_jsonb(run) FROM run_messages run),
      'messages', ARRAY(SELECT to_jsonb(speaker) FROM ${messages.as('speaker')}),
      'cutoff', ${chatSenderCutoffQuery(db).select('value')})
  )`
}

export async function projectKnowledgeOrigins(db: Kysely<Database>, scope: Scope,
  rows: readonly { id: string; label_key: string; sources: { ref: string; role: string }[] }[],
  objects: readonly { id: string; object_type: string; object_id: string }[], data: KnowledgeOriginData) {
  const refs = new Map(objects.map(o => [o.id, o]))
  const units = rows.map(row => ({
    unit_id: row.id, label_key: row.label_key,
    sources: row.sources.flatMap(({ ref, role }) => {
      const o = refs.get(ref)
      return o && (o.object_type === 'chat_message' || o.object_type === 'chat_run')
        ? [{ object_type: o.object_type, object_id: o.object_id, role }] : []
    }),
  }))
  return classifyOrigins(db, scope, units, {
    ...data, messages: data.messages.map(message => ({ ...message, created_at: new Date(message.created_at), confirmation_text: null })),
  })
}

/** One read for all given units. They were admitted by the reader that found them, this grants nothing. */
export async function readKnowledgeOrigins(db: Kysely<Database>, scope: { tenantId: string; userId: string }, unitIds: readonly string[]): Promise<Map<string, KnowledgeOrigin>> {
  if (!unitIds.length) return new Map()
  const sources = (kind: 'source' | 'evidence') => sql`SELECT ref.object_type, ref.object_id, stored.${sql.ref(kind === 'source' ? 'consumption_role' : 'evidence_role')} AS role
    ${readKnowledge(kind).from} stored JOIN public.object_ref ref ON ref.tenant_id = stored.tenant_id
      AND ref.id = stored.${sql.ref(kind === 'source' ? 'source_object_ref_id' : 'evidence_object_ref_id')}
    WHERE stored.tenant_id = unit.tenant_id AND stored.workspace_key = unit.workspace_key AND stored.unit_id = unit.id
      AND ref.object_type IN ('chat_message', 'chat_run')`
  const { rows } = await withPointVisibility(db, () => sql<{ unit_id: string; label_key: string; sources: unknown[] }>`
    SELECT unit.id AS unit_id, unit.label_key,
      coalesce((SELECT jsonb_agg(to_jsonb(origin)) FROM (${sources('source')} UNION ${sources('evidence')}) origin), '[]'::jsonb) AS sources
    FROM unnest(${[...new Set(unitIds)]}::uuid[]) requested(id)
    ${readKnowledge('unit').join} unit ON unit.tenant_id = ${scope.tenantId}::uuid AND unit.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid AND unit.id = requested.id`.execute(db))
  return classifyOrigins(db, scope, rows)
}

async function classifyOrigins(db: Kysely<Database>, scope: Scope,
  rows: readonly { unit_id: string; label_key: string; sources: unknown[] }[], loaded?: KnowledgeOriginData) {
  const { readChatMemoryOrigins } = await import('../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext')
  const guests = new Map<string, string>()
  const origins = await readChatMemoryOrigins(db, scope, rows.map(row => ({ unit_id: row.unit_id, label_key: row.label_key, lineage: { sources: row.sources } })), loaded && (async () => {
    if (loaded.cutoff === null) return null
    const cutoff = new Date(loaded.cutoff)
    if (Number.isNaN(cutoff.getTime())) throw new Error('Invalid chat sender cutoff')
    return cutoff
  }), guests, loaded)
  return new Map(rows.map(({ unit_id: id, label_key: label }) => {
    const test = origins.get(id) === 'test', guest = guests.get(id)
    return [id, { test, saraNote: label === 'sara.chat_note', ...(guest && !test ? { guest } : {}) }]
  }))
}
