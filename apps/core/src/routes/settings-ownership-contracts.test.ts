import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

const searchKeys = vi.hoisted(() => ({
  list: vi.fn(),
  getSetting: vi.fn(),
  upsertSetting: vi.fn(),
  resolveLocale: vi.fn().mockResolvedValue({
    country: 'US', language: 'en', ui_language: 'en-US',
    country_source: 'default', language_source: 'default',
  }),
  denyManage: false,
}))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: any) => {
    request.user = { id: 'fixture-user', tenant_id: 'untrusted-fallback' }
    request.tenantId = 'verified-tenant'
  },
}))
vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceSearchManage: async (_request: any, reply: any) =>
    searchKeys.denyManage ? reply.status(403).send({ error: 'forbidden' }) : undefined,
  workspaceCapabilityGranted: () => true,
}))
vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../services/SearchService', () => ({
  SEARCH_LOCALE_SETTING_KEY: 'search_locale',
  searchService: {
    resolveTenantPolicy: async () => ({ provider: 'auto', source: 'product_default' }),
    resolveSearchLocale: searchKeys.resolveLocale,
    getAvailableProviders: async () => ['brave'],
  },
}))
vi.mock('../services/TenantApiKeyService', () => ({
  tenantApiKeyService: { listTenantApiKeys: searchKeys.list },
}))
vi.mock('../services/TenantSettingsService', () => ({
  tenantSettingsService: {
    getSetting: searchKeys.getSetting,
    upsertSetting: searchKeys.upsertSetting,
  },
}))

function source(file: string): string {
  return readFileSync(join(__dirname, file), 'utf8')
}

describe('SET-M16 route ownership contracts', () => {
  it('wires tenant policy and credential mutations to request-scoped capabilities', () => {
    const userRoutes = source('user.ts')
    const searchRoutes = source('settings-search.ts')
    const aiRuntimeRoutes = source('ai-runtime-profiles.ts')
    const oauthRoutes = source('integrations.ts')
    const telegramRoutes = source('integrations-telegram.ts')
    const policyRoutes = source('policies.ts')
    const agentRoutes = source('agents.ts')

    expect(
      userRoutes.match(/preHandler: \[requireWorkspaceIntegrationCredentials\]/g)
    ).toHaveLength(5)
    expect(userRoutes).toContain(
      "'/ai-runtime',\n    { preHandler: [requireWorkspaceAiRuntimeManage] }"
    )
    expect(userRoutes).toContain('preHandler: [requireWorkspaceAiRuntimeRead]')
    expect(searchRoutes.match(/requireWorkspaceSearchManage/g)?.length).toBeGreaterThanOrEqual(3)
    expect(searchRoutes).toContain('created_at: braveKey?.created_at || null')
    expect(searchRoutes).toContain('created_at: serperKey?.created_at || null')
    expect(aiRuntimeRoutes).toContain("'/api/ai-runtime/workloads'")
    expect(aiRuntimeRoutes).toContain(
      '{ preHandler: [requireAuth, requireWorkspaceAiRuntimeRead] }'
    )
    expect(oauthRoutes).toContain(
      'preHandler: [requireAuth, requireWorkspaceIntegrationCredentials]'
    )
    expect(telegramRoutes).toContain(
      'preHandler: [requireAuth, requireWorkspaceIntegrationCredentials]'
    )
    expect(oauthRoutes).not.toContain(
      "'/api/integrations/oauth-config/:provider',\n    {\n      preHandler: [requireAuth],"
    )
    expect(telegramRoutes).not.toContain(
      "'/api/integrations/telegram/status',\n    { preHandler: [requireAuth] }"
    )
    expect(
      policyRoutes.match(/preHandler: \[requireAuth, requireWorkspacePromptManage\]/g)
    ).toHaveLength(3)
    expect(
      agentRoutes.match(/preHandler: \[requireAuth, requireWorkspaceAiRuntimeManage\]/g)
    ).toHaveLength(7)
  })

  it('always prefers the verified request tenant over a user fallback', () => {
    for (const routeSource of [source('integrations.ts'), source('integrations-telegram.ts')]) {
      expect(routeSource).not.toContain('request.user?.tenant_id || request.tenantId')
      expect(routeSource).toContain('request.tenantId || request.user?.tenant_id')
    }
  })
  it('serializes real active search-key dates without leaking credentials or an inactive key date', async () => {
    const { searchSettingsRoutes } = await import('./settings-search')
    searchKeys.list.mockResolvedValue([
      {
        provider_name: 'brave',
        is_active: true,
        masked_key: '••••1234',
        created_at: '2026-02-08T10:00:00.000Z',
        api_key: 'fixture-secret-must-not-project',
      },
      {
        provider_name: 'serper',
        is_active: false,
        masked_key: '••••5678',
        created_at: '2026-02-26T10:00:00.000Z',
      },
    ])
    const app = Fastify()
    await app.register(searchSettingsRoutes)
    try {
      const response = await app.inject({ method: 'GET', url: '/api/users/settings/search' })
      expect(response.statusCode).toBe(200)
      expect(searchKeys.list).toHaveBeenCalledWith('verified-tenant')
      expect(response.json().provider_status).toEqual({
        brave: { connected: true, source: 'tenant', created_at: '2026-02-08T10:00:00.000Z' },
        serper: { connected: false, source: 'none', created_at: null },
      })
      expect(response.body).not.toContain('fixture-secret-must-not-project')
    } finally {
      await app.close()
    }
  })

  it('reads effective locale and writes only the verified workspace locale while preserving its other field', async () => {
    const { searchSettingsRoutes } = await import('./settings-search')
    searchKeys.list.mockResolvedValue([])
    searchKeys.resolveLocale.mockResolvedValue({
      country: 'US', language: 'en', ui_language: 'en-US',
      country_source: 'default', language_source: 'default',
    })
    searchKeys.getSetting.mockResolvedValue({ country: 'AT', language: 'de' })
    searchKeys.upsertSetting.mockResolvedValue({})
    const app = Fastify()
    await app.register(searchSettingsRoutes)
    try {
      const get = await app.inject({ method: 'GET', url: '/api/users/settings/search' })
      expect(get.statusCode).toBe(200)
      expect(get.json()).toMatchObject({ country: 'US', language: 'en', country_source: 'default' })
      expect(searchKeys.resolveLocale).toHaveBeenCalledWith({}, {
        tenantId: 'verified-tenant', userId: 'fixture-user',
      })

      const patch = await app.inject({
        method: 'PATCH',
        url: '/api/users/settings/search',
        payload: { country: 'DE', tenantId: 'client-tenant' },
      })
      expect(patch.statusCode, patch.body).toBe(200)
      expect(searchKeys.getSetting).toHaveBeenCalledWith('verified-tenant', 'search_locale')
      expect(searchKeys.upsertSetting).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: 'verified-tenant',
        key: 'search_locale',
        value: { country: 'DE', language: 'de' },
        actorId: 'fixture-user',
        reason: 'tenant_search_locale_update',
      }))

      searchKeys.denyManage = true
      const denied = await app.inject({
        method: 'PATCH',
        url: '/api/users/settings/search',
        payload: { country: 'AT' },
      })
      expect(denied.statusCode).toBe(403)
      expect(searchKeys.upsertSetting).toHaveBeenCalledTimes(1)
    } finally {
      searchKeys.denyManage = false
      await app.close()
    }
  })
})
