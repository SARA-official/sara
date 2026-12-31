import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./TenantApiKeyService', () => ({
  tenantApiKeyService: {
    findActiveSearchKey: vi.fn(async () => 'test-provider-key'),
  },
}))

vi.mock('./TenantSettingsService', () => ({ tenantSettingsService: { getSetting: vi.fn(async () => null) } }))

import { SearchService } from './SearchService'
import { tenantApiKeyService } from './TenantApiKeyService'

const TENANT = '00000000-0000-4000-8000-000000000001'

/**
 * The time filter the model asks for has to survive the trip to the provider.
 *
 * It did not. Every model-facing schema emits `d|w|m|y` — `web_search` and the
 * `sara.web.research` broker shape both — and `SearchService` forwarded only `p|pw|pm|py` to
 * Brave, dropping everything else. Since `auto` tries Brave first, a chat question about "diese
 * Woche" came back unfiltered on the default path, with nothing in the result to say the filter
 * had been discarded. Serper was always correct, which is exactly why nobody saw the asymmetry.
 */
describe('SearchService: the freshness filter reaches the provider it was meant for', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.mocked(tenantApiKeyService.findActiveSearchKey).mockResolvedValue('test-provider-key')
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function braveResponds(): void {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers(),
      text: async () => JSON.stringify({ web: { results: [0, 1, 2].map(i => ({ title: 'fixture', url: `https://example.test/${i}` })) }, query: {} }),
    } as never)
  }

  function braveUrl(): URL {
    expect(fetchMock, 'the Brave request must have been issued').toHaveBeenCalledTimes(1)
    return new URL(String(fetchMock.mock.calls[0]?.[0]))
  }

  it.each([
    ['d', 'pd'],
    ['w', 'pw'],
    ['m', 'pm'],
    ['y', 'py'],
  ] as const)('maps the model vocabulary %s to Brave %s', async (asked, sent) => {
    braveResponds()

    await new SearchService().search(
      { query: 'oesterreichische konjunktur', provider: 'brave', freshness: asked },
      { tenantId: TENANT }
    )

    expect(braveUrl().searchParams.get('freshness')).toBe(sent)
  })

  it('normalizes the legacy past-day spelling instead of forwarding it verbatim', async () => {
    // The HTTP route still accepts `p`. Brave documents `pd`; `p` is not a token it defines, so
    // forwarding it unchanged was a filter that may or may not have applied.
    braveResponds()

    await new SearchService().search(
      { query: 'konjunktur', provider: 'brave', freshness: 'p' },
      { tenantId: TENANT }
    )

    expect(braveUrl().searchParams.get('freshness')).toBe('pd')
  })

  it('sends no filter at all when none was asked for', async () => {
    braveResponds()

    await new SearchService().search(
      { query: 'konjunktur', provider: 'brave' },
      { tenantId: TENANT }
    )

    expect(braveUrl().searchParams.has('freshness')).toBe(false)
  })
})
