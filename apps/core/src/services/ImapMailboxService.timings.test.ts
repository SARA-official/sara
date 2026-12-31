import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const clock = vi.hoisted(() => ({ now: 0, parseError: null as Error | null }))
vi.mock('mailparser', () => ({ simpleParser: vi.fn(async () => {
  clock.now += 5
  if (clock.parseError) throw clock.parseError
  return { subject: 'Fixture', headers: new Map(), text: 'Body' }
}) }))
import { ImapMailboxService, type ImapFolderDescriptor } from './ImapMailboxService'
import { ImapSyncPhaseTimings } from './ImapSyncPhaseTimings'
const folder = { path: 'INBOX', source_id: 'INBOX', name: 'INBOX', role: 'inbox', uid_validity: '1', flags: [], selectable: true } as ImapFolderDescriptor
function fixture() {
  const client = {
    usable: true, capabilities: new Map(), enabled: new Set<string>(),
    connect: vi.fn(async () => { clock.now += 2 }),
    mailboxOpen: vi.fn(async () => { clock.now += 3; return { uidValidity: 1, uidNext: 14 } }),
    search: vi.fn(async () => { clock.now += 4; return [12, 13] }),
    fetch: vi.fn(async function* () {
      for (const uid of [12, 13]) {
        clock.now += 7
        yield { uid, source: Buffer.from('fixture'), flags: new Set(), envelope: {
          get from() { clock.now += 3; return [] },
        } }
      }
      clock.now += 1
    }),
    logout: vi.fn(async () => { clock.now += 2 }), close: vi.fn(),
  }
  const service = new ImapMailboxService()
  vi.spyOn(service as any, 'createClient').mockResolvedValue(client)
  const timings = new ImapSyncPhaseTimings(() => clock.now)
  const input = { account: { account_email: 'test@example.test' } as any, password: 'fixture-only',
    metadata: {}, folders: [folder], since: null, timings }
  return { client, service, timings, input }
}
beforeEach(() => { clock.now = 0; clock.parseError = null })
afterEach(() => vi.restoreAllMocks())
describe('IMAP streaming phase boundaries', () => {
  it('separates fetch, MIME parse and normalization from consumer/upsert time', async () => {
    const { service, client, timings, input } = fixture(); const ids: number[] = []
    for await (const mail of service.fetchMessages(input)) {
      ids.push(mail.uid); const end = timings.begin('upsert', String(mail.uid)); clock.now += 100; end()
    }
    expect(ids).toEqual([12, 13])
    const counters = timings.withCounters({ fetched: 2, skipped: 0 })
    expect(counters.imap_phase_ms).toMatchObject({ fetch: 15, parse: 10, normalise_attachments: 6, waits: 11, upsert: 200 })
    expect(counters.imap_phase_messages).toMatchObject({ fetch: 2, parse: 2, normalise_attachments: 2, upsert: 2 })
    expect(counters.imap_unattributed_ms).toBe(0)
    expect(client.mailboxOpen).toHaveBeenCalledWith('INBOX', { readOnly: true })
    expect(client.fetch).toHaveBeenCalledWith('12:13', expect.objectContaining({ source: true, uid: true }), { uid: true })
    expect(client.logout).toHaveBeenCalledTimes(1)
  })
  it('does not count database backpressure as a stalled IMAP read, and restores the timeout on cancellation', async () => {
    const { client, service, input } = fixture()
    const socket = {
      timeout: 120_000,
      setTimeout(ms: number) { this.timeout = ms },
    }
    Object.assign(client, { socket })
    const reads: number[] = []
    client.fetch.mockImplementation(async function* () {
      for (const uid of [12, 13]) {
        reads.push(socket.timeout)
        yield { uid, source: Buffer.from('fixture'), flags: new Set(), envelope: { from: [] } }
      }
    })
    for await (const mail of service.fetchMessages(input)) {
      clock.now += 125_000
      if (socket.timeout && socket.timeout <= 125_000) throw new Error('Socket timeout during upsert')
      if (mail.uid === 13) break
    }
    expect(reads).toEqual([120_000, 120_000])
    expect(socket.timeout).toBe(120_000)
    expect(client.logout).toHaveBeenCalledOnce()
  })
  it('keeps original parse failure and closes the client while retaining partial metrics', async () => {
    const { service, client, timings, input } = fixture(); clock.parseError = new Error('fixture MIME failure')
    await expect(service.fetchMessages(input).next()).rejects.toBe(clock.parseError)
    expect(client.logout).toHaveBeenCalledTimes(1)
    const counters = timings.withCounters({ fetched: 0, errors: 1 })
    expect(counters.imap_phase_ms).toMatchObject({ fetch: 7, parse: 5, waits: 11 })
    expect(counters.imap_phase_messages).toMatchObject({ fetch: 1, parse: 1, normalise_attachments: 0 })
  })
  it('keeps early consumer cancellation and cleanup without charging consumer time to fetch', async () => {
    const { service, client, timings, input } = fixture()
    for await (const _mail of service.fetchMessages(input)) { clock.now += 100; break }
    expect(client.logout).toHaveBeenCalledTimes(1)
    const counters = timings.withCounters({ fetched: 1 })
    expect(counters.imap_phase_ms).toMatchObject({ fetch: 7, parse: 5, waits: 11 })
    expect(counters.imap_unattributed_ms).toBe(100)
  })
})


describe('IMAP invitation provenance', () => {
  const prior = { source:'attachment',folder:'INBOX',uid:7,validity:'1',messageId:'<m@example.test>' }
  it('does not publish a page cursor after an omitted UID or an interrupted consumer', async () => {
    const { client, service, input } = fixture()
    const page = vi.fn(), folderDone = vi.fn()
    client.fetch.mockImplementation(async function* () {
      yield {uid:12, source:Buffer.from('fixture'), flags:new Set(), envelope:{from:[]}}
    })
    const walk = () => service.fetchMessages({...input,onFetchPageEnd:page,onFolderComplete:folderDone})
    const first = walk()
    await first.next()
    await expect(first.next()).rejects.toThrow('omitted')
    for await (const _ of walk()) break
    expect(page).not.toHaveBeenCalled()
    expect(folderDone).not.toHaveBeenCalled()
  })

  it('consumes QRESYNC VANISHED for the exact generation with no new messages', async () => {
    const {client, service, input} = fixture()
    const done = vi.fn()
    client.enabled.add('CONDSTORE')
    client.enabled.add('QRESYNC')
    let listener: any
    Object.assign(client,{on: (_:string,fn:any) => {listener=fn},off:vi.fn()})
    client.mailboxOpen.mockImplementation(async () => {
      listener({path:'INBOX',uid:7,vanished:true})
      return {uidValidity:1,uidNext:14,highestModseq:23n,qresync:true}
    })
    client.fetch.mockImplementation(async function* () {})
    const iterator = service.fetchMessages({...input,rangeMode:'future',invitationSources:async()=>[prior],
      cursorByFolder:new Map([['INBOX',{uidvalidity:'1',lastUid:13,lastModseq:'20'}]]),onFolderComplete:done})
    expect((await iterator.next()).done).toBe(true)
    expect(client.mailboxOpen).toHaveBeenCalledWith('INBOX',{readOnly:true,uidValidity:1n,changedSince:20n})
    expect(client.fetch).toHaveBeenCalledWith('7',{uid:true,flags:true},{uid:true,changedSince:20n})
    expect(done).toHaveBeenCalledWith(expect.objectContaining({path:'INBOX'}),0,
      {uidvalidity:'1',highWaterUid:13,modseq:'23',changes:[{locator:prior,state:'missing'}]})
  })

  it('does not interpret an empty CONDSTORE delta as deletion', async () => {
    const {client,service,input} = fixture()
    client.enabled.add('CONDSTORE')
    client.mailboxOpen.mockResolvedValue({uidValidity:1,uidNext:14,highestModseq:23n} as any)
    client.search.mockResolvedValue([7])
    client.fetch.mockImplementation(async function* () {})
    const done=vi.fn()
    const iterator=service.fetchMessages({...input,rangeMode:'future',invitationSources:async()=>[prior],
      cursorByFolder:new Map([['INBOX',{uidvalidity:'1',lastUid:13,lastModseq:'20'}]]),onFolderComplete:done})
    expect((await iterator.next()).done).toBe(true)
    expect(client.search).toHaveBeenCalledWith({uid:'7'},{uid:true})
    expect(done).toHaveBeenCalledWith(expect.anything(),0,expect.objectContaining({changes:[]}))
  })
})
