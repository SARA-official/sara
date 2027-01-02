import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerDemoHotIngress } from './demoHotIngress'
import { getPublicAppUrl, resolveOAuthRedirectUri, rewriteSupabasePublicUrl, safeAppRedirect } from '../utils/publicUrls'

const runtime = vi.hoisted(() => ({ isHotApi: true }))
vi.mock('./demoHot', () => runtime)

const hot = 'demo.hosted-sara.example'
const stable = 'dev.hosted-sara.example'
const application = 'https://app.hosted-sara.example'
const path = '/api/integrations/google/callback?test=1'
let server: FastifyInstance

function site(host: string) {
  return { host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https' }
}

function start(hotApi = true) {
  runtime.isHotApi = hotApi
  vi.stubEnv('BUILD_COMMIT', 'a'.repeat(40))
  vi.stubEnv('PUBLIC_URL', hotApi ? 'https://' + hot : application)
  server = Fastify()
  registerDemoHotIngress(server)
  server.get('/links', async () => {
    const authorize = resolveOAuthRedirectUri(application + path)
    await new Promise<void>(resolve => setImmediate(resolve))
    const origin = getPublicAppUrl()
    return {
      origin, authorize, exchange: resolveOAuthRedirectUri(application + path),
      upload: rewriteSupabasePublicUrl('http://127.0.0.1:54321/storage/v1/object/test'),
      target: safeAppRedirect(origin + '/chat', 'refused'),
      app: safeAppRedirect(application + '/chat', 'refused'),
      external: resolveOAuthRedirectUri('https://other.example/callback'),
    }
  })
}

afterEach(async () => {
  await server.close()
  vi.unstubAllEnvs()
})

describe('Public URLs on the shared Demo API', () => {
  it('keeps concurrent sites, callbacks, redirects and uploads on their own origin', async () => {
    start()
    await Promise.all([stable, hot, stable + ':443'].map(async host => {
      const result = await server.inject({ url: '/links', remoteAddress: '127.0.0.1', headers: site(host) })
      const origin = 'https://' + host.split(':')[0]
      expect(result.headers['x-sara-demo-track']).toBe('hot')
      expect(result.json()).toEqual({
        origin, authorize: origin + path, exchange: origin + path,
        upload: origin + '/storage/v1/object/test', target: origin + '/chat', app: 'refused',
        external: 'https://other.example/callback',
      })
    }))
    expect(getPublicAppUrl()).toBe('https://' + hot)
  })

  it('ignores a foreign peer, untrusted origin, forwarded list, mismatched host or insecure protocol', async () => {
    start()
    for (const [remoteAddress, headers] of [
      ['203.0.113.42', site(stable)],
      ['127.0.0.1', site(stable + '.example')],
      ['127.0.0.1', site('app.hosted-sara.example')],
      ['127.0.0.1', { ...site(stable), 'x-forwarded-proto': 'http' }],
      ['127.0.0.1', { ...site(stable), 'x-forwarded-host': hot + ', ' + stable }],
      ['127.0.0.1', { ...site(stable), host: '127.0.0.1:3121' }],
      ['127.0.0.1', { host: stable, origin: 'https://' + stable }],
    ] as const) {
      const result = await server.inject({ url: '/links', remoteAddress, headers })
      expect(result.json().origin).toBe('https://' + hot)
    }
  })

  it('leaves other API processes on their configured origin even with matching Demo headers', async () => {
    start(false)
    const result = await server.inject({ url: '/links', remoteAddress: '127.0.0.1', headers: site(stable) })
    expect(result.headers['x-sara-demo-track']).toBeUndefined()
    expect(result.json()).toMatchObject({ origin: application, authorize: application + path, app: application + '/chat' })
  })
})
