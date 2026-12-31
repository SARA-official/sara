import { toolBrokerRunAbortRegistry } from '../../../../toolbroker/BrokerRunAbortRegistry'
import {
  publicToolBrokerExecutionSnapshot,
  ToolBrokerRunService,
  type ToolBrokerReplayReadiness,
} from '../../../../toolbroker/ToolBrokerRunService'
import { ToolBrokerSessionService } from '../../../../toolbroker/ToolBrokerSessionService'
import { cancelWorkPlannerRunsForBrokerRun } from '../../../../workplanner/WorkPlannerBrokerCancellationService'
import { notFoundError, resultPayloadString } from './errors'
import type { CanonicalAgentExecutorContext } from './shared'

function canAccessRun(ctx: CanonicalAgentExecutorContext, run: any): boolean {
  if (ctx.input.runtime?.sessionId && run.agent_session_id === ctx.input.runtime.sessionId)
    return true
  if (ctx.input.runtime?.runId && run.agent_session_run_id === ctx.input.runtime.runId) return true
  return Boolean(ctx.input.userId && run.requested_by === ctx.input.userId)
}

function serializeRun(
  run: any,
  events: any[] = [],
  replay: ToolBrokerReplayReadiness | null = null
) {
  return {
    broker_run_id: run.id,
    trace_id: run.trace_id,
    capability: {
      id: run.capability_id,
      version: run.capability_version,
      adapter_key: run.adapter_key,
      adapter_version: run.adapter_version,
      normalized_schema_version: run.normalized_schema_version,
    },
    capability_graph_snapshot_id: run.capability_graph_snapshot_id ?? null,
    tool_broker_session_id: run.tool_broker_session_id ?? null,
    execution_snapshot: publicToolBrokerExecutionSnapshot(run.execution_snapshot_json),
    status: run.status,
    status_message: run.status_message,
    coverage: run.coverage_json ?? {},
    metrics: run.metrics_json ?? {},
    retries: run.retries_json ?? [],
    fallbacks: run.fallbacks_json ?? [],
    semantic_progress_at: run.semantic_progress_at ?? null,
    cancel_requested_at: run.cancel_requested_at ?? null,
    completed_at: run.completed_at ?? null,
    replay,
    events: events.map((event) => ({
      event_type: event.event_type,
      category: event.category,
      phase: event.phase,
      status: event.status,
      detail: event.safe_detail_json ?? {},
      coverage: event.coverage_json ?? {},
      created_at: event.created_at,
    })),
  }
}

export async function executeCanonicalAgentToolBrokerRunTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName !== 'connected_search_status_read' && ctx.input.toolName !== 'connected_search_cancel') {
    return null
  }

  const brokerRunId = String((ctx.parsed.data as any).broker_run_id)
  const runs = new ToolBrokerRunService(ctx.db as any)
  const current = await runs.get(ctx.input.tenantId, brokerRunId)
  if (!current || !canAccessRun(ctx, current)) {
    return notFoundError('Tool Broker run not found.')
  }

  if (ctx.input.toolName === 'connected_search_cancel') {
    const cancelled = await runs.requestCancellation(ctx.input.tenantId, brokerRunId)
    const workPlannerCancellation = await cancelWorkPlannerRunsForBrokerRun(
      { tenantId: ctx.input.tenantId, brokerRunId },
      ctx.db as any
    )
    const providerAbortRequested = toolBrokerRunAbortRegistry.abort(brokerRunId)
    if (cancelled.tool_broker_session_id) {
      await new ToolBrokerSessionService(ctx.db as any).close({
        tenantId: ctx.input.tenantId,
        sessionId: cancelled.tool_broker_session_id,
        status: 'cancelled',
        safePayload: { reason: 'connected_search_cancel', broker_run_id: brokerRunId },
      })
    }
    const [events, replay] = await Promise.all([
      runs.listEvents(ctx.input.tenantId, brokerRunId),
      runs.getReplayReadiness(ctx.input.tenantId, brokerRunId),
    ])
    return resultPayloadString({
      ...serializeRun(cancelled, events, replay),
      provider_abort_requested: providerAbortRequested,
      workplanner_cancellation: workPlannerCancellation,
    })
  }

  const [events, replay] = await Promise.all([
    runs.listEvents(ctx.input.tenantId, brokerRunId),
    runs.getReplayReadiness(ctx.input.tenantId, brokerRunId),
  ])
  return resultPayloadString(serializeRun(current, events, replay))
}
