export type ActorType = 'user' | 'ai_employee' | 'system'

export interface RequestActorContext {
  traceId: string
  actorType: ActorType
  actorId: string
  /** Server-resolved human principal for an attributed agent; never accepted from client/model input. */
  principalUserId?: string | null
  source: string
  tenantId?: string | null
  ip?: string | null
  userAgent?: string | null
}

export interface MutationContext extends RequestActorContext {
  tenantId: string
}

export const SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000000'

export function resolveMutationContext(
  tenantId: string,
  context?: RequestActorContext
): MutationContext {
  return {
    tenantId,
    traceId: context?.traceId ?? crypto.randomUUID(),
    actorType: context?.actorType ?? 'system',
    actorId: context?.actorId ?? SYSTEM_ACTOR_ID,
    source: context?.source ?? 'api',
    ip: context?.ip ?? null,
    userAgent: context?.userAgent ?? null,
  }
}
