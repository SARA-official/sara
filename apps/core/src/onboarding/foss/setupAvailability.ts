import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { getSupabaseServiceClient } from '../../lib/auth'

type SetupEntry = {
  installation_uuid: string
  tenant_id: string | null
  technical_user_id: string | null
  issued_at: Date | null
  claimed_at: Date | null
}

export async function readFossSetupAvailability(db: Kysely<Database>): Promise<
  { kind: 'unavailable' } | { kind: 'waiting' } | { kind: 'issued' }
> {
  const { rows: [entry] } = await sql<SetupEntry>`
    SELECT installation_uuid, tenant_id, technical_user_id, issued_at, claimed_at
    FROM public.foss_welcome_setup WHERE installation_id
  `.execute(db)
  if (entry?.claimed_at) return { kind: 'unavailable' }
  if (entry?.issued_at && entry.tenant_id && entry.technical_user_id) {
    return { kind: 'issued' }
  }

  // The unauthenticated Core DB scope cannot see existing tenants through RLS.
  // Use the existing installation Auth/service read to determine freshness and
  // expose only the public routing decision.
  const service = getSupabaseServiceClient()
  const technicalEmail = entry ? `onboarding+${entry.installation_uuid}@setup.invalid` : null
  const [accounts, tenants, bootstrap] = await Promise.all([
    service.auth.admin.listUsers({ page: 1, perPage: 2 }),
    service.from('tenant').select('id').limit(2),
    entry && technicalEmail ? service.from('tenant_bootstrap_operation').select('tenant_id')
      .eq('idempotency_key', entry.installation_uuid).eq('owner_email', technicalEmail).maybeSingle() : null,
  ])
  if (accounts.error || tenants.error || bootstrap?.error) throw new Error('FOSS installation freshness is unavailable')

  const users = accounts.data.users
  const onlySetupIdentity = users.length === 1 && technicalEmail &&
    users[0]?.email === technicalEmail &&
    users[0]?.app_metadata?.sara_foss_setup_installation_id === entry?.installation_uuid &&
    (!entry?.technical_user_id || users[0]?.id === entry.technical_user_id)
  const setupTenantId = entry?.tenant_id ?? bootstrap?.data?.tenant_id
  const onlySetupTenant = tenants.data?.length === 1 && tenants.data[0]?.id === setupTenantId
  if ((users.length && !onlySetupIdentity) || (tenants.data?.length && !onlySetupTenant)) {
    return { kind: 'unavailable' }
  }
  return { kind: 'waiting' }
}
