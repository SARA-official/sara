import { Agent, fetch as undiciFetch } from 'undici'
import { createPinnedLookup } from '../providerEgress'
import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import type { UconnectorAuthMode } from './types'
import { joinBasePath, resolveSafeHttpUrl, type UrlResolver } from './urlSafety'

type PinnedTransport = (
  url: URL,
  init: Omit<RequestInit, 'dispatcher'> & { dispatcher: Agent },
) => Promise<Response>

const defaultPinnedTransport = undiciFetch as unknown as PinnedTransport

/**
 * Fixed, greppable token for every failed provider call made through this client.
 *
 * It exists so an upstream failure can be diagnosed by grepping one string across the
 * process logs instead of reconstructing it from a chat transcript. Before this token
 * existed, a provider 503 left no trace anywhere: this client never logged, and
 * `recordProviderReadFailure` persists only 401/403, so any other status was dropped
 * silently and the connection row kept reporting its last healthy probe.
 *
 * Do not reuse this string anywhere else — its diagnostic value is that it is unique.
 */
export const UCONNECTOR_UPSTREAM_FAILURE_TOKEN = 'UCONNECTOR_UPSTREAM_FAILURE'

/** Identifies which tenant/connection a call belongs to, for the failure log line. */
export interface UconnectorLogContext {
  tenantId?: string | null
  connectionId?: string | null
  provider?: string | null
}

export interface UconnectorHttpAuth {
  mode: UconnectorAuthMode
  headerName?: string | null
  queryParamName?: string | null
  apiKey?: string | null
  valueTemplate?: string | null
}

export interface UconnectorFetchOptions {
  auth?: UconnectorHttpAuth
  headers?: Record<string, string>
  timeoutMs?: number
  maxBytes?: number
  maxRedirects?: number
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
  signal?: AbortSignal
  logContext?: UconnectorLogContext
  mcp?: {
    responseId: number | null
    authorize?: () => Promise<void>
  }
}

export interface UconnectorFetchResult<T = any> {
  status: number
  ok: boolean
  url: string
  contentType: string | null
  bodyBytes: number
  data: T
  mcpSessionId?: string | null
}

function createTimeout(
  timeoutMs: number,
  parent?: AbortSignal
): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  timeout.unref?.()
  const abortFromParent = () => controller.abort(parent?.reason)
  if (parent?.aborted) abortFromParent()
  else parent?.addEventListener('abort', abortFromParent, { once: true })
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timeout)
      parent?.removeEventListener('abort', abortFromParent)
    },
  }
}

function buildHeaders(
  auth?: UconnectorHttpAuth,
  hasBody = false,
  extraHeaders: Record<string, string> = {}
): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json, application/yaml, text/yaml, text/plain;q=0.8, */*;q=0.5',
  }
  for (const [key, value] of Object.entries(extraHeaders)) {
    headers[key.toLowerCase()] = value
  }
  if (hasBody) {
    headers['content-type'] = 'application/json'
  }

  if (!auth?.apiKey) {
    return headers
  }

  if (auth.mode === 'api_key_query') {
    return headers
  }

  if (auth.mode === 'bearer') {
    headers.authorization = auth.valueTemplate
      ? auth.valueTemplate.replaceAll('{api_key}', auth.apiKey)
      : `Bearer ${auth.apiKey}`
    return headers
  }

  const headerName = auth.headerName?.trim()
  if (!headerName) {
    throw new Error('Auth header name is required')
  }
  headers[headerName.toLowerCase()] = auth.valueTemplate
    ? auth.valueTemplate.replaceAll('{api_key}', auth.apiKey)
    : auth.apiKey
  return headers
}

function applyQueryAuth(url: URL, auth?: UconnectorHttpAuth): URL {
  if (auth?.mode !== 'api_key_query' || !auth.apiKey) {
    return url
  }

  const queryParamName = auth.queryParamName?.trim() || 'api_token'
  const next = new URL(url.toString())
  next.searchParams.set(queryParamName, auth.apiKey)
  return next
}

function removeQueryAuth(url: URL, auth?: UconnectorHttpAuth): URL {
  if (auth?.mode !== 'api_key_query' || !auth.apiKey) {
    return url
  }

  const queryParamName = auth.queryParamName?.trim() || 'api_token'
  const next = new URL(url.toString())
  next.searchParams.delete(queryParamName)
  return next
}

function redactKnownCredential(value: string, auth?: UconnectorHttpAuth): string {
  if (!auth?.apiKey) return value
  return value.replaceAll(auth.apiKey, '[REDACTED]')
    .replaceAll(encodeURIComponent(auth.apiKey), '[REDACTED]')
}

export function redactUconnectorCredentialFromData(value: unknown, auth?: UconnectorHttpAuth): unknown {
  if (!auth?.apiKey) return value
  if (typeof value === 'string') return redactKnownCredential(value, auth)
  if (Array.isArray(value)) return value.map((item) => redactUconnectorCredentialFromData(item, auth))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .map(([key, item]) => [redactKnownCredential(key, auth), redactUconnectorCredentialFromData(item, auth)]))
  return value
}

function redactAuthUrl(url: string, auth?: UconnectorHttpAuth): string {
  url = redactKnownCredential(url, auth)
  if (auth?.mode !== 'api_key_query') {
    return url
  }

  const queryParamName = auth.queryParamName?.trim() || 'api_token'
  try {
    const parsed = new URL(url)
    if (parsed.searchParams.has(queryParamName)) {
      parsed.searchParams.set(queryParamName, '[REDACTED]')
    }
    return parsed.toString()
  } catch {
    return url
  }
}

/**
 * Host + path only. The query string is never logged: `api_key_query` mode carries the
 * credential there, so emitting it would leak the secret into the process log.
 */
function logTarget(url: URL | string): { host: string; path: string } {
  try {
    const parsed = typeof url === 'string' ? new URL(url) : url
    return { host: parsed.host, path: parsed.pathname }
  } catch {
    return { host: '[unparseable]', path: '[unparseable]' }
  }
}

/** Best-effort short rendering of a non-string error body; never throws on cycles. */
function safeJsonSnippet(value: unknown): string | null {
  if (value === null || typeof value === 'undefined') return null
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

/**
 * Emits the one greppable line for a failed provider call.
 *
 * `detail` is a short snippet of the upstream error body — that snippet is frequently the
 * whole diagnosis (an origin explaining *why* it refused), so it is worth carrying. It is
 * passed through `redactSensitiveText`, which strips DOLAPIKEY/token/bearer shaped values.
 */
function logUpstreamFailure(input: {
  status: number | null
  method: string
  url: URL | string
  context?: UconnectorLogContext
  detail?: string | null
  durationMs: number
  auth?: UconnectorHttpAuth
}): void {
  const target = logTarget(redactKnownCredential(String(input.url), input.auth))
  const detail =
    typeof input.detail === 'string' && input.detail.trim()
      ? redactSensitiveText(redactKnownCredential(input.detail.trim(), input.auth)).slice(0, 300)
      : undefined

  console.error(`[uconnector] ${UCONNECTOR_UPSTREAM_FAILURE_TOKEN}`, {
    status: input.status,
    method: input.method,
    host: target.host,
    path: target.path,
    tenant_id: input.context?.tenantId ?? null,
    connection_id: input.context?.connectionId ?? null,
    provider: input.context?.provider ?? null,
    duration_ms: input.durationMs,
    ...(detail ? { upstream_detail: detail } : {}),
  })
}

function parseBody(text: string, contentType: string | null, allowMalformedErrorBody = false): any {
  const trimmed = text.trim()
  if (!trimmed) {
    return null
  }

  if (contentType?.includes('json') || trimmed[0] === '{' || trimmed[0] === '[') {
    try {
      return JSON.parse(text)
    } catch (error) {
      // Preserve the real 4xx/5xx status even when the provider mislabels its error body.
      if (allowMalformedErrorBody) return text
      throw error
    }
  }

  return text
}

async function readCappedText(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
  acceptChunk?: (chunk: string, done: boolean) => boolean
): Promise<{ text: string; bodyBytes: number }> {
  if (signal?.aborted) throw signal.reason ?? new Error('Request aborted.')
  if (!response.body) {
    return { text: '', bodyBytes: 0 }
  }

  const reader = (response.body as any).getReader()
  const decoder = new TextDecoder()
  let size = 0
  let output = ''
  const cancelReader = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener('abort', cancelReader, { once: true })

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel()
        throw signal.reason ?? new Error('Request aborted.')
      }
      const { done, value } = await reader.read()
      if (done) {
        if (acceptChunk) acceptChunk(decoder.decode(), true)
        else output += decoder.decode()
        break
      }
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel()
        throw new Error(`Response exceeded ${maxBytes} bytes`)
      }
      const chunk = decoder.decode(value, { stream: true })
      if (acceptChunk) {
        if (acceptChunk(chunk, false)) {
          await reader.cancel().catch(() => undefined)
          break
        }
      } else {
        output += chunk
      }
    }

    if (signal?.aborted) throw signal.reason ?? new Error('Request aborted.')
    return { text: output, bodyBytes: size }
  } finally {
    signal?.removeEventListener('abort', cancelReader)
    reader.releaseLock()
  }
}

function parseMcpJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('MCP_INVALID_JSON: The server returned invalid JSON.')
  }
}

async function readMcpResponse(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  responseId: number | null
): Promise<{ data: unknown; bodyBytes: number }> {
  if (!response.ok || responseId === null) {
    await response.body?.cancel()
    return { data: null, bodyBytes: 0 }
  }

  const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (mediaType === 'application/json') {
    const body = await readCappedText(response, maxBytes, signal)
    return { data: parseMcpJson(body.text), bodyBytes: body.bodyBytes }
  }
  if (mediaType !== 'text/event-stream') {
    await response.body?.cancel()
    throw new Error('MCP_INVALID_MEDIA: The server did not return JSON or an event stream.')
  }

  let pending = ''
  let dataLines: string[] = []
  let message: object | undefined
  let scanned = 0
  const lineBreak = /\r\n|\r|\n/g
  const body = await readCappedText(response, maxBytes, signal, (chunk, done) => {
    pending += chunk
    let consumed = 0
    lineBreak.lastIndex = scanned
    for (let match = lineBreak.exec(pending); match; match = lineBreak.exec(pending)) {
      // A CR at the end of a chunk may still be the start of CRLF.
      if (!done && match[0] === '\r' && lineBreak.lastIndex === pending.length) break
      const line = pending.slice(consumed, match.index)
      consumed = lineBreak.lastIndex
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
      else if (line === 'data') dataLines.push('')
      if (!line && dataLines.length) {
        const event = dataLines.join('\n')
        dataLines = []
        if (event) {
          const parsed = parseMcpJson(event)
          if (parsed && typeof parsed === 'object' && 'id' in parsed &&
              parsed.id === responseId && !('method' in parsed)) {
            message = parsed
            return true
          }
        }
      }
    }
    pending = pending.slice(consumed)
    scanned = !done && pending.endsWith('\r') ? pending.length - 1 : pending.length
    return false
  })

  if (!message) {
    throw new Error('MCP_RESPONSE_MISSING: The event stream did not contain the matching response.')
  }
  return { data: message, bodyBytes: body.bodyBytes }
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined)
    return Promise.reject(signal.reason ?? new Error('Request aborted.'))
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      cleanup()
      reject(signal.reason ?? new Error('Request aborted.'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      }
    )
  })
}

function createPinnedAgent(addresses: readonly { address: string }[]): Agent {
  return new Agent({
    connect: {
      lookup: createPinnedLookup(addresses.map((address) => address.address)),
    },
  })
}

export class UniversalConnectorHttpClient {
  constructor(
    private readonly resolver?: UrlResolver,
    private readonly transport: PinnedTransport = defaultPinnedTransport
  ) {}

  /**
   * Observability wrapper around the transport.
   *
   * Logs failures and rethrows/returns them untouched — it never converts a failure into a
   * success, and never swallows an error. Callers see exactly what they saw before.
   */
  async fetchUrl<T = any>(
    url: string,
    options: UconnectorFetchOptions = {}
  ): Promise<UconnectorFetchResult<T>> {
    const startedAt = Date.now()
    const method = options.method ?? 'GET'
    try {
      const result = await this.executeFetch<T>(url, options)
      if (!result.ok) {
        logUpstreamFailure({
          status: result.status,
          method,
          // `result.url` echoes back what the runtime resolved, but it is empty for some
          // responses; fall back to the URL we asked for so the log always names a target.
          url: result.url || url,
          context: options.logContext,
          detail: options.mcp ? undefined
            : typeof result.data === 'string' ? result.data : safeJsonSnippet(result.data),
          durationMs: Date.now() - startedAt,
          auth: options.auth,
        })
      }
      return result
    } catch (error) {
      // Transport-level failure: DNS, TLS, timeout, redirect/size guard. Previously invisible.
      logUpstreamFailure({
        status: null,
        method,
        url,
        context: options.logContext,
        detail: options.mcp ? undefined : error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startedAt,
        auth: options.auth,
      })
      if (error instanceof Error && redactKnownCredential(error.message, options.auth) !== error.message) {
        const safeError = new Error(redactKnownCredential(error.message, options.auth)) as Error & { code?: unknown }
        safeError.name = error.name
        safeError.code = (error as Error & { code?: unknown }).code
        throw safeError
      }
      throw error
    }
  }

  private async executeFetch<T = any>(
    url: string,
    options: UconnectorFetchOptions = {}
  ): Promise<UconnectorFetchResult<T>> {
    const timeoutMs = options.timeoutMs ?? 10000
    const maxBytes = options.maxBytes ?? 1_000_000
    const maxRedirects = options.maxRedirects ?? 3
    const method = options.method ?? 'GET'
    const body = typeof options.body === 'undefined' ? undefined : JSON.stringify(options.body)
    const timeout = createTimeout(timeoutMs, options.signal)
    try {
      const initial = await awaitWithSignal(
        resolveSafeHttpUrl(url, 'URL', this.resolver),
        timeout.signal
      )
      let current = initial

      for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
        const sameOriginAsInitial = current.url.origin === initial.url.origin
        const requestUrl = sameOriginAsInitial
          ? applyQueryAuth(current.url, options.auth)
          : removeQueryAuth(current.url, options.auth)
        const agent = createPinnedAgent(current.addresses)
        let next: typeof current | null = null
        let agentDestroyed = false
        try {
          const headers = buildHeaders(
            sameOriginAsInitial ? options.auth : undefined,
            Boolean(body),
            sameOriginAsInitial ? options.headers : {}
          )
          if (options.mcp) {
            if (Object.hasOwn(headers, 'host') || Object.hasOwn(headers, 'proxy-authorization')) {
              throw new Error('MCP_INVALID_HEADERS: MCP uses the configured endpoint host.')
            }
            if (options.mcp.authorize) {
              await awaitWithSignal(options.mcp.authorize(), timeout.signal)
            }
          }
          const response = await this.transport(requestUrl, {
            method,
            headers,
            body,
            redirect: 'manual',
            signal: timeout.signal,
            dispatcher: agent,
          })

          if (response.status >= 300 && response.status < 400) {
            if (options.mcp) {
              await response.body?.cancel()
              throw new Error('MCP_REDIRECT_BLOCKED: The MCP endpoint redirected the request.')
            }
            if (method !== 'GET') {
              await response.body?.cancel()
              throw new Error('Provider mutation redirects are not followed automatically')
            }

            const location = response.headers.get('location')
            if (location) {
              if (redirectCount === maxRedirects) {
                await response.body?.cancel()
                throw new Error('Too many redirects')
              }
              await response.body?.cancel()
              next = await awaitWithSignal(
                resolveSafeHttpUrl(new URL(location, current.url), 'Redirect URL', this.resolver),
                timeout.signal
              )
            }
          }

          if (next) {
            current = next
            continue
          }

          const contentType = response.headers.get('content-type')
          if (options.mcp) {
            const result = await readMcpResponse(
              response, maxBytes, timeout.signal, options.mcp.responseId
            )
            return {
              status: response.status,
              ok: response.ok,
              url: redactAuthUrl(response.url, options.auth),
              contentType,
              bodyBytes: result.bodyBytes,
              data: result.data as T,
              mcpSessionId: response.headers.get('mcp-session-id'),
            }
          }

          const responseBody = await readCappedText(response, maxBytes, timeout.signal)
          const data = parseBody(responseBody.text, contentType, !response.ok)
          return {
            status: response.status,
            ok: response.ok,
            url: redactAuthUrl(response.url, options.auth),
            contentType,
            bodyBytes: responseBody.bodyBytes,
            data: (response.ok ? data : redactUconnectorCredentialFromData(data, options.auth)) as T,
          }
        } catch (error) {
          agentDestroyed = true
          await agent.destroy(error instanceof Error ? error : new Error(String(error)))
          throw error
        } finally {
          if (!agentDestroyed) await agent.close()
        }
      }

      throw new Error('Request failed before response')
    } finally {
      timeout.clear()
    }
  }

  async fetchPath<T = any>(
    baseUrl: string,
    path: string,
    options: UconnectorFetchOptions = {}
  ): Promise<UconnectorFetchResult<T>> {
    return this.fetchUrl<T>(joinBasePath(baseUrl, path), options)
  }

  async requestPath<T = any>(
    baseUrl: string,
    path: string,
    options: UconnectorFetchOptions
  ): Promise<UconnectorFetchResult<T>> {
    return this.fetchPath<T>(baseUrl, path, options)
  }
}

export const universalConnectorHttpClient = new UniversalConnectorHttpClient()
