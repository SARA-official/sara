import { resolveSrv, resolveTxt } from 'node:dns/promises'
import type { SrvRecord } from 'node:dns'
import { getDomain } from 'tldts'
import { providerFetch } from './providerEgress'

/**
 * Finds the calendar (CalDAV) and contacts (CardDAV) service of a mail provider, RFC 6764.
 * Nothing here sends a credential: DNS lookups and anonymous GET requests only.
 */
export type DavService = 'caldav' | 'carddav'

export type DavFinding =
  /** Found on a host of the same provider: the password may go there without asking. */
  | { status: 'same_provider'; url: string; host: string }
  /** Found on a host of somebody else: the user has to say yes first. */
  | { status: 'other_host'; url: string; host: string }
  | { status: 'not_found' }

/** The addresses that make a host "the same provider": the mail address and the mail server in use. */
export interface ProviderAnchor {
  emailDomain: string
  mailHost?: string | null
}

export interface DavDiscoveryPorts {
  get?: (url: string) => Promise<{ status: number; location: string | null }>
  srv?: (name: string) => Promise<SrvRecord[]>
  txt?: (name: string) => Promise<string[][]>
}

const normalizeHost = (host: string) => host.trim().replace(/\.$/, '').toLowerCase()

/**
 * The registrable domain under the public suffix list, private suffixes included, so two customers of
 * `github.io` or `co.uk` are not one provider. A host without one (IP address, bare suffix) is only itself.
 */
export function registrableDomain(host: string): string {
  const normalized = normalizeHost(host)
  return getDomain(normalized, { allowPrivateDomains: true }) ?? normalized
}

export function isSameProvider(host: string, anchor: ProviderAnchor): boolean {
  const domain = registrableDomain(host)
  return [anchor.emailDomain, anchor.mailHost]
    .some(value => !!value && registrableDomain(value) === domain)
}

/** An address this product can use at all: HTTPS on the standard port without embedded credentials. */
function usableUrl(value: string, base?: URL): URL | null {
  try {
    const url = new URL(value, base)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null
    url.hash = ''
    url.search = ''
    return url
  } catch { return null }
}

async function anonymousGet(url: string): Promise<{ status: number; location: string | null }> {
  const response = await providerFetch(url, { method: 'GET', headers: { accept: '*/*' }, redirect: 'manual' },
    { serverPurpose: 'dav_discovery', timeoutMs: 8_000, streamResponse: true })
  await response.body?.cancel().catch(() => undefined)
  return { status: response.status, location: response.headers.get('location') }
}

/**
 * Follows redirects anonymously and answers where a DAV service actually lives.
 * `service: false` means the address answered but does not look like a DAV endpoint.
 */
export async function probeDavUrl(
  start: string, ports: DavDiscoveryPorts = {},
): Promise<{ url: URL; service: boolean } | null> {
  let url = usableUrl(start)
  const visited = new Set<string>()
  let redirected = false
  // The usual end of a redirect chain: a server answering /1, /2, /3 ... would never stop otherwise.
  while (url && !visited.has(url.href) && visited.size <= 20) {
    visited.add(url.href)
    let response: { status: number; location: string | null }
    try { response = await (ports.get ?? anonymousGet)(url.href) } catch { return { url, service: false } }
    if (response.status >= 300 && response.status < 400) {
      url = response.location ? usableUrl(response.location, url) : null
      redirected = true
      continue
    }
    // A DAV endpoint refuses an anonymous GET. A web page that answers 200 is not one.
    const service = [207, 401, 405, 501].includes(response.status) || (redirected && response.status === 403)
    return { url, service }
  }
  return null
}

async function srvStarts(service: DavService, domain: string, ports: DavDiscoveryPorts): Promise<string[]> {
  const name = `_${service}s._tcp.${domain}`
  let records: SrvRecord[]
  try { records = await (ports.srv ?? resolveSrv)(name) } catch { return [] }
  let path = `/.well-known/${service}`
  try {
    const text = (await (ports.txt ?? resolveTxt)(name)).map(parts => parts.join(''))
      .find(value => value.startsWith('path=/'))
    if (text) path = text.slice('path='.length)
  } catch { /* No TXT record: the well-known path applies. */ }
  return [...records].sort((a, b) => a.priority - b.priority || b.weight - a.weight)
    .filter(record => record.name && record.name !== '.' && record.port === 443)
    .map(record => `https://${normalizeHost(record.name)}${path}`)
}

export async function discoverDavService(
  service: DavService, anchor: ProviderAnchor, ports: DavDiscoveryPorts = {},
): Promise<DavFinding> {
  const mailDomain = normalizeHost(anchor.emailDomain)
  const mailHost = anchor.mailHost ? normalizeHost(anchor.mailHost) : null
  const domains = [...new Set([mailDomain, ...(mailHost ? [registrableDomain(mailHost)] : [])])]
  const starts: string[] = []
  for (const domain of domains) starts.push(...await srvStarts(service, domain, ports))
  for (const host of new Set([...domains, ...(mailHost ? [mailHost] : [])])) {
    starts.push(`https://${host}/.well-known/${service}`)
  }
  let other: DavFinding | undefined
  for (const start of new Set(starts)) {
    const found = await probeDavUrl(start, ports)
    if (!found?.service) continue
    const host = found.url.hostname
    if (isSameProvider(host, anchor)) return { status: 'same_provider', url: found.url.href, host }
    other ??= { status: 'other_host', url: found.url.href, host }
  }
  return other ?? { status: 'not_found' }
}
