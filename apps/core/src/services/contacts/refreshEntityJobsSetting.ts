import { tenantSettingsService } from '../TenantSettingsService'

export const CONTACT_REFRESH_ENTITY_JOBS_SETTING_KEY = 'contacts.refresh_entity_jobs'

interface ContactRefreshEntityJobsSetting {
  enabled?: boolean
}

/** Missing or malformed settings preserve the product default: refresh jobs are enabled. */
export async function contactRefreshEntityJobsEnabled(tenantId: string): Promise<boolean> {
  const setting = await tenantSettingsService.getSetting<ContactRefreshEntityJobsSetting>(
    tenantId,
    CONTACT_REFRESH_ENTITY_JOBS_SETTING_KEY
  )
  return setting?.enabled !== false
}
