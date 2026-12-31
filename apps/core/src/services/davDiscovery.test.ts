import { describe, expect, it, vi } from 'vitest'
import { discoverDavService, isSameProvider, type DavDiscoveryPorts } from './davDiscovery'

const none = async (): Promise<never> => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) }
const web = (pages: Record<string, { status: number; location?: string }>): DavDiscoveryPorts => ({
  srv: none, txt: none,
  get: vi.fn(async url => ({ status: pages[url]?.status ?? 404, location: pages[url]?.location ?? null })),
})

describe('same provider', () => {
  it('compares registrable domains, not public suffixes', () => {
    expect(isSameProvider('dav.example.de', { emailDomain: 'example.de' })).toBe(true)
    expect(isSameProvider('dav.hoster.net', { emailDomain: 'example.de', mailHost: 'imap.hoster.net' })).toBe(true)
    expect(isSameProvider('dav.example.de', { emailDomain: 'other.de' })).toBe(false)
    expect(isSameProvider('evil.co.uk', { emailDomain: 'good.co.uk' })).toBe(false)
    expect(isSameProvider('two.github.io', { emailDomain: 'one.github.io' })).toBe(false)
  })
})

describe('discovery', () => {
  const anchor = { emailDomain: 'example.de', mailHost: 'imap.hoster.net' }

  it('follows a redirect from the well-known address on the same provider', async () => {
    const ports = web({
      'https://example.de/.well-known/caldav': { status: 301, location: 'https://cloud.example.de/dav/' },
      'https://cloud.example.de/dav/': { status: 401 },
    })
    await expect(discoverDavService('caldav', anchor, ports)).resolves.toEqual(
      { status: 'same_provider', url: 'https://cloud.example.de/dav/', host: 'cloud.example.de' })
  })

  it('reports a redirect to a foreign host as another host', async () => {
    const ports = web({
      'https://example.de/.well-known/carddav': { status: 302, location: 'https://dav.stranger.com/book/' },
      'https://dav.stranger.com/book/': { status: 401 },
    })
    await expect(discoverDavService('carddav', anchor, ports)).resolves.toEqual(
      { status: 'other_host', url: 'https://dav.stranger.com/book/', host: 'dav.stranger.com' })
  })

  it('prefers a host of the same provider over a foreign SRV target', async () => {
    const ports = web({
      'https://dav.stranger.com/.well-known/caldav': { status: 401 },
      'https://hoster.net/.well-known/caldav': { status: 401 },
    })
    ports.srv = async name => name === '_caldavs._tcp.example.de'
      ? [{ name: 'dav.stranger.com', port: 443, priority: 0, weight: 0 }] : none()
    await expect(discoverDavService('caldav', anchor, ports)).resolves.toMatchObject(
      { status: 'same_provider', host: 'hoster.net' })
  })

  it('takes the SRV path from the TXT record', async () => {
    const ports = web({ 'https://dav.example.de/users/': { status: 401 } })
    ports.srv = async name => name === '_carddavs._tcp.example.de'
      ? [{ name: 'dav.example.de.', port: 443, priority: 0, weight: 0 }] : none()
    ports.txt = async () => [['path=/users/']]
    await expect(discoverDavService('carddav', anchor, ports)).resolves.toMatchObject(
      { status: 'same_provider', url: 'https://dav.example.de/users/' })
  })

  it('ends an endless redirect chain', async () => {
    let hops = 0
    await expect(discoverDavService('caldav', { emailDomain: 'example.de' }, { srv: none, txt: none,
      get: async () => ({ status: 302, location: `https://example.de/${++hops}` }) })).resolves.toEqual({ status: 'not_found' })
    expect(hops).toBeLessThanOrEqual(21)
  })

  it('finds nothing behind a web page, an insecure redirect or a redirect loop', async () => {
    await expect(discoverDavService('caldav', anchor, web({
      'https://example.de/.well-known/caldav': { status: 200 },
      'https://hoster.net/.well-known/caldav': { status: 301, location: 'http://hoster.net/dav' },
      'https://imap.hoster.net/.well-known/caldav': { status: 301, location: 'https://imap.hoster.net/.well-known/caldav' },
    }))).resolves.toEqual({ status: 'not_found' })
  })
})
