import { randomUUID } from 'node:crypto'
import { sql, type Transaction } from 'kysely'

import type { Database } from '../config/database'
import type { AppendToolBrokerEventInput, ToolBrokerEventCategory } from './ToolBrokerRunService'
import { enforceToolBrokerPersistenceBudget, TOOL_BROKER_PROGRESS_EVENT_MAX_BYTES } from './ToolBrokerPersistenceBudget'

/** Closed telemetry intent, carried by the existing Chat bookkeeping group, never executable SQL. */
export interface DeferredBrokerProgressEvent {
  id: string
  tenantId: string
  runId: string
  category: ToolBrokerEventCategory
  eventType: string
  phase: string | null
  status: string
  safeDetail: Record<string, unknown>
  coverage: Record<string, unknown>
  createdAt: string
}

export function captureDeferredBrokerProgress(input: AppendToolBrokerEventInput): DeferredBrokerProgressEvent {
  if (!input.tenantId || !input.runId || !input.eventType || !input.status ||
      !['liveness', 'semantic_progress', 'diagnostic', 'terminal'].includes(input.category)) {
    throw new Error('BROKER_BOOKKEEPING_INVALID_EVENT')
  }
  // Use exactly the persistence budgets/redaction of the current progress writer. Capture now,
  // so a later callback mutation or an uncertain COMMIT cannot change the durable retry unit.
  return JSON.parse(JSON.stringify({
    id: randomUUID(), tenantId: input.tenantId, runId: input.runId,
    category: input.category, eventType: input.eventType, phase: input.phase ?? null,
    status: input.status, createdAt: new Date().toISOString(),
    safeDetail: enforceToolBrokerPersistenceBudget({ value: input.safeDetail ?? {},
      maxBytes: TOOL_BROKER_PROGRESS_EVENT_MAX_BYTES, field: 'progress.safe_detail_json' }),
    coverage: enforceToolBrokerPersistenceBudget({ value: input.coverage ?? {},
      maxBytes: TOOL_BROKER_PROGRESS_EVENT_MAX_BYTES, field: 'progress.coverage_json' }),
  })) as DeferredBrokerProgressEvent
}

/** Strict replay shares Activity+Ack's transaction; it never locks an agent_session row. */
export async function replayDeferredBrokerProgress(
  trx: Transaction<Database>,
  input: { tenantId: string; runId: string; events: readonly DeferredBrokerProgressEvent[] }
): Promise<void> {
  if (!input.events.length) return
  if (input.events.some(event => event.tenantId !== input.tenantId ||
      !['liveness', 'semantic_progress', 'diagnostic', 'terminal'].includes(event.category) ||
      !Number.isFinite(Date.parse(event.createdAt)))) {
    throw new Error('BROKER_BOOKKEEPING_EVENT_SCOPE_MISMATCH')
  }
  const brokerIds = [...new Set(input.events.map(event => event.runId))]
  // Both IDs are server-derived, but the durable Broker row remains the binding authority.
  const bound = await sql<{ id: string }>`SELECT id FROM public.tool_broker_run
    WHERE tenant_id = ${input.tenantId}::uuid AND agent_session_run_id = ${input.runId}::uuid
      AND id = ANY(${brokerIds}::uuid[])`.execute(trx)
  if (bound.rows.length !== brokerIds.length) throw new Error('BROKER_BOOKKEEPING_RUN_SCOPE_MISMATCH')
  const rows = input.events.map((event, ordinal) => ({ id: event.id, broker_run_id: event.runId,
    category: event.category, event_type: event.eventType, phase: event.phase, status: event.status,
    safe_detail_json: event.safeDetail, coverage_json: event.coverage,
    created_at: event.createdAt, ordinal }))
  const data = JSON.stringify(rows)
  await sql`INSERT INTO public.tool_broker_progress_event
      (id, tenant_id, broker_run_id, category, event_type, phase, status,
       safe_detail_json, coverage_json, created_at)
    SELECT frame.id::uuid, ${input.tenantId}::uuid, frame.broker_run_id::uuid,
      frame.category, frame.event_type, frame.phase, frame.status,
      frame.safe_detail_json, frame.coverage_json, frame.created_at::timestamptz
    FROM jsonb_to_recordset(${data}::jsonb) AS frame(id text, broker_run_id text,
      category text, event_type text, phase text, status text, safe_detail_json jsonb,
      coverage_json jsonb, created_at text, ordinal integer)
    ORDER BY frame.ordinal
    ON CONFLICT (id) DO NOTHING`.execute(trx)
  // An idempotency collision must not acknowledge a different tenant, run or event payload.
  // Keep each lookup on the primary key; a flattened join scans the event history.
  const confirmed = await sql<{ count: number }>`SELECT count(*)::int AS count
    FROM jsonb_to_recordset(${data}::jsonb) AS frame(id text, broker_run_id text,
      category text, event_type text, phase text, status text, safe_detail_json jsonb,
      coverage_json jsonb, created_at text, ordinal integer)
    JOIN LATERAL (
      SELECT * FROM public.tool_broker_progress_event WHERE id = frame.id::uuid OFFSET 0
    ) AS stored ON stored.tenant_id = ${input.tenantId}::uuid
      AND stored.broker_run_id = frame.broker_run_id::uuid
      AND stored.category = frame.category AND stored.event_type = frame.event_type
      AND stored.phase IS NOT DISTINCT FROM frame.phase AND stored.status = frame.status
      AND stored.safe_detail_json = frame.safe_detail_json AND stored.coverage_json = frame.coverage_json
      AND stored.created_at = frame.created_at::timestamptz`.execute(trx)
  if (confirmed.rows[0]?.count !== rows.length) throw new Error('BROKER_BOOKKEEPING_IDENTITY_CONFLICT')
}
