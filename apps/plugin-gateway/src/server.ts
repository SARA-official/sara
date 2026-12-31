import { createHash } from 'node:crypto'
import {
  createServer,
  STATUS_CODES,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { isIP, type AddressInfo, type Socket } from 'node:net'

import type { AssetSource } from './assets'
import type { AssetResolution, CoreAuthorityClient, SessionResolution } from './authority'
import type { GatewayConfig } from './config'
import { FRAME_SHELL_HTML, FRAME_SHELL_SCRIPT } from './frame-shell'
import { baseSecurityHeaders, IMMUTABLE_CACHE_CONTROL, type ResponseClass } from './headers'
import type { GatewayLogger } from './log'
import { GatewayMetrics } from './metrics'
import { TokenBucketLimiter } from './rate-limit'
import { assetContentType, assetUrlBundleHash, classifyTarget, type Route } from './routes'

export interface GatewayDependencies {
  readonly authority: CoreAuthorityClient
  readonly assets: AssetSource
  readonly logger: GatewayLogger
  readonly now?: () => number
  /**
   * Peer address of a request. Production composition never passes this; it exists so tests can
   * present a non-loopback peer to a server that, by configuration, only listens on loopback.
   */
  readonly peerAddress?: (req: IncomingMessage) => string | undefined
}

export interface PluginGateway {
  readonly server: Server
  readonly metrics: GatewayMetrics
  listen(): Promise<AddressInfo>
  drain(): Promise<{ readonly forced: boolean }>
  isDraining(): boolean
}

/** Headers whose repetition would make the request ambiguous. */
const SINGLETON_HEADERS = new Set([
  'host',
  'authorization',
  'origin',
  'content-type',
  'content-length',
  'transfer-encoding',
  'x-forwarded-for',
])

const FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'via',
]

const SESSION_TOKEN = /^Bearer ([A-Za-z0-9._~+/=-]{16,4096})$/u
const SESSION_REQUEST_HEADERS = new Set(['authorization', 'content-type'])

export const isLoopbackAddress = (address: string | undefined): boolean =>
  address !== undefined &&
  (address === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(address) ||
    /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(address))

/** The eight 16-bit groups of a valid IPv6 literal (validated by `isIP` first), or `null`. */
const ipv6Groups = (address: string): number[] | null => {
  let text = address.toLowerCase()
  const embedded = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(text)
  if (embedded !== null) {
    const [a, b, c, d] = embedded.slice(1).map(Number) as [number, number, number, number]
    text = `${text.slice(0, embedded.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const head = halves[0] === '' || halves[0] === undefined ? [] : halves[0].split(':')
  const tail = halves.length === 2 && halves[1] !== '' ? (halves[1] as string).split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null
  const groups = [
    ...head,
    ...new Array<string>(halves.length === 2 ? missing : 0).fill('0'),
    ...tail,
  ]
  const values = groups.map((group) => (/^[0-9a-f]{1,4}$/u.test(group) ? parseInt(group, 16) : NaN))
  return values.some(Number.isNaN) ? null : values
}

/**
 * Rate-limit key for a client address. IPv4 is keyed per address. IPv6 is keyed per /64: a single
 * subscriber routinely holds a whole /64, and per-/128 keys would let one client rotate through
 * unlimited fresh buckets (and evict everyone else's). IPv4-mapped IPv6 is keyed as the IPv4 address.
 * Anything that is not a plain IP literal (including a zone index) yields `null` and is refused.
 */
export const rateLimitAddressKey = (address: string): string | null => {
  const version = isIP(address)
  if (version === 4) return `ip:${address}`
  if (version !== 6 || address.includes('%')) return null
  const groups = ipv6Groups(address)
  if (groups === null) return null
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const [high = 0, low = 0] = groups.slice(6)
    return `ip:${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
  }
  return `ip6:${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(':')}::/64`
}

class HttpRefusal extends Error {
  constructor(
    readonly status: number,
    readonly headers: Record<string, string> = {}
  ) {
    super(`refused with ${status}`)
  }
}

export const createPluginGateway = (
  config: GatewayConfig,
  dependencies: GatewayDependencies
): PluginGateway => {
  const { authority, assets, logger } = dependencies
  const now = dependencies.now ?? Date.now
  const peerAddress =
    dependencies.peerAddress ?? ((req: IncomingMessage) => req.socket.remoteAddress)
  const limiter = new TokenBucketLimiter(
    config.limits.rateLimitBurst,
    config.limits.rateLimitPerSecond
  )
  const metrics = new GatewayMetrics()
  let draining = false
  let inflightAssetBytes = 0
  /** Unfinished asset bytes per rate-limit client key; an entry exists only while non-zero. */
  const inflightAssetBytesByClient = new Map<string, number>()
  let drainPromise: Promise<{ forced: boolean }> | null = null

  const server = createServer({
    maxHeaderSize: config.limits.maxHeaderBytes,
    requestTimeout: 15_000,
    headersTimeout: 10_000,
    keepAliveTimeout: 5_000,
    // Enforce headersTimeout/requestTimeout promptly (Node's default sweep is every 30 s).
    connectionsCheckingInterval: 1_000,
    // Host is checked by the handler, so that its refusal carries the security headers too.
    requireHostHeader: false,
    insecureHTTPParser: false,
  })
  // Node truncates rather than refuses beyond this; one extra slot lets the handler see the excess.
  server.maxHeadersCount = config.limits.maxHeaderCount + 1

  const send = (
    res: ServerResponse,
    status: number,
    responseClass: ResponseClass,
    options: {
      readonly headers?: Record<string, string>
      readonly body?: Buffer | string
      readonly omitBody?: boolean
    } = {}
  ): void => {
    // The gateway never redirects: no 3xx exists in any path, and this makes that structural.
    if (status >= 300 && status < 400) throw new Error('A redirect status is never emitted.')
    const body =
      options.body === undefined
        ? status === 204
          ? Buffer.alloc(0)
          : Buffer.from(JSON.stringify({ error: errorCode(status) }), 'utf8')
        : Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(options.body, 'utf8')
    const headers: Record<string, string> = {
      ...baseSecurityHeaders(config, responseClass),
      ...(options.body === undefined && status !== 204
        ? { 'content-type': 'application/json; charset=utf-8' }
        : {}),
      ...options.headers,
    }
    if (status !== 204) headers['content-length'] = String(body.length)
    if (draining) headers.connection = 'close'
    // A client that stops reading pins the response buffer; it gets a bounded time to take it.
    const deadline = setTimeout(() => {
      metrics.increment('plugin_gateway_response_deadline_exceeded_total')
      res.destroy()
    }, config.limits.responseDeadlineMs)
    deadline.unref()
    res.once('close', () => clearTimeout(deadline))
    res.writeHead(status, headers)
    res.end(options.omitBody === true || status === 204 ? undefined : body)
  }

  const clientKey = (req: IncomingMessage, peer: string | undefined): string | null => {
    if (!isLoopbackAddress(peer)) {
      const key = peer === undefined ? null : rateLimitAddressKey(peer)
      return key === null ? null : `peer:${key}`
    }
    const forwarded = req.headers['x-forwarded-for']
    if (forwarded === undefined) return 'loopback'
    // Behind Caddy the rightmost entry is the address Caddy itself observed. It is trusted only
    // because the peer is loopback (the proxy); a remote peer's forwarding header is never read.
    const value = Array.isArray(forwarded) ? forwarded.join(',') : forwarded
    return rateLimitAddressKey(value.split(',').pop()?.trim() ?? '')
  }

  const refuseDuplicateHeaders = (req: IncomingMessage): boolean => {
    const seen = new Set<string>()
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      const name = (req.rawHeaders[index] ?? '').toLowerCase()
      if (!SINGLETON_HEADERS.has(name)) continue
      if (seen.has(name)) return true
      seen.add(name)
    }
    return false
  }

  const hasRequestBody = (req: IncomingMessage): boolean =>
    req.headers['transfer-encoding'] !== undefined ||
    (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')

  const readBody = async (req: IncomingMessage, limit: number): Promise<Buffer> => {
    const declared = req.headers['content-length']
    if (declared !== undefined && (!/^\d{1,9}$/u.test(declared) || Number(declared) > limit)) {
      throw new HttpRefusal(413)
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > limit) throw new HttpRefusal(413)
      chunks.push(chunk as Buffer)
    }
    return Buffer.concat(chunks)
  }

  const handleHealth = async (
    req: IncomingMessage,
    res: ServerResponse,
    route: Extract<Route, { kind: 'health' }>
  ): Promise<void> => {
    const peer = peerAddress(req)
    const forwarded = FORWARDING_HEADERS.some((name) => req.headers[name] !== undefined)
    // Loopback peer AND no forwarding header: a request Caddy relays always carries
    // X-Forwarded-For, so even a misrouted public request is refused here.
    if (!isLoopbackAddress(peer) || forwarded) {
      metrics.increment('plugin_gateway_health_refused_total')
      send(res, 404, 'other')
      return
    }
    if (req.method !== 'GET') {
      send(res, 405, 'other', { headers: { allow: 'GET' } })
      return
    }
    if (route.path === '/healthz') {
      send(res, 200, 'other', {
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ status: 'ok' }),
      })
      return
    }
    if (route.path === '/readyz') {
      const ready = !draining && (await assets.ready())
      send(res, ready ? 200 : 503, 'other', {
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ status: ready ? 'ready' : 'not_ready', draining }),
      })
      return
    }
    send(res, 200, 'other', {
      headers: { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' },
      body: metrics.render(),
    })
  }

  const assetInvariantViolation = (
    resolution: AssetResolution,
    bundleSha256: string,
    assetPath: string
  ): string | null => {
    const { publication, asset } = resolution
    if (publication.bundle_sha256 !== bundleSha256) return 'publication_vs_url'
    if (publication.release_bundle_sha256 !== bundleSha256) return 'release_vs_url'
    if (asset.path !== assetPath) return 'asset_path'
    if (asset.byte_length > config.limits.maxAssetBytes) return 'asset_size'
    return null
  }

  const handleAsset = async (
    req: IncomingMessage,
    res: ServerResponse,
    route: Extract<Route, { kind: 'asset' }>,
    client: string
  ): Promise<void> => {
    // A content-addressed asset is fetched by an opaque-origin document (`Origin: null`) without
    // credentials. That, and nothing else, receives a CORS grant; credentials never do.
    const cors: Record<string, string> = { vary: 'Origin' }
    if (req.headers.origin === 'null') cors['access-control-allow-origin'] = 'null'

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, 'other', { headers: { ...cors, allow: 'GET, HEAD' } })
      return
    }
    if (hasRequestBody(req)) throw new HttpRefusal(400, cors)
    if (req.headers.authorization !== undefined) throw new HttpRefusal(400, cors)
    const contentType = assetContentType(route.assetPath)
    if (contentType === null) throw new HttpRefusal(404, cors)

    const result = await authority.resolveAsset({
      bundleSha256: route.bundleSha256,
      assetPath: route.assetPath,
    })
    if (result.outcome === 'deny') {
      metrics.increment('plugin_gateway_authority_denied_total', { route: 'asset' })
      throw new HttpRefusal(404, cors)
    }
    if (result.outcome === 'unavailable') {
      metrics.increment('plugin_gateway_authority_unavailable_total', { route: 'asset' })
      throw new HttpRefusal(503, cors)
    }
    const violation = assetInvariantViolation(result.value, route.bundleSha256, route.assetPath)
    if (violation !== null) {
      metrics.increment('plugin_gateway_hash_invariant_violations_total', { stage: violation })
      logger.log('warn', 'asset_invariant_violation', { stage: violation })
      throw new HttpRefusal(502, cors)
    }
    const { asset } = result.value
    // Bound the memory unfinished asset responses may hold (slow-read DoS): in total, and per
    // client key so that one client cannot take the whole budget from everyone else.
    const size = asset.byte_length
    const clientBytes = inflightAssetBytesByClient.get(client) ?? 0
    if (
      inflightAssetBytes + size > config.limits.maxInflightAssetBytes ||
      clientBytes + size > config.limits.maxInflightAssetBytesPerClient
    ) {
      metrics.increment('plugin_gateway_asset_budget_exhausted_total')
      throw new HttpRefusal(503, { ...cors, 'retry-after': '1' })
    }
    inflightAssetBytes += size
    inflightAssetBytesByClient.set(client, clientBytes + size)
    res.once('close', () => {
      inflightAssetBytes -= size
      const remaining = (inflightAssetBytesByClient.get(client) ?? 0) - size
      if (remaining > 0) inflightAssetBytesByClient.set(client, remaining)
      else inflightAssetBytesByClient.delete(client)
    })
    const bytes = await assets.read(asset.sha256, config.limits.maxAssetBytes)
    if (bytes === null) {
      metrics.increment('plugin_gateway_asset_store_missing_total')
      throw new HttpRefusal(404, cors)
    }
    const observed = createHash('sha256').update(bytes).digest()
    if (observed.toString('hex') !== asset.sha256 || bytes.length !== asset.byte_length) {
      metrics.increment('plugin_gateway_hash_invariant_violations_total', { stage: 'content' })
      logger.log('warn', 'asset_invariant_violation', { stage: 'content' })
      throw new HttpRefusal(502, cors)
    }
    metrics.increment('plugin_gateway_assets_served_total')
    // Conditional and range requests are deliberately ignored: 304 is a 3xx and 206 would serve a
    // partial body the client cannot verify against the content hash.
    send(res, 200, 'asset', {
      headers: {
        ...cors,
        'content-type': contentType,
        'cache-control': IMMUTABLE_CACHE_CONTROL,
        etag: `"sha256-${asset.sha256}"`,
        'repr-digest': `sha-256=:${observed.toString('base64')}:`,
      },
      body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      omitBody: req.method === 'HEAD',
    })
  }

  /**
   * The static frame shell. Served like an asset (asset CSP: framed only by the product origins,
   * sandboxed, scripts from the gateway origin only) but without consulting Core: it is the same
   * plugin-agnostic bytes for everyone and carries nothing a session protects. Its module script is
   * fetched by the opaque-origin shell itself, so `Origin: null` gets the same CORS grant as assets.
   */
  const handleFrame = (
    req: IncomingMessage,
    res: ServerResponse,
    route: Extract<Route, { kind: 'frame' }>
  ): void => {
    const cors: Record<string, string> = { vary: 'Origin' }
    if (req.headers.origin === 'null') cors['access-control-allow-origin'] = 'null'
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, 'other', { headers: { ...cors, allow: 'GET, HEAD' } })
      return
    }
    if (hasRequestBody(req)) throw new HttpRefusal(400, cors)
    if (req.headers.authorization !== undefined) throw new HttpRefusal(400, cors)
    const html = route.file === 'html'
    send(res, 200, 'asset', {
      headers: {
        ...cors,
        'content-type': html ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8',
      },
      body: html ? FRAME_SHELL_HTML : FRAME_SHELL_SCRIPT,
      omitBody: req.method === 'HEAD',
    })
  }

  const sessionInvariantViolation = (
    resolution: SessionResolution,
    bundleSha256: string,
    requestOrigin: string,
    nowMs: number
  ): string | null => {
    const { session, publication } = resolution
    if (session.revoked_at !== null) return 'revoked'
    if (
      nowMs < Date.parse(session.issued_at) ||
      nowMs >= Date.parse(session.expires_at) ||
      nowMs >= Date.parse(session.max_expires_at)
    ) {
      return 'expired'
    }
    if (session.gateway_origin !== config.publicOrigin) return 'gateway_origin'
    if (session.product_origin !== requestOrigin) return 'product_origin'
    if (assetUrlBundleHash(session.asset_url, config.publicOrigin) !== bundleSha256) {
      return 'session_vs_url'
    }
    if (publication.bundle_sha256 !== bundleSha256) return 'publication_vs_url'
    if (publication.release_bundle_sha256 !== bundleSha256) return 'release_vs_url'
    if (session.installation_id !== publication.installation_id) return 'installation'
    if (session.immutable_release_id !== publication.immutable_release_id) return 'release'
    if (session.release_epoch !== publication.release_epoch) return 'release_epoch'
    return null
  }

  const handleSession = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const origin = req.headers.origin
    const allowedOrigin =
      origin !== undefined && config.productOrigins.includes(origin) ? origin : null
    const cors: Record<string, string> =
      allowedOrigin === null
        ? { vary: 'Origin' }
        : { vary: 'Origin', 'access-control-allow-origin': allowedOrigin }

    if (req.method === 'OPTIONS') {
      const requestedHeaders = String(req.headers['access-control-request-headers'] ?? '')
        .split(',')
        .map((value) => value.trim().toLowerCase())
        .filter((value) => value !== '')
      if (
        allowedOrigin === null ||
        req.headers['access-control-request-method'] !== 'POST' ||
        !requestedHeaders.every((header) => SESSION_REQUEST_HEADERS.has(header))
      ) {
        throw new HttpRefusal(403, { vary: 'Origin' })
      }
      send(res, 204, 'other', {
        headers: {
          ...cors,
          'access-control-allow-methods': 'POST',
          'access-control-allow-headers': 'authorization, content-type',
          'access-control-max-age': '600',
        },
      })
      return
    }
    if (req.method !== 'POST') {
      send(res, 405, 'other', { headers: { ...cors, allow: 'POST, OPTIONS' } })
      return
    }
    if (allowedOrigin === null) throw new HttpRefusal(403, cors)
    if (!/^application\/json(?:;\s*charset=utf-8)?$/iu.test(req.headers['content-type'] ?? '')) {
      throw new HttpRefusal(415, cors)
    }
    const token = SESSION_TOKEN.exec(req.headers.authorization ?? '')?.[1]
    if (token === undefined) {
      throw new HttpRefusal(401, { ...cors, 'www-authenticate': 'Bearer' })
    }
    const raw = await readBody(req, config.limits.maxBodyBytes)
    let bundleSha256: string
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'))
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed) ||
        Object.keys(parsed).length !== 1 ||
        typeof (parsed as { bundle_sha256?: unknown }).bundle_sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/u.test((parsed as { bundle_sha256: string }).bundle_sha256)
      ) {
        throw new Error('shape')
      }
      bundleSha256 = (parsed as { bundle_sha256: string }).bundle_sha256
    } catch {
      throw new HttpRefusal(400, cors)
    }

    const result = await authority.resolveSession({ sessionToken: token, bundleSha256 })
    if (result.outcome === 'deny') {
      metrics.increment('plugin_gateway_authority_denied_total', { route: 'session' })
      throw new HttpRefusal(403, cors)
    }
    if (result.outcome === 'unavailable') {
      metrics.increment('plugin_gateway_authority_unavailable_total', { route: 'session' })
      throw new HttpRefusal(503, cors)
    }
    const violation = sessionInvariantViolation(result.value, bundleSha256, allowedOrigin, now())
    if (violation !== null) {
      metrics.increment('plugin_gateway_session_refused_total', { stage: violation })
      throw new HttpRefusal(403, cors)
    }
    const { session, publication } = result.value
    metrics.increment('plugin_gateway_sessions_bootstrapped_total')
    send(res, 200, 'other', {
      headers: { ...cors, 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        session_id: session.session_id,
        installation_id: session.installation_id,
        publication_id: publication.publication_id,
        immutable_release_id: publication.immutable_release_id,
        release_epoch: publication.release_epoch,
        bundle_sha256: bundleSha256,
        asset_url: session.asset_url,
        expires_at: session.expires_at,
      }),
    })
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const headerCount = req.rawHeaders.length / 2
    if (headerCount > config.limits.maxHeaderCount) throw new HttpRefusal(431)
    if (refuseDuplicateHeaders(req)) throw new HttpRefusal(400)

    const route = classifyTarget(req.url ?? '', config.limits.maxTargetLength)
    if (route.kind === 'malformed') throw new HttpRefusal(route.status)
    if (route.kind === 'health') {
      await handleHealth(req, res, route)
      return
    }
    // DNS-rebinding and misrouting guard: only requests addressed to the public origin's host.
    if (req.headers.host !== config.publicHost) throw new HttpRefusal(421)

    const key = clientKey(req, peerAddress(req))
    if (key === null) throw new HttpRefusal(400)
    const retryAfter = limiter.take(key, now())
    if (retryAfter > 0) {
      metrics.increment('plugin_gateway_rate_limited_total')
      throw new HttpRefusal(429, { 'retry-after': String(retryAfter) })
    }

    if (route.kind === 'asset') await handleAsset(req, res, route, key)
    else if (route.kind === 'session') await handleSession(req, res)
    else if (route.kind === 'frame') handleFrame(req, res, route)
    else throw new HttpRefusal(404)
  }

  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const started = now()
    metrics.inflight += 1
    let routeKind = 'unknown'
    try {
      routeKind = classifyTarget(req.url ?? '', config.limits.maxTargetLength).kind
    } catch {
      routeKind = 'unknown'
    }
    res.once('close', () => {
      metrics.inflight -= 1
      metrics.increment('plugin_gateway_requests_total', {
        route: routeKind,
        status: String(res.statusCode),
      })
      logger.log('info', 'request', {
        method: /^[A-Z]{1,10}$/u.test(req.method ?? '') ? (req.method as string) : 'OTHER',
        route: routeKind,
        status: res.statusCode,
        duration_ms: now() - started,
      })
    })
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy()
        return
      }
      if (error instanceof HttpRefusal) {
        // A refusal is never a verified asset: it gets the locked policy and no-store.
        send(res, error.status, 'other', { headers: error.headers })
        // Unread request bytes are discarded with the connection rather than parsed as a next request.
        if (!req.complete) res.once('finish', () => req.socket.destroy())
        return
      }
      logger.log('error', 'unhandled_request_error', {
        name: error instanceof Error ? error.name : 'unknown',
      })
      send(res, 500, 'other')
    })
  })

  server.on('clientError', (error: NodeJS.ErrnoException, socket: Socket) => {
    if (!socket.writable || error.code === 'ECONNRESET') {
      socket.destroy()
      return
    }
    const status =
      error.code === 'HPE_HEADER_OVERFLOW'
        ? 431
        : error.code === 'ERR_HTTP_REQUEST_TIMEOUT'
          ? 408
          : 400
    const body = JSON.stringify({ error: errorCode(status) })
    const headers = {
      ...baseSecurityHeaders(config, 'other'),
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(body)),
      connection: 'close',
    }
    const head = Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}`)
      .join('\r\n')
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}\r\n${head}\r\n\r\n${body}`)
  })
  // Node would answer an unsupported `Expect` itself, without the security headers.
  server.on('checkExpectation', (_req: IncomingMessage, res: ServerResponse) => {
    send(res, 417, 'other', { headers: { connection: 'close' } })
  })
  // No tunnels and no protocol upgrades: the gateway speaks plain request/response only.
  server.on('connect', (_req: IncomingMessage, socket: Socket) => socket.destroy())
  server.on('upgrade', (_req: IncomingMessage, socket: Socket) => socket.destroy())

  const listen = (): Promise<AddressInfo> =>
    new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen({ host: config.listenHost, port: config.listenPort, exclusive: true }, () => {
        server.off('error', reject)
        resolve(server.address() as AddressInfo)
      })
    })

  const drain = (): Promise<{ forced: boolean }> => {
    if (drainPromise !== null) return drainPromise
    draining = true
    metrics.draining = true
    logger.log('info', 'drain_started', { timeout_ms: config.limits.drainTimeoutMs })
    drainPromise = new Promise((resolve) => {
      let settled = false
      const finish = (forced: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (forced) server.closeAllConnections()
        logger.log(forced ? 'warn' : 'info', 'drain_finished', { forced })
        resolve({ forced })
      }
      const timer = setTimeout(() => finish(true), config.limits.drainTimeoutMs)
      server.close(() => finish(false))
      server.closeIdleConnections()
    })
    return drainPromise
  }

  return { server, metrics, listen, drain, isDraining: () => draining }
}

const errorCode = (status: number): string =>
  (STATUS_CODES[status] ?? 'error').toLowerCase().replace(/[^a-z0-9]+/gu, '_')
