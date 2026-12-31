import { randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'

import type { EgressDecision, EgressPolicy } from './egress-policy'

/**
 * Per-browse HTTP(S) forward proxy. Chromium is launched with this proxy and the loopback bypass
 * removed, so every navigation, sub-resource, redirect hop and WebSocket arrives here:
 *
 * - `CONNECT host:port` (HTTPS, WSS, and WS through a proxy): policy check, then a TCP tunnel to
 *   the PINNED address the policy validated. TLS stays end-to-end between Chromium and the site.
 * - absolute-form `GET http://host/...`: policy check, then a request to the pinned address with
 *   the original Host header. Redirect responses are passed through to Chromium unchanged; the
 *   follow-up request is a NEW proxy request and is checked again (redirect re-check).
 * - `Upgrade` on an absolute-form request (plain ws://): checked and tunnelled the same way.
 *
 * The proxy listens on 127.0.0.1 with per-session random Basic credentials, so it is not an open
 * relay for other local processes.
 */

export interface EgressEvent {
  readonly kind: 'connect' | 'http' | 'upgrade'
  readonly target: string
  readonly allowed: boolean
  readonly reason?: string
}

export interface EgressProxyHandle {
  readonly server: string
  readonly username: string
  readonly password: string
  readonly events: readonly EgressEvent[]
  close(): Promise<void>
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const parseConnectTarget = (raw: string | undefined): { host: string; port: number } | null => {
  if (!raw) return null
  const match = raw.match(/^\[?([^\]]+?)\]?:(\d{1,5})$/)
  if (!match) return null
  const port = Number(match[2])
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null
  return { host: match[1]!, port }
}

export async function startEgressProxy(
  policy: EgressPolicy,
  options: { readonly maxEvents?: number } = {}
): Promise<EgressProxyHandle> {
  const username = `sara-${randomBytes(6).toString('hex')}`
  const password = randomBytes(24).toString('base64url')
  const expected = Buffer.from(
    `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
    'utf8'
  )
  const events: EgressEvent[] = []
  const maxEvents = options.maxEvents ?? 500
  const sockets = new Set<net.Socket | Duplex>()

  const record = (event: EgressEvent): void => {
    if (events.length < maxEvents) events.push(event)
  }

  const authorized = (header: string | string[] | undefined): boolean => {
    const value = Buffer.from(Array.isArray(header) ? (header[0] ?? '') : (header ?? ''), 'utf8')
    return value.length === expected.length && timingSafeEqual(value, expected)
  }

  const decide = async (
    kind: EgressEvent['kind'],
    host: string,
    target: string
  ): Promise<EgressDecision> => {
    const decision = await policy.decide(host)
    record(
      decision.ok
        ? { kind, target, allowed: true }
        : { kind, target, allowed: false, reason: decision.reason }
    )
    return decision
  }

  const server = http.createServer(async (req, res) => {
    if (!authorized(req.headers['proxy-authorization'])) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="sara-browser"' })
      res.end()
      return
    }
    let url: URL
    try {
      url = new URL(req.url ?? '')
    } catch {
      res.writeHead(400).end()
      return
    }
    if (url.protocol !== 'http:') {
      res.writeHead(400).end()
      return
    }
    const decision = await decide('http', url.hostname, url.origin)
    if (!decision.ok) {
      res.writeHead(403, { 'content-type': 'text/plain' })
      res.end(`Blocked by SARA browser egress policy: ${decision.reason}`)
      return
    }
    const headers: http.OutgoingHttpHeaders = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(name.toLowerCase()) && value !== undefined) headers[name] = value
    }
    headers.host = url.host
    const upstream = http.request(
      {
        host: decision.address,
        family: decision.family,
        port: url.port === '' ? 80 : Number(url.port),
        method: req.method,
        path: `${url.pathname}${url.search}`,
        headers,
      },
      (upstreamRes) => {
        const responseHeaders: http.OutgoingHttpHeaders = {}
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          if (!HOP_BY_HOP.has(name.toLowerCase()) && value !== undefined) {
            responseHeaders[name] = value
          }
        }
        res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders)
        upstreamRes.pipe(res)
      }
    )
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    req.pipe(upstream)
  })

  const tunnel = async (
    kind: 'connect' | 'upgrade',
    clientSocket: Duplex,
    host: string,
    port: number,
    head: Buffer,
    replay: Buffer | null
  ): Promise<void> => {
    sockets.add(clientSocket)
    clientSocket.on('close', () => sockets.delete(clientSocket))
    clientSocket.on('error', () => undefined)
    const decision = await decide(kind, host, `${host}:${port}`)
    if (!decision.ok) {
      clientSocket.end(
        `HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\nBlocked by SARA browser egress policy: ${decision.reason}`
      )
      return
    }
    const upstream = net.connect({ host: decision.address, port, family: decision.family })
    sockets.add(upstream)
    upstream.on('close', () => sockets.delete(upstream))
    upstream.on('error', () => {
      clientSocket.destroy()
    })
    upstream.once('connect', () => {
      if (kind === 'connect') {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      } else if (replay) {
        upstream.write(replay)
      }
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
  }

  server.on('connect', (req: http.IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    if (!authorized(req.headers['proxy-authorization'])) {
      clientSocket.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nproxy-authenticate: Basic realm="sara-browser"\r\n\r\n'
      )
      return
    }
    const target = parseConnectTarget(req.url)
    if (!target) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      return
    }
    void tunnel('connect', clientSocket, target.host, target.port, head, null)
  })

  server.on('upgrade', (req: http.IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    if (!authorized(req.headers['proxy-authorization'])) {
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      return
    }
    let url: URL
    try {
      url = new URL(req.url ?? '')
    } catch {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      return
    }
    const lines = [`${req.method} ${url.pathname}${url.search} HTTP/1.1`]
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      const name = req.rawHeaders[index]!
      if (name.toLowerCase().startsWith('proxy-')) continue
      lines.push(`${name}: ${req.rawHeaders[index + 1]}`)
    }
    const replay = Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'utf8')
    const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port)
    void tunnel('upgrade', clientSocket, url.hostname, port, head, replay)
  })

  server.on('clientError', (_error, socket) => socket.destroy())

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo

  return {
    server: `http://127.0.0.1:${address.port}`,
    username,
    password,
    events,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
