import type { Kysely } from 'kysely'
import { getDatabase } from '../config/database'

export async function resolveRuntimeTenantId(input: {
  tenantId?: string | null
  userId?: string | null
  db?: Kysely<any>
}): Promise<string> {
  const explicitTenantId = input.tenantId?.trim()
  if (explicitTenantId) return explicitTenantId

  const userId = input.userId?.trim()
  if (!userId) {
    throw new Error('Active tenant is required for provider credential resolution.')
  }

  const db = (input.db ?? getDatabase()) as any

  try {
    const memberships = await db
      .selectFrom('user_roles')
      .select(['tenant_id'])
      .where('user_id', '=', userId)
      .execute()

    const tenantIds = Array.from(
      new Set(
        memberships
          .map((row: { tenant_id: string | null }) => row.tenant_id)
          .filter((value: string | null): value is string => Boolean(value))
      )
    )

    if (tenantIds.length === 1) return tenantIds[0] as string
    if (tenantIds.length > 1) {
      throw new Error('Active tenant is required for users with multiple tenant memberships.')
    }
  } catch (error) {
    const code = (error as any)?.code
    if (code !== '42P01') throw error
  }

  const profile = await db
    .selectFrom('user_profiles')
    .select(['tenant_id'])
    .where('user_id', '=', userId)
    .where('tenant_id', 'is not', null)
    .executeTakeFirst()

  if (profile?.tenant_id) return profile.tenant_id

  throw new Error('Active tenant is required for provider credential resolution.')
}
