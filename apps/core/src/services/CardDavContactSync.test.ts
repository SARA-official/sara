import { describe, expect, it, vi } from 'vitest'
import { CardDavClient } from './CardDavClient'
import { CardDavContactSync } from './CardDavContactSync'
import { FakeDav, vcard } from './fakeDavServer.testutil'

const fake = vi.hoisted(() => ({ server: null as any, rows: [] as any[], cursor: {} as any }))
vi.mock('./providerEgress', async importOriginal => {
  const actual = await importOriginal<typeof import('./providerEgress')>()
  return { ...actual, providerFetch: (url: string, init: RequestInit, options: any) => actual.providerFetch(url, init,
    { ...options, transport: fake.server.transport, resolve: async () => ['93.184.216.34'] }) }
})
// Just enough of the two database reads and the tombstone update: live rows of one account.
vi.mock('../config/database', () => {
  const query = (tombstone: boolean) => {
    let ids: string[] | undefined
    const chain: any = new Proxy({}, { get: (_target, name) => {
      if (name === 'then') return undefined
      if (name === 'where') return (column: unknown, _op: unknown, value: unknown) => {
        if (column === 'source_object_id') ids = value as string[]
        return chain
      }
      if (name === 'execute') return async () => {
        const rows = fake.rows.filter(row => !row.deleted && (!ids || ids.includes(row.source_object_id)))
        if (tombstone) rows.forEach(row => { row.deleted = true })
        return rows.map(row => ({ ...row }))
      }
      return () => chain
    } })
    return chain
  }
  return { getDatabase: () => ({ selectFrom: () => query(false), updateTable: () => query(true) }) }
})
vi.mock('./IntegrationAccountService', () => ({ integrationAccountService: {
  createSyncItemBatch: () => ({ add: () => {}, flush: async () => {} }),
  updateDeltaCursor: async (_account: unknown, _product: unknown, cursor: unknown) => { fake.cursor = cursor },
} }))

function setup() {
  const server = fake.server = new FakeDav()
  fake.rows = []
  fake.cursor = {}
  const client = new CardDavClient({ username: 'owner@example.test', password: 'secret' })
  const sync = new CardDavContactSync({ upsert: async ({ sourceObjectId, etag, contact, raw }) => {
    const existing = fake.rows.find(row => row.source_object_id === sourceObjectId)
    const next = { source_object_id: sourceObjectId, source_etag: etag, name: contact.displayName, book: raw.book, deleted: false }
    if (existing) Object.assign(existing, next)
    else fake.rows.push(next)
    return existing ? 'updated' : 'created'
  } })
  const run = () => sync.sync({ tenantId: 't', userId: 'u', syncRunId: 'r', client,
    account: { id: 'a', tenant_id: 't', user_id: 'u', provider: 'caldav', delta_cursor: { contacts: fake.cursor } } as any })
  const names = () => fake.rows.filter(row => !row.deleted).map(row => row.name).sort()
  return { server, run, names, cursor: () => fake.cursor.books[server.book] }
}

describe('CardDAV contact sync', () => {
  it('takes over every other card when one cannot be read, and reads that one again later', async () => {
    const { server, run, names, cursor } = setup()
    for (let index = 0; index < 150; index++) server.put(`n${index}.vcf`, vcard('N' + index, `n${index}@example.test`))
    server.broken.add(server.book + 'n3.vcf')
    expect(await run()).toMatchObject({ success: false, created: 149, errors: ['CALDAV_OBJECT_DATA_MISSING'] })
    expect(cursor()).toEqual({})
    expect(await run()).toMatchObject({ success: false, created: 0, deleted: 0 })
    server.broken.clear()
    expect(await run()).toMatchObject({ success: true, created: 1 })
    expect(names()).toHaveLength(150)
    expect(cursor()).toEqual({ sync_token: 't150', ctag: 'c150' })
  })

  it('reads a book with a card address that is not UTF-8', async () => {
    const { server, run, names } = setup()
    server.put('Ren%E9.vcf', vcard('Rene', 'rene@example.test'))
    server.put('a.vcf', vcard('Ada', 'ada@example.test'))
    expect(await run()).toMatchObject({ success: true, created: 2 })
    fake.cursor = {}
    expect(await run()).toMatchObject({ success: true, deleted: 0 })
    expect(names()).toEqual(['Ada', 'Rene'])
    const client = new CardDavClient({ username: 'u', password: 'p' })
    const book = server.shard + server.book
    expect(client.member(book, book + 'Ren%E9.vcf')).toBe(book + 'Ren%E9.vcf')
    expect(() => client.member(book, book + 'x%2Fy%E9.vcf')).toThrow('CALDAV_RESOURCE_SCOPE_INVALID')
  })

  it.each([429, 502, 503, 504])('stops on %i instead of asking card by card', async status => {
    const { server, run } = setup()
    for (let index = 0; index < 150; index++) server.put(`n${index}.vcf`, vcard('N' + index, `n${index}@example.test`))
    server.busy = status
    server.requests.length = 0
    expect(await run()).toMatchObject({ success: false, created: 0, errors: ['CALDAV_HTTP_ERROR'] })
    expect(server.requests.filter(request => request.method === 'GET')).toEqual([])
    expect(server.requests.filter(request => request.method === 'REPORT')).toHaveLength(1)
  })

  it('deletes nothing on a listing without even the collection itself', async () => {
    const { server, run, names } = setup()
    server.put('a.vcf', vcard('Ada', 'ada@example.test'))
    await run()
    fake.cursor = {}
    server.emptyListing = true
    expect(await run()).toMatchObject({ success: false, deleted: 0, errors: ['CALDAV_INCOMPLETE_RESPONSE'] })
    expect(names()).toEqual(['Ada'])
  })

  it('follows a server without sync-collection by ctag and etag', async () => {
    const { server, run, names, cursor } = setup()
    server.syncCollection = false
    server.put('a.vcf', vcard('Ada', 'ada@example.test'))
    server.put('b.vcf', vcard('Bea', 'bea@example.test'))
    expect(await run()).toMatchObject({ success: true, created: 2 })
    expect(cursor()).toEqual({ ctag: 'c2' })
    server.requests.length = 0
    expect(await run()).toMatchObject({ success: true, fetched: 0 })
    expect(server.requests.some(request => request.method === 'REPORT' || request.url.endsWith(server.book))).toBe(false)
    server.put('a.vcf', vcard('Adele', 'ada@example.test'))
    server.remove('b.vcf')
    expect(await run()).toMatchObject({ success: true, updated: 1, deleted: 1, fetched: 1 })
    expect(names()).toEqual(['Adele'])
  })
})
