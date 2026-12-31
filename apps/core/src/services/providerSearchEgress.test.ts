import { describe, expect, it, vi, type MockInstance } from 'vitest'

// Loading the contacts route pulls in a large module graph. Keep that load outside the
// per-test timeout while capturing the same root-managed Demo identity as the tests.
const contactSearch = await (async () => {
  vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'dev')
  vi.stubEnv('SARA_PROCESS_NAME', 'sara-core-demo')
  vi.stubEnv('DATABASE_URL', 'postgresql://test:test@127.0.0.1:5432/test')
  vi.resetModules()
  const fetchMock = vi.fn(async () => new Response('unexpected external request'))
  vi.stubGlobal('fetch', fetchMock)
  try {
    const contactsRoute = await import('../routes/contacts')
    expect(fetchMock).not.toHaveBeenCalled()
    return contactsRoute
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.resetModules()
  }
})()

async function withDemoProcess(
  processName: string,
  run: (fetchMock: MockInstance<[], Promise<Response>>) => Promise<void>
): Promise<void> {
  vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'dev')
  vi.stubEnv('SARA_PROCESS_NAME', processName)
  vi.stubEnv('DATABASE_URL', 'postgresql://test:test@127.0.0.1:5432/test')
  vi.resetModules()
  const fetchMock = vi.fn(async () => new Response('unexpected external request'))
  vi.stubGlobal('fetch', fetchMock)
  try {
    await run(fetchMock)
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.resetModules()
  }
}

/** Settles a provider call and returns its rejection, if any, so the seal can be ruled out. */
async function settle(call: Promise<unknown>): Promise<unknown> {
  try {
    await call
    return null
  } catch (error) {
    return error
  }
}

const SEALED = /Provider egress is sealed/u

/*
 * The Demo-only provider egress seal these cases once asserted was removed on purpose by the owner
 * on 2026-09-29 (bf63d921e "fix(core): remove Demo-only provider egress seal"; infra merge
 * 7ffdc40fa). Environment identity is no longer an egress authority, so a Demo Core, worker or
 * candidate identity must reach the provider transport. The cases now guard against the seal
 * coming back rather than asserting it.
 */
describe('Demo provider search egress', () => {
  it('lets Serper reach the provider for the current Demo Core identity', async () => {
    await withDemoProcess('sara-core-demo', async (fetchMock) => {
      const { SerperSearchService } = await import('./SerperSearchService')
      const error = await settle(
        new SerperSearchService('test-key').webSearch({ query: 'example' })
      )
      expect(String(error ?? '')).not.toMatch(SEALED)
      expect(fetchMock).toHaveBeenCalled()
    })
  })

  it('keeps the shared transport open for the Demo worker identity', async () => {
    await withDemoProcess('sara-core-worker-demo', async (fetchMock) => {
      const { providerFetch } = await import('./providerEgress')
      const resolve = vi.fn(async () => ['93.184.216.34'])
      const transport = vi.fn(async () => new Response('{"ok":true}', { status: 200 }))
      const response = await providerFetch(
        'https://provider.example/v1/models',
        {},
        { resolve, transport }
      )
      expect(response.status).toBe(200)
      expect(resolve).toHaveBeenCalled()
      expect(transport).toHaveBeenCalledOnce()
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  it('lets Brave reach the provider for the Demo candidate identity', async () => {
    await withDemoProcess('sara-core-demo-candidate', async (fetchMock) => {
      const { BraveSearchService } = await import('./BraveSearchService')
      const error = await settle(new BraveSearchService('test-key').webSearch({ query: 'example' }))
      expect(String(error ?? '')).not.toMatch(SEALED)
      expect(fetchMock).toHaveBeenCalled()
    })
  })

  it('lets contact-image DuckDuckGo search reach the provider', async () => {
    await withDemoProcess('sara-core-demo', async (fetchMock) => {
      const error = await settle(contactSearch.searchDuckDuckGoImages('example', 3))
      expect(String(error ?? '')).not.toMatch(SEALED)
      expect(fetchMock).toHaveBeenCalled()
    })
  })

  it('lets contact-image Serper search reach the provider', async () => {
    await withDemoProcess('sara-core-demo', async (fetchMock) => {
      const error = await settle(
        contactSearch.requestContactImagesFromSerper('test-key', 'example', 3)
      )
      expect(String(error ?? '')).not.toMatch(SEALED)
      expect(fetchMock).toHaveBeenCalled()
    })
  })

  it('lets user-avatar DuckDuckGo search reach the provider', async () => {
    await withDemoProcess('sara-core-demo', async (fetchMock) => {
      const { searchDuckDuckGoImages } = await import('../routes/user')
      const error = await settle(searchDuckDuckGoImages('example', 3))
      expect(String(error ?? '')).not.toMatch(SEALED)
      expect(fetchMock).toHaveBeenCalled()
    })
  })
})
