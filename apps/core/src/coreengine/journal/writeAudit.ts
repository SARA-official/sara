import { randomUUID } from 'node:crypto'

import { getDatabase } from '../../config/database'
import type { Database } from '../../config/database'
import type { Transaction } from 'kysely'
import type { JournalEventIdentity } from './writeTimeline'
import type { CoreEngineSource, ResolvedCoreContext } from '../types'

export interface WriteCoreAuditInput {
  context: ResolvedCoreContext
  source: CoreEngineSource
  trace_id: string
  action_log_id: string
  status: 'success' | 'error' | 'queued'
}

function toAuditActorType(
  actorType: ResolvedCoreContext['actor']['type']
): 'user' | 'ai_employee' | 'system' {
  if (actorType === 'agent') {
    return 'ai_employee'
  }
  return actorType
}

function toAuditStatus(status: WriteCoreAuditInput['status']): 'success' | 'failed' | 'conflict' {
  if (status === 'error') {
    return 'failed'
  }
  return 'success'
}

export function coreAuditEventValues(
  input: WriteCoreAuditInput,
  identity?: JournalEventIdentity
) {
  return {
    ...(identity ? { id: identity.id } : {}),
    tenant_id: input.context.tenant_id,
    trace_id: input.trace_id,
    actor_type: toAuditActorType(input.context.actor.type),
    actor_id: input.context.actor.id,
    source: `coreengine:${input.source}`,
    action: 'create' as const,
    status: toAuditStatus(input.status),
    entity_type: 'coreengine_command',
    entity_id: input.action_log_id,
    parent_entity_type: null,
    parent_entity_id: null,
    ip: null,
    user_agent: null,
    created_at: identity?.createdAt ?? new Date(),
  }
}

export async function writeCoreAuditEvent(
  input: WriteCoreAuditInput,
  retryIdentity?: JournalEventIdentity
): Promise<void> {
  try {
    await getDatabase()
      .insertInto('audit_activity')
      .values(coreAuditEventValues(input, retryIdentity))
      .$if(retryIdentity !== undefined, (query) =>
        query.onConflict((conflict) => conflict.columns(['created_at', 'id']).doNothing())
      )
      .execute()
  } catch (error) {
    console.warn('[CoreEngine] Failed to journal audit activity', {
      traceId: input.trace_id,
      error,
    })
  }
}

/**
 * Strict transaction-owned audit tail for a committed canonical Chat finalizer receipt. The
 * historical writer above intentionally remains best effort for every other CoreEngine path.
 */
export async function ensureCanonicalChatAuditEvent(input: {
  trx: Transaction<Database>
  tenantId: string
  traceId: string
  actorType: 'user' | 'agent' | 'system'
  actorId: string
  actionLogId: string
}): Promise<void> {
  const source = 'coreengine:chat'
  const actorType = input.actorType === 'agent' ? 'ai_employee' : input.actorType
  const matching = await input.trx
    .selectFrom('audit_activity')
    .select(['trace_id', 'actor_type', 'actor_id', 'source', 'action', 'status'])
    .where('tenant_id', '=', input.tenantId)
    .where('entity_type', '=', 'coreengine_command')
    .where('entity_id', '=', input.actionLogId)
    .where('source', '=', source)
    .where('action', '=', 'create')
    .forUpdate()
    .execute()

  if (matching.length > 1) throw new Error('CANONICAL_CHAT_AUDIT_DUPLICATE')
  if (matching.length === 1) {
    const existing = matching[0]!
    if (
      existing.trace_id !== input.traceId ||
      existing.actor_type !== actorType ||
      existing.actor_id !== input.actorId ||
      existing.status !== 'success'
    ) {
      throw new Error('CANONICAL_CHAT_AUDIT_MISMATCH')
    }
    return
  }

  await input.trx
    .insertInto('audit_activity')
    .values({
      id: randomUUID(),
      tenant_id: input.tenantId,
      trace_id: input.traceId,
      actor_type: actorType,
      actor_id: input.actorId,
      source,
      action: 'create',
      status: 'success',
      entity_type: 'coreengine_command',
      entity_id: input.actionLogId,
      parent_entity_type: null,
      parent_entity_id: null,
      ip: null,
      user_agent: null,
      created_at: new Date(),
    })
    .execute()
}
