import { describe, expect, it, vi } from 'vitest'
import { CalDavClient } from './CalDavClient'
import { ownCalendarAddress } from './calendarRecurrence'

const requests = vi.hoisted(() => [] as { method: string; url: string; headers: Headers }[])
const multi = (rows: string) => new Response(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${rows}</d:multistatus>`,
  { status: 207, headers: { 'content-type': 'application/xml' } })
const row = (href: string, props: string) =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
const calendar = (name: string, component: string, privilege: string) => row(`/123/calendars/${name}/`,
  `<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>${name}</d:displayname>
   <d:owner><d:href>/123/principal/</d:href></d:owner>
   <d:current-user-privilege-set><d:privilege><d:${privilege}/></d:privilege></d:current-user-privilege-set>
   <c:supported-calendar-component-set><c:comp name="${component}"/></c:supported-calendar-component-set>`)

vi.mock('./providerEgress', async importOriginal => {
  const actual = await importOriginal<typeof import('./providerEgress')>()
  return { ...actual, providerFetch: (url: string, init: RequestInit, options: any) => actual.providerFetch(url, init, {
    ...options, resolve: async () => ['93.184.216.34'], transport: async (target: URL | string, sent: RequestInit) => {
      const path = new URL(String(target)).pathname
      requests.push({ method: sent.method!, url: String(target), headers: new Headers(sent.headers) })
      if (sent.method === 'PUT') return new Response(null, { status: new Headers(sent.headers).get('if-match') === '"2"' ? 412 : 204 })
      if (path === '/') return multi(row('/', '<d:current-user-principal><d:href>/123/principal/</d:href></d:current-user-principal>'))
      if (path === '/123/principal/') return multi(row(path, `<c:calendar-home-set><d:href>https://p42-caldav.icloud.com:443/123/calendars/</d:href></c:calendar-home-set>
        <c:calendar-user-address-set><d:href>mailto:owner@icloud.com</d:href></c:calendar-user-address-set>`))
      return multi(calendar('work', 'VEVENT', 'all') + calendar('shared', 'VEVENT', 'read') + calendar('reminders', 'VTODO', 'all'))
    },
  }) }
})

describe('Apple calendars', () => {
  it('knows the account in an invitation although the Apple ID is another address', () => {
    const own = ['owner@icloud.com', 'alias@me.com']
    const data = 'ATTENDEE;PARTSTAT=ACCEPTED:mailto:Alias@ME.c\r\n om\r\n'
    expect(ownCalendarAddress('owner@example.test', own, data)).toBe('alias@me.com')
    expect(ownCalendarAddress('Owner@iCloud.com', own, data)).toBe('owner@icloud.com')
    expect(ownCalendarAddress('owner@example.test', own, '')).toBe('owner@example.test')
  })

  it('reads privileges per calendar, skips reminder lists and writes only conditionally on Apple hosts', async () => {
    const client = new CalDavClient({ username: 'owner@example.test', password: 'secret' })
    const [work, shared, ...rest] = await client.discoverCalendars()
    expect(rest).toEqual([])
    expect(work).toMatchObject({ url: 'https://p42-caldav.icloud.com/123/calendars/work/', owner: true,
      canCreate: true, canEdit: true, canDelete: true })
    expect(shared).toMatchObject({ canCreate: false, canEdit: false, canDelete: false })
    const object = { url: work!.url + 'a.ics', etag: '"1"', data: '' }
    const data = 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'
    await client.writeObject(work!, object, data)
    expect(requests.at(-1)).toMatchObject({ method: 'PUT', url: object.url })
    expect(requests.at(-1)!.headers.get('if-match')).toBe('"1"')
    await expect(client.writeObject(work!, { ...object, etag: '"2"' }, data)).rejects.toMatchObject({ code: 'CALDAV_STALE' })
    const sent = requests.length
    await expect(client.writeObject(shared!, { ...object, url: shared!.url + 'a.ics' }, data)).rejects.toMatchObject({ code: 'CALDAV_WRITE_NOT_AUTHORIZED' })
    await expect(client.writeObject(work!, { ...object, url: 'https://evil.example.test/a.ics' }, data)).rejects.toMatchObject({ code: 'CALDAV_TARGET_REJECTED' })
    expect(requests).toHaveLength(sent)
  })
})
