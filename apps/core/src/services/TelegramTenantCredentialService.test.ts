import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  formatTelegramCredentialStatus,
  normalizeTelegramSecurityPolicy,
  resolveTelegramTenantBinding,
} from './TelegramTenantCredentialService'

const TENANT_A = '11111111-1111-4111-8111-111111111111'

describe('Telegram tenant credential boundary', () => {
  it('formats status without serializing credential secret material', () => {
    const credential = {
      id: 'credential-a',
      version: 2,
      is_active: true,
      secret_fingerprint: 'safe-fingerprint',
      rotated_at: '2026-07-19T00:00:00.000Z',
      updated_at: '2026-07-19T00:00:00.000Z',
      secret_ciphertext: 'telegram-secret-ciphertext-sentinel',
      webhook_lookup_hash: 'telegram-secret-lookup-sentinel',
    }
    const status = formatTelegramCredentialStatus({
      tenantId: TENANT_A,
      credential,
      policyEnabled: true,
      bindingCount: 3,
    })

    expect(status).toMatchObject({ configured: true, version: 2, bindings_count: 3 })
    expect(JSON.stringify(status)).not.toMatch(/telegram-secret/)
    expect(status).not.toHaveProperty('secret_ciphertext')
    expect(status).not.toHaveProperty('webhook_secret')
    expect(status).not.toHaveProperty('bot_token')
  })

  it('derives tenant identity only from the resolved credential runtime', () => {
    const binding = resolveTelegramTenantBinding(
      {
        tenantId: TENANT_A,
        bindings: [
          {
            telegram_chat_id: '1001',
            telegram_user_id: '2002',
            user_id: '33333333-3333-4333-8333-333333333333',
          },
        ],
      },
      '1001',
      '2002'
    )

    expect(binding).toEqual({
      tenant_id: TENANT_A,
      user_id: '33333333-3333-4333-8333-333333333333',
    })
  })

  it('does not bind an unknown chat when the tenant has no explicit/default user binding', () => {
    expect(
      resolveTelegramTenantBinding({ tenantId: TENANT_A, bindings: [] }, 'unknown-chat', null)
    ).toBeNull()
  })

  it('does not use a legacy default user for an unbound chat', () => {
    expect(
      resolveTelegramTenantBinding(
        {
          tenantId: TENANT_A,
          defaultUserId: '33333333-3333-4333-8333-333333333333',
          bindings: [],
        } as any,
        'unknown-chat',
        null
      )
    ).toBeNull()
  })

  it('normalizes bounded non-secret policy separately from bot credentials', () => {
    const policy = normalizeTelegramSecurityPolicy({
      private_chat_only: false,
      allowed_usernames: [' alice ', 'alice', ''],
      deny_message: '  Access denied.  ',
    })

    expect(policy.private_chat_only).toBe(false)
    expect(policy.allowed_usernames).toEqual(['alice'])
    expect(policy.deny_message).toBe('Access denied.')
    expect(policy).not.toHaveProperty('bot_token')
    expect(policy).not.toHaveProperty('webhook_secret')
  })

  it('keeps runtime off legacy user-owned bot rows and uses protected egress', () => {
    const routeSource = readFileSync(join(__dirname, '../routes/integrations-telegram.ts'), 'utf8')
    const credentialServiceSource = readFileSync(
      join(__dirname, 'TelegramTenantCredentialService.ts'),
      'utf8'
    )

    expect(routeSource).not.toContain("selectFrom('integration_account')")
    expect(routeSource).not.toContain("selectFrom('integration_secret')")
    expect(routeSource).not.toMatch(/process\.env\.(?:TELEGRAM|BOT_)/)
    expect(routeSource).toContain('telegramTenantCredentialService.resolveWebhookCredential')
    expect(routeSource).toContain('providerFetch(')
    expect(routeSource).toContain("serverPurpose: 'telegram_message'")
    expect(routeSource).toContain(
      '{ preHandler: [requireAuth, requireWorkspaceIntegrationCredentials] }'
    )
    expect(credentialServiceSource).toContain(".where('version', '=', credential.version)")
  })

  it('migrates tenant OAuth in place and marks user Telegram bots for re-entry', () => {
    const migration = readFileSync(
      join(
        __dirname,
        '../../../../supabase/migrations/20260717124000_tenant_provider_credentials.sql'
      ),
      'utf8'
    )

    expect(migration).toContain("WHERE scope = 'platform' AND is_active = true")
    expect(migration).toContain("'tenant_reentry_required'")
    expect(migration).toContain("'runtime_eligible', false")
    expect(migration).toContain('REFERENCES public.user_roles(user_id, tenant_id)')
    expect(migration).toContain('lookup_telegram_tenant_credential_by_webhook_hash')
    expect(migration).toContain('FORCE ROW LEVEL SECURITY')
    expect(migration).toContain('drop_oauth_policies')
    expect(migration).toContain('enforce_integration_account_oauth_credential_scope')
    expect(migration).not.toMatch(
      /INSERT INTO public\.integration_telegram_tenant_credential[\s\S]*FROM public\.integration_secret/
    )
  })
})
