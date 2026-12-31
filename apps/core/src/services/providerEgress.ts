import dns from 'node:dns/promises'
import { PLAYER_CONTEXT, PLAYER_HEADERS } from '../youtube/contracts'
import net from 'node:net'
import type { LookupFunction } from 'node:net'
import { Agent, buildConnector, fetch as undiciFetch } from 'undici'
import { markNeverConnected } from '../ai-runtime/usage/neverConnected'
import { ProviderBudgetEgressAdmission } from '../ai-runtime/usage/ProviderAttemptAccounting'
import { isAIProviderBudgetRequired } from '../config/env-loader'
import { getCapturedRootManagedRuntimeIdentity } from '../config/runtimeEnvironment'

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
export const PROVIDER_EGRESS_TIMEOUT_MS = 30_000
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000
const PROVIDER_KEEP_ALIVE_MS = 60_000
const SENSITIVE_HEADER = /^(?:authorization|proxy-authorization|x-api-key|api-key)$/i

/**
 * Shared fallback for legacy/utility generation and provider-capacity admission.
 * Named workload generation ceilings live in ai-runtime/workloads/catalog.ts.
 *
 * Deliberately NOT {@link PROVIDER_EGRESS_TIMEOUT_MS}. That 30 s is the right bound for a token
 * exchange or an embedding round-trip, where 30 s of silence means the endpoint is gone. A
 * non-streaming chat completion is the opposite case: the socket is healthy and the model is still
 * generating, so the same 30 s bounds the ANSWER rather than the connection. Measured 2026-08-30
 * (doc 51 §1): two turns on a 119 k-token prompt were discarded at 31.2 s and 30.2 s with zero
 * tokens recorded and no retry — the two most substantive questions in the thread, lost outright.
 *
 * Connect stays short and separate: `providerFetch` bounds the connect phase at
 * {@link DEFAULT_CONNECT_TIMEOUT_MS}, so raising this ceiling buys generation time and not
 * patience with a dead endpoint.
 */
const DEFAULT_PROVIDER_COMPLETION_TIMEOUT_MS = 120_000

/**
 * Read at call time rather than frozen at import, so an operator can move the fallback with
 * `SARA_PROVIDER_COMPLETION_TIMEOUT_MS` on a restart instead of a deploy. A value that is not a
 * positive finite number is ignored rather than honoured: a typo must not silently reinstate the
 * wall this constant exists to remove.
 */
export function providerCompletionTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SARA_PROVIDER_COMPLETION_TIMEOUT_MS
  const parsed = raw === undefined || raw === '' ? Number.NaN : Number(raw)
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : DEFAULT_PROVIDER_COMPLETION_TIMEOUT_MS
}

export class ProviderEgressError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'PROVIDER_EGRESS_BLOCKED'
      | 'PROVIDER_EGRESS_POLICY_REQUIRED'
      | 'PROVIDER_EGRESS_POLICY_MISMATCH'
      | 'PROVIDER_EGRESS_ENVIRONMENT_DENIED'
      | 'PROVIDER_EGRESS_BUDGET_REQUIRED'
      | 'PROVIDER_EGRESS_TIMEOUT'
      | 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE' = 'PROVIDER_EGRESS_BLOCKED',
    public readonly responseLimit?: { limitBytes: number; receivedBytes: number; declaredBytes?: number }
  ) {
    super(message)
    this.name = 'ProviderEgressError'
  }
}

/** Fixed Core-owned non-AI operations that share the provider transport. */
export type ProviderFetchServerPurpose =
  | 'microsoft_oauth_token'
  | 'microsoft_mail_read'
  // CalDAV and CardDAV: Apple's shard hosts, or exactly the one stored origin.
  | 'icloud_dav'
  | { kind: 'caldav'; origin: string }
  // Credential-free calendar and contacts discovery for the connect flow.
  | 'dav_discovery'
  | 'microsoft_profile_photo'
  | 'google_profile_identity'
  | 'google_profile_photo'
  | 'public_contact_avatar_image'
  | 'pipedrive_oauth_token'
  | 'hubspot_oauth_token'
  | 'pipedrive_oauth_identity'
  | 'telegram_message'
  | 'youtube_public_caption'

/**
 * Compatibility hook for callers that previously checked a Demo-specific environment seal.
 * Environment identity is not an egress authority; AI requests are gated by the generic
 * one-use budget admission below, while fixed non-AI operations retain their purpose checks.
 */
export function assertProviderEgressEnvironmentAllowed(): void {
  // Compatibility only. AI egress is authorized by the one-use budget admission below.
}

function bodyTextForPurpose(body: RequestInit['body']): string | null {
  if (typeof body === 'string') return body
  if (body instanceof URLSearchParams) return body.toString()
  return null
}

function isHttpUrl(url: URL): boolean {
  return url.protocol === 'http:' || url.protocol === 'https:'
}

function isServerOwnedNonAIRequest(
  rawUrl: string,
  init: RequestInit,
  purpose: ProviderFetchServerPurpose | undefined
): boolean {
  if (!purpose) return false
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return false
  }
  const method = (init.method ?? 'GET').toUpperCase()
  let headers: Headers
  try {
    headers = new Headers(init.headers)
  } catch {
    return false
  }
  if (url.username || url.password || url.hash) return false
  if (purpose === 'public_contact_avatar_image') {
    return isHttpUrl(url) && (method === 'GET' || method === 'HEAD') && init.body == null &&
      [...headers.keys()].every(name => name === 'accept' || name === 'range')
  }
  if (
    url.protocol !== 'https:' ||
    (url.search && purpose !== 'youtube_public_caption' && purpose !== 'microsoft_mail_read' &&
      purpose !== 'google_profile_photo' && purpose !== 'icloud_dav') ||
    (url.port && url.port !== '443')
  ) {
    return false
  }
  const contentType = headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  const body = bodyTextForPurpose(init.body)

  if (purpose === 'icloud_dav' || (typeof purpose === 'object' && purpose.kind === 'caldav')) {
    const apple = /(^|\.)icloud\.com\.?$/i.test(url.hostname)
    if ((purpose === 'icloud_dav' ? !apple : apple || url.origin !== purpose.origin) ||
        !/^Basic [A-Za-z0-9+/]+={0,2}$/u.test(headers.get('authorization') || '')) return false
    if (method === 'GET' || method === 'OPTIONS') return init.body == null
    if (method === 'PROPFIND' || method === 'REPORT') return typeof init.body === 'string'
    const match = headers.get('if-match')
    const create = method === 'PUT' && !match && headers.get('if-none-match') === '*' &&
      /\/sara-[0-9a-f]{64}\.(ics|vcf)$/.test(url.pathname)
    if (!create && (!match || !/^"[^"\r\n]+"$/u.test(match) || headers.has('if-none-match'))) return false
    if (method === 'DELETE') return init.body == null
    if (method !== 'PUT' || typeof body !== 'string') return false
    return contentType === 'text/calendar'
      ? /^BEGIN:VCALENDAR\r?\n/i.test(body) && /\r?\nEND:VCALENDAR\s*$/i.test(body)
      : contentType === 'text/vcard' && /^BEGIN:VCARD\r?\n/i.test(body) && /\r?\nEND:VCARD\s*$/i.test(body)
  }

  if (purpose === 'dav_discovery') {
    return method === 'GET' && init.body == null &&
      [...headers.keys()].every(name => name === 'accept' || name === 'accept-encoding')
  }

  if (purpose === 'microsoft_profile_photo' || purpose === 'google_profile_identity') {
    const expected = purpose === 'microsoft_profile_photo'
      ? 'https://graph.microsoft.com/v1.0/me/photo/$value'
      : 'https://openidconnect.googleapis.com/v1/userinfo'
    return url.href === expected && method === 'GET' && init.body == null &&
      [...headers.keys()].every(name => name === 'authorization' || name === 'accept') &&
      /^Bearer \S+$/u.test(headers.get('authorization') || '')
  }

  if (purpose === 'google_profile_photo') {
    return /^lh\d+\.googleusercontent\.com$/u.test(url.hostname) &&
      /^\/a(?:-)?\//u.test(url.pathname) && method === 'GET' && init.body == null &&
      [...headers.keys()].every(name => name === 'accept') &&
      [...url.searchParams.entries()].every(([name, value]) => name === 'sz' && /^\d+$/u.test(value))
  }

  if (purpose === 'youtube_public_caption') {
    const allowedHeaders = new Set(
      url.pathname === '/youtubei/v1/player' ? Object.keys(PLAYER_HEADERS) : []
    )
    if ([...headers.keys()].some((name) => !allowedHeaders.has(name))) return false

    if (
      (url.hostname.toLowerCase() !== 'www.youtube.com' &&
        url.hostname.toLowerCase() !== 'youtube.com') ||
      url.port ||
      url.searchParams.has('tlang')
    ) {
      return false
    }

    if (url.pathname === '/youtubei/v1/player') {
      if (
        method !== 'POST' ||
        contentType !== 'application/json' ||
        url.origin !== PLAYER_HEADERS.origin ||
        [...headers.keys()].length !== Object.keys(PLAYER_HEADERS).length ||
        !Object.entries(PLAYER_HEADERS).every(([name, value]) => headers.get(name) === value) ||
        url.searchParams.size !== 1 ||
        url.searchParams.getAll('prettyPrint').length !== 1 ||
        url.searchParams.get('prettyPrint') !== 'false' ||
        body === null
      ) {
        return false
      }
      try {
        const payload = JSON.parse(body) as Record<string, unknown>
        const context = payload.context as Record<string, unknown> | undefined
        const client = context?.client as Record<string, unknown> | undefined
        return (
          Object.keys(payload).length === 2 &&
          Object.keys(payload).every((key) => key === 'context' || key === 'videoId') &&
          typeof payload.videoId === 'string' &&
          /^[A-Za-z0-9_-]{11}$/u.test(payload.videoId) &&
          Boolean(context && Object.keys(context).length === 1 && client) &&
          Object.keys(client ?? {}).length === Object.keys(PLAYER_CONTEXT.client).length &&
          Object.entries(PLAYER_CONTEXT.client).every(([key, value]) => client?.[key] === value)
        )
      } catch {
        return false
      }
    }

    return (
      url.pathname === '/api/timedtext' &&
      method === 'GET' &&
      body === null &&
      [...headers.keys()].length === 0 &&
      url.searchParams.getAll('fmt').length === 1 &&
      url.searchParams.get('fmt') === 'json3'
    )
  }

  if (purpose === 'microsoft_mail_read') {
    const allowedQuery = new Set(['$select', '$top', '$skiptoken', '$skip'])
    return (
      url.hostname.toLowerCase() === 'graph.microsoft.com' &&
      method === 'GET' &&
      init.body == null &&
      /^\/v1\.0\/me\/(?:messages\/[^/]+(?:\/attachments(?:\/[^/]+(?:\/\$value)?)?)?|mailFolders\/[^/]+)$/u.test(
        url.pathname
      ) &&
      [...url.searchParams.keys()].every((key) => allowedQuery.has(key)) &&
      [...headers.keys()].every((key) =>
        ['authorization', 'accept', 'content-type', 'sdkversion', 'client-request-id'].includes(key)
      ) &&
      /^Bearer \S+$/u.test(headers.get('authorization') || '')
    )
  }

  if (purpose === 'microsoft_oauth_token') {
    if (
      url.hostname.toLowerCase() !== 'login.microsoftonline.com' ||
      !/^\/[^/]+\/oauth2\/v2\.0\/token$/u.test(url.pathname) ||
      method !== 'POST' ||
      contentType !== 'application/x-www-form-urlencoded' ||
      body === null
    ) {
      return false
    }
    const form = new URLSearchParams(body)
    if (!form.get('client_id')?.trim() || !form.get('client_secret')?.trim()) return false
    const grantType = form.get('grant_type')
    return grantType === 'authorization_code'
      ? Boolean(form.get('code')?.trim() && form.get('redirect_uri')?.trim())
      : grantType === 'refresh_token'
        ? Boolean(form.get('refresh_token')?.trim())
        : false
  }

  if (purpose === 'hubspot_oauth_token') {
    if (url.hostname !== 'api.hubapi.com' || url.pathname !== '/oauth/v1/token' ||
        method !== 'POST' || contentType !== 'application/x-www-form-urlencoded' || body === null) return false
    const form = new URLSearchParams(body)
    if (!form.get('client_id')?.trim() || !form.get('client_secret')?.trim()) return false
    return form.get('grant_type') === 'authorization_code'
      ? Boolean(form.get('code')?.trim() && form.get('redirect_uri')?.trim())
      : form.get('grant_type') === 'refresh_token' && Boolean(form.get('refresh_token')?.trim())
  }

  if (purpose === 'pipedrive_oauth_token') {
    const authorization = headers.get('authorization') ?? ''
    const encodedCredentials = authorization.startsWith('Basic ')
      ? authorization.slice('Basic '.length).trim()
      : ''
    let hasClientCredentials = false
    try {
      const decoded = Buffer.from(encodedCredentials, 'base64').toString('utf8')
      hasClientCredentials = decoded.includes(':') && decoded.split(':', 2).every(Boolean)
    } catch {
      hasClientCredentials = false
    }
    if (
      url.hostname.toLowerCase() !== 'oauth.pipedrive.com' ||
      url.pathname !== '/oauth/token' ||
      method !== 'POST' ||
      contentType !== 'application/x-www-form-urlencoded' ||
      body === null ||
      !hasClientCredentials
    ) {
      return false
    }
    const form = new URLSearchParams(body)
    const grantType = form.get('grant_type')
    return grantType === 'authorization_code'
      ? Boolean(form.get('code')?.trim() && form.get('redirect_uri')?.trim())
      : grantType === 'refresh_token'
        ? Boolean(form.get('refresh_token')?.trim())
        : false
  }

  if (purpose === 'pipedrive_oauth_identity') {
    const authorization = headers.get('authorization') ?? ''
    return (
      /^Bearer\s+\S+$/iu.test(authorization) &&
      url.hostname.toLowerCase().endsWith('.pipedrive.com') &&
      url.hostname.toLowerCase() !== 'pipedrive.com' &&
      url.pathname === '/api/v1/users/me' &&
      method === 'GET' &&
      body === null
    )
  }

  if (
    purpose === 'telegram_message' &&
    url.hostname.toLowerCase() === 'api.telegram.org' &&
    /^\/bot\d+:[A-Za-z0-9_-]+\/sendMessage$/u.test(url.pathname) &&
    method === 'POST' &&
    contentType === 'application/json' &&
    body !== null
  ) {
    try {
      const payload = JSON.parse(body) as Record<string, unknown>
      return (
        (typeof payload.chat_id === 'string' || typeof payload.chat_id === 'number') &&
        typeof payload.text === 'string' &&
        payload.parse_mode === 'HTML'
      )
    } catch {
      return false
    }
  }

  return false
}

function assertProviderBudgetAdmission(
  rawUrl: string,
  init: RequestInit,
  options: ProviderFetchOptions
): void {
  if (
    !isAIProviderBudgetRequired() ||
    isServerOwnedNonAIRequest(rawUrl, init, options.serverPurpose)
  ) {
    return
  }
  const identity = providerEgressRuntimeIdentity(process.env)
  const admission = options.providerBudgetAdmission
  if (
    !(admission instanceof ProviderBudgetEgressAdmission) ||
    !admission.consume(options.tenantId, options.attemptId, identity)
  ) {
    throw new ProviderEgressError(
      'Provider egress requires a complete tenant-owned USD daily budget reservation.',
      'PROVIDER_EGRESS_BUDGET_REQUIRED'
    )
  }
}

function providerEgressRuntimeIdentity(env: NodeJS.ProcessEnv) {
  return env === process.env
    ? getCapturedRootManagedRuntimeIdentity()
    : {
        runtimeEnvironment: env.SARA_RUNTIME_ENVIRONMENT,
        processName: env.SARA_PROCESS_NAME,
      }
}

/**
 * A Core-owned policy object. Routes must never accept this object from tenant
 * input; it is intended to be loaded from the platform policy registry.
 */
export interface ProviderEndpointPolicy {
  id: string
  tenantId: string | null
  scheme: 'https:' | 'http:'
  hostname: string
  port: string
  pathPrefix: string
  allowPrivateNetwork: boolean
  forwardCredentials: boolean
  pinnedAddresses?: readonly string[]
  expiresAt: Date | string
}

type ProviderTransport = (
  url: URL,
  init: Omit<RequestInit, 'dispatcher'> & { dispatcher?: unknown }
) => Promise<Response>

export interface ProviderFetchOptions {
  /** null disables only the generation clock; connect/DNS/egress/budget fences remain. */
  timeoutMs?: number | null
  connectTimeoutMs?: number
  maxBytes?: number
  /** Return a bounded readable body before EOF; the body owns the request deadline and connection. */
  streamResponse?: boolean
  /** Replaces the total deadline only for streams; resets at headers and each body chunk. */
  silenceMs?: number | null
  maxRedirects?: number
  tenantId?: string
  attemptId?: string
  providerBudgetAdmission?: ProviderBudgetEgressAdmission
  /** Core-selected purpose for fixed non-AI operations sharing this transport. */
  serverPurpose?: ProviderFetchServerPurpose
  policy?: ProviderEndpointPolicy
  /** Server-only admission at the last synchronous boundary before every transport, including retries. */
  beforeTransport?: () => void
  /** Notification after transport has started. */
  onTransportStarted?: () => void
  /** Test seam only; production callers should omit it. */
  transport?: ProviderTransport
  /** Test seam for deterministic DNS/rebinding fixtures. */
  resolve?: (hostname: string) => Promise<readonly string[]>
}

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split('.').map(Number)
  return parts.length === 4 &&
    parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
    ? parts
    : null
}

function blockedIpv4(ip: string): boolean {
  const parts = parseIpv4(ip)
  if (!parts) return true
  const [a, b, c] = parts
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  )
}

function expandIpv6(ip: string): bigint | null {
  let normalized = ip
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]
  const mappedIpv4 = normalized.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/)
  if (mappedIpv4) {
    const v4 = parseIpv4(mappedIpv4[2])
    if (!v4) return null
    normalized = `${mappedIpv4[1]}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`
  }
  const halves = normalized.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const missing = 8 - left.length - right.length
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null
  const groups = [...left, ...Array(missing).fill('0'), ...right]
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null
  return groups.reduce((value, group) => (value << 16n) | BigInt(parseInt(group, 16)), 0n)
}

function hasPrefix(value: bigint, prefix: bigint, bits: number): boolean {
  return value >> BigInt(128 - bits) === prefix >> BigInt(128 - bits)
}

function blockedIpv6(ip: string): boolean {
  const value = expandIpv6(ip)
  if (value === null) return true
  if (value === 0n || value === 1n) return true
  // IPv4-mapped IPv6 ::ffff:0:0/96.
  if (value >> 32n === 0xffffn) {
    const mapped = Number(value & 0xffffffffn)
    return blockedIpv4(
      `${(mapped >>> 24) & 255}.${(mapped >>> 16) & 255}.${(mapped >>> 8) & 255}.${mapped & 255}`
    )
  }
  return (
    hasPrefix(value, 0xfc00n << 112n, 7) ||
    hasPrefix(value, 0xfe80n << 112n, 10) ||
    hasPrefix(value, 0xff00n << 112n, 8) ||
    hasPrefix(value, 0x0100n << 112n, 64) ||
    hasPrefix(value, 0x20010db8n << 96n, 32) ||
    hasPrefix(value, 0x20010002n << 96n, 48)
  )
}

export function isPrivateOrReservedAddress(address: string): boolean {
  const version = net.isIP(address.replace(/^\[|\]$/g, '').split('%')[0])
  if (version === 4) return blockedIpv4(address)
  if (version === 6) return blockedIpv6(address)
  return true
}

export function normalizeProviderUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ProviderEgressError('Invalid provider URL')
  }
  url.hash = ''
  if (url.username || url.password) {
    throw new ProviderEgressError('Provider URL credentials are not allowed')
  }
  return url
}

function normalizePolicyPath(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`
  return normalized.endsWith('/') ? normalized : `${normalized}/`
}

function assertPolicy(
  url: URL,
  tenantId: string | undefined,
  policy: ProviderEndpointPolicy | undefined,
  publicAvatarImage: boolean
): void {
  if (publicAvatarImage) {
    if (!isHttpUrl(url)) throw new ProviderEgressError('Public avatar image URLs require HTTP or HTTPS')
    if (!policy) return
  }
  const standardPort = !url.port || (url.protocol === 'https:' && url.port === '443')
  if (!policy) {
    if (url.protocol !== 'https:') {
      throw new ProviderEgressError(
        'Provider endpoints require HTTPS',
        'PROVIDER_EGRESS_POLICY_REQUIRED'
      )
    }
    if (!standardPort) {
      throw new ProviderEgressError(
        'Non-standard provider ports require platform policy',
        'PROVIDER_EGRESS_POLICY_REQUIRED'
      )
    }
    return
  }

  if (new Date(policy.expiresAt).getTime() <= Date.now()) {
    throw new ProviderEgressError(
      'Provider endpoint policy expired',
      'PROVIDER_EGRESS_POLICY_MISMATCH'
    )
  }
  if (policy.tenantId !== null && (!tenantId || tenantId !== policy.tenantId)) {
    throw new ProviderEgressError(
      'Provider endpoint policy tenant mismatch',
      'PROVIDER_EGRESS_POLICY_MISMATCH'
    )
  }
  const expectedPort = policy.port || (policy.scheme === 'https:' ? '443' : '80')
  const actualPort = url.port || (url.protocol === 'https:' ? '443' : '80')
  const policyPath = normalizePolicyPath(policy.pathPrefix)
  const actualPath = normalizePolicyPath(url.pathname)
  if (
    url.protocol !== policy.scheme ||
    url.hostname.toLowerCase() !== policy.hostname.toLowerCase() ||
    actualPort !== expectedPort ||
    !actualPath.startsWith(policyPath)
  ) {
    throw new ProviderEgressError(
      'Provider endpoint is outside approved policy',
      'PROVIDER_EGRESS_POLICY_MISMATCH'
    )
  }
}

async function resolveAddresses(
  hostname: string,
  resolver?: ProviderFetchOptions['resolve'],
  signal?: AbortSignal
): Promise<readonly string[]> {
  signal?.throwIfAborted()
  const addresses = resolver ? resolver(hostname) : net.isIP(hostname)
    ? Promise.resolve([hostname])
    : dns.lookup(hostname, { all: true, verbatim: true }).then(answers => answers.map(answer => answer.address))
  if (!signal) return addresses
  // DNS can outlive a cancelled speculative Utility. Stop waiting immediately; the
  // eventual resolver result is observed but must never resume credentialed transport.
  let onAbort!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
  try { return await Promise.race([addresses, aborted]) }
  finally { signal.removeEventListener('abort', onAbort) }
}

function includesCredential(headers: Headers): boolean {
  return [...headers.keys()].some((name) => SENSITIVE_HEADER.test(name))
}

export function createPinnedLookup(addresses: readonly string[]): LookupFunction {
  let cursor = 0

  return (_hostname, options, callback) => {
    const requestedFamily =
      options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family
    const eligible =
      requestedFamily === 4 || requestedFamily === 6
        ? addresses.filter((address) => net.isIP(address) === requestedFamily)
        : [...addresses]
    if (!eligible.length) {
      callback(
        new ProviderEgressError('No approved address matches the requested family'),
        options.all ? [] : '',
        4
      )
      return
    }

    if (options.all) {
      callback(
        null,
        eligible.map((address) => ({ address, family: net.isIP(address) }))
      )
      return
    }

    const selected = eligible[cursor++ % eligible.length]
    callback(null, selected, net.isIP(selected))
  }
}

type PinnedAgentEntry = {
  agent: Agent
  addressKey: string
  connectTimeoutMs: number
  users: number
  retired: boolean
  idleTimer?: ReturnType<typeof setTimeout>
}

// Only transport state is shared: no headers, credentials, policy or tenant authority.
const pinnedAgents = new Map<string, PinnedAgentEntry>()

function retirePinnedAgent(entry: PinnedAgentEntry): void {
  entry.retired = true
  if (entry.idleTimer) clearTimeout(entry.idleTimer)
  // A changed DNS set must not receive new requests, but already admitted requests can finish.
  if (entry.users === 0) void entry.agent.close().catch(() => {})
}

/** The one place that knows a request was never written: the connection, including its TLS handshake, failed to open. */
function reportingConnector(options: Parameters<typeof buildConnector>[0]): ReturnType<typeof buildConnector> {
  const connect = buildConnector(options)
  return (target, callback) => connect(target, (...result) => {
    if (result[0]) markNeverConnected(result[0], true)
    callback(...result)
  })
}

function acquirePinnedAgent(url: URL, addresses: readonly string[], connectTimeoutMs: number) {
  const approvedAddresses = [...new Set(addresses)]
  const addressKey = [...approvedAddresses].sort().join(',')
  const key = url.origin
  let entry = pinnedAgents.get(key)
  if (entry && (entry.addressKey !== addressKey || entry.connectTimeoutMs !== connectTimeoutMs)) {
    pinnedAgents.delete(key)
    retirePinnedAgent(entry)
    entry = undefined
  }
  if (!entry) {
    entry = {
      agent: new Agent({
        keepAliveTimeout: PROVIDER_KEEP_ALIVE_MS,
        keepAliveMaxTimeout: PROVIDER_KEEP_ALIVE_MS,
        // The existing per-request signal owns the total deadline, including body reads.
        // Agent-wide phase clocks would otherwise truncate longer or unclocked generations.
        headersTimeout: 0,
        bodyTimeout: 0,
        connect: reportingConnector({ timeout: connectTimeoutMs, lookup: createPinnedLookup(approvedAddresses) }),
      }),
      addressKey,
      connectTimeoutMs,
      users: 0,
      retired: false,
    }
    pinnedAgents.set(key, entry)
  }
  const current = entry
  if (current.idleTimer) clearTimeout(current.idleTimer)
  current.users++
  return {
    agent: current.agent,
    release() {
      if (--current.users !== 0) return
      if (current.retired) {
        retirePinnedAgent(current)
        return
      }
      current.idleTimer = setTimeout(() => {
        if (pinnedAgents.get(key) === current) pinnedAgents.delete(key)
        retirePinnedAgent(current)
      }, PROVIDER_KEEP_ALIVE_MS)
      current.idleTimer.unref()
    },
  }
}

async function boundedResponse(response: Response, maxBytes: number): Promise<Response> {
  const length = Number(response.headers.get('content-length') || 0)
  if (Number.isFinite(length) && length > maxBytes) {
    throw new ProviderEgressError(
      'Provider response exceeds size limit',
      'PROVIDER_EGRESS_RESPONSE_TOO_LARGE',
      { limitBytes: maxBytes, receivedBytes: 0, declaredBytes: length }
    )
  }
  if (!response.body) return response
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const next = await reader.read()
    if (next.done) break
    total += next.value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new ProviderEgressError(
        'Provider response exceeds size limit',
        'PROVIDER_EGRESS_RESPONSE_TOO_LARGE',
        { limitBytes: maxBytes, receivedBytes: total }
      )
    }
    chunks.push(next.value)
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

function boundedStreamingResponse(
  response: Response,
  maxBytes: number,
  lifecycle: {
    signal: AbortSignal
    error(error: unknown): unknown
    cancel(reason: unknown): void
    finish(): void
    progress(): void
  }
): Response {
  const length = Number(response.headers.get('content-length') || 0)
  if (Number.isFinite(length) && length > maxBytes) {
    throw new ProviderEgressError(
      'Provider response exceeds size limit',
      'PROVIDER_EGRESS_RESPONSE_TOO_LARGE',
      { limitBytes: maxBytes, receivedBytes: 0, declaredBytes: length }
    )
  }
  if (!response.body) return response
  const reader = response.body.getReader()
  let total = 0
  let finished = false
  let bodyController: ReadableStreamDefaultController<Uint8Array>
  const finish = () => {
    lifecycle.signal.removeEventListener('abort', onAbort)
    lifecycle.finish()
  }
  const cancelSource = (reason: unknown) => reader.cancel(reason)
    .catch(() => {})
    .finally(() => reader.releaseLock())
  const fail = (error: unknown) => {
    if (finished) return
    finished = true
    const canonicalError = lifecycle.error(error)
    bodyController.error(canonicalError)
    void cancelSource(canonicalError)
    finish()
  }
  const onAbort = () => fail(lifecycle.signal.reason)
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      bodyController = controller
      lifecycle.signal.addEventListener('abort', onAbort, { once: true })
      if (lifecycle.signal.aborted) onAbort()
    },
    async pull(controller) {
      if (finished) return
      try {
        const next = await reader.read()
        if (finished) return
        if (next.done) {
          finished = true
          controller.close()
          reader.releaseLock()
          finish()
          return
        }
        lifecycle.progress()
        total += next.value.byteLength
        if (total > maxBytes) {
          throw new ProviderEgressError(
            'Provider response exceeds size limit',
            'PROVIDER_EGRESS_RESPONSE_TOO_LARGE',
            { limitBytes: maxBytes, receivedBytes: total }
          )
        }
        controller.enqueue(next.value)
      } catch (error) {
        fail(error)
      }
    },
    cancel(reason) {
      if (finished) return
      finished = true
      // Stop the actual transport too; cancelling a consumer must not leave generation in flight.
      lifecycle.cancel(reason)
      finish()
      return cancelSource(reason)
    },
  })
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

export async function providerFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: ProviderFetchOptions = {}
): Promise<Response> {
  const isProfilePhotoRead = options.serverPurpose === 'microsoft_profile_photo' ||
    options.serverPurpose === 'google_profile_identity' || options.serverPurpose === 'google_profile_photo'
  const publicAvatarImage = options.serverPurpose === 'public_contact_avatar_image'
  // Fixed reads are enforced even when AI budgeting is disabled.
  if (
    (options.serverPurpose === 'microsoft_mail_read' || isProfilePhotoRead ||
      options.serverPurpose === 'icloud_dav' || options.serverPurpose === 'dav_discovery' ||
      typeof options.serverPurpose === 'object' || publicAvatarImage) &&
    !isServerOwnedNonAIRequest(rawUrl, init, options.serverPurpose)
  ) {
    throw new ProviderEgressError('Provider read outside fixed provider scope')
  }
  assertProviderBudgetAdmission(rawUrl, init, options)
  const callerSignal = init.signal
  if (callerSignal?.aborted) throw callerSignal.reason
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES
  const maxRedirects = isProfilePhotoRead ? 0 : options.maxRedirects ?? 0
  const silenceMs = options.streamResponse === true && typeof options.silenceMs === 'number' &&
    Number.isFinite(options.silenceMs) && options.silenceMs > 0 ? options.silenceMs : null
  const timeoutMs = silenceMs !== null || options.timeoutMs === null ? null : options.timeoutMs ?? PROVIDER_EGRESS_TIMEOUT_MS
  const deadline = timeoutMs === null ? null : Date.now() + timeoutMs
  const headers = new Headers(init.headers)
  headers.set('accept-encoding', 'identity')
  const hasCredential = includesCredential(headers)
  const transport: ProviderTransport =
    options.transport ??
    (async (url, requestInit) => {
      return (await undiciFetch(
        url,
        requestInit as Parameters<typeof undiciFetch>[1]
      )) as unknown as Response
    })
  let url = normalizeProviderUrl(rawUrl)

  for (let redirects = 0; ; redirects++) {
    assertPolicy(url, options.tenantId, options.policy, publicAvatarImage)
    const addresses = await resolveAddresses(url.hostname, options.resolve, callerSignal ?? undefined)
    if (callerSignal?.aborted) throw callerSignal.reason
    if (!addresses.length)
      throw new ProviderEgressError('Provider endpoint has no resolved address')
    const privateAddress = addresses.find(isPrivateOrReservedAddress)
    if (privateAddress && (publicAvatarImage || !options.policy?.allowPrivateNetwork)) {
      throw new ProviderEgressError('Provider endpoint resolves to a private or reserved address')
    }
    if (options.policy?.pinnedAddresses?.length) {
      const approved = new Set(options.policy.pinnedAddresses)
      if (addresses.some((address) => !approved.has(address))) {
        throw new ProviderEgressError('Provider endpoint address changed outside approved policy')
      }
    }
    if (hasCredential && options.policy && !options.policy.forwardCredentials) {
      throw new ProviderEgressError('Provider policy does not permit credential forwarding')
    }

    const remainingMs = deadline === null ? null : deadline - Date.now()
    if (remainingMs !== null && remainingMs <= 0) {
      throw new ProviderEgressError('Provider request timed out', 'PROVIDER_EGRESS_TIMEOUT')
    }
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | null = null
    const resetSilence = () => {
      if (silenceMs === null || controller.signal.aborted) return
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => controller.abort(new ProviderEgressError(
        'Provider stream went silent', 'PROVIDER_EGRESS_STREAM_SILENCE'
      )), silenceMs)
    }
    if (silenceMs !== null) resetSilence()
    else if (remainingMs !== null) timer = setTimeout(() => controller.abort(), remainingMs)
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, controller.signal])
      : controller.signal
    const connection = acquirePinnedAgent(
      url,
      addresses,
      // Do not key the pool on the changing total time left. The request signal also bounds
      // connection establishment when its deadline is shorter than this connect-only ceiling.
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    )
    let response: Response | undefined
    let bodyOwnsConnection = false
    let released = false
    const release = () => {
      if (released) return
      released = true
      if (timer !== null) clearTimeout(timer)
      connection.release()
    }
    const canonicalError = (error: unknown) => {
      if (callerSignal?.aborted) return callerSignal.reason ?? error
      return controller.signal.aborted
        ? controller.signal.reason instanceof ProviderEgressError
          ? controller.signal.reason
          : new ProviderEgressError('Provider request timed out', 'PROVIDER_EGRESS_TIMEOUT')
        : error
    }
    try {
      options.beforeTransport?.()
      const dispatched = transport(url, {
        ...init,
        headers,
        redirect: 'manual',
        signal,
        dispatcher: connection.agent,
      })
      options.onTransportStarted?.()
      response = await dispatched
      resetSilence()
      if (response.status >= 300 && response.status < 400) {
        if (options.serverPurpose === 'icloud_dav' || options.serverPurpose === 'dav_discovery' ||
            typeof options.serverPurpose === 'object') {
          // Apple uses sharded hosts. The DAV caller makes a separately validated,
          // DNS-pinned request for each hop, with the original read method intact.
          return new Response(null, { status: response.status, headers: response.headers })
        }
        if (redirects >= maxRedirects) throw new ProviderEgressError('Provider redirect rejected')
        const location = response.headers.get('location')
        if (!location) throw new ProviderEgressError('Provider redirect missing location')
        const next = normalizeProviderUrl(new URL(location, url).toString())
        if (hasCredential && next.origin !== url.origin) {
          throw new ProviderEgressError('Credentialed cross-origin provider redirect rejected')
        }
        url = next
        continue
      }
      if (options.streamResponse === true && response.body) {
        if (signal.aborted) throw canonicalError(signal.reason)
        const streamed = boundedStreamingResponse(response, maxBytes, {
          signal, error: canonicalError, finish: release, progress: resetSilence,
          cancel: reason => controller.abort(reason),
        })
        bodyOwnsConnection = true
        return streamed
      }
      return await boundedResponse(response, maxBytes)
    } catch (error) {
      if (callerSignal?.aborted) throw callerSignal.reason ?? error
      // The address before a redirect did get the request.
      if (redirects > 0) markNeverConnected(error, false)
      throw canonicalError(error)
    } finally {
      // Redirects and rejected Content-Length responses have not entered boundedResponse's
      // reader. Cancel their unused body so it cannot occupy a shared connection indefinitely.
      if (!bodyOwnsConnection) {
        if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {})
        release()
      }
    }
  }
}

export function redactProviderUrl(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.protocol}//${url.host}${url.pathname}`
  } catch {
    return '[invalid-url]'
  }
}
