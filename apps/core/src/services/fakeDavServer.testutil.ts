/** A small in-memory iCloud-like CalDAV/CardDAV server behind the real egress policy. */
export interface FakeCard { etag: string; data: string }

export const vcard = (name: string, email: string, extra: string[] = []) => ['BEGIN:VCARD', 'VERSION:3.0',
  `N:${name};${name};;;`, `FN:${name}`, `item1.EMAIL;type=INTERNET;type=pref:${email}`, 'item1.X-ABLabel:_$!<Work>!$_',
  ...extra, 'END:VCARD', ''].join('\r\n')

const xml = (status: number, body: string) => new Response(`<?xml version="1.0" encoding="utf-8"?>${body}`,
  { status, headers: { 'content-type': 'application/xml; charset=utf-8' } })
const multi = (rows: string, extra = '') => xml(207,
  `<d:multistatus xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/">${rows}${extra}</d:multistatus>`)
const row = (href: string, props: string) =>
  `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
const gone = (href: string) => `<d:response><d:href>${href}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`
const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\r/g, '&#13;')

export class FakeDav {
  readonly book = '/123/carddavhome/card/'
  readonly shard = 'https://p42-contacts.icloud.com'
  cards = new Map<string, FakeCard>()
  /** Each change since the start; the sync token is the number seen. */
  log: string[] = []
  oldestToken = 0
  password: string | null = null
  calendarStatus = 207
  redirect: string | null = null
  /** Cards the server lists and cannot deliver. */
  broken = new Set<string>()
  /** false: a server without sync-collection, only a ctag. */
  syncCollection = true
  emptyListing = false
  /** Status for every read of card data, as a server that asks to back off. */
  busy = 0
  requests: { method: string; url: string; headers: Headers; body: string }[] = []

  put(name: string, data: string) {
    this.cards.set(this.book + name, { etag: `"${name}-${this.log.length + 1}"`, data })
    this.log.push(this.book + name)
  }
  remove(name: string) {
    this.cards.delete(this.book + name)
    this.log.push(this.book + name)
  }

  readonly transport = async (url: URL | string, init: RequestInit): Promise<Response> => {
    const target = new URL(String(url))
    const method = init.method ?? 'GET'
    const headers = new Headers(init.headers)
    const body = typeof init.body === 'string' ? init.body : ''
    this.requests.push({ method, url: target.href, headers, body })
    if (this.password && headers.get('authorization') !== 'Basic ' + Buffer.from(this.password).toString('base64'))
      return new Response(null, { status: 401 })
    if (this.redirect) return new Response(null, { status: 302, headers: { location: this.redirect } })
    const path = target.pathname
    if (target.hostname.endsWith('caldav.icloud.com')) return this.calendarStatus === 207
      ? multi(row(path, '<d:current-user-principal><d:href>/123/principal/</d:href></d:current-user-principal>'))
      : new Response(null, { status: this.calendarStatus })
    if (method === 'PROPFIND' && path === '/')
      return multi(row('/', '<d:current-user-principal><d:href>/123/principal/</d:href></d:current-user-principal>'))
    if (method === 'PROPFIND' && path === '/123/principal/') return multi(row(path,
      `<card:addressbook-home-set><d:href>${this.shard}:443/123/carddavhome/</d:href></card:addressbook-home-set>`))
    if (method === 'PROPFIND' && path === '/123/carddavhome/') return multi(
      row(path, '<d:resourcetype><d:collection/></d:resourcetype>') +
      row(this.book, `<d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>Card</d:displayname>
        ${this.syncCollection ? `<d:sync-token>t${this.log.length}</d:sync-token>` : ''}<cs:getctag>c${this.log.length}</cs:getctag>
        <d:current-user-privilege-set><d:privilege><d:all/></d:privilege></d:current-user-privilege-set>`))
    if (method === 'PROPFIND' && this.emptyListing) return multi('')
    if (method === 'PROPFIND') return multi(row(this.book, '<d:resourcetype><d:collection/></d:resourcetype>') +
      [...this.cards].map(([href, card]) => row(href, `<d:resourcetype/><d:getetag>${escape(card.etag)}</d:getetag>`)).join(''))
    if (method === 'REPORT' && body.includes('sync-collection')) {
      const since = Number(/sync-token>t(\d+)</.exec(body)?.[1])
      if (since < this.oldestToken) return xml(403, '<d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>')
      return multi([...new Set(this.log.slice(since))].map(href => this.cards.has(href)
        ? row(href, `<d:getetag>${escape(this.cards.get(href)!.etag)}</d:getetag>`) : gone(href)).join(''),
      `<d:sync-token>t${this.log.length}</d:sync-token>`)
    }
    if (this.busy && (method === 'REPORT' || method === 'GET')) return new Response(null, { status: this.busy })
    if (method === 'REPORT') return multi([...body.matchAll(/<d:href>([^<]+)<\/d:href>/g)].map(match => {
      const card = this.cards.get(match[1]!)
      return card && !this.broken.has(match[1]!) ? row(match[1]!, `<d:getetag>${escape(card.etag)}</d:getetag><card:address-data>${escape(card.data)}</card:address-data>`)
        : gone(match[1]!)
    }).join(''))
    const card = this.cards.get(path)
    if (method === 'GET') return card && !this.broken.has(path) ? new Response(card.data, { headers: { etag: card.etag } }) : new Response(null, { status: 404 })
    if (headers.get('if-none-match') === '*' ? card : headers.get('if-match') !== card?.etag) return new Response(null, { status: 412 })
    if (method === 'DELETE') this.remove(path.slice(this.book.length))
    else this.put(path.slice(this.book.length), body)
    return new Response(null, { status: method === 'PUT' && !card ? 201 : 204 })
  }
}
