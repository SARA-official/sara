// Which records this very turn removed. The receipt of the turn's own successful step decides, and the
// removal that stands now has to be the one it reports. Coming at the same moment proves nothing.
import { sql, type Kysely } from 'kysely'
import { calendarActiveSql } from '../../services/CalendarOwnerSettings'
import { calendarWriteIdempotencyKey } from '../../coreengine/idempotency/calendarWriteIdempotencyKey'
import type { Database } from '../../config/database'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'

type Turn = { tenantId: string; userId: string; sessionId: string; turnId: string; threadId: string; runId: string | readonly string[] }
type Step = { tool_key: string; receipt: string | null; started_at: Date; completed_at: Date }
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const reference = /^(task|contact|person):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i

function receiptOf({ receipt }: Pick<Step, 'receipt'>): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(receipt ?? '')
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  } catch { return {} }
}
const id = (value: unknown) => typeof value === 'string' && uuid.test(value) ? value.toLowerCase() : undefined

async function removedTasksAndContacts(db: Kysely<Database>, turn: Turn, refs: readonly string[]): Promise<Set<string>> {
  const asked = refs.flatMap(ref => {
    const [, type, record] = reference.exec(ref) ?? []
    return type && record ? [{ ref, id: record.toLowerCase(), task: type.toLowerCase() === 'task' }] : []
  })
  if (!asked.length) return new Set()
  const { rows: steps } = await sql<Step>`
    SELECT s.tool_key, s.result_json->>'tool_result' AS receipt, s.started_at, s.completed_at
    FROM public.agent_session_step s
    JOIN public.agent_session_run run ON run.tenant_id = s.tenant_id AND run.id = s.run_id
    WHERE s.tenant_id = ${turn.tenantId}::uuid AND s.session_id = ${turn.sessionId}::uuid AND run.chat_turn_id = ${turn.turnId}::uuid
      AND s.status = 'completed' AND s.result_status = 'success' AND s.started_at IS NOT NULL AND s.completed_at IS NOT NULL
      AND s.tool_key IN ('task_delete', 'crm_contact_trash', 'crm_contact_merge')
  `.execute(db)
  const own = steps.flatMap(step => {
    const receipt = receiptOf(step), times = { from: step.started_at, to: step.completed_at }
    // Only one deletion of a task can succeed until it is restored, a second one fails. So a success was this
    // turn's own. A deletion that stands from later than the step is somebody else's after a restore.
    if (step.tool_key === 'task_delete' && receipt.status === 'deleted') return [{ kind: 'task', id: id(receipt.task_id), ...times }]
    // The receipt repeats the stored time of this very removal, and the contact stores who removed it.
    if (step.tool_key === 'crm_contact_trash' && receipt.status === 'trashed' && typeof receipt.deleted_at === 'string' &&
        Number.isFinite(Date.parse(receipt.deleted_at)))
      return [{ kind: 'trash', id: id(receipt.contact_id), removed: receipt.deleted_at, ...times }]
    // Every merged contact stores the operation that moved it. A preview has none.
    if (step.tool_key === 'crm_contact_merge') return [{ kind: 'merge', id: id(receipt.operation_id), ...times }]
    return []
  }).filter(item => item.id !== undefined)
  if (!own.length) return new Set()

  // Blocked for AI, private to someone else or deleted as an object at another time: never the turn's doing.
  const admitted = (type: string, record: ReturnType<typeof sql>) => sql`NOT EXISTS (SELECT 1 FROM public.object_ref source
    WHERE source.tenant_id = ${turn.tenantId}::uuid AND source.object_type = ${type} AND source.object_id = ${record}
      AND (source.no_ai_usage OR (source.visibility_scope <> 'tenant' AND source.owner_user_id IS DISTINCT FROM ${turn.userId}::uuid)
        OR (source.deleted_at IS NOT NULL AND source.deleted_at NOT BETWEEN own."from" - interval '1 second' AND own."to" + interval '1 second')))`
  const { rows } = await sql<{ id: string; task: boolean }>`
    WITH own AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(own)}::jsonb) own(kind text, id uuid, removed timestamptz, "from" timestamptz, "to" timestamptz)
    )
    SELECT t.id, true AS task FROM public.task t JOIN own ON own.kind = 'task' AND own.id = t.id
    WHERE t.tenant_id = ${turn.tenantId}::uuid AND t.id = ANY(${asked.filter(item => item.task).map(item => item.id)}::uuid[])
      AND t.deleted_at <= own."to" AND ${admitted('task', sql`t.id`)}
    UNION
    SELECT p.id, false FROM public.contact p JOIN own ON
      (own.kind = 'trash' AND own.id = p.id AND p.deleted_by = ${turn.userId}::uuid AND date_trunc('milliseconds', p.deleted_at) = date_trunc('milliseconds', own.removed))
      OR (own.kind = 'merge' AND EXISTS (SELECT 1 FROM public.contact_merge_redirect merged
        WHERE merged.tenant_id = p.tenant_id AND merged.source_id = p.id AND merged.operation_id = own.id))
    WHERE p.tenant_id = ${turn.tenantId}::uuid AND p.id = ANY(${asked.filter(item => !item.task).map(item => item.id)}::uuid[])
      AND ${admitted('contact', sql`p.id`)} AND ${admitted('person', sql`p.id`)}
      AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'p.tenant_id', contactIdColumn: 'p.id' })}
  `.execute(db)
  const removed = new Set(rows.map(row => `${row.task}:${row.id}`))
  return new Set(asked.filter(item => removed.has(`${item.task}:${item.id}`)).map(item => item.ref))
}

/** A confirmed Google or Microsoft cancellation ends this reference in the writing turn only. Never read a
 * deleted event's contents. Neither a coincident timestamp nor a provider ID is a receipt. */
async function cancelledInThisTurn(db: Kysely<Database>, turn: Turn, refs: readonly string[]): Promise<string[]> {
  const prefix = 'calendar_event:'
  const events = refs.filter(ref => ref.startsWith(prefix) && uuid.test(ref.slice(prefix.length)))
  if (!events.length) return []
  const runs = typeof turn.runId === 'string' ? [turn.runId] : turn.runId
  const { rows: steps } = await sql<{ id: string; run_id: string; receipt: string | null }>`
    SELECT s.id, s.run_id, s.result_json->>'tool_result' AS receipt FROM public.agent_session_step s
    WHERE s.tenant_id=${turn.tenantId}::uuid AND s.session_id=${turn.sessionId}::uuid AND s.run_id=ANY(${runs}::uuid[])
      AND s.tool_key='calendar_event_cancel' AND s.status='completed' AND s.result_status='success'
      AND s.normalized_input_json->>'event_ref'=ANY(${events}::text[])
  `.execute(db)
  const confirmed = steps.flatMap(step => {
    const receipt = receiptOf(step)
    const action = id(receipt.action_log_id)
    if (!action || receipt.status !== 'success' || receipt.provider_write_succeeded !== true) return []
    const key = calendarWriteIdempotencyKey({ userId: turn.userId,
      runtime: { sessionId: turn.sessionId, runId: step.run_id, stepId: step.id } }, 'calendar_event_cancel')
    return [{ step: step.id, run: step.run_id, action, key, receipt: step.receipt }]
  })
  if (!confirmed.length) return []
  const { rows } = await sql<{ ref: string }>`
    WITH own AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(confirmed)}::jsonb) own(step uuid, run uuid, action uuid, key text, receipt text)
    )
    SELECT s.normalized_input_json->>'event_ref' AS ref
    FROM own JOIN public.agent_session_step s ON s.id=own.step AND s.tenant_id=${turn.tenantId}::uuid
      AND s.session_id=${turn.sessionId}::uuid AND s.run_id=own.run
      AND s.tool_key='calendar_event_cancel' AND s.status='completed' AND s.result_status='success'
      AND s.result_json->>'tool_result'=own.receipt
    JOIN public.agent_session_run r ON r.tenant_id=s.tenant_id AND r.id=s.run_id AND r.session_id=s.session_id
    JOIN public.chat_turn t ON t.tenant_id=r.tenant_id AND t.id=r.chat_turn_id AND t.agent_session_id=s.session_id
      AND t.id=${turn.turnId}::uuid AND t.thread_id=${turn.threadId}::uuid AND t.requested_by_user_id=${turn.userId}::uuid
    JOIN public.chat_threads h ON h.id=t.thread_id AND h.tenant_id=t.tenant_id AND h.owner_user_id=t.requested_by_user_id
      AND h.visibility='private' AND NOT h.is_archived
    JOIN public.action_log a ON a.id=own.action AND a.tenant_id=t.tenant_id AND a.idempotency_key=own.key
      AND a.actor_type='user' AND a.actor_id=t.requested_by_user_id AND a.source='chat' AND a.status='success'
      AND a.approval_state='none' AND a.error IS NULL AND a.created_at>=s.started_at AND a.updated_at<=s.completed_at
    JOIN public.calendar_event e ON e.tenant_id=t.tenant_id AND e.user_id=t.requested_by_user_id
      AND e.id=ANY(${events.map(ref => ref.slice(prefix.length))}::uuid[])
      AND 'calendar_event:'||e.id::text=s.normalized_input_json->>'event_ref'
      AND e.source_provider IN ('google','microsoft') AND e.sync_state='tombstoned' AND e.deleted_at BETWEEN a.created_at AND a.updated_at
      AND e.updated_at BETWEEN a.created_at AND a.updated_at
    JOIN public.integration_account i ON i.id=e.source_account_id AND i.tenant_id=e.tenant_id AND i.user_id=e.user_id
      AND i.provider=e.source_provider::text AND i.scope_type='user' AND i.status='active' AND i.deleted_at IS NULL
      AND i.enabled_products->>'calendar'='true'
    JOIN public.external_container c ON c.id=e.calendar_container_id AND c.tenant_id=e.tenant_id AND c.user_id=e.user_id
      AND c.source_account_id=i.id AND c.source_provider=e.source_provider AND c.product='calendar' AND c.container_type='calendar'
      AND c.deleted_at IS NULL AND c.sync_state<>'tombstoned' AND ${calendarActiveSql('c')}
    WHERE a.intent_json->>'intent'='calendar.event.cancel'
      AND a.intent_json->'payload'=jsonb_build_object('event_id',e.id)
      AND a.result_json->>'status'='success' AND a.result_json->'execution'=own.receipt::jsonb->'execution'
      AND a.result_json->'execution' @> '{"status":"executed","mutation_count":1}'::jsonb
      AND a.result_json#>'{data,0,projection_sync}'=own.receipt::jsonb->'projection_sync'
      AND a.result_json#>'{data,0,projection_sync}'='{"success":true,"synced_count":1,"errors":[]}'::jsonb
      AND own.receipt::jsonb->'event'=jsonb_build_object('provider',e.source_provider::text,'status','cancelled','provider_event_id',e.source_object_id)
      AND a.result_json->'data'=jsonb_build_array((own.receipt::jsonb->'event') ||
        jsonb_build_object('type','calendar.event.cancel.result','projection_sync',own.receipt::jsonb->'projection_sync'))
      AND NOT EXISTS (SELECT FROM public.object_ref policy WHERE policy.tenant_id=e.tenant_id
        AND ((policy.object_type='calendar_event' AND policy.object_id=e.id)
          OR (policy.object_type IN ('calendar','external_container') AND policy.object_id=c.id)
          OR (policy.object_type='integration_account' AND policy.object_id=i.id))
        AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL OR
          (policy.visibility_scope<>'tenant' AND policy.owner_user_id IS DISTINCT FROM e.user_id)))
  `.execute(db)
  return rows.map(row => row.ref)
}

export async function readOwnRemovedRecords(db: Kysely<Database>, turn: Turn, refs: readonly string[]): Promise<Set<string>> {
  const removed = await removedTasksAndContacts(db, turn, refs)
  for (const ref of await cancelledInThisTurn(db, turn, refs)) removed.add(ref)
  return removed
}
