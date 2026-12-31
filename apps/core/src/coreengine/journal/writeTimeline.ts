import { getDatabase } from '../../config/database'
import type { Database } from '../../config/database'
import { sql, type Transaction } from 'kysely'
import type { CoreGate, CoreEngineSource, ResolvedCoreContext } from '../types'

export interface WriteCoreTimelineInput {
  context: ResolvedCoreContext
  source: CoreEngineSource
  trace_id: string
  action_log_id: string
  intent: string
  gate: CoreGate
  execution_status: 'noop' | 'queued' | 'executed' | 'error'
  mutation_count: number
}

export interface JournalEventIdentity {
  id: string
  createdAt: Date
}

export function coreTimelineEventValues(
  input: WriteCoreTimelineInput,
  identity: JournalEventIdentity = { id: crypto.randomUUID(), createdAt: new Date() }
) {
  return {
    id: identity.id,
    tenant_id: input.context.tenant_id,
    hat_id: input.context.hat_id,
    occurred_at: identity.createdAt,
    event_type: `coreengine.command.${input.execution_status}`,
    actor_contact_id: null,
    contact_id: null,
    company_id: null,
    project_id: null,
    task_id: null,
    interaction_id: null,
    calendar_event_id: null,
    payload: {
      trace_id: input.trace_id,
      action_log_id: input.action_log_id,
      source: input.source,
      intent: input.intent,
      gate: input.gate,
      mutation_count: input.mutation_count,
    },
    created_at: identity.createdAt,
  }
}

export async function writeCoreTimelineEvent(
  input: WriteCoreTimelineInput,
  retryIdentity?: JournalEventIdentity
): Promise<void> {
  try {
    await getDatabase()
      .insertInto('timeline_event')
      .values(coreTimelineEventValues(input, retryIdentity))
      .$if(retryIdentity !== undefined, (query) =>
        query.onConflict((conflict) => conflict.column('id').doNothing())
      )
      .execute()
  } catch (error) {
    console.warn('[CoreEngine] Failed to journal timeline event', {
      traceId: input.trace_id,
      error,
    })
  }
}

/**
 * Strict transaction-owned timeline tail for a committed canonical Chat finalizer receipt.
 * Unlike the legacy best-effort writer above, failures propagate so the caller can roll the
 * action-log result and both correlated event rows back together.
 */
export async function ensureCanonicalChatTimelineEvent(input: {
  trx: Transaction<Database>
  tenantId: string
  hatId: string
  traceId: string
  actionLogId: string
  actionCreatedAt: Date
  intent: string
  gate: CoreGate
  mutationCount: number
}): Promise<void> {
  // The event is written after the action it names. One day covers any clock difference and keeps
  // this lookup on (tenant_id, event_type, occurred_at) instead of every command of the tenant.
  const since = new Date(new Date(input.actionCreatedAt).getTime() - 86_400_000)
  const eventType = 'coreengine.command.executed'
  const matching = await input.trx
    .selectFrom('timeline_event')
    .select(['event_type', 'payload'])
    .where('tenant_id', '=', input.tenantId)
    .where('event_type', '=', eventType)
    .where('occurred_at', '>=', since)
    .where(sql<boolean>`payload ->> 'action_log_id' = ${input.actionLogId}`)
    .forUpdate()
    .execute()

  const expectedPayload = {
    trace_id: input.traceId,
    action_log_id: input.actionLogId,
    source: 'chat',
    intent: input.intent,
    gate: input.gate,
    mutation_count: input.mutationCount,
  }
  if (matching.length > 1) throw new Error('CANONICAL_CHAT_TIMELINE_DUPLICATE')
  if (matching.length === 1) {
    const existing = matching[0]!.payload as Record<string, unknown> | null
    if (
      matching[0]!.event_type !== eventType ||
      !existing ||
      Object.entries(expectedPayload).some(([key, value]) => existing[key] !== value)
    ) {
      throw new Error('CANONICAL_CHAT_TIMELINE_MISMATCH')
    }
    return
  }

  const now = new Date()
  await input.trx
    .insertInto('timeline_event')
    .values({
      id: crypto.randomUUID(),
      tenant_id: input.tenantId,
      hat_id: input.hatId,
      occurred_at: now,
      event_type: eventType,
      actor_contact_id: null,
      contact_id: null,
      company_id: null,
      project_id: null,
      task_id: null,
      interaction_id: null,
      calendar_event_id: null,
      payload: expectedPayload,
      created_at: now,
    })
    .execute()
}
