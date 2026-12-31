import { z } from 'zod'

import { getDatabase } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'

/** The tenant of the internal doors: the one membership of the configured service actor, never a value of a request. */
export async function resolveDoorTenant(): Promise<{ tenantId: string; userId: string; role: string } | null> {
  const actor = z.string().uuid().safeParse(process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID)
  if (!actor.success) return null
  const memberships = await runWithDatabaseTenantContext({ userId: actor.data }, () => getDatabase()
    .selectFrom('user_roles').select(['tenant_id', 'role'])
    .where('user_id', '=', actor.data).where('role', 'in', ['admin', 'user']).execute())
  const [membership] = memberships
  if (!membership || memberships.length !== 1) return null
  return { tenantId: membership.tenant_id, userId: actor.data, role: membership.role }
}
