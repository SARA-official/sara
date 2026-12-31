export type CredentialEncryptionDomain = 'api_key' | 'general'

export interface CredentialStoreDescriptor {
  key: string
  domain: CredentialEncryptionDomain
  table: string
  encryptedColumns: readonly string[]
  tenantScope: 'direct' | 'account_join' | 'user_membership_join' | 'operation_optional'
  legacyFormat:
    | 'api_key_aes_gcm_columns'
    | 'pgcrypto_text'
    | 'bootstrap_aes_gcm_v1'
    | 'legacy_plaintext_disposition'
  deployment: 'active' | 'optional_historical'
  disposition: 'reencrypt' | 'reconcile_only'
}

export const CREDENTIAL_ENCRYPTION_STORES: readonly CredentialStoreDescriptor[] = Object.freeze([
  {
    key: 'user_api_keys.key',
    domain: 'api_key',
    table: 'user_api_keys',
    encryptedColumns: ['key_encrypted', 'key_iv', 'key_salt', 'key_tag', 'key_version'],
    tenantScope: 'user_membership_join',
    legacyFormat: 'api_key_aes_gcm_columns',
    deployment: 'active',
    disposition: 'reencrypt',
  },
  {
    key: 'tenant_api_keys.key',
    domain: 'api_key',
    table: 'tenant_api_keys',
    encryptedColumns: ['key_encrypted', 'key_iv', 'key_salt', 'key_tag', 'key_version'],
    tenantScope: 'direct',
    legacyFormat: 'api_key_aes_gcm_columns',
    deployment: 'active',
    disposition: 'reencrypt',
  },
  {
    key: 'user_settings.legacy_provider_value',
    domain: 'general',
    table: 'user_settings',
    encryptedColumns: ['value_encrypted', 'is_encrypted'],
    tenantScope: 'direct',
    legacyFormat: 'pgcrypto_text',
    deployment: 'active',
    disposition: 'reencrypt',
  },
  {
    key: 'integration_credentials.tokens',
    domain: 'general',
    table: 'integration_credentials',
    encryptedColumns: ['access_token_encrypted', 'refresh_token_encrypted'],
    tenantScope: 'direct',
    legacyFormat: 'pgcrypto_text',
    deployment: 'optional_historical',
    disposition: 'reencrypt',
  },
  {
    key: 'integration_secret.payload',
    domain: 'general',
    table: 'integration_secret',
    encryptedColumns: ['secret_ciphertext'],
    tenantScope: 'account_join',
    legacyFormat: 'pgcrypto_text',
    deployment: 'active',
    disposition: 'reencrypt',
  },
  {
    key: 'integration_oauth_client_config.client_secret',
    domain: 'general',
    table: 'integration_oauth_client_config',
    encryptedColumns: ['client_secret_ciphertext'],
    tenantScope: 'direct',
    legacyFormat: 'pgcrypto_text',
    deployment: 'active',
    disposition: 'reencrypt',
  },
  {
    key: 'tenant_provider_credential.payload',
    domain: 'general',
    table: 'tenant_provider_credential',
    encryptedColumns: ['secret_ciphertext'],
    tenantScope: 'direct',
    legacyFormat: 'pgcrypto_text',
    deployment: 'optional_historical',
    disposition: 'reencrypt',
  },
  {
    key: 'integration_telegram_tenant_credential.payload',
    domain: 'general',
    table: 'integration_telegram_tenant_credential',
    encryptedColumns: ['secret_ciphertext'],
    tenantScope: 'direct',
    legacyFormat: 'pgcrypto_text',
    deployment: 'active',
    disposition: 'reencrypt',
  },
  {
    key: 'review_reviewer_key_envelope.private_key',
    domain: 'general',
    table: 'review_reviewer_key_envelope',
    encryptedColumns: ['encrypted_private_key'],
    tenantScope: 'direct',
    legacyFormat: 'pgcrypto_text',
    deployment: 'active',
    disposition: 'reconcile_only',
  },
  {
    key: 'tenant_bootstrap_operation.invitation_token',
    domain: 'general',
    table: 'tenant_bootstrap_operation',
    encryptedColumns: ['invitation_token_ciphertext'],
    tenantScope: 'operation_optional',
    legacyFormat: 'bootstrap_aes_gcm_v1',
    deployment: 'active',
    disposition: 'reencrypt',
  },
])

export function credentialStore(key: string): CredentialStoreDescriptor {
  const store = CREDENTIAL_ENCRYPTION_STORES.find((candidate) => candidate.key === key)
  if (!store) throw new Error('credential re-encryption store is not registered')
  return store
}
