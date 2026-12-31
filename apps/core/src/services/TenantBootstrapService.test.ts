import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fixtures = vi.hoisted(() => ({
  assertCipherReady: vi.fn(),
  db: {
    insertInto: vi.fn(),
    selectFrom: vi.fn(),
    updateTable: vi.fn(),
  },
  planSeedForTenant: vi.fn(),
}))

vi.mock('../config/database', () => ({ getDatabase: () => fixtures.db }))
vi.mock('../security/VersionedKeyRing', () => ({
  getGeneralEncryptionKeyRing: () => ({ activeKey: () => 'test-general-key-material' }),
}))
vi.mock('./TenantBootstrapInvitationCipher', () => ({
  assertTenantBootstrapInvitationCipherReady: fixtures.assertCipherReady,
  decryptTenantBootstrapInvitationToken: vi.fn(),
  encryptTenantBootstrapInvitationToken: vi.fn(),
}))
vi.mock('../ai-runtime/profiles/RuntimeProfileService', () => ({
  RuntimeProfileService: class {},
}))
vi.mock('./StandardEmployeeSeedService', () => ({
  standardEmployeeSeedService: { planSeedForTenant: fixtures.planSeedForTenant },
}))
vi.mock('./TenantSettingsService', () => ({ tenantSettingsService: {} }))
vi.mock('./PolicyService', () => ({ policyService: {} }))
vi.mock('./prepared-metadata', () => ({ preparedMetadataPromptRuntimeService: {} }))
vi.mock('./PromptService', () => ({
  getPromptService: () => ({ bootstrapTenant: vi.fn() }),
}))

import {
  newWorkspaceReleases,
  newWorkspaceSettings,
  normalizeTenantBootstrapReason,
  runWithTenantBootstrapTargetContext,
  tenantBootstrapService,
} from './TenantBootstrapService'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'

describe('settings of a new workspace', () => {
  it('turns chat notes on for a self-hosted workspace and changes nothing for a hosted one', async () => {
    const hosted = [{ key: 'search_provider', value: { provider: 'auto' } }]
    for (const mode of [undefined, '', 'saas', 'FOSS']) expect(newWorkspaceSettings(mode ?? '')).toEqual(hosted)
    expect(newWorkspaceSettings('foss')).toEqual([
      ...hosted, { key: 'chat.memory_pass', value: { enabled: true, dry_run: false, catalog_variant: true } },
    ])
    const { CHAT_MEMORY_PASS_DEFAULTS } = await import('../settings/paretoRegistry')
    expect(CHAT_MEMORY_PASS_DEFAULTS).toEqual({ enabled: false, dry_run: true, catalog_variant: false })
  })
})

describe('functions released for a new workspace', () => {
  it('releases what notes need for a self-hosted workspace and nothing for a hosted one', () => {
    for (const mode of [undefined, '', 'saas', 'FOSS']) expect(newWorkspaceReleases(mode ?? '')).toEqual([])
    const released = newWorkspaceReleases('foss').map(({ capabilityId }) => capabilityId)
    expect(released).toEqual(expect.arrayContaining(['atomic-units.chat-explicit-materialization',
      'atomic-units.canonical-agent-context', 'atomic-context.read', 'sara.note.retrieval']))
    expect(released.filter(id => id.includes('email') || id.includes('chat-context'))).toEqual([])
  })
})

describe('tenant bootstrap execution context', () => {
  beforeEach(() => {
    fixtures.assertCipherReady.mockReset()
    fixtures.assertCipherReady.mockResolvedValue(undefined)
    fixtures.db.insertInto.mockReset()
    fixtures.db.selectFrom.mockReset()
    fixtures.db.updateTable.mockReset()
    const emptyQuery: any = {
      where: () => emptyQuery,
      executeTakeFirst: async () => undefined,
    }
    fixtures.db.selectFrom.mockReturnValue({
      select: () => emptyQuery,
      selectAll: () => emptyQuery,
    })
    fixtures.planSeedForTenant.mockReset()
    fixtures.planSeedForTenant.mockResolvedValue({
      preview: {
        total: 23,
        create: { count: 23 },
        update: { count: 0 },
        skip: { count: 0 },
      },
    })
  })

  it('types the prompt-mode comparison values used by deletion preview', () => {
    const source = readFileSync(__filename.replace(/\.test\.ts$/, '.ts'), 'utf8')
    expect(source).toContain('${mode.key}::text')
    expect(source).toContain('${mode.label}::text')
    expect(source).toContain('${mode.content}::text')
    expect(source).toContain('${mode.sort_order}::int')
  })

  it('uses an automatic audit reason when no human note is supplied', () => {
    expect(normalizeTenantBootstrapReason(undefined)).toBe('tenant_created_via_platform_admin')
    expect(normalizeTenantBootstrapReason('  Customer ACME-42  ')).toBe('Customer ACME-42')
  })

  it('binds only the fixed Demo owner preview to the approved UUID', async () => {
    const standardTenant = await tenantBootstrapService.preview({
      name: 'Ordinary Tenant',
      ownerEmail: 'ordinary@example.test',
    })
    const fixedTenant = await tenantBootstrapService.preview({
      name: 'Northstar Digital GmbH',
      ownerEmail: 'northstar-owner@demo.example',
      demoTenantId: '00000000-0000-4000-8000-000000000001',
    })
    const payload = (token: string) =>
      JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8'))

    expect(payload(standardTenant.preview_token)).not.toHaveProperty('demoTenantId')
    expect(payload(fixedTenant.preview_token).demoTenantId).toBe(
      '00000000-0000-4000-8000-000000000001'
    )
    expect(fixtures.planSeedForTenant).toHaveBeenLastCalledWith(
      '00000000-0000-4000-8000-000000000001'
    )
  })

  it('rejects a fixed tenant UUID for any other tenant identity', async () => {
    await expect(
      tenantBootstrapService.preview({
        name: 'Different Tenant',
        ownerEmail: 'different@example.test',
        demoTenantId: '00000000-0000-4000-8000-000000000001',
      })
    ).rejects.toMatchObject({ code: 'DEMO_TENANT_AUTHORITY_REQUIRED' })
    expect(fixtures.db.selectFrom).not.toHaveBeenCalled()
  })

  it('fails before creating an operation when invitation cryptography is unavailable', async () => {
    const preview = await tenantBootstrapService.preview({
      name: 'Cipher Readiness Tenant',
      ownerEmail: 'owner@example.test',
    })
    fixtures.assertCipherReady.mockRejectedValueOnce(
      Object.assign(new Error('Tenant bootstrap cryptography is unavailable'), {
        code: 'BOOTSTRAP_CRYPTO_UNAVAILABLE',
      })
    )

    await expect(
      tenantBootstrapService.execute({
        previewToken: preview.preview_token,
        previewHash: preview.preview_hash,
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
        actorId: '22222222-2222-4222-8222-222222222222',
        reason: 'Prove fail-before-mutation behavior',
        requestId: 'tenant-bootstrap-test-request',
        confirmedName: preview.normalized_input.name,
      })
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_CRYPTO_UNAVAILABLE' })

    expect(fixtures.assertCipherReady).toHaveBeenCalledOnce()
    expect(fixtures.db.insertInto).not.toHaveBeenCalled()
  })

  it('returns an idempotent replay before requiring live invitation cryptography', async () => {
    const preview = await tenantBootstrapService.preview({
      name: 'Existing Replay Tenant',
      ownerEmail: 'owner@example.test',
    })
    const reason = 'Replay existing bootstrap operation'
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          previewId: preview.preview_id,
          name: preview.normalized_input.name,
          ownerEmail: preview.normalized_input.owner_email,
          reason,
        })
      )
      .digest('hex')
    const now = new Date('2026-07-23T12:00:00.000Z')
    const existing = {
      id: '33333333-3333-4333-8333-333333333333',
      idempotency_key: '11111111-1111-4111-8111-111111111111',
      request_hash: requestHash,
      status: 'succeeded',
      current_step: 'complete',
      tenant_id: '44444444-4444-4444-8444-444444444444',
      tenant_name: preview.normalized_input.name,
      owner_email: preview.normalized_input.owner_email,
      invitation_token_ciphertext: 'already-persisted',
      invitation_claimed_at: null,
      invitation_expires_at: now,
      created_at: now,
      updated_at: now,
      completed_at: now,
      steps_json: {},
      error_code: null,
      error_message: null,
    }
    const replayQuery: any = {
      where: () => replayQuery,
      executeTakeFirst: async () => existing,
    }
    fixtures.db.selectFrom.mockReturnValue({ selectAll: () => replayQuery })
    fixtures.assertCipherReady.mockRejectedValueOnce(new Error('cipher unavailable'))

    await expect(
      tenantBootstrapService.execute({
        previewToken: preview.preview_token,
        previewHash: preview.preview_hash,
        idempotencyKey: existing.idempotency_key,
        actorId: '22222222-2222-4222-8222-222222222222',
        reason,
        requestId: 'tenant-bootstrap-replay-request',
        confirmedName: preview.normalized_input.name,
      })
    ).resolves.toMatchObject({ id: existing.id, status: 'succeeded' })

    expect(fixtures.assertCipherReady).not.toHaveBeenCalled()
    expect(fixtures.db.insertInto).not.toHaveBeenCalled()
  })

  it('fails retry readiness before claiming or recording the operation', async () => {
    fixtures.assertCipherReady.mockRejectedValueOnce(
      Object.assign(new Error('Tenant bootstrap cryptography is unavailable'), {
        code: 'BOOTSTRAP_CRYPTO_UNAVAILABLE',
      })
    )

    await expect(
      tenantBootstrapService.retry({
        operationId: '33333333-3333-4333-8333-333333333333',
        actorId: '22222222-2222-4222-8222-222222222222',
        reason: 'Retry after correcting configuration',
        requestId: 'tenant-bootstrap-retry-request',
      })
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_CRYPTO_UNAVAILABLE' })

    expect(fixtures.assertCipherReady).toHaveBeenCalledOnce()
    expect(fixtures.db.updateTable).not.toHaveBeenCalled()
    expect(fixtures.db.insertInto).not.toHaveBeenCalled()
  })

  it('uses the standard retry readiness path for the fixed Demo tenant', async () => {
    const retryQuery: any = {
      set: () => retryQuery,
      where: () => retryQuery,
      returningAll: () => retryQuery,
      executeTakeFirst: async () => undefined,
    }
    fixtures.db.updateTable.mockReturnValue(retryQuery)

    await expect(
      tenantBootstrapService.retry({
        operationId: '33333333-3333-4333-8333-333333333333',
        actorId: '22222222-2222-4222-8222-222222222222',
        reason: 'Resume isolated Demo tenant bootstrap',
        requestId: 'tenant-bootstrap-fixed-retry',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(fixtures.assertCipherReady).toHaveBeenCalledOnce()
    expect(fixtures.db.updateTable).toHaveBeenCalledOnce()
  })

  it('targets the new tenant without session admin authority and restores caller context', async () => {
    await runWithDatabaseTenantContext(
      {
        tenantId: '11111111-1111-4111-8111-111111111111',
        userId: '22222222-2222-4222-8222-222222222222',
        tenantRole: 'platform_admin',
        isPlatformAdmin: true,
      },
      async () => {
        const targetContext = await runWithTenantBootstrapTargetContext({
          tenantId: '33333333-3333-4333-8333-333333333333',
          actorId: '22222222-2222-4222-8222-222222222222',
          action: async () => {
            await Promise.resolve()
            return getDatabaseTenantContext()
          },
        })

        expect(targetContext).toEqual({
          tenantId: '33333333-3333-4333-8333-333333333333',
          userId: '22222222-2222-4222-8222-222222222222',
          tenantRole: 'platform_admin',
          isPlatformAdmin: false,
        })
        expect(getDatabaseTenantContext()).toEqual({
          tenantId: '11111111-1111-4111-8111-111111111111',
          userId: '22222222-2222-4222-8222-222222222222',
          tenantRole: 'platform_admin',
          isPlatformAdmin: true,
        })
      }
    )
  })
})
