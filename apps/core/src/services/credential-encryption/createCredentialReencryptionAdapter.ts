import {
  GeneralCredentialReencryptionAdapter,
  type GeneralCredentialStoreKey,
} from './GeneralCredentialReencryptionAdapter'
import type { CredentialReencryptionAdapter } from './CredentialReencryptionService'
import { TenantApiKeyReencryptionAdapter } from './TenantApiKeyReencryptionAdapter'

const GENERAL_STORES = new Set<GeneralCredentialStoreKey>([
  'integration_secret.payload',
  'integration_oauth_client_config.client_secret',
  'integration_telegram_tenant_credential.payload',
  'tenant_bootstrap_operation.invitation_token',
  'user_settings.legacy_provider_value',
])

export function createCredentialReencryptionAdapter(input: {
  storeKey: string
  sourceKeyVersion: string
  targetKeyVersion: string
  includeInactive?: boolean
}): CredentialReencryptionAdapter {
  if (input.storeKey === 'tenant_api_keys.key' || input.storeKey === 'user_api_keys.key') {
    return new TenantApiKeyReencryptionAdapter({ ...input, storeKey: input.storeKey })
  }
  if (GENERAL_STORES.has(input.storeKey as GeneralCredentialStoreKey)) {
    return new GeneralCredentialReencryptionAdapter({
      ...input,
      storeKey: input.storeKey as GeneralCredentialStoreKey,
    })
  }
  throw new Error('credential store has no approved re-encryption adapter')
}
