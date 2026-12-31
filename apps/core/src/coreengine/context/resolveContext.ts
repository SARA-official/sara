import { getDatabase } from '../../config/database'
import { getOrCreateUnassignedHatId, assertHatBelongsToTenant } from '../../services/hat-context'
import { OperationError } from '../../utils/errors'
import type { CoreEngineCommand, CoreEngineRequestContext, PreloadedChatThread, ResolvedCoreContext } from '../types'
import { getEffectivePolicyForPrincipal, resolveTeamAgentPrincipal } from '../registry/teamRegistry'
import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { verifiedProactiveOperationPrincipal } from '../../services/ProactivePolicy'

function canAgentProceedWithoutPolicy(command: CoreEngineCommand): boolean {
  const intent = command.raw_intent?.intent
  return (
    command.source === 'chat' &&
    (intent === 'chat.message.create' || intent === 'chat.message.attach_run')
  )
}

interface ThreadContextRow {
  id: string
  tenant_id: string
  hat_id: string | null
}

/**
 * The preloaded row, but only when it is the row this command is about.
 *
 * The identity and tenant re-check is the whole reason a preloaded row is safe to accept: it makes
 * a mismatched row cost one query rather than resolve the wrong thread's hat scope.
 */
function usablePreloadedThread(
  preloaded: PreloadedChatThread | null | undefined,
  threadId: string,
  tenantId: string
): ThreadContextRow | undefined {
  if (!preloaded) return undefined
  if (preloaded.id !== threadId || preloaded.tenant_id !== tenantId) return undefined
  return { id: preloaded.id, tenant_id: preloaded.tenant_id, hat_id: preloaded.hat_id }
}

export async function resolveCoreContext(
  command: CoreEngineCommand,
  preloadedThread?: PreloadedChatThread | null,
  requestContext?: CoreEngineRequestContext
): Promise<ResolvedCoreContext> {
  const db = getDatabase()

  const tenantId = command.tenant_id
  const activeHatId = command.active_hat_id ?? null
  let thread: ThreadContextRow | undefined

  if (command.thread_id) {
    thread =
      usablePreloadedThread(preloadedThread, command.thread_id, tenantId) ??
      (await db
        .selectFrom('chat_threads')
        .select(['id', 'tenant_id', 'hat_id'])
        .where('id', '=', command.thread_id)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst())

    if (!thread) {
      throw new OperationError('Thread not found for tenant', 'NOT_FOUND', 404)
    }
  }

  if (activeHatId) {
    await assertHatBelongsToTenant(db, activeHatId, tenantId)
  }

  // Thread scope is authoritative once thread is bound to a hat.
  let resolvedHatId = thread?.hat_id ?? null
  if (!resolvedHatId && activeHatId) {
    resolvedHatId = activeHatId
  }
  if (!resolvedHatId) {
    resolvedHatId = await getOrCreateUnassignedHatId(db, tenantId)
  }

  const principalType =
    command.principal_type ?? (command.actor?.type === 'user' ? 'human' : command.actor?.type)
  const principalId = command.principal_id ?? command.actor?.id

  if (!principalType || !principalId) {
    throw new OperationError(
      'principal_type and principal_id (or legacy actor) are required',
      'VALIDATION_ERROR',
      400
    )
  }

  if (principalType === 'agent') {
    const context = getDatabaseTenantContext()
    const identity = context?.canonicalAgentOperation
    const authority = requestContext?.canonicalChatRunCommitAuthority
    // Identity resolution precedes Core's existing idempotency replay guard. This exception
    // carries no new write grant: that guard and the canonical finalizer still decide replay.
    const terminalReplyIdentity = command.source === 'chat' && command.raw_intent?.intent === 'chat.message.create' &&
      Boolean(identity && authority && requestContext?.authenticatedTenantId === tenantId &&
        requestContext.authenticatedChatTurnId === identity.turnId && authority.tenantId === tenantId &&
        authority.sessionId === identity.sessionId && authority.runId === identity.runId &&
        authority.turnId === identity.turnId && authority.leaseOwner === identity.leaseOwner &&
        authority.leaseGeneration === identity.leaseGeneration)
    const privatePrincipal = context?.tenantId === tenantId &&
      context.userId === context.canonicalAgentOperation?.userId &&
      await verifiedProactiveOperationPrincipal(db, tenantId, principalId, identity, terminalReplyIdentity)
    if (!privatePrincipal) await resolveTeamAgentPrincipal(tenantId, principalId)
  }

  const effectivePolicy = await getEffectivePolicyForPrincipal({
    tenantId,
    principalType,
    principalId,
    hatId: resolvedHatId,
  })

  if (principalType === 'agent' && !effectivePolicy && !canAgentProceedWithoutPolicy(command)) {
    throw new OperationError(
      'Agent has no effective policy assignment and no default policy exists',
      'FORBIDDEN',
      403
    )
  }

  const actorType = principalType === 'human' ? 'user' : principalType

  return {
    tenant_id: tenantId,
    hat_id: resolvedHatId,
    actor: {
      type: actorType,
      id: principalId,
    },
    principal: {
      type: principalType,
      id: principalId,
    },
    thread_id: thread?.id,
  }
}
