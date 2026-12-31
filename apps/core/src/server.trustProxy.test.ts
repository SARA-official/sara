import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import Fastify, { type FastifyInstance } from 'fastify'
import rateLimit from '@fastify/rate-limit'
import { afterEach, describe, expect, it } from 'vitest'

import { isLoopbackPeer } from './plugins/internal-service/guard'

const apps: FastifyInstance[] = []

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()))
})

async function buildRateLimitedApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    // Mirrors server.ts: only the immediate loopback TCP peer is a trusted proxy.
    trustProxy: (address: string, hop: number) => hop === 0 && isLoopbackPeer(address),
  })
  apps.push(app)

  await app.register(rateLimit, {
    global: false,
    skipOnError: true,
    keyGenerator: (request) => request.ip,
  })

  app.get('/ip', async (request) => ({ ip: request.ip }))
  app.get(
    '/limited',
    { config: { rateLimit: { max: 1, timeWindow: 60_000 } } },
    async (request) => ({ ip: request.ip })
  )

  await app.ready()
  return app
}

describe('Core Fastify trustProxy', () => {
  it('gives two loopback-proxied clients separate rate-limit buckets from X-Forwarded-For', async () => {
    const app = await buildRateLimitedApp()

    const first = await app.inject({
      method: 'GET',
      url: '/limited',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '203.0.113.10' },
    })
    expect(first.statusCode).toBe(200)
    expect(first.json()).toEqual({ ip: '203.0.113.10' })

    const firstAgain = await app.inject({
      method: 'GET',
      url: '/limited',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '203.0.113.10' },
    })
    expect(firstAgain.statusCode).toBe(429)

    const second = await app.inject({
      method: 'GET',
      url: '/limited',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '203.0.113.11' },
    })
    expect(second.statusCode).toBe(200)
    expect(second.json()).toEqual({ ip: '203.0.113.11' })
  })

  it('resolves a direct loopback request without X-Forwarded-For to the loopback address', async () => {
    const app = await buildRateLimitedApp()

    for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      const response = await app.inject({ method: 'GET', url: '/ip', remoteAddress })
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ ip: remoteAddress })
    }
  })

  it('ignores X-Forwarded-For from a non-loopback peer and keeps that peer in one bucket', async () => {
    const app = await buildRateLimitedApp()

    const first = await app.inject({
      method: 'GET',
      url: '/limited',
      remoteAddress: '203.0.113.50',
      headers: { 'x-forwarded-for': '198.51.100.1' },
    })
    expect(first.statusCode).toBe(200)
    expect(first.json()).toEqual({ ip: '203.0.113.50' })

    const second = await app.inject({
      method: 'GET',
      url: '/limited',
      remoteAddress: '203.0.113.50',
      headers: { 'x-forwarded-for': '198.51.100.2' },
    })
    expect(second.statusCode).toBe(429)
  })

  it('wires the loopback-only trust rule into the production Fastify options', () => {
    const source = readFileSync(resolve(__dirname, 'server.ts'), 'utf8')
    expect(source).toMatch(/trustProxy:\s*trustLoopbackProxyPeer\b/)
    expect(source).toMatch(/hop === 0 && isLoopbackPeer\(address\)/)
    expect(source).not.toMatch(/trustProxy:\s*true\b/)
  })
})
