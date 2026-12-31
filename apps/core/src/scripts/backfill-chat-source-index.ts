import { sql, type Kysely } from 'kysely'

import { getDatabase, suppressDatabaseQueryLog, type Database } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { TenantAccessService } from '../services/TenantAccessService'
import {
  chatMessageSourcePayload,
  hashCanonicalJson,
  KyselyChatAtomicUnitCanonicalSourceReader,
} from '../services/chat/ChatAtomicUnitSourceRegistrationService'
import { PREPARATION_LANE_REGISTRY_HASH } from '../services/prepared-work/PreparationLaneRegistry'
import {
  ownerChatTopicSourceQuery,
  PreparedRetrievalPipelineService,
} from '../services/prepared-work/PreparedRetrievalPipelineService'

interface BackfillInput {
  tenantId: string
  userId: string
  live: boolean
  expectedDatabase?: string
  skipAlreadyScheduled?: boolean
}

/** Original source indexing only: queues the existing retrieval stages, never extracts units. */
export async function backfillChatSourceIndex(db: Kysely<Database>, input: BackfillInput) {
  const url = new URL(process.env.DATABASE_URL!)
  const target = `${url.hostname}:${url.port || '5432'}${url.pathname}`
  if (input.live && input.expectedDatabase !== target) throw new Error('BACKFILL_DATABASE_IDENTITY_MISMATCH')
  const identity = await sql<{ database: string }>`SELECT current_database() AS database`.execute(db)
  if (identity.rows[0]?.database !== decodeURIComponent(url.pathname.slice(1))) {
    throw new Error('BACKFILL_DATABASE_IDENTITY_MISMATCH')
  }
  const scan = async (db: Kysely<Database>) => {
    const access = await new TenantAccessService({ db }).resolveTenantContextFresh({
      requestedTenantId: input.tenantId, userId: input.userId,
    })
    if (access.tenantId !== input.tenantId || !['admin', 'user'].includes(access.tenantRole)) {
      throw new Error('BACKFILL_WORKSPACE_ACCESS_DENIED')
    }
    const cutoff = new Date()
    const excluded = await ownerChatTopicSourceQuery(db, input, 'dev_control')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('message.created_at', '<=', cutoff)
      .executeTakeFirstOrThrow()
    const result = {
      mode: input.live ? 'enqueue' : 'report', target, tenant_id: input.tenantId,
      actor_user_id: input.userId, cutoff_at: cutoff.toISOString(),
      selected: 0, user: 0, assistant: 0, archived: 0, source_chars: 0,
      excluded_dev_control: Number(excluded.count),
      missing_object_ref: 0, stale_object_ref: 0,
      missing_vector: 0, stale_vector: 0, current_vector: 0,
      missing_current_vector_older_than_30_min: 0,
      registration_allowed: 0, outcome_reasons: {} as Record<string, number>,
      queued: 0, unchanged: 0, blocked: 0, not_ready: 0, source_changed: 0,
      failures: 0, first_failed_message_id: null as string | null,
      failed_message_ids: [] as string[], failure_codes: {} as Record<string, number>,
      skip_already_scheduled: Boolean(input.skipAlreadyScheduled),
      index: 'rag_chunk owner_kind=source + prepared_chunk_embedding',
      atomic_extraction_requested: false,
    }
    const pipeline = new PreparedRetrievalPipelineService(db)
    const sourceReader = new KyselyChatAtomicUnitCanonicalSourceReader(db)
    const record = (outcome: 'blocked' | 'not_ready' | 'source_changed', reason: string) => {
      result[outcome]++
      result.outcome_reasons[reason] = (result.outcome_reasons[reason] ?? 0) + 1
    }
    const coverageCutoff = cutoff.getTime() - 30 * 60 * 1000
    let after: string | null = null
    for (;;) {
      // The page size bounds memory, not history: advance until the complete selected set ends.
      let query = ownerChatTopicSourceQuery(db, input)
        .leftJoin('object_ref as source_ref', join => join
          .onRef('source_ref.tenant_id', '=', 'thread.tenant_id')
          .on('source_ref.object_type', '=', 'chat_message')
          .onRef('source_ref.object_id', '=', 'message.id'))
        .select(['message.id', 'message.thread_id', 'message.role', 'message.content',
          'message.reasoning_content', 'message.agent_session_id', 'message.agent_session_run_id',
          'message.chat_turn_id', 'message.ai_context_enabled', 'message.ai_context_toggled_at',
          'message.ai_context_toggled_by', 'message.created_at', 'thread.is_archived',
          'source_ref.id as registered_source_id', 'source_ref.source_hash as registered_source_hash',
          sql<boolean>`EXISTS (
            SELECT 1 FROM prepared_chunk_embedding e
            WHERE e.tenant_id = thread.tenant_id AND e.object_ref_id = source_ref.id
              AND e.embedding_model = 'text-embedding-3-small' AND e.vector_data IS NOT NULL
          )`.as('has_vector'),
          sql<boolean>`EXISTS (
            SELECT 1 FROM prepared_chunk_embedding e
            JOIN rag_chunk c ON c.tenant_id = e.tenant_id AND c.id = e.rag_chunk_id
              AND c.object_ref_id = source_ref.id AND c.source_hash = source_ref.source_hash
              AND c.owner_kind = 'source' AND c.is_current AND c.invalidated_at IS NULL
              AND length(c.chunk_text) > 0 AND strpos(message.content, c.chunk_text) > 0
            WHERE e.tenant_id = thread.tenant_id AND e.object_ref_id = source_ref.id
              AND e.source_hash = source_ref.source_hash AND e.status = 'ready'
              AND e.is_current AND e.invalidated_at IS NULL AND e.embedding_provider = 'openai'
              AND e.embedding_model = 'text-embedding-3-small' AND e.embedding_dim = 1536
              AND vector_dims(e.vector_data) = 1536
          )`.as('has_current_vector'),
          sql<number>`length(message.content)`.as('source_chars'),
          sql<boolean>`NULLIF(BTRIM(message.content), '') IS NOT NULL`.as('has_native_text'),
          sql<boolean>`EXISTS (
            SELECT 1 FROM prepared_object_requirement requirement
            WHERE requirement.tenant_id = source_ref.tenant_id
              AND requirement.object_ref_id = source_ref.id
              AND requirement.source_hash = source_ref.source_hash
              AND requirement.registry_hash = ${PREPARATION_LANE_REGISTRY_HASH}
              AND requirement.requirement_key = 'chunks' AND requirement.is_current = TRUE
              AND requirement.policy_status = 'allowed'
              AND requirement.state IN ('pending', 'running', 'satisfied')
              AND source_ref.no_ai_usage = FALSE AND source_ref.deleted_at IS NULL
          )`.as('current_source_preparation')])
        .where('message.created_at', '<=', cutoff)
        .orderBy('message.id', 'asc').limit(200)
      if (after) query = query.where('message.id', '>', after)
      const page = await query.execute()
      if (!page.length) break
      for (const message of page) {
        result.selected++
        if (message.role === 'user') result.user++
        else result.assistant++
        if (message.is_archived) result.archived++
        result.source_chars += Number(message.source_chars)
        const currentHash = hashCanonicalJson(chatMessageSourcePayload(message))
        const staleRef = Boolean(message.registered_source_id) && message.registered_source_hash !== currentHash
        if (!message.registered_source_id) result.missing_object_ref++
        if (staleRef) result.stale_object_ref++
        if (!staleRef && message.has_current_vector) {
          result.current_vector++
          result.unchanged++
          continue
        }
        if (message.has_vector) result.stale_vector++
        else result.missing_vector++
        if (new Date(message.created_at).getTime() <= coverageCutoff) {
          result.missing_current_vector_older_than_30_min++
        }

        try {
          if (!input.live) {
            // Inspection shares the canonical registration reader with row locks disabled.
            // A historical hash mismatch is repairable, but no observed outcome claims a job.
            const source = await sourceReader.readCurrentMessage({
              tenantId: input.tenantId, userId: input.userId, messageId: message.id,
            }, false)
            if (!source) record('blocked', 'CHAT_SOURCE_UNAVAILABLE')
            else if (!message.has_native_text) record('not_ready', 'CHAT_NATIVE_TEXT_UNAVAILABLE')
            else {
              result.registration_allowed++
              if (staleRef) record('source_changed', 'STALE_SOURCE_HASH')
            }
            continue
          }
          if (input.skipAlreadyScheduled && message.current_source_preparation &&
              message.registered_source_hash === currentHash) {
            result.unchanged++
            continue
          }
          const arrival = await pipeline.ensureArrival({
            tenantId: input.tenantId, userId: input.userId, objectType: 'chat_message', objectId: message.id,
            recoverTopicSearchSource: true, reactivateCancelled: true,
          })
          switch (arrival.outcome) {
            case 'queued': {
              const job = arrival.preparedJobId
                ? await db.selectFrom('prepared_job').select('status')
                  .where('tenant_id', '=', input.tenantId).where('id', '=', arrival.preparedJobId)
                  .executeTakeFirst()
                : undefined
              if (job?.status === 'pending' || job?.status === 'running' || job?.status === 'retry_scheduled') {
                result.queued++
              } else if (job?.status === 'completed') {
                result.unchanged++
              } else {
                record('not_ready', `PREPARED_JOB_${(job?.status ?? 'not_active').toUpperCase()}`)
              }
              break
            }
            case 'unchanged': result.unchanged++; break
            case 'blocked':
            case 'not_ready':
            case 'source_changed':
              record(arrival.outcome, arrival.reason ?? arrival.outcome)
              break
          }
        } catch (error) {
          result.failures++
          result.first_failed_message_id ??= message.id
          result.failed_message_ids.push(message.id)
          const code = error && typeof error === 'object' && 'code' in error
            ? String(error.code) : 'UNCLASSIFIED'
          const safeCode = /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'UNCLASSIFIED'
          result.failure_codes[safeCode] = (result.failure_codes[safeCode] ?? 0) + 1
        }
      }
      after = page[page.length - 1]!.id
    }
    return { ...result, estimated_embedding_tokens: Math.ceil(result.source_chars / 4),
      complete_scan: true, preparation_complete: false,
      notice: input.live ? 'Queued stages must finish in the canonical worker; this command does not claim embedding completion.'
        : 'Report only: no source registration, job enqueue, embedding or atomic extraction.' }
  }
  return runWithDatabaseTenantContext({ tenantId: input.tenantId, userId: input.userId }, () =>
    input.live ? scan(db) : db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(scan)
  )
}

async function main() {
  const argv = process.argv.slice(2)
  const value = (name: string) => argv[argv.indexOf(name) + 1]
  const tenantId = value('--tenant'), userId = value('--user')
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  if (!argv.includes('--tenant') || !argv.includes('--user') || !uuid.test(tenantId ?? '') || !uuid.test(userId ?? '')) {
    throw new Error('BACKFILL_REQUIRES_EXPLICIT_TENANT_AND_USER')
  }
  suppressDatabaseQueryLog()
  const db = getDatabase()
  try {
    const result = await backfillChatSourceIndex(db, { tenantId, userId,
      live: argv.includes('--live'),
      skipAlreadyScheduled: argv.includes('--skip-already-scheduled'),
      expectedDatabase: argv.includes('--expected-database') ? value('--expected-database') : undefined })
    process.stdout.write(`${JSON.stringify(result)}\n`)
    if (result.failures) process.exitCode = 1
  } finally {
    await db.destroy()
  }
}

if (/backfill-chat-source-index\.(?:ts|js)$/.test(process.argv[1] ?? '')) {
  main().catch(() => {
    process.stderr.write('CHAT_SOURCE_INDEX_BACKFILL_FAILED\n')
    process.exitCode = 1
  })
}
