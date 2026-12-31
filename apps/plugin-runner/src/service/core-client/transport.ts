import { request as httpRequest } from 'node:http'

import {
  RUNNER_RPC_BODY_LIMITS,
  RUNNER_RPC_MAX_RESPONSE_BYTES,
  RUNNER_RPC_ROUTES,
  RunnerRpcErrorBodySchema,
  type RunnerRpcErrorCode,
  type RunnerRpcRouteName,
} from '@sara/plugin-contracts'

/**
 * TD-046 S2: the runner's HTTP transport to Core's `/internal/plugin-runner/v1/*` (decision D3:
 * loopback TCP + bearer service credential, the plugin gateway's precedent).
 *
 * The base URL must be plain `http` on a loopback literal (`127.0.0.1` or `[::1]`): the credential
 * and every claim token travel in clear text, so anything but loopback is refused at construction.
 * No proxy, no redirects, no forwarding headers; a response larger than the contract's ceiling is
 * refused while streaming. Neither the credential nor any claim token is ever logged or put into an
 * error message.
 */
export type CoreRpcFailureKind =
  /** No usable answer: connection refused, reset, timeout, abort, or a malformed response. */
  | 'unreachable'
  /** Core answered with a contract error body (or 404: the guard refused, indistinguishably). */
  | 'refused'

export class CoreRpcError extends Error {
  readonly name = 'CoreRpcError'

  constructor(
    readonly kind: CoreRpcFailureKind,
    readonly status: number | null,
    readonly code: RunnerRpcErrorCode | 'not_found' | 'payload_too_large' | null,
    readonly indeterminate: boolean,
    readonly retryAfterMs: number | null,
    /** Set when the request may have reached Core (it was fully written). */
    readonly delivered: boolean
  ) {
    super(
      `Core runner RPC failed (${kind}${status === null ? '' : ` ${status}`}${code === null ? '' : ` ${code}`}).`
    )
  }
}

export interface CoreRpcTransportOptions {
  readonly baseUrl: string
  /** The runner->Core service credential (canonical base64url, >= 43 characters). */
  readonly serviceToken: string
  /** Per-request ceiling; the caller's signal can end it earlier. */
  readonly requestTimeoutMs?: number
}

const SERVICE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,512}$/u
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]'])

const parseRetryAfter = (value: string | string[] | undefined): number | null => {
  const raw = Array.isArray(value) ? value[0] : value
  if (raw === undefined || !/^\d{1,4}$/u.test(raw)) return null
  return Number(raw) * 1000
}

export class CoreRpcTransport {
  private readonly origin: URL

  private readonly authorization: string

  private readonly requestTimeoutMs: number

  constructor(options: CoreRpcTransportOptions) {
    let url: URL
    try {
      url = new URL(options.baseUrl)
    } catch {
      throw new TypeError('Core RPC base URL is malformed.')
    }
    if (
      url.protocol !== 'http:' ||
      !LOOPBACK_HOSTS.has(url.hostname) ||
      url.username !== '' ||
      url.password !== '' ||
      (url.pathname !== '/' && url.pathname !== '') ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      throw new TypeError('Core RPC base URL must be http:// on a loopback address literal.')
    }
    if (
      typeof options.serviceToken !== 'string' ||
      !SERVICE_TOKEN_PATTERN.test(options.serviceToken)
    ) {
      throw new TypeError('Core RPC service credential is malformed.')
    }
    const timeout = options.requestTimeoutMs ?? 15_000
    if (!Number.isSafeInteger(timeout) || timeout < 1) {
      throw new TypeError('Core RPC request timeout is invalid.')
    }
    this.origin = url
    this.authorization = `Bearer ${options.serviceToken}`
    this.requestTimeoutMs = timeout
  }

  /** POSTs `body` as JSON to `route` and resolves the parsed 200 body; everything else throws. */
  post(route: RunnerRpcRouteName, body: unknown, signal?: AbortSignal): Promise<unknown> {
    const payload = Buffer.from(JSON.stringify(body), 'utf8')
    if (payload.length > RUNNER_RPC_BODY_LIMITS[route]) {
      return Promise.reject(
        new CoreRpcError('refused', null, 'payload_too_large', false, null, false)
      )
    }
    const url = new URL(RUNNER_RPC_ROUTES[route], this.origin)
    return new Promise<unknown>((resolve, reject) => {
      let delivered = false
      let settled = false
      const fail = (error: CoreRpcError): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const timer = setTimeout(() => {
        outgoing.destroy(new Error('Core RPC timed out.'))
      }, this.requestTimeoutMs)
      const onAbort = (): void => {
        outgoing.destroy(new Error('Core RPC aborted.'))
      }
      const cleanup = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const outgoing = httpRequest(
        url,
        {
          method: 'POST',
          agent: false,
          headers: {
            authorization: this.authorization,
            'content-type': 'application/json',
            'content-length': String(payload.length),
            accept: 'application/json',
          },
        },
        (response) => {
          const chunks: Buffer[] = []
          let size = 0
          response.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > RUNNER_RPC_MAX_RESPONSE_BYTES) {
              response.destroy()
              fail(
                new CoreRpcError('unreachable', response.statusCode ?? null, null, true, null, true)
              )
              return
            }
            chunks.push(chunk)
          })
          response.on('error', () =>
            fail(
              new CoreRpcError('unreachable', response.statusCode ?? null, null, true, null, true)
            )
          )
          response.on('end', () => {
            if (settled) return
            const status = response.statusCode ?? 0
            let parsed: unknown = null
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            } catch {
              parsed = null
            }
            if (status === 200) {
              if (parsed === null && chunks.length === 0) {
                fail(new CoreRpcError('unreachable', status, null, true, null, true))
                return
              }
              settled = true
              cleanup()
              resolve(parsed)
              return
            }
            const retryAfterMs = parseRetryAfter(response.headers['retry-after'])
            if (status === 404) {
              fail(new CoreRpcError('refused', status, 'not_found', false, null, true))
              return
            }
            if (status === 413) {
              fail(new CoreRpcError('refused', status, 'payload_too_large', false, null, true))
              return
            }
            const error = RunnerRpcErrorBodySchema.safeParse(parsed)
            if (!error.success) {
              fail(new CoreRpcError('unreachable', status, null, true, retryAfterMs, true))
              return
            }
            fail(
              new CoreRpcError(
                'refused',
                status,
                error.data.error,
                error.data.indeterminate === true,
                retryAfterMs,
                true
              )
            )
          })
        }
      )
      outgoing.on('error', () =>
        fail(new CoreRpcError('unreachable', null, null, delivered, null, delivered))
      )
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      outgoing.end(payload, () => {
        delivered = true
      })
    })
  }
}
