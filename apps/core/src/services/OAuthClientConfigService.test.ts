import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  OAuthClientConfigService,
  type OAuthConfigRow,
  type OAuthCredentialStore,
} from './OAuthClientConfigService'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'

function row(overrides: Partial<OAuthConfigRow> = {}): OAuthConfigRow {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    scope: 'tenant',
    tenant_id: TENANT_A,
    provider: 'google',
    client_id: 'tenant-client-id',
    client_secret_ciphertext: 'ciphertext-a',
    redirect_uri: 'https://app.example.test/api/integrations/google/callback',
    oauth_tenant_id: null,
    is_active: true,
    version: 1,
    secret_fingerprint: 'sha256:0123456789abcdef',
    rotated_at: new Date('2026-07-17T10:00:00.000Z'),
    migration_disposition: 'mapped_tenant',
    created_by: null,
    updated_by: null,
    created_at: new Date('2026-07-17T10:00:00.000Z'),
    updated_at: new Date('2026-07-17T10:00:00.000Z'),
    ...overrides,
  }
}

function fakeStore(initial: OAuthConfigRow | null = row()) {
  let current = initial
  const store: OAuthCredentialStore = {
    findTenantCredential: vi.fn(async (tenantId, provider) =>
      current?.tenant_id === tenantId && current.provider === provider ? current : null
    ),
    findTenantCredentialById: vi.fn(async (tenantId, provider, credentialId) =>
      current?.tenant_id === tenantId &&
      current.provider === provider &&
      current.id === credentialId
        ? current
        : null
    ),
    saveTenantCredential: vi.fn(async (input) => {
      current = row({
        ...(input.existing ?? {}),
        id: input.existing?.id ?? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        tenant_id: input.tenantId,
        provider: input.provider,
        client_id: input.clientId,
        client_secret_ciphertext: input.clientSecretCiphertext,
        redirect_uri: input.redirectUri,
        oauth_tenant_id: input.oauthTenantId,
        is_active: input.isActive,
        version: input.version,
        secret_fingerprint: input.fingerprint,
        rotated_at: input.rotatedAt,
      })
      return current
    }),
    deleteTenantCredential: vi.fn(async ({ tenantId, provider }) => {
      if (current?.tenant_id !== tenantId || current.provider !== provider) return false
      current = null
      return true
    }),
  }
  return store
}

const cipher = {
  encrypt: vi.fn(async (value: string) => `encrypted:${value}`),
  decrypt: vi.fn(async (value: string) =>
    value === 'ciphertext-a' ? 'tenant-secret-a' : 'new-secret'
  ),
}

describe('OAuthClientConfigService tenant credential boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('requires explicit tenant context before querying credentials', async () => {
    const store = fakeStore()
    const service = new OAuthClientConfigService(store, cipher)

    await expect(service.getEffectiveConfig('', 'google')).rejects.toThrow('Explicit tenant')
    expect(store.findTenantCredential).not.toHaveBeenCalled()
  })

  it('rejects a cross-tenant row even if a compromised store returns it', async () => {
    const store = fakeStore(row({ tenant_id: TENANT_B }))
    store.findTenantCredential = vi.fn(async () => row({ tenant_id: TENANT_B }))
    const service = new OAuthClientConfigService(store, cipher)

    await expect(service.getEffectiveConfig(TENANT_A, 'google')).rejects.toThrow('scope mismatch')
    expect(cipher.decrypt).not.toHaveBeenCalledWith('ciphertext-a')
  })

  it('rejects retained platform rows without decrypting them', async () => {
    const store = fakeStore(row({ scope: 'platform', tenant_id: null }))
    store.findTenantCredential = vi.fn(async () => row({ scope: 'platform', tenant_id: null }))
    const service = new OAuthClientConfigService(store, cipher)

    await expect(service.getEffectiveConfig(TENANT_A, 'google')).rejects.toThrow('scope mismatch')
    expect(cipher.decrypt).not.toHaveBeenCalledWith('ciphertext-a')
  })

  it('fails closed for a stale account credential reference without relinking', async () => {
    const current = row({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' })
    const store = fakeStore(current)
    const service = new OAuthClientConfigService(store, cipher)

    const resolved = await service.resolveForAccount({
      tenantId: TENANT_A,
      provider: 'google',
      oauthClientConfigId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    })

    expect(store.findTenantCredentialById).toHaveBeenCalledWith(
      TENANT_A,
      'google',
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    )
    expect(store.findTenantCredential).not.toHaveBeenCalled()
    expect(resolved).toBeNull()
  })

  it('fails closed when the tenant ciphertext cannot be decrypted', async () => {
    const failingCipher = {
      encrypt: vi.fn(async (value: string) => value),
      decrypt: vi.fn(async () => {
        throw new Error('decrypt failed')
      }),
    }
    const service = new OAuthClientConfigService(fakeStore(), failingCipher)

    await expect(service.getEffectiveConfig(TENANT_A, 'google')).rejects.toThrow(
      'rotate the credential'
    )
  })

  it('returns status/fingerprint metadata without decrypting or exposing config fields', async () => {
    const noReadCipher = {
      encrypt: vi.fn(async (value: string) => value),
      decrypt: vi.fn(async () => {
        throw new Error('status must not decrypt')
      }),
    }
    const service = new OAuthClientConfigService(fakeStore(), noReadCipher)

    const snapshot = await service.getSnapshot(TENANT_A, 'google')
    expect(snapshot).toMatchObject({
      configured: true,
      source: 'tenant',
      fingerprint: 'sha256:0123456789abcdef',
      version: 1,
    })
    expect(snapshot).not.toHaveProperty('client_id')
    expect(snapshot).not.toHaveProperty('client_secret')
    expect(snapshot).not.toHaveProperty('redirect_uri')
    expect(noReadCipher.decrypt).not.toHaveBeenCalled()
  })

  it('shows only editable fields to the manager, keeps omissions and clears an explicit empty tenant', async () => {
    const store = fakeStore(row({ provider: 'microsoft', client_id: TENANT_A, oauth_tenant_id: TENANT_B }))
    const service = new OAuthClientConfigService(store, cipher)
    const input = { tenantId: TENANT_A, provider: 'microsoft' as const, canEdit: true }
    const before = await service.getSnapshot(TENANT_A, 'microsoft', true)
    expect(before).toMatchObject({
      client_id: TENANT_A, oauth_tenant_id: TENANT_B, redirect_uri: row().redirect_uri,
    })
    expect(before).not.toHaveProperty('client_secret_ciphertext')
    expect(before).not.toHaveProperty('client_secret')
    expect(cipher.decrypt).not.toHaveBeenCalled()
    const saved = await service.upsertTenantOverride({ ...input, payload: { client_secret: 'replacement' } })
    expect(saved).toMatchObject({
      client_id: TENANT_A, oauth_tenant_id: TENANT_B, redirect_uri: before.redirect_uri, version: 2,
    })
    expect(JSON.stringify(saved)).not.toContain('replacement')
    expect(store.saveTenantCredential).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'rotate', clientSecretCiphertext: 'encrypted:replacement',
    }))
    expect(await service.upsertTenantOverride({ ...input, payload: { oauth_tenant_id: null } }))
      .toHaveProperty('oauth_tenant_id', null)
    expect(await service.getSnapshot(TENANT_B, 'microsoft', true)).not.toHaveProperty('client_id')
  })

  it.each(['google', 'microsoft'] as const)('rejects malformed %s IDs without echo, encryption or write', async (provider) => {
    const invalid = 'wrong-field'
    const store = fakeStore(row({ provider, client_id: invalid }))
    const service = new OAuthClientConfigService(store, cipher)
    const snapshot = await service.getSnapshot(TENANT_A, provider, true)
    expect(snapshot).toMatchObject({ client_id: null, client_id_invalid: true })
    expect(JSON.stringify(snapshot)).not.toContain(invalid)
    for (const client_id of [invalid, undefined]) {
      const result = service.upsertTenantOverride({
        tenantId: TENANT_A, provider, payload: { client_id, client_secret: 'replacement' },
      })
      await expect(result).rejects.toThrow(provider === 'google' ? /\.apps\.googleusercontent\.com/ : /UUID/)
      await expect(result).rejects.not.toThrow(invalid)
    }
    expect(cipher.encrypt).not.toHaveBeenCalled()
    expect(store.saveTenantCredential).not.toHaveBeenCalled()
  })

  it('rotates only the selected tenant row and returns a redacted snapshot', async () => {
    const store = fakeStore()
    const service = new OAuthClientConfigService(store, cipher)

    const snapshot = await service.upsertTenantOverride({
      tenantId: TENANT_A,
      provider: 'google',
      actorId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      payload: {
        client_id: 'rotated-client.apps.googleusercontent.com',
        client_secret: 'rotated-secret',
        redirect_uri: 'https://app.example.test/api/integrations/google/callback',
      },
    })

    expect(store.saveTenantCredential).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_A,
        provider: 'google',
        operation: 'rotate',
        version: 2,
      })
    )
    expect(snapshot.tenant_id).toBe(TENANT_A)
    expect(JSON.stringify(snapshot)).not.toContain('rotated-secret')
    expect(JSON.stringify(snapshot)).not.toContain('rotated-client')
  })

  /**
   * The form cleared every field after a save and the read snapshot never returned
   * the redirect URI, so an admin changing only the client ID had to retype a callback URL they
   * could not see — and a blank one was rejected outright. `client_secret` already retained on
   * blank; this makes redirect_uri behave the same way.
   */
  it('retains the stored redirect URI when an update omits it', async () => {
    const store = fakeStore()
    const service = new OAuthClientConfigService(store, cipher)

    await service.upsertTenantOverride({
      tenantId: TENANT_A,
      provider: 'google',
      actorId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      payload: { client_id: 'only-the-client-id-changed.apps.googleusercontent.com' },
    })

    expect(store.saveTenantCredential).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: 'only-the-client-id-changed.apps.googleusercontent.com',
        // The stored value, not an empty string and not a rejection.
        redirectUri: 'https://app.example.test/api/integrations/google/callback',
      })
    )
  })

  it('treats a blank redirect URI as retain, not as an erasure', async () => {
    const store = fakeStore()
    const service = new OAuthClientConfigService(store, cipher)

    await service.upsertTenantOverride({
      tenantId: TENANT_A,
      provider: 'google',
      actorId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      payload: { client_id: 'client.apps.googleusercontent.com', redirect_uri: '   ' },
    })

    expect(store.saveTenantCredential).toHaveBeenCalledWith(
      expect.objectContaining({
        redirectUri: 'https://app.example.test/api/integrations/google/callback',
      })
    )
  })

  it('still refuses to create a credential with no redirect URI at all', async () => {
    // Retain-on-blank must not become "optional everywhere": with nothing stored there is
    // nothing to retain, and silently saving a credential without a callback URL would produce
    // an OAuth application that cannot complete a sign-in.
    const store = fakeStore()
    store.findTenantCredential = vi.fn().mockResolvedValue(null)
    const service = new OAuthClientConfigService(store, cipher)

    await expect(
      service.upsertTenantOverride({
        tenantId: TENANT_A,
        provider: 'google',
        actorId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        payload: { client_id: 'client.apps.googleusercontent.com', client_secret: 'secret' },
      })
    ).rejects.toThrow(/redirect_uri is required/)
  })

  it('has no environment/global OAuth application credential fallback', () => {
    const googleAuth = readFileSync(join(__dirname, 'GoogleAuthService.ts'), 'utf8')
    const microsoftAuth = readFileSync(join(__dirname, 'MicrosoftAuthService.ts'), 'utf8')
    const tokenRefreshJob = readFileSync(join(__dirname, '../jobs/tokenRefreshJob.ts'), 'utf8')
    const integrationRoutes = readFileSync(join(__dirname, '../routes/integrations.ts'), 'utf8')

    expect(googleAuth).not.toMatch(/process\.env\.GOOGLE_(?:CLIENT_ID|CLIENT_SECRET)/)
    expect(microsoftAuth).not.toMatch(/process\.env\.MICROSOFT_(?:CLIENT_ID|CLIENT_SECRET)/)
    expect(googleAuth).not.toContain('googleAuthServiceInstance')
    expect(microsoftAuth).not.toContain('microsoftAuthServiceInstance')
    expect(microsoftAuth.match(/serverPurpose: 'microsoft_oauth_token'/gu)).toHaveLength(2)
    expect(tokenRefreshJob).toContain('oauthClientConfigService.getEffectiveConfig(')
    expect(tokenRefreshJob).toContain('cred.tenant_id')
    expect(integrationRoutes).toContain('upsertTenantOverride({')
    expect(integrationRoutes).not.toContain('upsertPlatformDefault({')
    expect(integrationRoutes).toContain(
      'preHandler: [requireAuth, requireWorkspaceIntegrationCredentials]'
    )
  })

  it('keeps personal OAuth grants separate from the tenant application credential', () => {
    const credentialService = readFileSync(join(__dirname, 'OAuthClientConfigService.ts'), 'utf8')
    const accountService = readFileSync(join(__dirname, 'IntegrationAccountService.ts'), 'utf8')

    expect(credentialService).not.toContain("selectFrom('integration_secret')")
    expect(credentialService).not.toContain("insertInto('integration_secret')")
    expect(accountService).toContain('tenantId: string')
    expect(accountService).toContain('userId: string')
    expect(accountService).toContain('oauth_client_config_id')
    expect(accountService).toContain("secret_kind: 'oauth2'")
  })
})
