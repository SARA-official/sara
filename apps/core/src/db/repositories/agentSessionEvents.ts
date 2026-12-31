import { sql } from 'kysely'
import { tenantSelect, tenantUpdate, type TenantScope } from '../base'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

/** Read a single idempotency receipt inside the caller's transaction. */
export function findAddressedCommandReceipt(
  scope: TenantScope,
  input: { sessionId: string; eventType: string; dedupeKey: string },
) {
  return tenantSelect(scope, 'agent_session_pending_event')
    .select(['id', 'event_payload', 'created_at'])
    .where('session_id', '=', input.sessionId)
    .where('event_type', '=', input.eventType)
    .where('dedupe_key', '=', input.dedupeKey)
    .limit(1)
    .executeTakeFirst()
}

export function findOpenInputRequest(
  scope: TenantScope,
  input: { sessionId: string; requestId: string },
) {
  return tenantSelect(scope, 'agent_session_wait')
    .select('request_id')
    .where('session_id', '=', input.sessionId)
    .where('request_id', '=', input.requestId)
    .where('status', '=', 'open')
    .executeTakeFirst()
}

export function countPendingCommands(
  scope: TenantScope,
  input: { sessionId: string; eventType: string },
) {
  return tenantSelect(scope, 'agent_session_pending_event')
    .select(({ fn }) => fn.countAll<string>().as('count'))
    .where('session_id', '=', input.sessionId)
    .where('event_type', '=', input.eventType)
    .where('processed_at', 'is', null)
    .executeTakeFirstOrThrow()
}


/** Materialize the small join/filter values once, rather than detoasting a wake per turn pair. */
export function proactiveWakeReconciliationQuery(scope: {
  tenantId: string; sessionId: string; threadId: string; userId: string
}) {
  return sql`WITH w AS MATERIALIZED (
    SELECT wake.id, wake.tenant_id, wake.session_id,
      wake.event_payload->>'chat_turn_id' AS tid,
      wake.event_payload->>'cadence_key' IS NOT NULL AS has_cadence,
      wake.event_payload->>'outcome' AS outcome, wake.processed_at
    FROM agent_session_pending_event wake
    WHERE wake.tenant_id=${scope.tenantId}::uuid AND wake.session_id=${scope.sessionId}::uuid
      AND wake.event_type='proactive.wakeup'
      -- A reconciled wake keeps its terminal outcome; only unprocessed wakes and recent ones (a recovered
      -- reply can still complete a failed run) can change, so older reconciled rows are not detoasted per tick.
      AND (wake.processed_at IS NULL OR wake.created_at > now() - interval '24 hours')
  )
  UPDATE agent_session_pending_event wake SET processed_at=turn.completed_at, disposition='consumed',
    event_payload=wake.event_payload || jsonb_build_object('outcome', turn.status,
      'completed_at', turn.completed_at, 'failure_code', turn.terminal_reason)
  FROM w JOIN chat_turn turn ON w.tid=turn.id::text
    AND turn.tenant_id=w.tenant_id AND turn.agent_session_id=w.session_id
  WHERE wake.id=w.id AND wake.tenant_id=w.tenant_id AND wake.session_id=w.session_id
    AND turn.thread_id=${scope.threadId}::uuid AND turn.requested_by_user_id=${scope.userId}::uuid
    AND (w.has_cadence OR w.processed_at IS NULL)
    AND turn.status IN ('completed','failed','cancelled') AND turn.completed_at IS NOT NULL
    AND (w.processed_at IS NULL OR w.outcome IS DISTINCT FROM turn.status)`
}

export function reconcileProactiveWake(scope: TenantScope, input: { sessionId: string; threadId: string; userId: string }) {
  return proactiveWakeReconciliationQuery({ tenantId: scope.tenantId, ...input }).execute(scope.trx ?? resolveTenantConnection(scope.tenantId))
}

/** Lock the scheduler wake and its owner binding for notification authorization. */
export async function lockWakeNotificationSource(scope: TenantScope, input: { userId: string; sessionId: string; wakeId: string }) {
  if (!scope.trx) throw new Error('A transaction is required to lock the wake source')
  return (await sql<{ id: string }>`SELECT wake.id FROM agent_session_pending_event wake
          JOIN user_settings binding ON binding.tenant_id=wake.tenant_id AND binding.user_id=${input.userId}::uuid
            AND binding.key='sara.proactive' AND binding.value->>'session_id'=wake.session_id::text
          WHERE wake.tenant_id=${scope.tenantId}::uuid AND wake.session_id=${input.sessionId}::uuid
            AND wake.id=${input.wakeId}::uuid AND wake.event_type='proactive.wakeup'
            AND wake.event_payload->>'execution_principal'=${input.userId}
          FOR SHARE OF wake, binding`.execute(scope.trx)).rows[0]
}

/** Read the exact saved proposal only after the caller has checked its turn authority. */
export function findMemoryPassProposal(scope: TenantScope, input: { sessionId: string; id: string }) {
  return tenantSelect(scope, 'agent_session_context_block').select(['metadata', 'content'])
    .where('session_id', '=', input.sessionId).where('id', '=', input.id)
    .where('block_type', '=', 'chat_memory_pass_proposal').executeTakeFirst()
}

/** Page all matching receipts; callers must follow next to retain ambiguous selections. */
export function listChatRetryReceiptsPage(scope: TenantScope, keys: string[], after: string | null) {
  const query = tenantSelect(scope, 'agent_session_pending_event')
    .select(['id', 'dedupe_key'])
    .select(sql<string | null>`CASE WHEN jsonb_typeof(event_payload->'chat_model') = 'string' THEN event_payload->>'chat_model' END`.as('chat_model'))
    .where('event_type', '=', 'chat.message.created').where('dedupe_key', 'in', keys)
  return keysetPage({ query, key: 'id', after })
}

/** Find the oldest retryable slot after filtering narrow typed fields. */
export async function findProactiveWakeRetry(scope: TenantScope, input: { sessionId: string; cadenceKey: string; maxAttempts: number }) {
  return (await sql<{ id: string; event_payload: Record<string, any> }>`
      /* proactive_wake_retry_v2 */
      WITH attempts AS MATERIALIZED (
        SELECT DISTINCT ON (scheduled_due_at) id,outcome,attempt
        FROM agent_session_pending_event
        WHERE tenant_id=${scope.tenantId}::uuid AND session_id=${input.sessionId}::uuid
          AND event_type='proactive.wakeup' AND cadence_key=${input.cadenceKey}
        ORDER BY scheduled_due_at, created_at DESC, id DESC
      ), retry_ids AS MATERIALIZED (
        SELECT id FROM attempts WHERE outcome='failed' AND attempt < ${input.maxAttempts}
      )
      SELECT wake.id,wake.event_payload FROM retry_ids
      JOIN agent_session_pending_event wake ON wake.id=retry_ids.id
      WHERE wake.tenant_id=${scope.tenantId}::uuid AND wake.session_id=${input.sessionId}::uuid
      ORDER BY (wake.event_payload->>'completed_at')::timestamptz, wake.id LIMIT 1`.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))).rows[0]
}

/** Page exhausted wakes while extracting the reason only for qualifying rows. */
export function listExhaustedProactiveWakePage(scope: TenantScope, input: {
  sessionId: string; cadenceKey: string; maxAttempts: number; after: string | null
}) {
  const query = tenantSelect(scope, 'agent_session_pending_event')
    .modifyFront(sql`/* repo:agent_session_pending_event.wake_exhausted */`)
    .select('id').select(sql<string | null>`event_payload->>'failure_code'`.as('reason'))
    .where('session_id', '=', input.sessionId).where('event_type', '=', 'proactive.wakeup')
    .where('cadence_key', '=', input.cadenceKey).where('outcome', '=', 'failed')
    .where('attempt', '>=', input.maxAttempts).where('alarm_notified_at', 'is', null)
  return keysetPage({ query, key: 'id', after: input.after })
}

/** The scheduler asks specifically whether the last two slots failed. */
export function findLastTwoWakeSlotOutcomes(scope: TenantScope, input: { sessionId: string; cadenceKey: string }) {
  return sql<{ outcome: string }>`
      /* proactive_wake_retry_v2 */
      SELECT outcome FROM (
        SELECT DISTINCT ON (scheduled_due_at) outcome, scheduled_due_at AS due
        FROM agent_session_pending_event
        WHERE tenant_id=${scope.tenantId}::uuid AND session_id=${input.sessionId}::uuid
          AND event_type='proactive.wakeup' AND cadence_key=${input.cadenceKey}
        ORDER BY scheduled_due_at DESC, created_at DESC, id DESC
      ) slots ORDER BY due DESC LIMIT 2`.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))
}

export function findPendingProactiveWake(scope: TenantScope, sessionId: string) {
  return tenantSelect(scope, 'agent_session_pending_event')
    .modifyFront(sql`/* proactive_wake_latest_v2 */`).selectAll()
    .where('session_id', '=', sessionId).where('event_type', '=', 'proactive.wakeup')
    .where('outcome', 'is', null)
    .where(sql<boolean>`(processed_at IS NULL OR created_at > now() - interval '24 hours')`)
    .orderBy('created_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst()
}

export function findLatestProactiveWake(scope: TenantScope, input: { sessionId: string; cadenceKey: string }) {
  return tenantSelect(scope, 'agent_session_pending_event')
    .modifyFront(sql`/* proactive_wake_latest_v2 */`).selectAll()
    .where('session_id', '=', input.sessionId).where('event_type', '=', 'proactive.wakeup')
    .where('cadence_key', '=', input.cadenceKey).where(sql<boolean>`admission_state IS DISTINCT FROM 'superseded'`)
    .orderBy('scheduled_due_at', 'desc').orderBy('created_at', 'desc').orderBy('id', 'desc')
    .limit(1).executeTakeFirst()
}

export function claimWakeEnqueueCheck(scope: TenantScope, input: { wakeId: string; now: Date; checkBucketStart: Date }) {
  return tenantUpdate(scope, 'agent_session_pending_event').set({
    event_payload: sql`event_payload || jsonb_build_object('last_enqueue_check_at', ${input.now.toISOString()}::text)`,
  }).where('id', '=', input.wakeId).where('processed_at', 'is', null)
    .where(sql<boolean>`COALESCE((event_payload->>'last_enqueue_check_at')::timestamptz, '-infinity'::timestamptz) < ${input.checkBucketStart}`)
    .returning('id').executeTakeFirst()
}

/** The latest applied finish command is the research run's durable receipt. */
export function findAppliedFinishNowReceipt(scope: TenantScope, input: {
  sessionId: string; runId: string; eventType: string; schema: string
}) {
  return tenantSelect(scope, 'agent_session_pending_event').select(['id', 'event_payload'])
    .where('session_id', '=', input.sessionId).where('event_type', '=', input.eventType)
    .where('processed_at', 'is not', null)
    .where(sql<string>`event_payload ->> 'target_operation_id'`, '=', input.runId)
    .where(sql<string>`event_payload ->> 'schema'`, '=', input.schema)
    .where(sql<string>`event_payload ->> 'kind'`, '=', 'finish_now')
    .where(sql<string>`event_payload ->> 'state'`, '=', 'applied')
    .orderBy('created_at', 'desc').limit(1).executeTakeFirst()
}

/** Load one wait for resolution diagnostics in the caller's tenant and transaction. */
export function findWaitByRequest(scope: TenantScope, requestId: string) {
  return tenantSelect(scope, 'agent_session_wait')
    .selectAll()
    .where('request_id', '=', requestId)
    .executeTakeFirst()
}
