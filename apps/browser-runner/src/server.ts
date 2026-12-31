import { createHash, timingSafeEqual } from 'node:crypto'
import { chmod, rm } from 'node:fs/promises'
import http from 'node:http'

import { browse, type BrowseDependencies } from './browse'
import { BROWSER_RUNNER_PROTOCOL_VERSION, type BrowseFailure, type BrowseRequest } from './protocol'

/** Request bodies are tiny JSON; this bounds a malformed client, it is not a product limit. */
const MAX_REQUEST_BODY_BYTES = 64 * 1024

export interface BrowserRunnerServerOptions {
  readonly socketPath: string
  /** SHA-256 of the service token Core generated for this runner process. */
  readonly tokenSha256: Buffer
  readonly deps: BrowseDependencies
}

export interface BrowserRunnerServer {
  readonly socketPath: string
  close(): Promise<void>
}

const sha256 = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()

const unauthorized = (): BrowseFailure => ({
  status: 'error',
  protocol_version: BROWSER_RUNNER_PROTOCOL_VERSION,
  code: 'UNAUTHORIZED',
  message: 'Missing or invalid service token.',
  requested_url: null,
  final_url: null,
  retryable: false,
  blocked_requests: [],
})

function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let bytes = 0
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > MAX_REQUEST_BODY_BYTES) {
        resolve(null)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(null))
  })
}

export async function startBrowserRunnerServer(
  options: BrowserRunnerServerOptions
): Promise<BrowserRunnerServer> {
  const authorized = (header: string | undefined): boolean => {
    const match = /^Bearer (.+)$/.exec(header ?? '')
    if (!match) return false
    const presented = sha256(match[1]!)
    return (
      presented.length === options.tokenSha256.length &&
      timingSafeEqual(presented, options.tokenSha256)
    )
  }

  const send = (res: http.ServerResponse, status: number, body: unknown): void => {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    })
    res.end(payload)
  }

  const server = http.createServer(async (req, res) => {
    if (!authorized(req.headers.authorization)) {
      send(res, 401, unauthorized())
      return
    }
    if (req.method === 'GET' && req.url === '/v1/health') {
      send(res, 200, { status: 'ok', protocol_version: BROWSER_RUNNER_PROTOCOL_VERSION })
      return
    }
    if (req.method !== 'POST' || req.url !== '/v1/browse') {
      send(res, 404, { status: 'error', code: 'NOT_FOUND' })
      return
    }
    const raw = await readBody(req)
    let request: BrowseRequest
    try {
      request = JSON.parse(raw ?? '') as BrowseRequest
    } catch {
      send(res, 400, {
        status: 'error',
        protocol_version: BROWSER_RUNNER_PROTOCOL_VERSION,
        code: 'INVALID_REQUEST',
        message: 'Request body must be JSON.',
        requested_url: null,
        final_url: null,
        retryable: false,
        blocked_requests: [],
      } satisfies BrowseFailure)
      return
    }
    const result = await browse(request, options.deps)
    send(res, 200, result)
  })
  server.requestTimeout = 0
  server.headersTimeout = 30_000

  await rm(options.socketPath, { force: true })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.socketPath, () => resolve())
  })
  await chmod(options.socketPath, 0o600)

  return {
    socketPath: options.socketPath,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(options.socketPath, { force: true }).catch(() => undefined)
    },
  }
}
