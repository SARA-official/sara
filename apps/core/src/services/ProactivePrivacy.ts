import * as agentSessionRepository from '../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { getDatabase, type Database } from '../config/database'
import { OperationError } from '../utils/errors'
import { lockProactive } from './ProactivePolicy'
import { withheldChatSource } from '../db/operations/chatSource'

export { withheldChatSource }

function proactiveBindingKeys(bindingAlias: string) {
  const value = sql.ref(`${bindingAlias}.value`)
  return {
    threadKey: sql<string | null>`${value}->>'thread_id'`,
    agentKey: sql<string | null>`${value}->>'agent_id'`,
  }
}

/** The server-owned private agent links current and archived conversations after a reset. */
function privateThreadPredicate(
  threadAlias: string,
  bindingAlias: string,
  { threadKey, agentKey } = proactiveBindingKeys(bindingAlias)
) {
  return sql<boolean>`(${threadKey}=${sql.ref(`${threadAlias}.id`)}::text OR (
    ${agentKey}=${sql.ref(`${threadAlias}.assigned_agent_id`)}::text
    AND ${sql.ref(`${bindingAlias}.user_id`)}=${sql.ref(`${threadAlias}.owner_user_id`)}
    AND ${sql.ref(`${threadAlias}.visibility`)}='private'))`
}
export function proactiveThreadVisibility(threadAlias: string, userId: string | null | undefined) {
  return sql<boolean>`NOT EXISTS (SELECT 1 FROM user_settings private_binding
    WHERE private_binding.tenant_id=${sql.ref(`${threadAlias}.tenant_id`)} AND private_binding.key='sara.proactive'
    AND private_binding.user_id IS DISTINCT FROM ${userId ?? null}::uuid
    AND ${privateThreadPredicate(threadAlias, 'private_binding')})`
}
export function chatThreadReadableBy(threadAlias: string, userId?: string | null) {
  const ordinaryVisibility = userId
    ? sql<boolean>`(${sql.ref(`${threadAlias}.owner_user_id`)} = ${userId}::uuid
        OR ${sql.ref(`${threadAlias}.visibility`)} = 'tenant')`
    : sql<boolean>`true`
  return sql<boolean>`${ordinaryVisibility} AND ${proactiveThreadVisibility(threadAlias, userId)}`
}

export async function readProactiveThreadBinding(db: Kysely<Database>, tenantId: string, threadId: string) {
  return db.selectFrom('chat_threads as private_thread')
    .innerJoin('user_settings as private_binding', 'private_binding.tenant_id', 'private_thread.tenant_id')
    .select(['private_binding.user_id', 'private_binding.value'])
    .where('private_thread.tenant_id', '=', tenantId).where('private_thread.id', '=', threadId)
    .where('private_binding.key', '=', 'sara.proactive')
    .where(privateThreadPredicate('private_thread', 'private_binding')).executeTakeFirst()
}
/** B user source COMMIT and reset serialize before either acquires thread/message locks. */
export async function assertProactiveThreadWritable(db: Kysely<Database>, tenantId: string,
  threadId: string, serializeUserSource = false) {
  let binding = await readProactiveThreadBinding(db, tenantId, threadId)
  if (!binding) return
  if (serializeUserSource) {
    if (!db.isTransaction) throw new Error('PROACTIVE_SOURCE_REQUIRES_TRANSACTION')
    await lockProactive(db, tenantId, binding.user_id)
    binding = await readProactiveThreadBinding(db, tenantId, threadId)
  }
  if (!binding || (binding.value as { thread_id?: string }).thread_id !== threadId)
    throw new OperationError('This previous Proactive conversation is read-only.', 'PROACTIVE_THREAD_RETIRED', 409)
}

/** Applied before generic COUNT/paging. A workspace administrator is not the private owner. */
export { agentSessionVisibilityPredicate as proactiveSessionVisibility } from '../db/repositories/agentSession'
export async function assertProactiveRuntimeOwner(request: FastifyRequest) {
  const tenantId = request.tenantId || request.user?.tenant_id,
    userId = request.user?.id
  if (!tenantId || !userId) return // The existing auth preHandler owns unauthenticated refusal.
  const params = request.params as Record<string, unknown> | undefined
  const query = request.query as Record<string, unknown> | undefined
  const id = (value: unknown) =>
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
      ? value
      : null
  const sessionId = id(params?.sessionId ?? query?.sessionId)
  const runId = id(params?.runId ?? query?.runId)
  const agentId = id(params?.agentId ?? query?.agentId)
  const db = getDatabase()
  if (typeof sessionId === 'string' || typeof runId === 'string') {
    const session = await agentSessionRepository.readPrivateProactiveRuntimeForNonOwner(
      agentSessionRepository.agentSessionScope(tenantId, db), { sessionId, runId, userId })
    if (session) throw new OperationError('Session not found', 'NOT_FOUND', 404)
  }
  if (typeof agentId === 'string') {
    const privateAgent = await db
      .selectFrom('user_settings')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('key', '=', 'sara.proactive')
      .where('user_id', '!=', userId)
      .where(sql<boolean>`value->>'agent_id'=${agentId}`)
      .executeTakeFirst()
    if (privateAgent) throw new OperationError('Agent not found', 'NOT_FOUND', 404)
  }
}
/** Append after the route's existing authentication/capability gates. */
export function protectProactiveRuntimeRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRoute', (options) => {
    const existing = options.preHandler
      ? Array.isArray(options.preHandler)
        ? options.preHandler
        : [options.preHandler]
      : []
    options.preHandler = [...existing, async (request) => assertProactiveRuntimeOwner(request)]
  })
}

const proactiveBindingsCte = 'proactive_thread_bindings'

/** Read the two nullable keys once, without re-expanding the settings JSON for each thread. */
function proactiveThreadBindingKeys(db: Kysely<Database>, tenantId: string) {
  const { threadKey, agentKey } = proactiveBindingKeys('binding')
  return db
    .selectFrom('user_settings as binding')
    .select(['binding.tenant_id', 'binding.user_id', threadKey.as('thread_key'), agentKey.as('agent_key')])
    .where('binding.tenant_id', '=', tenantId)
    .where('binding.key', '=', 'sara.proactive')
}

export function withProactiveThreadBindings(db: Kysely<Database>, tenantId: string) {
  return db.with((cte) => cte(proactiveBindingsCte).materialized(), () => proactiveThreadBindingKeys(db, tenantId))
}

export function projectedProactiveBindings(db: Kysely<Database>, tenantId: string) {
  return sql`${sql.table(proactiveBindingsCte)} AS MATERIALIZED (${proactiveThreadBindingKeys(db, tenantId)})`
}

/** Discovery stays ordinary; the dedicated settings surface owns the fixed private thread. */
export function ordinaryChatThreadVisibility(
  threadAlias: string,
  bindingSource: 'settings' | 'projected' = 'settings'
) {
  const sameTenant = sql<boolean>`binding.tenant_id=${sql.ref(`${threadAlias}.tenant_id`)}`
  if (bindingSource === 'projected') {
    return sql<boolean>`NOT EXISTS (select 1 from ${sql.table(proactiveBindingsCte)} binding WHERE ${sameTenant}
      AND ${privateThreadPredicate(threadAlias, 'binding', {
        threadKey: sql.ref<string | null>('binding.thread_key'),
        agentKey: sql.ref<string | null>('binding.agent_key'),
      })})`
  }
  return sql<boolean>`NOT EXISTS (select 1 from user_settings binding WHERE ${sameTenant}
    AND binding.key='sara.proactive' AND ${privateThreadPredicate(threadAlias, 'binding')})`
}

/** Categorized threads are excluded from ordinary discovery and background sources. */
export function uncategorizedChatThread(threadAlias: string) {
  return sql<boolean>`${sql.ref(`${threadAlias}.category`)} IS NULL`
}

export function ownerChatTopicSourcePredicate(input: {
  tenantId: string
  userId: string
  threadAlias: string
  messageAlias: string
  category?: 'dev_control'
  bindingSource?: 'settings' | 'projected'
}) {
  const thread = (column: string) => sql.ref(`${input.threadAlias}.${column}`)
  const message = (column: string) => sql.ref(`${input.messageAlias}.${column}`)
  // For a projected search the planner can estimate just one match and
  // rescan all message refs for every hit. Keep the two correlated checks
  // as point lookups on (tenant_id, object_type, object_id).
  const lookup = input.bindingSource === 'projected' ? sql`OFFSET 0` : sql``
  return sql<boolean>`
    ${thread('tenant_id')} = ${input.tenantId}::uuid
    AND ${thread('owner_user_id')} = ${input.userId}::uuid
    AND ${thread('visibility')} = 'private'
    AND ${ordinaryChatThreadVisibility(input.threadAlias, input.bindingSource)}
    AND ${input.category ? sql`${thread('category')} = ${input.category}` : uncategorizedChatThread(input.threadAlias)}
    AND ${message('role')} IN ('user', 'assistant') AND ${message('semantic_type')} = 'plain'
    AND ${message('deleted_at')} IS NULL AND ${message('superseded_by_message_id')} IS NULL
    AND ${message('ai_context_enabled')} AND octet_length(${message('content')}) > 0
    AND NOT EXISTS (SELECT 1 FROM public.object_ref withheld
      WHERE withheld.tenant_id = ${thread('tenant_id')} AND withheld.object_type = 'chat_message'
        AND withheld.object_id = ${message('id')} AND ${withheldChatSource(input.userId)} ${lookup})
    AND NOT EXISTS (SELECT 1 FROM public.object_ref withheld
      WHERE withheld.tenant_id = ${thread('tenant_id')} AND withheld.object_type = 'chat_thread'
        AND withheld.object_id = ${thread('id')} AND ${withheldChatSource(input.userId)} ${lookup})
  `
}

/** Prepared sources retain their existing semantics; only private Proactive sources require
 * their actual owner at read time. Nullable/denormalized object_ref ownership is not authority. */
export function proactiveSourceVisibility(refs: {
  tenantId: string; objectType: string; objectId: string
}, userId: string | null | undefined) {
  // Some legacy knowledge source IDs are text, including missing/malformed IDs.
  // Only canonical UUID text could equal the old thread/message.id::text lookup;
  // guard its conversion so those historical sources keep the same semantics.
  const objectId = sql.ref(refs.objectId)
  const sourceId = sql`CASE WHEN ${objectId}::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN ${objectId}::text::uuid END`
  return sql<boolean>`NOT EXISTS (
    SELECT 1 FROM LATERAL (
      SELECT thread.* FROM chat_threads thread
      WHERE thread.tenant_id=${sql.ref(refs.tenantId)}
        AND thread.id = CASE ${sql.ref(refs.objectType)}
          WHEN 'chat_thread' THEN ${sourceId}
          WHEN 'chat_message' THEN (SELECT message.thread_id FROM chat_messages message
            WHERE message.id=${sourceId} LIMIT 1)
        END
      -- The primary key admits at most one row. Keep that point lookup ahead of
      -- the private-binding predicate: decorrelation otherwise scans every tenant
      -- thread/binding for each exact source reference (measured on owner B).
      LIMIT 1
    ) proactive_source_thread
    WHERE NOT (${proactiveThreadVisibility('proactive_source_thread', userId)}))`

}

/** Use only persisted canonical source identities, never retrieval metadata claims. */
function knowledgeRecordSources(recordAlias: string) {
  return sql`SELECT ${sql.ref(`${recordAlias}.primary_entity_type`)} AS object_type,
      ${sql.ref(`${recordAlias}.primary_entity_id`)} AS object_id
    UNION ALL SELECT evidence.source_entity_type, evidence.source_entity_id
      FROM ai_knowledge_evidence evidence WHERE evidence.tenant_id=${sql.ref(`${recordAlias}.tenant_id`)}
        AND evidence.knowledge_record_id=${sql.ref(`${recordAlias}.id`)}
    UNION ALL SELECT link.entity_type, link.entity_id FROM ai_knowledge_link link
      WHERE link.tenant_id=${sql.ref(`${recordAlias}.tenant_id`)}
        AND link.knowledge_record_id=${sql.ref(`${recordAlias}.id`)}`
}

/** Lexical and vector record reads retain the same private-source authority as prepared reads. */
export function proactiveKnowledgeRecordVisibility(recordAlias: string, userId: string | null | undefined) {
  return sql<boolean>`NOT EXISTS (
    SELECT 1 FROM (${knowledgeRecordSources(recordAlias)}) proactive_record_source
    WHERE NOT (${proactiveSourceVisibility({ tenantId: `${recordAlias}.tenant_id`,
      objectType: 'proactive_record_source.object_type', objectId: 'proactive_record_source.object_id' }, userId)}))`

}

/** Wake carriers do not own agent_session_run_id: their turn owns the latest run.
 * Only the private owner receives this optional projection; ordinary message DTOs stay unchanged. */
export async function withProactiveWakeRunIds<T extends { id: string; role: string; message_params?: unknown }>(
  messages: T[], tenantId: string, userId: string, threadId: string, db = getDatabase()
): Promise<Array<T & { proactive_wake_run_id?: string }>> {
  const wakeIds = messages.filter((message) => {
    const params = message.message_params
    return message.role === 'system' && params && typeof params === 'object' &&
      typeof (params as Record<string, unknown>).proactive_wake_id === 'string'
  }).map((message) => message.id)
  if (!wakeIds.length) return messages
  const binding = await readProactiveThreadBinding(db, tenantId, threadId)
  if (!binding || binding.user_id !== userId) return messages
  const result = await (async () => { const rows = []; let after: string | null = null; do { const page = await agentSessionRepository.listProactiveWakeRunIdsPage(agentSessionRepository.agentSessionScope(tenantId, db), { threadId, messageIds: wakeIds }, { after }); rows.push(...page.rows); after = page.next } while (after); return { rows } })()
  const runs = new Map(result.rows.map((row) => [row.message_id, row.run_id]))
  return messages.map((message) => {
    const runId = runs.get(message.id)
    return runId ? { ...message, proactive_wake_run_id: runId } : message
  })
}
