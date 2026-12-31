import { propfind, syncCollection, type DAVResponse } from 'tsdav'
import { providerFetch, type ProviderFetchServerPurpose } from './providerEgress'
import { CalDavError } from './calendarRecurrence'

export { CalDavError }

export const scalar = (value: any): string | undefined => {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  if (value && typeof value === 'object') return scalar(value._cdata ?? value._text)
  return undefined
}
export const list = <T>(value: T | T[] | undefined): T[] => value === undefined ? [] : Array.isArray(value) ? value : [value]

/** Percent codes resolved where they are UTF-8; a path in another encoding stays usable as it is. */
export const unescapedPath = (value: string): string => {
  try { return decodeURIComponent(value) }
  catch { return value.replace(/%2f/gi, '/').replace(/%5c/gi, '\\') }
}

export const icloudHost = (host: string): boolean => /(^|\.)icloud\.com\.?$/i.test(host)

/** A server supplied by the user belongs to this connection only. Apple has its own fixed root. */
export function davEndpoint(raw: string, wellKnown: string): string {
  let url: URL
  try { url = new URL(raw) } catch { throw new CalDavError('CALDAV_TARGET_REJECTED') }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
      icloudHost(url.hostname)) throw new CalDavError('CALDAV_TARGET_REJECTED', undefined, url.hostname)
  if (url.pathname === '/') url.pathname = wellKnown
  return url.href
}

export interface DavCredentials { username: string; password: string; endpoint?: string }

/** Transport shared by CalDAV and CardDAV: one login, strict hosts, conditional writes. */
export class DavClient {
  protected readonly authorization: string
  protected readonly root: string
  readonly apple: boolean

  constructor(credentials: DavCredentials, appleRoot: string, wellKnown: string) {
    this.apple = credentials.endpoint === undefined
    this.root = credentials.endpoint === undefined ? appleRoot : davEndpoint(credentials.endpoint, wellKnown)
    if (credentials.username.includes(':')) throw new CalDavError('CALDAV_INVALID_INPUT')
    this.authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`, 'utf8').toString('base64')}`
  }

  private get purpose(): ProviderFetchServerPurpose {
    return this.apple ? 'icloud_dav' : { kind: 'caldav', origin: new URL(this.root).origin }
  }

  protected target(value: string, base = this.root): string {
    let url: URL
    try { url = new URL(value, base) } catch { throw new CalDavError('CALDAV_TARGET_REJECTED') }
    const host = url.hostname.toLowerCase()
    if (url.protocol !== 'https:' || (this.apple ? host !== 'icloud.com' && !host.endsWith('.icloud.com') : url.origin !== new URL(this.root).origin || Boolean(url.search)) ||
      (url.port !== '' && url.port !== '443') || url.username || url.password || url.hash) {
      throw new CalDavError('CALDAV_TARGET_REJECTED', undefined, url.hostname)
    }
    return url.href
  }

  protected readonly readFetch = async (
    input: Parameters<typeof fetch>[0], init: RequestInit = {}, onProviderUrl?: (url: string) => void,
  ) => {
    const method = (init.method ?? 'GET').toUpperCase()
    if (!['PROPFIND', 'REPORT', 'GET', 'OPTIONS'].includes(method)) throw new CalDavError('CALDAV_METHOD_REJECTED')
    let url = this.target(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const visited = new Set<string>()
    try {
      while (true) {
        // The visited set ends circles; the length ends a server that invents a new address each time.
        if (visited.has(url) || visited.size >= 20) throw new CalDavError('CALDAV_REDIRECT_LOOP')
        visited.add(url)
        const response = await providerFetch(url, {
          ...init,
          method,
          headers: { ...Object.fromEntries(new Headers(init.headers)), authorization: this.authorization },
          redirect: 'manual',
          signal: init.signal,
        }, {
          serverPurpose: this.purpose,
          timeoutMs: 30_000,
          streamResponse: true,
          // Preserve complete collections. The parsers consume the response
          // themselves and reconciliation checks full discovery.
          maxBytes: Number.POSITIVE_INFINITY,
        })
        if ([301, 302, 307, 308].includes(response.status)) {
          const location = response.headers.get('location')
          await response.body?.cancel()
          if (!location) throw new CalDavError('CALDAV_INVALID_REDIRECT')
          url = this.target(location, url)
          continue
        }
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel()
          throw new CalDavError('CALDAV_INVALID_REDIRECT', response.status)
        }
        if (!response.ok) {
          const sync = method === 'REPORT' && typeof init.body === 'string' && init.body.includes('sync-collection')
          const body = sync ? await response.text() : ''
          if (!sync) await response.body?.cancel()
          if (sync && /<(?:[\w.-]+:)?valid-sync-token\b/.test(body)) {
            throw new CalDavError('CALDAV_SYNC_TOKEN_INVALID', response.status)
          }
          if (sync && ([405, 501].includes(response.status) || /<(?:[\w.-]+:)?supported-report\b/.test(body))) {
            throw new CalDavError('CALDAV_SYNC_UNSUPPORTED', response.status)
          }
          if (response.status === 401 || response.status === 403) throw new CalDavError('CALDAV_AUTH_FAILED', response.status)
          throw new CalDavError('CALDAV_HTTP_ERROR', response.status)
        }
        onProviderUrl?.(url)
        return response
      }
    } catch (error) {
      if (error instanceof CalDavError) throw error
      throw new CalDavError('CALDAV_REQUEST_FAILED')
    }
  }

  /** One conditional PUT or DELETE. Never follows a redirect. */
  protected async writeResource(url: string, method: 'PUT' | 'DELETE', body: string | null, headers: Record<string, string>) {
    const response = await providerFetch(url, {
      method, redirect: 'manual', body, headers: { authorization: this.authorization, ...headers },
    }, { serverPurpose: this.purpose })
    await response.body?.cancel()
    if (!response.ok) throw new CalDavError(response.status === 412 ? 'CALDAV_STALE' : 'CALDAV_WRITE_FAILED', response.status)
    return response
  }

  protected async request(
    url: string,
    read: (url: string, fetch: typeof globalThis.fetch) => Promise<DAVResponse[]>,
  ): Promise<{ rows: DAVResponse[]; baseUrl: string }> {
    let baseUrl = this.target(url)
    try {
      const rows = await read(baseUrl, async (input, init) => {
        return this.readFetch(input, init, url => { baseUrl = url })
      })
      if (rows.some(row => row.parseError || typeof row.raw === 'string' || !row.raw?.multistatus)) {
        throw new CalDavError('CALDAV_INVALID_RESPONSE')
      }
      return { rows, baseUrl }
    } catch (error) {
      if (error instanceof CalDavError) throw error
      if (error instanceof Error && /^Collection query failed: (401|403)\b/.test(error.message)) {
        throw new CalDavError('CALDAV_AUTH_FAILED', Number(error.message.match(/: (\d+)/)?.[1]))
      }
      throw new CalDavError('CALDAV_INVALID_RESPONSE')
    }
  }

  protected requireSuccess(row: DAVResponse): void {
    if (row.status === 401 || row.status === 403) throw new CalDavError('CALDAV_AUTH_FAILED', row.status)
    if (!row.ok || row.status >= 400 || row.error) throw new CalDavError('CALDAV_INCOMPLETE_RESPONSE', row.status)
  }

  protected async properties(url: string, props: Record<string, any>, depth: '0' | '1' = '0') {
    const result = await this.request(url, (target, fetch) => propfind({ url: target, props, depth, fetch }))
    result.rows.forEach(row => this.requireSuccess(row))
    return result
  }

  protected async discoverPrincipal(): Promise<string> {
    const principal = await this.properties(this.root, { 'd:current-user-principal': {} })
    const principalHref = scalar(principal.rows[0]?.props?.currentUserPrincipal?.href)
    if (!principalHref) throw new CalDavError('CALDAV_PRINCIPAL_MISSING')
    return this.target(principalHref, principal.baseUrl)
  }

  async verifyCredentials(): Promise<void> {
    await this.discoverPrincipal()
  }

  /** RFC 6578 changes of one collection since `syncToken`, following truncated answers to the end. */
  protected async syncMembers(collectionUrl: string, props: Record<string, any>, syncToken: string, keepFailed = false): Promise<{
    rows: { url: string; row: DAVResponse }[]; deletedUrls: string[]; syncToken: string
  }> {
    const rows = new Map<string, DAVResponse>()
    const deleted = new Set<string>()
    const tokens = new Set<string>()
    const collection = this.target(collectionUrl).replace(/\/$/, '')
    let token = syncToken
    while (true) {
      if (tokens.has(token)) throw new CalDavError('CALDAV_SYNC_TOKEN_NOT_ADVANCING')
      tokens.add(token)
      const result = await this.request(collectionUrl, (url, fetch) => syncCollection({
        url, props, syncLevel: 1, syncToken: token, fetch,
      }))
      const next = scalar(result.rows[0]?.raw?.multistatus?.syncToken)
      if (!next) throw new CalDavError('CALDAV_SYNC_TOKEN_MISSING')
      let incomplete = false
      for (const row of result.rows) {
        const url = row.href ? this.target(row.href, result.baseUrl) : undefined
        if (!url && row.raw?.multistatus?.response) throw new CalDavError('CALDAV_OBJECT_URL_MISSING')
        const self = url?.replace(/\/$/, '') === collection
        if (row.status === 507 && self) {
          incomplete = true
          continue
        }
        if (row.status === 404 && url && !self && !row.propStats?.length) {
          deleted.add(url)
          rows.delete(url)
          continue
        }
        // With `keepFailed` a broken member stays in the changes and fails on its own when read.
        if (!keepFailed || !url || self) this.requireSuccess(row)
        if (!url || self) continue
        rows.set(url, row)
        deleted.delete(url)
      }
      if (!incomplete) return { rows: [...rows].map(([url, row]) => ({ url, row })), deletedUrls: [...deleted], syncToken: next }
      token = next
    }
  }

  member(collectionUrl: string, objectUrl: string) {
    const parent = this.target(collectionUrl).replace(/\/$/, '') + '/'
    const url = this.target(objectUrl)
    const name = url.slice(parent.length)
    if (!url.startsWith(parent) || !name || /[\/\\]/.test(unescapedPath(name)))
      throw new CalDavError('CALDAV_RESOURCE_SCOPE_INVALID')
    return url
  }
}
