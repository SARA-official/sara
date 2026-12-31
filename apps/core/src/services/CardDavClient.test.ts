import { describe, expect, it, vi } from 'vitest'
import { CardDavClient, cardDavClient, contactsEndpoint } from './CardDavClient'
import { FakeDav, vcard } from './fakeDavServer.testutil'
import { patchVCard, readVCard } from './vcard'

const fake = vi.hoisted(() => ({ server: null as null | { transport: (url: any, init: any) => Promise<Response> } }))
vi.mock('./providerEgress', async importOriginal => {
  const actual = await importOriginal<typeof import('./providerEgress')>()
  return { ...actual, providerFetch: (url: string, init: RequestInit, options: any) => actual.providerFetch(url, init,
    { ...options, transport: fake.server!.transport, resolve: async () => ['93.184.216.34'] }) }
})

const setup = () => {
  const server = new FakeDav()
  server.put('a.vcf', vcard('Ada', 'ada@example.test'))
  fake.server = server
  return { server, client: new CardDavClient({ username: 'owner@example.test', password: 'secret' }) }
}

describe('CardDAV client', () => {
  it('discovers the shard host, lists, reads and follows changes and deletions', async () => {
    const { server, client } = setup()
    const [book] = await client.discoverAddressBooks()
    expect(book).toMatchObject({ url: server.shard + server.book, displayName: 'Card', syncToken: 't1', canEdit: true })
    const listed = await client.listCards(book!.url)
    expect(listed.map(card => card.url)).toEqual([book!.url + 'a.vcf'])
    server.put('b.vcf', vcard('Bea', 'bea@example.test'))
    server.remove('a.vcf')
    const changes = await client.syncBook(book!.url, book!.syncToken!)
    expect(changes).toMatchObject({ syncToken: 't3', deletedUrls: [book!.url + 'a.vcf'] })
    expect(changes.changed.map(card => card.url)).toEqual([book!.url + 'b.vcf'])
    const pages = []
    for await (const page of client.readCards(book!.url, changes.changed.map(card => card.url))) pages.push(...page.cards)
    expect(readVCard(pages[0]!.data).emails).toEqual([{ value: 'bea@example.test', label: 'Work', is_primary: true }])
  })

  it('reads every card beyond one request page', async () => {
    const { server, client } = setup()
    for (let index = 0; index < 250; index++) server.put(`n${index}.vcf`, vcard('N' + index, `n${index}@example.test`))
    const [book] = await client.discoverAddressBooks()
    let count = 0
    for await (const page of client.readCards(book!.url, (await client.listCards(book!.url)).map(c => c.url))) count += page.cards.length
    expect(count).toBe(251)
  })

  it('names an expired token and a rejected password', async () => {
    const { server, client } = setup()
    const [book] = await client.discoverAddressBooks()
    server.oldestToken = 1
    await expect(client.syncBook(book!.url, 't0')).rejects.toMatchObject({ code: 'CALDAV_SYNC_TOKEN_INVALID' })
    server.password = 'owner@example.test:other'
    await expect(client.verifyCredentials()).rejects.toMatchObject({ code: 'CALDAV_AUTH_FAILED' })
  })

  it('never sends the password to a foreign host', async () => {
    const { server, client } = setup()
    server.redirect = 'https://evil.example.test/'
    await expect(client.verifyCredentials()).rejects.toMatchObject({ code: 'CALDAV_TARGET_REJECTED', host: 'evil.example.test' })
    expect(server.requests.every(request => new URL(request.url).hostname.endsWith('.icloud.com'))).toBe(true)
    const own = new CardDavClient({ username: 'u', password: 'p', endpoint: contactsEndpoint('https://dav.example.test') })
    await expect(own.listCards('https://other.example.test/book/')).rejects.toMatchObject({ code: 'CALDAV_TARGET_REJECTED' })
    expect(() => contactsEndpoint('https://contacts.icloud.com/')).toThrow()
    expect(() => cardDavClient({ username: 'u', password: 'p', endpoint: 'https://dav.example.test/' })).toThrow('CARDDAV_ENDPOINT_MISSING')
  })

  it('writes conditionally and keeps untouched fields', async () => {
    const { server, client } = setup()
    server.put('a.vcf', vcard('Ada', 'ada@example.test', ['NOTE:keep me', 'TEL;TYPE=CELL:+43 1', 'X-CUSTOM:kept']))
    const [book] = await client.discoverAddressBooks()
    const url = book!.url + 'a.vcf'
    const etag = (await client.getCard(url)).etag!
    await client.updateContact(book!, url, etag, { jobTitle: 'Engineer', emails: ['ada@example.test', 'ada@home.test'] })
    const after = server.cards.get(server.book + 'a.vcf')!
    for (const kept of ['NOTE:keep me', 'X-CUSTOM:kept', 'TEL;TYPE=CELL:+43 1', 'TITLE:Engineer', 'ada@home.test', 'Work'])
      expect(after.data).toContain(kept)
    await expect(client.updateContact(book!, url, etag, { jobTitle: 'x' })).rejects.toMatchObject({ code: 'CALDAV_STALE' })
    await expect(client.deleteContact(book!, url, etag)).rejects.toMatchObject({ code: 'CALDAV_STALE', status: 412 })
    const created = await client.createContact(book!, { givenName: 'Cy', familyName: 'Lee' }, 'key-1')
    await expect(client.createContact(book!, { givenName: 'Cy' }, 'key-1')).rejects.toMatchObject({ code: 'CALDAV_STALE' })
    expect(readVCard((await client.getCard(created)).data)).toMatchObject({ displayName: 'Cy Lee', familyName: 'Lee' })
    await client.deleteContact(book!, url, after.etag)
    expect(server.cards.has(server.book + 'a.vcf')).toBe(false)
  })
})

describe('vCard mapping', () => {
  it('maps version 3 and 4, marks groups and drops photos', () => {
    const v4 = readVCard(['BEGIN:VCARD', 'VERSION:4.0', 'FN:Dr. Jo Roe', 'N:Roe;Jo;;Dr.;', 'ORG:Acme\\, Inc.;Sales', 'TITLE:Boss',
      'EMAIL;TYPE=home:jo@home.test', 'EMAIL;PREF=1;TYPE=work:jo@work.test', 'TEL;VALUE=uri;TYPE=cell:tel:+431',
      'ADR;TYPE=work:;;Main 1;Vienna;;1010;AT', 'PHOTO:data:image/jpeg;base64\\,AAAA', 'END:VCARD', ''].join('\r\n'))
    expect(v4).toMatchObject({ isGroup: false, displayName: 'Dr. Jo Roe', givenName: 'Jo', familyName: 'Roe',
      orgName: 'Acme, Inc.', jobTitle: 'Boss',
      phones: [{ value: '+431', label: 'cell', is_primary: true }],
      addresses: [{ label: 'work', street: 'Main 1', city: 'Vienna', postal_code: '1010', country: 'AT' }] })
    expect(v4.emails.map(email => [email.value, email.is_primary])).toEqual([['jo@home.test', false], ['jo@work.test', true]])
    expect(v4.stored).not.toContain('PHOTO')
    expect(readVCard(vcard('Team', 't@example.test', ['X-ADDRESSBOOKSERVER-KIND:group'])).isGroup).toBe(true)
    expect(patchVCard(vcard('Ada', 'a@b.test'), { orgName: 'Org', phones: ['1'] })).toContain('ORG:Org')
  })
})
