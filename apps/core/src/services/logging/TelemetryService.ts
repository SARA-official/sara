import { getDatabase } from '../../config/database'
import { logMaintenanceJob } from '../../jobs/logMaintenanceJob'
import type { ActorType, MutationContext } from './types'

interface StartSessionInput {
  tenantId: string
  userId: string
  channel: 'app' | 'email' | 'webhook' | 'api'
}

interface LogEventInput {
  tenantId: string
  sessionId: string
  traceId: string
  actorType: ActorType
  actorId: string
  eventType: string
  payload: Record<string, unknown>
  metrics?: Record<string, unknown> | null
}

interface LogDebugInput {
  tenantId: string
  traceId: string
  sessionId: string
  actorType: ActorType
  actorId: string
  debugType: 'chain_of_thought' | 'full_prompt' | 'tool_raw_response' | 'context_snapshot'
  debugPayload: string
}

export class TelemetryService {
  private db = getDatabase()

  async startSession(input: StartSessionInput): Promise<string> {
    const session = await this.db
      .insertInto('interaction_session')
      .values({
        tenant_id: input.tenantId,
        user_id: input.userId,
        channel: input.channel,
        started_at: new Date(),
      })
      .returning(['id'])
      .executeTakeFirstOrThrow()

    return session.id
  }

  async endSession(sessionId: string): Promise<void> {
    await this.db
      .updateTable('interaction_session')
      .set({ ended_at: new Date() })
      .where('id', '=', sessionId)
      .execute()
  }

  async logEvent(input: LogEventInput): Promise<void> {
    const createdAt = new Date()
    await logMaintenanceJob.ensureCurrentPartitions(['interaction_event'], createdAt)

    await this.db
      .insertInto('interaction_event')
      .values({
        tenant_id: input.tenantId,
        session_id: input.sessionId,
        trace_id: input.traceId,
        actor_type: input.actorType,
        actor_id: input.actorId,
        event_type: input.eventType,
        payload: input.payload,
        metrics: input.metrics ?? null,
        created_at: createdAt,
      })
      .execute()
  }

  async logDebug(input: LogDebugInput): Promise<void> {
    const createdAt = new Date()
    await logMaintenanceJob.ensureCurrentPartitions(['interaction_debug'], createdAt)

    await this.db
      .insertInto('interaction_debug')
      .values({
        tenant_id: input.tenantId,
        trace_id: input.traceId,
        session_id: input.sessionId,
        actor_type: input.actorType,
        actor_id: input.actorId,
        debug_type: input.debugType,
        debug_payload: input.debugPayload,
        created_at: createdAt,
      })
      .execute()
  }

  async logEventBestEffort(input: LogEventInput): Promise<void> {
    try {
      await this.logEvent(input)
    } catch (error) {
      // Do not break user-facing operations when telemetry fails.
      console.error('[TelemetryService] Failed to log event:', error)
    }
  }

  async logConflict(context: MutationContext, entityType: string, entityId: string): Promise<void> {
    if (context.actorType !== 'user') {
      return
    }

    try {
      const sessionId = await this.startSession({
        tenantId: context.tenantId,
        userId: context.actorId,
        channel: 'api',
      })

      await this.logEvent({
        tenantId: context.tenantId,
        sessionId,
        traceId: context.traceId,
        actorType: context.actorType,
        actorId: context.actorId,
        eventType: 'error',
        payload: {
          error_type: 'optimistic_lock_conflict',
          stage: 'mutation',
          entity_type: entityType,
          entity_id: entityId,
          message: 'Optimistic lock conflict detected',
        },
      })

      await this.endSession(sessionId)
    } catch (error) {
      console.error('[TelemetryService] Failed to log conflict:', error)
    }
  }
}

export const telemetryService = new TelemetryService()
