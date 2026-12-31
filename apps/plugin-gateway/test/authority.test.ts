import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import {
  CORE_ASSET_RESOLUTION_PATH,
  CORE_SESSION_RESOLUTION_PATH,
  HttpCoreAuthorityClient,
} from '../src/authority'
import {
  assetResolution,
  BUNDLE_SHA,
  CORE_TOKEN,
  sessionResolution,
  SESSION_TOKEN,
} from './helpers'

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void

let core: Server | null = null
const startCore = async (handler: Handler): Promise<string> => {
  core = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')))
  })
  await new Promise<void>((resolve) => core!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(core.address() as AddressInfo).port}`
}
afterEach(async () => {
  core?.closeAllConnections()
  await new Promise<void>((resolve) => (core === null ? resolve() : core.close(() => resolve())))
  core = null
})

const json = (res: ServerResponse, status: number, value: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

describe('HttpCoreAuthorityClient', () => {
  it('posts the documented asset resolution request and accepts an exact 200 body', async () => {
    let seen: {
      method?: string
      url?: string
      body?: string
      type?: string
      authorization?: string
    } = {}
    const base = await startCore((req, res, body) => {
      seen = {
        method: req.method,
        url: req.url,
        body,
        type: req.headers['content-type'],
        authorization: req.headers.authorization,
      }
      json(res, 200, assetResolution())
    })
    const result = await new HttpCoreAuthorityClient(base, 1000, CORE_TOKEN).resolveAsset({
      bundleSha256: BUNDLE_SHA,
      assetPath: 'index.html',
    })
    expect(result).toEqual({ outcome: 'allow', value: assetResolution() })
    expect(seen).toEqual({
      method: 'POST',
      url: CORE_ASSET_RESOLUTION_PATH,
      body: JSON.stringify({ bundle_sha256: BUNDLE_SHA, asset_path: 'index.html' }),
      type: 'application/json',
      authorization: `Bearer ${CORE_TOKEN}`,
    })
  })

  it('sends the session token in the body, never in the URL, and validates the UI session contract', async () => {
    let seen: { url?: string; body?: string; authorization?: string } = {}
    const base = await startCore((req, res, body) => {
      seen = { url: req.url, body, authorization: req.headers.authorization }
      json(res, 200, sessionResolution())
    })
    const result = await new HttpCoreAuthorityClient(base, 1000, CORE_TOKEN).resolveSession({
      sessionToken: SESSION_TOKEN,
      bundleSha256: BUNDLE_SHA,
    })
    expect(result.outcome).toBe('allow')
    expect(seen.url).toBe(CORE_SESSION_RESOLUTION_PATH)
    expect(seen.url).not.toContain(SESSION_TOKEN)
    expect(seen.authorization).toBe(`Bearer ${CORE_TOKEN}`)
    expect(seen.url).not.toContain(CORE_TOKEN)
    expect(JSON.parse(seen.body ?? '')).toEqual({
      session_token: SESSION_TOKEN,
      bundle_sha256: BUNDLE_SHA,
    })
  })

  it.each([401, 403, 404, 410])('maps Core status %i to deny', async (status) => {
    const base = await startCore((_req, res) => json(res, status, { error: 'x' }))
    const client = new HttpCoreAuthorityClient(base, 1000, CORE_TOKEN)
    expect(
      await client.resolveAsset({ bundleSha256: BUNDLE_SHA, assetPath: 'index.html' })
    ).toEqual({
      outcome: 'deny',
    })
  })

  const unavailable: Array<[string, Handler]> = [
    ['a 500', (_req, res) => json(res, 500, {})],
    ['a 201', (_req, res) => json(res, 201, assetResolution())],
    [
      'a redirect',
      (_req, res) => {
        res.writeHead(302, { location: 'http://127.0.0.1:1/' })
        res.end()
      },
    ],
    [
      'a non-JSON 200',
      (_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<p>'),
    ],
    [
      'malformed JSON',
      (_req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{'),
    ],
    ['an extra key', (_req, res) => json(res, 200, { ...assetResolution(), extra: true })],
    [
      'an inactive publication',
      (_req, res) =>
        json(res, 200, assetResolution({ publication: { state: 'retired' as 'active' } })),
    ],
    [
      'a non-hex hash',
      (_req, res) => json(res, 200, assetResolution({ asset: { sha256: 'Z'.repeat(64) } })),
    ],
    [
      'an oversize body',
      (_req, res) =>
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ pad: 'x'.repeat(100_000) })),
    ],
    ['a timeout', () => undefined],
  ]

  it.each(unavailable)('maps %s to unavailable (fail closed)', async (_label, handler) => {
    const base = await startCore(handler)
    const client = new HttpCoreAuthorityClient(base, 200, CORE_TOKEN)
    expect(
      await client.resolveAsset({ bundleSha256: BUNDLE_SHA, assetPath: 'index.html' })
    ).toEqual({
      outcome: 'unavailable',
    })
  })

  it('maps a session body that violates the UI session contract to unavailable', async () => {
    const base = await startCore((_req, res) =>
      json(res, 200, sessionResolution({ session: { issuer: 'someone-else' } }))
    )
    const client = new HttpCoreAuthorityClient(base, 1000, CORE_TOKEN)
    expect(
      await client.resolveSession({ sessionToken: SESSION_TOKEN, bundleSha256: BUNDLE_SHA })
    ).toEqual({ outcome: 'unavailable' })
  })

  it('maps a refused connection to unavailable', async () => {
    const base = await startCore(() => undefined)
    core?.close()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const client = new HttpCoreAuthorityClient(base, 500, CORE_TOKEN)
    expect(
      await client.resolveAsset({ bundleSha256: BUNDLE_SHA, assetPath: 'index.html' })
    ).toEqual({
      outcome: 'unavailable',
    })
  })

  it('refuses to be constructed with a malformed Core token, without echoing it', () => {
    const short = 'a'.repeat(42)
    expect(() => new HttpCoreAuthorityClient('http://127.0.0.1:3041', 1000, short)).toThrow(
      /^Core token is malformed\.$/u
    )
    expect(
      () => new HttpCoreAuthorityClient('http://127.0.0.1:3041', 1000, `${CORE_TOKEN}!`)
    ).toThrow()
  })

  it('refuses to be constructed for a non-loopback Core', () => {
    expect(() => new HttpCoreAuthorityClient('http://10.0.0.1:3041', 1000, CORE_TOKEN)).toThrow()
    expect(() => new HttpCoreAuthorityClient('https://127.0.0.1:3041', 1000, CORE_TOKEN)).toThrow()
  })
})
