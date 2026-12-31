import { describe, expect, it } from 'vitest'

import {
  assertReencryptionCountsReconcile,
  nextInventoryChecksum,
} from './CredentialReencryptionService'
import { CREDENTIAL_ENCRYPTION_STORES, credentialStore } from './storeInventory'

describe('credential re-encryption scaffold', () => {
  it('registers every known active encrypted credential store', () => {
    expect(CREDENTIAL_ENCRYPTION_STORES.map((store) => store.key)).toEqual(
      expect.arrayContaining([
        'user_api_keys.key',
        'tenant_api_keys.key',
        'user_settings.legacy_provider_value',
        'integration_credentials.tokens',
        'integration_secret.payload',
        'integration_oauth_client_config.client_secret',
        'tenant_provider_credential.payload',
        'integration_telegram_tenant_credential.payload',
        'review_reviewer_key_envelope.private_key',
        'tenant_bootstrap_operation.invitation_token',
      ])
    )
    expect(() => credentialStore('unregistered.store')).toThrow('not registered')
    expect(credentialStore('integration_credentials.tokens').deployment).toBe('optional_historical')
    expect(credentialStore('tenant_provider_credential.payload').deployment).toBe(
      'optional_historical'
    )
    expect(credentialStore('user_settings.legacy_provider_value').disposition).toBe('reencrypt')
    expect(credentialStore('user_api_keys.key').disposition).toBe('reencrypt')
    expect(credentialStore('user_api_keys.key').tenantScope).toBe('user_membership_join')
    expect(credentialStore('review_reviewer_key_envelope.private_key').disposition).toBe(
      'reconcile_only'
    )
    expect(
      CREDENTIAL_ENCRYPTION_STORES.some((store) => store.table.startsWith('atomic_unit'))
    ).toBe(false)
  })

  it('checksums identity/version metadata without accepting secret material', () => {
    const first = nextInventoryChecksum(null, [
      { id: '00000000-0000-0000-0000-000000000001', tenantId: null, sourceVersion: null },
    ])
    const second = nextInventoryChecksum(first, [
      {
        id: '00000000-0000-0000-0000-000000000002',
        tenantId: '00000000-0000-0000-0000-000000000010',
        sourceVersion: 'general-v1',
      },
    ])
    expect(first).toMatch(/^[a-f0-9]{64}$/)
    expect(second).toMatch(/^[a-f0-9]{64}$/)
    expect(second).not.toBe(first)
  })

  it('fails closed when discovery and disposition counts diverge', () => {
    expect(() =>
      assertReencryptionCountsReconcile({
        discovered: 5,
        migrated: 2,
        newlyWritten: 1,
        inactiveSkipped: 1,
        quarantined: 1,
        failed: 0,
      })
    ).not.toThrow()
    expect(() =>
      assertReencryptionCountsReconcile({
        discovered: 5,
        migrated: 2,
        newlyWritten: 1,
        inactiveSkipped: 1,
        quarantined: 0,
        failed: 0,
      })
    ).toThrow('counts did not reconcile')
  })
})
