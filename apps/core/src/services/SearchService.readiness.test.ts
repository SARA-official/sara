import { afterEach, describe, expect, it, vi } from 'vitest'

import { tenantApiKeyService } from './TenantApiKeyService'
import {
  PUBLIC_WEB_SEARCH_READINESS_PROBE_ID,
  PUBLIC_WEB_SEARCH_READINESS_LABEL,
  SearchService,
} from './SearchService'

const context = { tenantId: 'tenant-readiness', userId: 'user-readiness' }

function service(): SearchService {
  return new SearchService({
    resolveSearchPolicy: vi.fn(async () => ({ provider: 'auto' })),
  } as any)
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('SearchService tenant provider readiness', () => {
  it('returns determined readiness with the tenant-scoped providers it found', async () => {
    vi.spyOn(tenantApiKeyService, 'findActiveSearchKey').mockImplementation(
      async (_tenantId, provider) => (provider === 'brave' ? 'tenant-secret' : undefined)
    )

    await expect(service().getProviderReadiness(context)).resolves.toEqual({
      probe_id: PUBLIC_WEB_SEARCH_READINESS_PROBE_ID,
      label: PUBLIC_WEB_SEARCH_READINESS_LABEL,
      probe_status: 'determined',
      providers: ['brave'],
    })
  })

  it('keeps determined-empty distinct from a failed readiness probe', async () => {
    vi.spyOn(tenantApiKeyService, 'findActiveSearchKey').mockResolvedValue(undefined)

    await expect(service().getProviderReadiness(context)).resolves.toEqual({
      probe_id: PUBLIC_WEB_SEARCH_READINESS_PROBE_ID,
      label: PUBLIC_WEB_SEARCH_READINESS_LABEL,
      probe_status: 'determined',
      providers: [],
    })
  })

  it('returns an undetermined pole without persisting the raw credential failure', async () => {
    vi.spyOn(tenantApiKeyService, 'findActiveSearchKey').mockRejectedValue(
      new Error('credential key=raw-secret provider=brave internal_probe=key_lookup')
    )

    const readiness = await service().getProviderReadiness(context)

    expect(readiness).toEqual({
      probe_id: PUBLIC_WEB_SEARCH_READINESS_PROBE_ID,
      label: PUBLIC_WEB_SEARCH_READINESS_LABEL,
      probe_status: 'undetermined',
      providers: null,
    })
    expect(JSON.stringify(readiness)).not.toContain('raw-secret')
    expect(JSON.stringify(readiness)).not.toContain('key_lookup')
  })

  it('rechecks credentials immediately before auto search and makes zero provider requests when the recheck is undetermined', async () => {
    const providerRequest = vi.fn()
    vi.stubGlobal('fetch', providerRequest)
    vi.spyOn(tenantApiKeyService, 'findActiveSearchKey').mockRejectedValue(
      new Error('credential key=raw-secret provider=brave internal_probe=key_lookup')
    )

    const error = await service()
      .search({ query: 'current public information', provider: 'auto' }, context)
      .catch((caught: unknown) => caught)

    expect(error).toMatchObject({
      name: 'SearchError',
      code: 'SEARCH_READINESS_UNDETERMINED',
      message: 'Public web search availability could not be verified.',
    })
    expect(String(error)).not.toMatch(/raw-secret|credential|provider=|brave|key_lookup/i)
    expect(providerRequest).not.toHaveBeenCalled()
  })

  it('sanitizes a credential failure that races between the initial readiness probe and the auto-loop recheck', async () => {
    const providerRequest = vi.fn()
    vi.stubGlobal('fetch', providerRequest)
    vi.spyOn(tenantApiKeyService, 'findActiveSearchKey')
      .mockResolvedValueOnce('tenant-secret')
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        new Error('credential key=raw-secret provider=brave internal_probe=key_lookup')
      )

    const error = await service()
      .search({ query: 'current public information', provider: 'auto' }, context)
      .catch((caught: unknown) => caught)

    expect(error).toMatchObject({
      name: 'SearchError',
      code: 'SEARCH_READINESS_UNDETERMINED',
      message: 'Public web search availability could not be verified.',
    })
    expect(String(error)).not.toMatch(/raw-secret|credential|provider=|brave|key_lookup/i)
    expect(providerRequest).not.toHaveBeenCalled()
  })
})
