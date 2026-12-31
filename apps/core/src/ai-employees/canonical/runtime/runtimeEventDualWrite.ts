import { agentSessionScope, getRuntimeDualWriteSourceSession } from '../../../db/repositories/agentSession'
import type { DeferredChatWorkingState } from './DeferredChatWorkingState'
/**
 * P08 dual-write boundary.
 *
 * The ordered `agent_session_event` row is the canonical lifecycle record. Only after that row has
 * committed does `emitRuntimeEvent` call this adapter, which maps the closed envelope to the two
 * legacy notification channels whose consumers remain unchanged during rollout:
 *
 * - `tool.execution.*` / `agent.runtime.*` activity events;
 * - `task.runtime.changed` on the task realtime bus.
 *
 * No consumer imports this module. Removing dual-write is therefore one deletion at this boundary,
 * not another emit-site migration.
 */

import type { Kysely, Transaction } from 'kysely'

import type { Database } from '../../../config/database'
import { activityEventService, type ActivityResult } from '../../../services/ActivityEventService'
import { publishTaskRealtimeEvent } from '../../../services/TaskRealtimeService'
import type { DeferredBrokerProgressEvent } from '../../../toolbroker/DeferredBrokerProgress'
import type { RuntimeEventFanout } from './emitRuntimeEvent'
import type { RuntimeEventEnvelope } from './runtimeEvents'

/**
 * Writers intentionally outside the ordered P08 lifecycle stream.
 *
 * The first five owners still insert null-sequence rows into `agent_session_event`; the reconnect
 * route excludes them and must not call the whole table authoritative until they are retired or
 * moved behind sequence allocation. The final two own different legacy stores and lack a proven
 * canonical session correlation, so P08 does not invent one merely to make the feed look complete.
 */
export const RUNTIME_EVENT_LEGACY_QUARANTINE = [
  {
    owner: 'AgentSessionService.appendEvent/session.compacted',
    boundary: 'agent_session_event null-sequence free-form session history',
  },
  {
    owner: 'AgentSessionService.step_recovery.confirmed',
    boundary: 'agent_session_event null-sequence exact-step recovery audit',
  },
  {
    owner: 'KyselyAgentSessionRuntimeDiagnosticEventAdapter',
    boundary: 'agent_session_event null-sequence diagnostic history',
  },
  {
    owner: 'ChatTurnLifecycleService',
    boundary: 'agent_session_event null-sequence chat materialization diagnostics',
  },
  {
    owner: 'AgentLoopVersionCutoverService',
    boundary: 'agent_session_event null-sequence one-shot runtime cutover audit',
  },
  {
    owner: 'ToolBrokerSessionService',
    boundary: 'broker-only sessions without canonical lifecycle correlation',
  },
  {
    owner: 'AgenticEngineService',
    boundary: 'legacy agent_events sessions without canonical lifecycle correlation',
  },
] as const

/** Deployment-relative, measurable gate for removing the legacy fanout adapter. */
export const RUNTIME_EVENT_DUAL_WRITE_REMOVAL_GATE = {
  observation_window_starts_after: 'envelope_reconnect_consumer_deployment',
  minimum_consecutive_days: 30,
  required_measurements: [
    'zero supported lifecycle rows written with null sequence',
    '100 percent replay-to-legacy parity in the production parity probe',
    'zero supported clients relying only on legacy task or activity lifecycle notifications',
  ],
} as const

export interface RuntimeEventDualWriteContext {
  sourceType?: string | null
  taskId?: string | null
  userId?: string | null
  hatId?: string | null
  isExternalSideEffect?: (toolKey: string) => boolean
}

/** Only serializable, server-derived Chat attribution is retained by the bookkeeping outbox. */
export interface ChatRuntimeActivityReplayContext {
  sourceType: 'chat'
  userId: string | null
  hatId: string | null
  externalSideEffectByEventId: Record<string, boolean | null>
  brokerEvents?: readonly DeferredBrokerProgressEvent[]
  workingEvents?: readonly DeferredChatWorkingState[]
  brokerSessionUpdates?: readonly import('../../../toolbroker/ToolBrokerSessionService').DeferredToolBrokerSessionMutation[]
}

type SessionRoute = {
  source_entity_type: string
  source_entity_id: string
} | null

function payloadRecord(event: RuntimeEventEnvelope): Record<string, unknown> {
  return event.payload_json as unknown as Record<string, unknown>
}

function activityEventType(event: RuntimeEventEnvelope): string {
  if (event.type === 'tool.requested') return 'tool.execution.started'
  if (event.type === 'tool.completed') return 'tool.execution.completed'
  if (event.type === 'tool.failed') return 'tool.execution.failed'
  if (event.type === 'tool.progress') return 'tool.execution.progress'
  return `agent.runtime.${event.type}`
}

function activityResult(event: RuntimeEventEnvelope): ActivityResult {
  // `run.yielded` is named explicitly so that adding it did not silently reclassify every
  // background handoff from `success` to `unknown` via the `.completed` suffix test below.
  // `result` answers "did this go wrong?", not "is the work finished?" -- the yield itself
  // succeeded, nothing failed, and the finished/not-finished distinction now rides on the
  // activity row's own `event_type` (`agent.runtime.run.yielded`), which is where a reader
  // looking for it should find it.
  if (event.type === 'run.yielded') return 'success'
  if (event.type.endsWith('.failed') || event.type === 'wait.expired') return 'failure'
  if (event.type.endsWith('.cancelled')) return 'cancelled'
  if (event.type.endsWith('.completed') || event.type === 'wait.resolved') return 'success'
  return 'unknown'
}

function actionFor(event: RuntimeEventEnvelope): string {
  if (event.type === 'tool.requested') return 'started'
  return event.type.split('.').at(-1) ?? 'updated'
}

function runtimeActivityInput(
  event: RuntimeEventEnvelope,
  context: RuntimeEventDualWriteContext,
  route: SessionRoute,
  externalSideEffect?: boolean | null
) {
  const payload = payloadRecord(event)
  const toolKey = typeof payload.tool_key === 'string' ? payload.tool_key : null
  return {
    eventType: activityEventType(event),
    eventVersion: 1,
    occurredAt: new Date(event.occurred_at),
    tenantId: event.tenant_id,
    workspaceId: event.tenant_id,
    userId: context.userId ?? null,
    hatId: context.hatId ?? null,
    actorType: 'sara_ai' as const,
    sessionId: event.session_id,
    client: 'backend' as const,
    objectType: route?.source_entity_type === 'task' ? 'task' : null,
    objectId: route?.source_entity_type === 'task' ? route.source_entity_id : null,
    action: actionFor(event),
    result: activityResult(event),
    durationMs: typeof payload.duration_ms === 'number' && payload.duration_ms >= 0
      ? payload.duration_ms : null,
    metadata: {
      runtime_event_id: event.event_id,
      runtime_event_sequence: event.sequence,
      runtime_event_type: event.type,
      agent_session_id: event.session_id,
      agent_session_run_id: event.run_id ?? null,
      agent_session_step_id: event.step_id ?? null,
      tool_name: toolKey,
      tool_call_id: typeof payload.tool_call_id === 'string' ? payload.tool_call_id : null,
      source_type: context.sourceType ?? null,
      external_side_effect: externalSideEffect !== undefined ? externalSideEffect
        : toolKey && context.isExternalSideEffect ? context.isExternalSideEffect(toolKey) : null,
      error_code: typeof payload.error_code === 'string' ? payload.error_code : null,
      expected_next_within_ms: event.expected_next_within_ms,
    },
  }
}

/** Strict and transaction-owned: an activity failure must roll back the projection and its ack. */
export async function replayChatRuntimeActivityEvent(
  trx: Transaction<Database>,
  event: RuntimeEventEnvelope,
  context: ChatRuntimeActivityReplayContext
): Promise<void> {
  await replayChatRuntimeActivityEvents(trx, [event], context)
}

/** Strict and transaction-owned: replay a whole chat batch through one Activity insert batch. */
export async function replayChatRuntimeActivityEvents(
  trx: Transaction<Database>,
  events: readonly RuntimeEventEnvelope[],
  context: ChatRuntimeActivityReplayContext
): Promise<void> {
  if (context.sourceType !== 'chat') throw new Error('RUNTIME_BOOKKEEPING_CHAT_ONLY')
  if (events.length === 0) return
  await activityEventService.emitActivityEventBatch(events.map((event) => ({
    ...runtimeActivityInput(event, context, null, context.externalSideEffectByEventId[event.event_id] ?? null),
    clientEventId: event.event_id,
  })), trx)
}

/** Creates one post-commit adapter; the session route lookup is cached across its fanout stages. */
export function createRuntimeEventDualWriteFanout(
  db: Kysely<Database>,
  context: RuntimeEventDualWriteContext = {}
): RuntimeEventFanout {
  let routePromise: Promise<SessionRoute> | null = null
  const routeFor = (event: RuntimeEventEnvelope): Promise<SessionRoute> => {
    if (context.taskId) {
      return Promise.resolve({ source_entity_type: 'task', source_entity_id: context.taskId })
    }
    routePromise ??= getRuntimeDualWriteSourceSession(agentSessionScope(event.tenant_id, db), { sessionId: event.session_id })
    return routePromise
  }

  return {
    async publishRealtime(event) {
      const route = await routeFor(event)
      if (!route || route.source_entity_type !== 'task') return
      const payload = payloadRecord(event)
      publishTaskRealtimeEvent({
        tenantId: event.tenant_id,
        taskId: route.source_entity_id,
        kind: 'task.runtime.changed',
        source: 'agent.runtime.event.dual_write',
        payload: {
          event_id: event.event_id,
          sequence: event.sequence,
          event_type: event.type,
          session_id: event.session_id,
          run_id: event.run_id ?? null,
          step_id: event.step_id ?? null,
          status_key: payload.status_key ?? null,
          expected_next_within_ms: event.expected_next_within_ms,
        },
      })
    },

    async recordActivity(event) {
      const route = await routeFor(event)
      await activityEventService.emitActivityEventBestEffort(runtimeActivityInput(event, context, route))
    },
  }
}
