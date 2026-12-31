import { createHash } from 'node:crypto'
import { addressBookMultiGet, propfind } from 'tsdav'
import { CalDavError, DavClient, davEndpoint, list, scalar, unescapedPath, type DavCredentials } from './DavClient'
import { buildVCard, patchVCard, type ContactFields } from './vcard'

export { CalDavError }

export interface CardDavAddressBook {
  url: string
  displayName: string
  syncToken?: string
  ctag?: string
  canCreate?: boolean
  canEdit?: boolean
  canDelete?: boolean
}

export interface CardDavCard {
  url: string
  etag: string | null
  data: string
}

/** The server answered and refused; a lost connection, a rejected login or a busy server stops the run
 * instead, which the normal retry takes up again. */
const answered = (error: unknown): boolean => error instanceof CalDavError &&
  ![401, 429, 502, 503, 504].includes(error.status ?? 0) &&
  error.code !== 'CALDAV_REQUEST_FAILED' && error.code !== 'CALDAV_TARGET_REJECTED'

/** Cards per multiget request. A request size, not a limit: every card is fetched. */
const MULTIGET_SIZE = 100

const ROOT_URL = 'https://contacts.icloud.com/'
const WELL_KNOWN = '/.well-known/carddav'

/** Same rule as calendarEndpoint: HTTPS, no port, never icloud.com; '/' becomes the well-known path. */
export const contactsEndpoint = (raw: string): string => davEndpoint(raw, WELL_KNOWN)

/** The contacts side of a stored login. A server without a contacts address never falls back to Apple. */
export function cardDavClient(credentials: DavCredentials & { contactsEndpoint?: string }): CardDavClient {
  if (credentials.endpoint !== undefined && !credentials.contactsEndpoint) throw new CalDavError('CARDDAV_ENDPOINT_MISSING')
  return new CardDavClient({ username: credentials.username, password: credentials.password,
    endpoint: credentials.endpoint === undefined ? undefined : credentials.contactsEndpoint })
}

export class CardDavClient extends DavClient {
  constructor(credentials: DavCredentials) {
    super(credentials, ROOT_URL, WELL_KNOWN)
  }

  async discoverAddressBooks(): Promise<CardDavAddressBook[]> {
    const principal = await this.discoverPrincipal()
    const home = await this.properties(principal, { 'card:addressbook-home-set': {} })
    const homes = list(home.rows[0]?.props?.addressbookHomeSet?.href).map(scalar)
    if (!homes.length || homes.some(value => !value)) throw new CalDavError('CALDAV_HOME_MISSING')
    const books = new Map<string, CardDavAddressBook>()
    for (const href of homes) {
      const result = await this.properties(this.target(href!, home.baseUrl), {
        'd:resourcetype': {}, 'd:displayname': {}, 'd:sync-token': {}, 'cs:getctag': {},
        'd:current-user-privilege-set': {},
      }, '1')
      for (const row of result.rows) {
        if (!row.props?.resourcetype) throw new CalDavError('CALDAV_RESOURCE_TYPE_MISSING')
        if (!Object.prototype.hasOwnProperty.call(row.props.resourcetype, 'addressbook')) continue
        if (!row.href) throw new CalDavError('CALDAV_ADDRESS_BOOK_URL_MISSING')
        const url = this.target(row.href, result.baseUrl)
        const privileges = list(row.props.currentUserPrivilegeSet?.privilege)
        const has = (key: string) => privileges.some(privilege => Object.hasOwn((privilege || {}) as object, key))
        const writable = has('all') || has('write')
        books.set(url, {
          url, displayName: scalar(row.props.displayname) ?? url,
          syncToken: scalar(row.props.syncToken), ctag: scalar(row.props.getctag),
          canCreate: writable || has('bind'), canEdit: writable || has('writeContent'),
          canDelete: writable || has('unbind'),
        })
      }
    }
    return [...books.values()]
  }

  /** Every card of one address book with its etag; sub-collections are not cards. A card the server
   * reports as broken stays listed without etag, so it is read on its own and never taken for deleted. */
  async listCards(bookUrl: string): Promise<{ url: string; etag: string | null }[]> {
    const result = await this.request(bookUrl, (url, fetch) => propfind({
      url, props: { 'd:resourcetype': {}, 'd:getetag': {} }, depth: '1', fetch,
    }))
    const path = (url: string) => unescapedPath(new URL(url).pathname).replace(/\/$/, '')
    const self = path(this.target(bookUrl))
    let listed = false
    const cards = new Map<string, string | null>()
    for (const row of result.rows) {
      if (!row.href) continue
      const url = this.target(row.href, result.baseUrl)
      if (path(url) === self) {
        this.requireSuccess(row)
        listed = true
        continue
      }
      const type = row.props?.resourcetype
      if (type && typeof type === 'object' && Object.hasOwn(type, 'collection')) continue
      cards.set(url, row.ok ? scalar(row.props?.getetag) ?? null : null)
    }
    // WebDAV lists the collection itself; without it the answer is incomplete and proves no deletion.
    if (!listed) throw new CalDavError('CALDAV_INCOMPLETE_RESPONSE')
    return [...cards].map(([url, etag]) => ({ url, etag }))
  }

  /** Changed and removed members since the token. */
  async syncBook(bookUrl: string, syncToken: string): Promise<{
    changed: { url: string; etag: string | null }[]; deletedUrls: string[]; syncToken: string
  }> {
    const changes = await this.syncMembers(bookUrl, { 'd:getetag': {} }, syncToken, true)
    return { changed: changes.rows.map(({ url, row }) => ({ url, etag: scalar(row.props?.getetag) ?? null })),
      deletedUrls: changes.deletedUrls, syncToken: changes.syncToken }
  }

  /** Card data in request-sized pages. A card that cannot be read is requested but not returned. */
  async *readCards(bookUrl: string, urls: string[]): AsyncGenerator<{ requested: string[]; cards: CardDavCard[] }> {
    for (let at = 0; at < urls.length; at += MULTIGET_SIZE) {
      const requested = urls.slice(at, at + MULTIGET_SIZE)
      yield { requested, cards: await this.readPage(bookUrl, requested) }
    }
  }

  private async readPage(bookUrl: string, requested: string[]): Promise<CardDavCard[]> {
    const cards: CardDavCard[] = []
    try {
      const result = await this.request(bookUrl, (url, fetch) => addressBookMultiGet({
        url, props: { 'd:getetag': {}, 'card:address-data': {} },
        objectUrls: requested.map(item => new URL(item).pathname), depth: '1', fetch,
      }))
      for (const row of result.rows) {
        const data = scalar(row.props?.addressData)
        if (row.href && row.ok && data !== undefined)
          cards.push({ url: this.target(row.href, result.baseUrl), etag: scalar(row.props?.getetag) ?? null, data })
      }
      return cards
    } catch (error) {
      if (!answered(error)) throw error
    }
    // One bad card fails the whole multiget (also in the library), so this page is read card by card.
    for (const url of requested) {
      try { cards.push(await this.getCard(url)) }
      catch (error) { if (!answered(error)) throw error }
    }
    return cards
  }

  async getCard(cardUrl: string): Promise<CardDavCard> {
    let url = this.target(cardUrl)
    const response = await this.readFetch(url, { method: 'GET' }, target => { url = target })
    return { url, etag: response.headers.get('etag'), data: await response.text() }
  }

  // Writes have no caller yet: SARA sends no contact changes to Google or Microsoft either.

  /** A replay with the same key hits the same resource and answers CALDAV_STALE; nothing is overwritten. */
  async createContact(book: CardDavAddressBook, fields: ContactFields, key: string): Promise<string> {
    if (!book.canCreate || !key) throw new CalDavError('CALDAV_WRITE_NOT_AUTHORIZED')
    const uid = 'sara-' + createHash('sha256').update(JSON.stringify([book.url, key])).digest('hex')
    const url = this.member(book.url, book.url.replace(/\/$/, '') + '/' + uid + '.vcf')
    await this.writeResource(url, 'PUT', buildVCard(fields, uid),
      { 'if-none-match': '*', 'content-type': 'text/vcard; charset=utf-8' })
    return url
  }

  /** Changes only the named fields; everything else on the card stays as the server holds it. */
  async updateContact(book: CardDavAddressBook, cardUrl: string, etag: string, changes: ContactFields): Promise<void> {
    if (!book.canEdit) throw new CalDavError('CALDAV_WRITE_NOT_AUTHORIZED')
    const card = await this.getCard(this.member(book.url, cardUrl))
    if (card.etag !== etag) throw new CalDavError('CALDAV_STALE', 412)
    await this.writeResource(this.member(book.url, cardUrl), 'PUT', patchVCard(card.data, changes),
      { 'if-match': etag, 'content-type': 'text/vcard; charset=utf-8' })
  }

  async deleteContact(book: CardDavAddressBook, cardUrl: string, etag: string): Promise<void> {
    if (!book.canDelete) throw new CalDavError('CALDAV_WRITE_NOT_AUTHORIZED')
    await this.writeResource(this.member(book.url, cardUrl), 'DELETE', null, { 'if-match': etag })
  }
}
