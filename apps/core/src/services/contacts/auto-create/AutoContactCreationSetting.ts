import { sql, type Kysely } from 'kysely'
import { TenantSettingsService } from '../../TenantSettingsService'

export const AUTO_CONTACT_CREATION_SETTING = 'contacts.auto_create_enabled'

/** Missing means the documented default ON; preserve historical scalar boolean overrides. */
export function autoContactCreationEnabled(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'boolean') return value
  if (typeof value === 'object' && !Array.isArray(value) && 'enabled' in value && typeof value.enabled === 'boolean')
    return value.enabled
  throw new Error('CONTACT_AUTO_CREATION_SETTING_INVALID')
}

/** Same key as TenantSettingsService's mutation lock, including the missing-row case.
 * A completed OFF mutation is observed before any later automatic create admission.
 */
export async function admitAutomaticContactCreation(db: Kysely<any>, tenantId: string): Promise<boolean> {
  await sql`SELECT pg_advisory_xact_lock_shared(
    hashtextextended(${`tenant-setting:${tenantId}:${AUTO_CONTACT_CREATION_SETTING}`}, 0)
  )`.execute(db)
  return autoContactCreationEnabled(await new TenantSettingsService(db).getSetting(tenantId, AUTO_CONTACT_CREATION_SETTING))
}
