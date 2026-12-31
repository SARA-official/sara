import type { Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import type { CanonicalAgentAgentRow } from '../task/context'

export async function loadAgentRow(
  db: Kysely<Database>,
  tenantId: string,
  agentId: string
): Promise<(CanonicalAgentAgentRow & { personality_profile_id: string | null }) | null> {
  const row = await db
    .selectFrom('agent')
    .select([
      'id',
      'tenant_id',
      'name',
      'agent_key',
      'display_name',
      'role',
      'role_name',
      'department',
      'prompt_fragment',
      'personality_profile_id',
      'policy_id',
      'hat_id',
      'status',
      'avatar_url',
      'created_at',
      'updated_at',
    ])
    .where('id', '=', agentId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst()

  return (row as (CanonicalAgentAgentRow & { personality_profile_id: string | null }) | undefined) ?? null
}
