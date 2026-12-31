import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
const state = vi.hoisted(() => ({ workspace: null as any, profile: null as any,
  settings: vi.fn(), key: vi.fn(), predicates: [] as unknown[][] }))
vi.mock('./TenantApiKeyService', () => ({ tenantApiKeyService: { findActiveSearchKey: state.key } }))
vi.mock('./TenantSettingsService', async importOriginal => ({
  ...await importOriginal<typeof import('./TenantSettingsService')>(),
  tenantSettingsService: { getSetting: state.settings },
}))
vi.mock('../config/database', () => ({ getDatabase: () => ({ selectFrom: (table: string) => {
  expect(table).toBe('user_profiles')
  const q: any = { select: () => q, where: (...v: unknown[]) => { state.predicates.push(v); return q },
    executeTakeFirst: async () => state.profile }; return q
} }) }))
import { SearchService } from './SearchService'
const ctx = { tenantId: 'tenant-a', userId: 'owner-a' }
const service = () => new SearchService({ resolveSearchPolicy: async () => ({ provider: 'brave' }) } as any)
const fetchMock = vi.fn()
function response(provider: 'brave' | 'serper', n: number, prefix = 'country') {
  const rows = Array.from({ length: n }, (_, i) => ({ title: `${prefix}-${i}`, url: `https://example.test/${prefix}/${i}`,
    link: `https://example.test/${prefix}/${i}`, snippet: 'fixture' }))
  const data = provider === 'brave' ? { web: { results: rows } } : { organic: rows }
  return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(data), json: async () => data }
}
function url(index = 0) { return new URL(fetchMock.mock.calls[index][0]) }
function body(index = 0) { return JSON.parse(fetchMock.mock.calls[index][1].body) }
beforeEach(() => {
  state.workspace = null; state.profile = null; state.predicates = []
  state.settings.mockReset().mockImplementation(async () => state.workspace)
  state.key.mockReset().mockResolvedValue('unit-provider-key')
  fetchMock.mockReset().mockResolvedValue(response('brave', 3))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

describe('one search locale, used on the actual provider request', () => {
  it('exposes fresh turn defaults through the same resolver without provider readiness or egress', async () => {
    const s = service()
    state.workspace = { country: 'AT', language: 'de' }
    const previous = await s.resolveSearchLocale({}, ctx)
    const previousBytes = JSON.stringify(previous)
    state.workspace = { country: 'DE', language: 'de' }
    const current = await s.resolveSearchLocale({}, ctx)
    expect(previous).toMatchObject({ country: 'AT', language: 'de', country_source: 'workspace' })
    expect(current).toMatchObject({ country: 'DE', language: 'de', country_source: 'workspace' })
    expect(JSON.stringify(previous)).toBe(previousBytes)
    expect(state.settings).toHaveBeenCalledTimes(2)
    expect(state.settings).toHaveBeenNthCalledWith(2, 'tenant-a', 'search_locale')
    expect(state.key).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it.each([
    { workspace: { country: 'AT', language: 'de' }, profileReads: 0 },
    { workspace: { country: 'AT' }, profileReads: 1 },
    { workspace: null, profileReads: 1 },
  ])('uses the supplied handle for settings and the conditional profile fallback ($profileReads profile reads)', async ({ workspace, profileReads }) => {
    const s = service()
    state.workspace = workspace
    state.profile = { language: 'de-DE' }
    const previous = await s.resolveSearchLocale({}, ctx)
    state.settings.mockClear().mockRejectedValue(new Error('Root settings access'))
    state.predicates = []
    const { db, queries } = createRecordingKysely(index =>
      index === 0 ? (workspace ? [{ value: workspace }] : []) : [state.profile])
    await expect(s.resolveSearchLocale({}, ctx, db)).resolves.toEqual(previous)
    expect(queries.map(query => /from "([^"]+)"/.exec(query.sql)?.[1]))
      .toEqual(profileReads ? ['tenant_settings', 'user_profiles'] : ['tenant_settings'])
    expect(queries[0]?.parameters).toEqual(['tenant-a', 'search_locale'])
    if (profileReads) expect(queries[1]?.parameters).toEqual(['tenant-a', 'owner-a'])
    expect(state.settings).not.toHaveBeenCalled()
    expect(state.predicates).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('uses the subject country and language before workspace/profile and sends all three Brave parameters', async () => {
    state.workspace = { country: 'AT', language: 'de' }; state.profile = { language: 'de-AT' }
    const result = await service().search({ query: 'Tesla Austin', country: 'us', language: 'en' }, ctx)
    expect([url().searchParams.get('country'), url().searchParams.get('search_lang'), url().searchParams.get('ui_lang')])
      .toEqual(['US', 'en', 'en-US'])
    expect(result.locale).toMatchObject({ country: 'US', language: 'en', country_source: 'caller', language_source: 'caller' })
    expect(state.settings).not.toHaveBeenCalled(); expect(state.predicates).toEqual([])
  })
  it('reads the exact workspace key afresh and changing AT to DE changes the next search', async () => {
    state.workspace = { country: 'AT', language: 'de' }
    const s = service(); const a = await s.search({ query: 'PV' }, ctx)
    state.workspace = { country: 'DE', language: 'de' }
    const b = await s.search({ query: 'PV' }, ctx)
    expect(a.locale).toMatchObject({ country: 'AT', language: 'de', ui_language: 'de-AT', country_source: 'workspace' })
    expect(b.locale).toMatchObject({ country: 'DE', language: 'de', ui_language: 'de-DE' })
    expect(state.settings).toHaveBeenCalledWith('tenant-a', 'search_locale')
    expect(url(1).searchParams.get('country')).toBe('DE'); expect(state.predicates).toEqual([])
  })
  it('uses the same tenant and actor profile only when caller/workspace fields are missing', async () => {
    state.profile = { language: 'de-AT' }
    const result = await service().search({ query: 'fixture', provider: 'brave' }, ctx)
    expect(result.locale).toMatchObject({ country: 'AT', language: 'de', country_source: 'profile', language_source: 'profile' })
    expect(state.predicates).toEqual([['tenant_id', '=', 'tenant-a'], ['user_id', '=', 'owner-a']])
  })
  it('does not infer a subject country from a bare profile language', async () => {
    state.profile = { language: 'de' }
    expect((await service().search({ query: 'fixture' }, ctx)).locale)
      .toMatchObject({ country: 'US', language: 'de', country_source: 'default', language_source: 'profile' })
  })
  it('uses US/en only when no prior value exists', async () => {
    expect((await service().search({ query: 'fixture' }, { tenantId: 'tenant-a' })).locale)
      .toMatchObject({ country: 'US', language: 'en', country_source: 'default', language_source: 'default' })
  })
  it('keeps independent field precedence and sends a supported UI locale for mixed country/language', async () => {
    state.workspace = { country: 'AT', language: 'de' }
    const result = await service().search({ query: 'fixture', language: 'en' }, ctx)
    expect(result.locale).toMatchObject({ country: 'AT', language: 'en', ui_language: 'en-US', country_source: 'workspace', language_source: 'caller' })
    expect(url().searchParams.get('country')).toBe('AT')
  })
  it('runs exactly one worldwide Brave pass below three hits, preserving both passes and pagination/time filters', async () => {
    state.workspace = { country: 'AT', language: 'de' }
    fetchMock.mockResolvedValueOnce(response('brave', 2)).mockResolvedValueOnce(response('brave', 2, 'global'))
    const result = await service().search({ query: 'PV', freshness: 'w', offset: 1, limit: 10, provider: 'auto' }, ctx)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(url(0).searchParams.get('country')).toBe('AT'); expect(url(1).searchParams.get('country')).toBe('ALL')
    for (const index of [0, 1]) expect(Object.fromEntries(url(index).searchParams)).toMatchObject({
      q: 'PV', search_lang: 'de', ui_lang: 'de-AT', offset: '1', freshness: 'pw', count: '10' })
    expect(result.search_passes).toEqual([
      { scope: 'country', country: 'AT', language: 'de', ui_language: 'de-AT', result_count: 2 },
      { provider: 'brave', scope: 'global', country: null, language: 'de', ui_language: 'de-AT', result_count: 2 },
    ])
    expect(result.results).toHaveLength(4)
    expect(result.results.map(r => r.search_scope)).toEqual(['country', 'country', 'global', 'global'])
  })
  it('does not widen at three results', async () => {
    await service().search({ query: 'fixture', country: 'AT', language: 'de' }, ctx)
    expect(fetchMock).toHaveBeenCalledOnce()
  })
  it('sends Serper gl/hl and omits gl completely on its one global pass', async () => {
    state.workspace = { country: 'AT', language: 'de' }
    fetchMock.mockResolvedValueOnce(response('serper', 1)).mockResolvedValueOnce(response('serper', 1, 'global'))
    const result = await service().search({ query: 'PV', provider: 'serper' }, ctx)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(body(0)).toMatchObject({ gl: 'at', hl: 'de' }); expect(body(1)).toMatchObject({ hl: 'de' })
    expect(body(1)).not.toHaveProperty('gl'); expect(result.search_passes?.map(p => p.scope)).toEqual(['country', 'global'])
  })
  it('retains country results and marks a failed wider pass without leaking the error or hiding the boundary', async () => {
    fetchMock.mockResolvedValueOnce(response('serper', 2)).mockRejectedValueOnce(new Error('private-provider-error'))
    const result = await service().search({ query: 'fixture', provider: 'serper', country: 'AT', language: 'de' }, ctx)
    expect(result.results).toHaveLength(2)
    expect(result.search_passes?.[1]).toMatchObject({ scope: 'global', country: null, error: 'SEARCH_FAILED' })
    expect(JSON.stringify(result)).not.toContain('private-provider-error'); expect(fetchMock).toHaveBeenCalledTimes(2)
  })
  it('keeps tenant readiness denials before all locale reads and provider requests', async () => {
    state.key.mockResolvedValue(undefined)
    await expect(service().search({ query: 'fixture', provider: 'brave' }, ctx)).rejects.toMatchObject({ code: 'SEARCH_UNAVAILABLE' })
    expect(fetchMock).not.toHaveBeenCalled(); expect(state.settings).not.toHaveBeenCalled(); expect(state.predicates).toEqual([])
  })
})
