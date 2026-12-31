import { SARA_OWNER_TENANT_ID } from '../../config/ownerTenant'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'

export function isDevelopmentOwner(input: { tenantId: string; userId: string }) {
  const actor = getDatabaseTenantContext()
  return input.tenantId === SARA_OWNER_TENANT_ID && actor?.tenantId === input.tenantId &&
    actor.userId === input.userId && [process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID, process.env.SARA_TURN_ENTRY_OWNER_USER_ID]
      .some(userId => userId && userId.toLowerCase() === input.userId.toLowerCase())
}
