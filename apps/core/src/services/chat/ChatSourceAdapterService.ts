import type {
  CoreEngineCommand,
  CoreEngineRequestContext,
  CorePrincipalType,
} from '../../coreengine'
import type { RequestActorContext } from '../logging/types'

export interface ChatSourceCommandInput {
  tenantId: string
  principalId: string
  principalType?: CorePrincipalType
  lane?: CoreEngineCommand['lane']
  threadId?: string | null
  activeHatId?: string | null
  messageText?: string | null
  rawIntent?: unknown
  commandEnvelope?: unknown
  toolSchemaHash?: string | null
  idempotencyKey?: string | null
  source?: CoreEngineCommand['source']
  traceId?: string
  actorContext: RequestActorContext
}

export interface ChatSourceCommandBundle {
  command: CoreEngineCommand
  requestContext: CoreEngineRequestContext
}

export function buildChatSourceCommand(input: ChatSourceCommandInput): ChatSourceCommandBundle {
  const command: CoreEngineCommand = {
    source: input.source || 'chat',
    lane: input.lane || 'chat',
    tenant_id: input.tenantId,
    principal_type: input.principalType ?? 'human',
    principal_id: input.principalId,
    thread_id: input.threadId ?? undefined,
    active_hat_id: input.activeHatId ?? null,
    message_text: input.messageText ?? null,
    raw_intent: input.rawIntent,
    command_envelope: input.commandEnvelope,
    tool_schema_hash: input.toolSchemaHash ?? null,
    idempotency_key: input.idempotencyKey ?? null,
  }

  return {
    command,
    requestContext: {
      traceId: input.traceId ?? input.actorContext.traceId,
      authenticatedTenantId: input.tenantId,
      actorContext: input.actorContext,
    },
  }
}
