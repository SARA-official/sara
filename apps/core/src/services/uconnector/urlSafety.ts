import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export interface ResolvedAddress {
  address: string
  family: number
}

export type UrlResolver = (hostname: string) => Promise<ResolvedAddress[]>

const BLOCKED_HOSTS = new Set(['localhost', '0.0.0.0', '::', '::1'])
const MAX_URL_LENGTH = 4096

async function defaultResolver(hostname: string): Promise<ResolvedAddress[]> {
  return lookup(hostname, { all: true, verbatim: true })
}

function normalizeHostname(hostname: string): string {
  const lower = hostname.toLowerCase()
  return lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower
}

function parseIpv4(value: string): number[] | null {
  const parts = value.split('.')
  if (parts.length !== 4) return null
  const bytes = parts.map((part) => {
    if (!/^\d{1,3}$/.test(part)) return Number.NaN
    const parsed = Number(part)
    return parsed >= 0 && parsed <= 255 ? parsed : Number.NaN
  })
  return bytes.some(Number.isNaN) ? null : bytes
}

function isBlockedIpv4(value: string): boolean {
  const bytes = parseIpv4(value)
  if (!bytes) return false
  const [a, b] = bytes

  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

function expandIpv6(value: string): number[] | null {
  const normalized = value.toLowerCase()
  if (normalized.includes('.')) {
    const ipv4Part = normalized.slice(normalized.lastIndexOf(':') + 1)
    const ipv4 = parseIpv4(ipv4Part)
    if (!ipv4) return null
    if (normalized.startsWith('::ffff:')) {
      return [0, 0, 0, 0, 0, 0xffff, (ipv4[0] << 8) + ipv4[1], (ipv4[2] << 8) + ipv4[3]]
    }
    return null
  }

  const halves = normalized.split('::')
  if (halves.length > 2) return null

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : []
  const right = halves[1] ? halves[1].split(':').filter(Boolean) : []
  const missing = 8 - left.length - right.length
  if (missing < 0) return null

  const groups = [
    ...left,
    ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => '0'),
    ...right,
  ]
  if (groups.length !== 8) return null

  const parsed = groups.map((group) => {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return Number.NaN
    return Number.parseInt(group, 16)
  })

  return parsed.some(Number.isNaN) ? null : parsed
}

function isBlockedIpv6(value: string): boolean {
  const groups = expandIpv6(value)
  if (!groups) return true
  const [first, second, third, fourth, fifth, sixth, seventh, eighth] = groups

  const isUnspecified = groups.every((group) => group === 0)
  const isLoopback =
    first === 0 &&
    second === 0 &&
    third === 0 &&
    fourth === 0 &&
    fifth === 0 &&
    sixth === 0 &&
    seventh === 0 &&
    eighth === 1
  const isUniqueLocal = (first & 0xfe00) === 0xfc00
  const isLinkLocal = (first & 0xffc0) === 0xfe80
  const isMulticast = (first & 0xff00) === 0xff00
  const isIpv4Mapped =
    first === 0 && second === 0 && third === 0 && fourth === 0 && fifth === 0 && sixth === 0xffff

  if (isIpv4Mapped) {
    const mapped = `${seventh >> 8}.${seventh & 255}.${eighth >> 8}.${eighth & 255}`
    return isBlockedIpv4(mapped)
  }

  return isUnspecified || isLoopback || isUniqueLocal || isLinkLocal || isMulticast
}

export function isBlockedIpAddress(value: string): boolean {
  const ipVersion = isIP(value)
  if (ipVersion === 4) return isBlockedIpv4(value)
  if (ipVersion === 6) return isBlockedIpv6(value)
  return false
}

export function parseSafeHttpUrl(value: string, label = 'URL'): URL {
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new Error(`${label} is required`)
  }
  if (trimmed.length > MAX_URL_LENGTH) {
    throw new Error(`${label} is too long`)
  }

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error(`${label} must be a valid URL`)
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${label} must use http or https`)
  }

  if (url.username || url.password) {
    throw new Error(`${label} must not include embedded credentials`)
  }

  const hostname = normalizeHostname(url.hostname)
  if (BLOCKED_HOSTS.has(hostname) || isBlockedIpAddress(hostname)) {
    throw new Error(`${label} points to a blocked host`)
  }

  return url
}

export async function assertSafeResolvedHttpUrl(
  value: string | URL,
  label = 'URL',
  resolver: UrlResolver = defaultResolver
): Promise<URL> {
  return (await resolveSafeHttpUrl(value, label, resolver)).url
}

/**
 * Validates a URL and returns the exact DNS answers that passed the address check. Callers that
 * open a socket must bind these answers to dispatch, rather than letting the transport resolve
 * the hostname a second time.
 */
export async function resolveSafeHttpUrl(
  value: string | URL,
  label = 'URL',
  resolver: UrlResolver = defaultResolver
): Promise<{ url: URL; addresses: ResolvedAddress[] }> {
  const url =
    typeof value === 'string'
      ? parseSafeHttpUrl(value, label)
      : parseSafeHttpUrl(value.toString(), label)
  const hostname = normalizeHostname(url.hostname)

  if (isIP(hostname)) {
    if (isBlockedIpAddress(hostname)) {
      throw new Error(`${label} resolves to a blocked address`)
    }
    return { url, addresses: [{ address: hostname, family: isIP(hostname) }] }
  }

  const addresses = await resolver(hostname)
  if (addresses.length === 0) {
    throw new Error(`${label} did not resolve to any address`)
  }

  const blocked = addresses.find((item) => isBlockedIpAddress(item.address))
  if (blocked) {
    throw new Error(`${label} resolves to a blocked address`)
  }

  return { url, addresses }
}

export function joinBasePath(baseUrl: string, path: string): string {
  const base = parseSafeHttpUrl(baseUrl, 'Base URL')
  if (/^https?:\/\//i.test(path)) {
    const absolute = parseSafeHttpUrl(path, 'Resource URL')
    if (absolute.origin !== base.origin) {
      throw new Error('Resource URL must use the configured API origin')
    }
    return absolute.toString()
  }

  const relativeBase = new URL(base.toString())
  if (!relativeBase.pathname.endsWith('/')) {
    relativeBase.pathname = `${relativeBase.pathname}/`
  }
  const normalizedPath = path.replace(/^\/+/, '')
  return new URL(normalizedPath, relativeBase).toString()
}
