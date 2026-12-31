import { afterEach, expect, test, vi } from 'vitest'
import Fastify from 'fastify'
import { EventEmitter } from 'node:events'
import type { Pool } from 'pg'
import { registerDbRequestStatements } from './db-request-statements'
import { installPoolStatementCounting } from '../config/database-runtime'
import { installTenantContextPoolHardening } from '../config/tenant-context-pool'
import { measureDbStatements } from '../config/db-statement-counter'

afterEach(() => vi.unstubAllEnvs())

async function fixture(threshold?: string) {
  if (threshold === undefined) delete process.env.DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD
  else vi.stubEnv('DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD', threshold)
  const entries: any[] = []
  const server = Fastify({ logger: { level: 'warn', stream: { write(line: string) {
    entries.push(JSON.parse(line))
  } } } })
  registerDbRequestStatements(server)
  const pool = Object.assign(new EventEmitter(), { end: vi.fn(), connect: vi.fn() })
  installPoolStatementCounting(pool as unknown as Pool)
  installTenantContextPoolHardening(pool as unknown as Pool)
  const newClient = () => {
    const client = { query: vi.fn(async (...args: any[]) => {
      if (args[0] === 'fail') throw new Error('fixture failure')
      return { rows: [] }
    }) }
    pool.emit('connect', client)
    return client
  }
  return { server, entries, client: newClient(), newClient, pool }
}

test('concurrent requests are isolated; logs >60, template only, and nested spans retain wire calls', async () => {
  const { server, entries, newClient } = await fixture()
  server.get('/items/:id', async (request) => {
    const client = newClient()
    const n = Number((request.query as any).n)
    await measureDbStatements(async () => {
      for (let i = 0; i < n; i++) await client.query('select private_parameter')
    })
    return { ok: true }
  })
  const replies = await Promise.all([
    server.inject('/items/private-id?n=60&secret=never-log-me'),
    server.inject('/items/other-private-id?n=61'),
  ])
  expect(replies.map(r => r.statusCode)).toEqual([200, 200])
  // Each checked-out mock client applies tenant context once. Count real calls,
  // and do not count query compilation a second time.
  expect(entries).toHaveLength(2)
  expect(entries.map(e => e.statement_count).sort()).toEqual([61, 62])
  expect(entries.every(e => e.route === '/items/:id')).toBe(true)
  expect(JSON.stringify(entries)).not.toMatch(/private-id|private_parameter|never-log-me/)
  await server.close()
})

test('exact threshold stays quiet, and failed SQL on failed HTTP requests is counted', async () => {
  const { server, entries, client } = await fixture('2')
  server.get('/quiet', async () => {
    await client.query('select 1') // context + query = 2
    return 'ok'
  })
  server.get('/error', async () => {
    await client.query('select 1')
    await client.query('select 2')
    await client.query('fail')
  })
  expect((await server.inject('/quiet')).statusCode).toBe(200)
  expect(entries).toHaveLength(0)
  expect((await server.inject('/error')).statusCode).toBe(500)
  const counters = entries.filter(e => e.event === 'database.request_statement_threshold')
  expect(counters).toMatchObject([{ route: '/error', statement_count: 3, status_code: 500 }])
  await server.close()
})

test.each(['', '-1', 'NaN', '2.5'])('invalid threshold %j fails explicitly at startup', (value) => {
  vi.stubEnv('DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD', value)
  const server = Fastify()
  expect(() => registerDbRequestStatements(server)).toThrow('DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD')
  void server.close()
})
