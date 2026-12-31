import { isIP } from 'node:net'

import { MAX_INLINE_PAYLOAD_BYTES } from '@sara/plugin-contracts'

import type {
  BrokerInvocationContext,
  BrokerRequestFor,
  DnsResolutionPort,
  NetworkExecutionPort,
} from './types'
import {
  BrokerIndeterminateExecutionError,
  brokerVerifiedSubject,
  canonicalInvocationIdempotencyKey,
} from './types'

export const MAX_NETWORK_REDIRECTS = 5
export const MAX_NETWORK_DNS_ADDRESSES = 16
export const MAX_NETWORK_REQUEST_HEADER_BYTES = 64 * 1024
export const MAX_NETWORK_RESPONSE_HEADER_BYTES = 64 * 1024
const MAX_NETWORK_REQUEST_HEADERS = 100
const MAX_NETWORK_RESPONSE_HEADERS = 100
const MAX_NETWORK_HEADER_VALUES = 16
const DEFAULT_NETWORK_TIMEOUT_MS = 30_000

const FORBIDDEN_REQUEST_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'cookie',
  'expect',
  'forwarded',
  'host',
  'proxy-authorization',
  'proxy-connection',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'via',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
])

const FORBIDDEN_HOSTS = new Set([
  'internal',
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.google.internal.',
  'instance-data',
  'instance-data.ec2.internal',
])

export class BrokerNetworkPolicyError extends Error {
  readonly name = 'BrokerNetworkPolicyError'
}

const reject = (message: string): never => {
  throw new BrokerNetworkPolicyError(message)
}

const rejectAfterExecution = (): never => {
  throw new BrokerIndeterminateExecutionError()
}

const parseIpv4 = (address: string): readonly number[] | null => {
  if (isIP(address) !== 4) return null
  const octets = address.split('.').map(Number)
  return octets.length === 4 ? octets : null
}

const isPublicIpv4 = (address: string): boolean => {
  const octets = parseIpv4(address)
  if (octets === null) return false
  const [a, b, c] = octets as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 192 && b === 0) return false
  if (a === 192 && b === 88 && c === 99) return false
  if (a === 192 && b === 0 && c === 2) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  if (a === 198 && b === 51 && c === 100) return false
  if (a === 203 && b === 0 && c === 113) return false
  return true
}

const expandIpv6 = (address: string): readonly number[] | null => {
  if (isIP(address) !== 6 || address.includes('%')) return null
  let source = address.toLowerCase()
  let ipv4Words: readonly string[] = []
  const lastColon = source.lastIndexOf(':')
  const possibleIpv4 = source.slice(lastColon + 1)
  if (possibleIpv4.includes('.')) {
    const octets = parseIpv4(possibleIpv4)
    if (octets === null) return null
    ipv4Words = [
      ((octets[0]! << 8) | octets[1]!).toString(16),
      ((octets[2]! << 8) | octets[3]!).toString(16),
    ]
    source = `${source.slice(0, lastColon)}:${ipv4Words.join(':')}`
  }
  const halves = source.split('::')
  if (halves.length > 2) return null
  const left = halves[0] === '' ? [] : halves[0]!.split(':')
  const right = halves.length === 1 || halves[1] === '' ? [] : halves[1]!.split(':')
  const omitted = 8 - left.length - right.length
  if ((halves.length === 1 && omitted !== 0) || (halves.length === 2 && omitted < 1)) return null
  const words = [...left, ...Array.from({ length: omitted }, () => '0'), ...right].map((word) =>
    Number.parseInt(word, 16)
  )
  return words.length === 8 && words.every((word) => Number.isInteger(word) && word <= 0xffff)
    ? words
    : null
}

const isPublicIpv6 = (address: string): boolean => {
  const words = expandIpv6(address)
  if (words === null) return false
  // Only globally routable unicast is allowed; transition, documentation, and local ranges deny.
  if ((words[0]! & 0xe000) !== 0x2000) return false
  if (words[0] === 0x2002) return false
  if (
    words[0] === 0x2001 &&
    ([0x0000, 0x0002, 0x0010, 0x0db8].includes(words[1]!) ||
      (words[1]! >= 0x0020 && words[1]! <= 0x002f))
  )
    return false
  if (words[0] === 0x3fff && words[1]! <= 0x0fff) return false
  return true
}

export const isPublicNetworkAddress = (address: string): boolean =>
  isIP(address) === 4 ? isPublicIpv4(address) : isIP(address) === 6 && isPublicIpv6(address)

const checkedUrl = (value: string, base?: URL): URL => {
  let url: URL
  try {
    url = base === undefined ? new URL(value) : new URL(value, base)
  } catch {
    return reject('Network URL is malformed.')
  }
  if (url.protocol !== 'https:') reject('Only HTTPS network requests are allowed.')
  if (url.href.length > 2048) reject('Network URL is oversized.')
  if (url.username !== '' || url.password !== '') reject('URL userinfo is forbidden.')
  if (url.port !== '' && url.port !== '443') reject('Only the HTTPS default port is allowed.')
  const hostname = url.hostname.toLowerCase()
  const unbracketed = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname
  if (isIP(unbracketed) !== 0) reject('Literal IP destinations are forbidden.')
  const normalizedHostname = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname
  if (
    normalizedHostname === '' ||
    FORBIDDEN_HOSTS.has(normalizedHostname) ||
    normalizedHostname.endsWith('.localhost') ||
    normalizedHostname.endsWith('.internal') ||
    normalizedHostname.endsWith('.local')
  ) {
    reject('Local or metadata hostnames are forbidden.')
  }
  url.hostname = normalizedHostname
  return url
}

const normalizedHttpsOrigin = (url: URL): string =>
  `${url.protocol}//${url.hostname}:${url.port === '' ? '443' : url.port}`

const checkedRequestHeaders = (
  headers: Readonly<Record<string, string>> | undefined
): Readonly<Record<string, string>> => {
  const checked: Record<string, string> = {}
  const entries = Object.entries(headers ?? {})
  if (entries.length > MAX_NETWORK_REQUEST_HEADERS) reject('Network request has too many headers.')
  let bytes = 0
  for (const [name, value] of entries) {
    const normalized = name.toLowerCase()
    if (
      normalized !== name ||
      FORBIDDEN_REQUEST_HEADERS.has(normalized) ||
      normalized.startsWith('proxy-') ||
      normalized.startsWith('x-forwarded-')
    ) {
      reject('A forbidden network request header was supplied.')
    }
    if (
      [...value].some((character) => {
        const codePoint = character.codePointAt(0) ?? 0
        return codePoint <= 0x1f || codePoint === 0x7f
      })
    )
      reject('Network request header values contain forbidden control bytes.')
    bytes += Buffer.byteLength(normalized, 'utf8') + Buffer.byteLength(value, 'utf8')
    if (bytes > MAX_NETWORK_REQUEST_HEADER_BYTES) reject('Network request headers are oversized.')
    checked[normalized] = value
  }
  return Object.freeze(checked)
}

const withBearerAuthorization = (
  headers: Readonly<Record<string, string>>,
  token: string
): Readonly<Record<string, string>> => {
  if (
    token.length === 0 ||
    [...token].some((character) => {
      const codePoint = character.codePointAt(0) ?? 0
      return codePoint <= 0x1f || codePoint === 0x7f
    })
  ) {
    reject('Bearer credential contains forbidden control bytes.')
  }
  const authorization = `Bearer ${token}`
  const bytes = Object.entries(headers).reduce(
    (total, [name, value]) =>
      total + Buffer.byteLength(name, 'utf8') + Buffer.byteLength(value, 'utf8'),
    Buffer.byteLength('authorization', 'utf8') + Buffer.byteLength(authorization, 'utf8')
  )
  if (bytes > MAX_NETWORK_REQUEST_HEADER_BYTES) reject('Network request headers are oversized.')
  return Object.freeze({ ...headers, authorization })
}

const checkedResponseHeaders = (
  headers: Readonly<Record<string, readonly string[]>>
): Readonly<Record<string, readonly string[]>> => {
  const entries = Object.entries(headers)
  if (entries.length > MAX_NETWORK_RESPONSE_HEADERS)
    reject('Network response has too many headers.')
  let bytes = 0
  const checked: Record<string, readonly string[]> = {}
  for (const [name, values] of entries) {
    if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(name) || values.length > MAX_NETWORK_HEADER_VALUES)
      reject('Network response headers are malformed.')
    bytes += Buffer.byteLength(name, 'utf8')
    for (const value of values) {
      if (value.includes('\r') || value.includes('\n'))
        reject('Network response header folding is forbidden.')
      bytes += Buffer.byteLength(value, 'utf8')
    }
    if (bytes > MAX_NETWORK_RESPONSE_HEADER_BYTES) reject('Network response headers are oversized.')
    checked[name] = Object.freeze([...values])
  }
  return Object.freeze(checked)
}

export const executeNetworkFetch = async (
  request: BrokerRequestFor<'network.fetch.v1'>,
  context: BrokerInvocationContext,
  ports: { readonly dns: DnsResolutionPort; readonly network: NetworkExecutionPort },
  assertFinalAuthorization: () => Promise<void>,
  revealBearerToken: (() => string) | null
): Promise<unknown> => {
  const subject = brokerVerifiedSubject(context)
  const method = request.params.method ?? 'GET'
  const headers = checkedRequestHeaders(request.params.headers)
  if (revealBearerToken !== null && Object.keys(headers).length >= MAX_NETWORK_REQUEST_HEADERS)
    reject('Network request has too many headers after authorization.')
  const body =
    request.params.body_base64 === undefined
      ? null
      : Buffer.from(request.params.body_base64, 'base64')
  if (body !== null && body.byteLength > MAX_INLINE_PAYLOAD_BYTES)
    reject('Network request body is oversized.')
  const maximumResponseBytes = request.params.max_response_bytes ?? MAX_INLINE_PAYLOAD_BYTES
  let current = checkedUrl(request.params.url)
  const bearerOrigin = revealBearerToken === null ? null : normalizedHttpsOrigin(current)

  for (let redirects = 0; redirects <= MAX_NETWORK_REDIRECTS; redirects += 1) {
    const resolved = await ports.dns.resolve({ hostname: current.hostname, signal: context.signal })
    if (
      resolved.length === 0 ||
      resolved.length > MAX_NETWORK_DNS_ADDRESSES ||
      resolved.some((address) => !isPublicNetworkAddress(address))
    )
      reject('DNS resolution did not return exclusively public addresses.')
    const addresses = [...new Set(resolved)].sort()
    const address = addresses[0]!
    await assertFinalAuthorization()
    const executionHeaders =
      revealBearerToken === null ? headers : withBearerAuthorization(headers, revealBearerToken())
    const result = await ports.network.execute({
      subject,
      url: current.href,
      address,
      method,
      headers: executionHeaders,
      body,
      timeoutMs: request.params.timeout_ms ?? DEFAULT_NETWORK_TIMEOUT_MS,
      maximumResponseBytes,
      idempotencyKey: canonicalInvocationIdempotencyKey(context),
      signal: context.signal,
    })
    try {
      if (result.connectedAddress !== address) rejectAfterExecution()

      if (result.kind === 'redirect') {
        if (![301, 302, 303, 307, 308].includes(result.status)) rejectAfterExecution()
        if (redirects === MAX_NETWORK_REDIRECTS) rejectAfterExecution()
        const redirected = checkedUrl(result.location, current)
        // A structured secret is authorized only for the normalized initial origin. Check the next
        // hop before its DNS resolution, reauthorization, secret reveal, or network execution.
        if (bearerOrigin !== null && normalizedHttpsOrigin(redirected) !== bearerOrigin)
          rejectAfterExecution()
        current = redirected
        continue
      }

      if (
        !Number.isInteger(result.status) ||
        result.status < 100 ||
        result.status > 599 ||
        result.body.byteLength > maximumResponseBytes
      ) {
        rejectAfterExecution()
      }
      const checkedHeaders = checkedResponseHeaders(result.headers)
      return {
        status: result.status,
        headers: checkedHeaders,
        body_base64: Buffer.from(result.body).toString('base64'),
        truncated: result.truncated,
      }
    } catch {
      return rejectAfterExecution()
    }
  }
  // Unreachable defense in depth. Every loop iteration returns, throws, or continues, and on the
  // final iteration (redirects === MAX_NETWORK_REDIRECTS) a redirect result throws instead of
  // continuing, so the redirect limit is enforced inside the loop above and control can never
  // fall through to this tail. The call is the sole caller of executeNetworkFetch. The reject
  // remains so the bound still holds fail-closed if the loop shape ever changes.
  return reject('Network redirect limit exceeded.')
}
