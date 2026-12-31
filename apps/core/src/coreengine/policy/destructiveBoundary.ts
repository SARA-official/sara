import type { CoreEngineCommand, CoreEngineRequestContext, CorePrincipalType } from '../types'
import type { IntentRisk } from './intentRisk'

interface CommandOrigin {
  command: Pick<CoreEngineCommand, 'source' | 'lane'> &
    Partial<Pick<CoreEngineCommand, 'tenant_id' | 'thread_id'>>
  principalType: CorePrincipalType
  principalId?: string
  actorType?: string
  actorId?: string
  requestContext?: CoreEngineRequestContext
}

/** SARA carries out what the signed-in person asks for in the running turn of the Chat. */
function isOwnerChatTurn(input: CommandOrigin): boolean {
  const request = input.requestContext
  const agent = request?.actorContext
  return (
    input.command.source === 'chat' &&
    input.command.lane === 'execution' &&
    Boolean(input.command.thread_id) &&
    input.principalType === 'human' &&
    input.actorType === 'user' &&
    Boolean(input.principalId) &&
    input.actorId === input.principalId &&
    Boolean(input.command.tenant_id) &&
    request?.authenticatedTenantId === input.command.tenant_id &&
    request?.authenticatedUserId === input.principalId &&
    Boolean(request?.authenticatedChatTurnId?.trim()) &&
    agent?.source === 'canonical-agent' &&
    agent?.actorType === 'ai_employee' &&
    agent?.tenantId === input.command.tenant_id &&
    Boolean(agent?.actorId)
  )
}

/**
 * Direct human UI actions that already carry an explicit product confirmation and a signed-in
 * owner's explicit Chat request to soft-delete their own Task or to archive a project are user
 * confirmations. Hat autonomy still governs background/agent and other destructive execution paths.
 */
export function shouldApplyManualAutonomyBlock(input: CommandOrigin & {
  intentRisk: IntentRisk
  intent: string
  hatId: string | null
  confirmed?: boolean
}): boolean {
  if (input.intentRisk !== 'destructive' || !input.hatId) return false
  const isDirectHumanUi =
    input.command.source === 'ui' &&
    input.command.lane === 'execution' &&
    input.principalType === 'human' &&
    (input.intent === 'tasks.delete' ||
      input.intent === 'proposals.reject' ||
      input.intent === 'proposals.cancel' ||
      (input.intent === 'initiative.archive' && input.confirmed === true))
  const isExplicitOwnerChat =
    (input.intent === 'tasks.delete' ||
      (input.intent === 'initiative.archive' && input.confirmed === true)) &&
    isOwnerChatTurn(input)
  return !isDirectHumanUi && !isExplicitOwnerChat
}

/** Confirmed by the person: with the button of the app, or in words in the current Chat message. */
export function isConfirmedDirectHumanInitiativeArchive(input: CommandOrigin & {
  intent: string
  confirmed: boolean
}): boolean {
  return (
    input.intent === 'initiative.archive' &&
    input.confirmed &&
    ((input.command.source === 'ui' &&
      input.command.lane === 'execution' &&
      input.principalType === 'human') ||
      isOwnerChatTurn(input))
  )
}
