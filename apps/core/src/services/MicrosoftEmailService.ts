/**
 * Microsoft Outlook Email Service
 *
 * Handles email operations:
 * - List messages (with filtering)
 * - Get message content
 *
 * Reference: https://learn.microsoft.com/en-us/graph/api/resources/message-overview
 *
 * Created: 2026-02-10
 */

import { setTimeout as retryWait } from 'node:timers/promises'
import { createHash } from 'node:crypto'

import { Client, MiddlewareFactory, RetryHandler, RetryHandlerOptions } from '@microsoft/microsoft-graph-client'

import { providerFetch, ProviderEgressError } from './providerEgress'

// Observability only: credentials remain in the canonical account service. Keep fingerprints,
// never tokens, and capture the account at client creation so refreshes cannot split its counter.
const graphAccountByTokenFingerprint = new Map<string, string>()
const graphInflightByAccount = new Map<string, number>()

export function registerMicrosoftGraphAccount(accessToken: string, accountId: string): void {
  graphAccountByTokenFingerprint.set(createHash('sha256').update(accessToken).digest('hex'), accountId)
}

function microsoftGraphAccount(accessToken: string): string | null {
  return graphAccountByTokenFingerprint.get(createHash('sha256').update(accessToken).digest('hex')) ?? null
}

/** One actual HTTP attempt, including its complete response body; SDK retry waits are separate. */
export const MICROSOFT_GRAPH_REQUEST_TIMEOUT_MS = 30_000
export const MICROSOFT_GRAPH_METADATA_TIMEOUT_MS = 10_000
export const MICROSOFT_GRAPH_GET_MAX_RETRIES = 2

/**
 * Per-attempt deadline for BACKGROUND SYNC reads only (visible runtime setting
 * MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MS). Exchange mailbox latency can exceed the 10 s/30 s
 * interactive deadlines for hours; user-waiting calls keep those and never read this value.
 */
export const MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_DEFAULT_MS = 45_000
export const MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MIN_MS = 5_000
export const MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MAX_MS = 120_000

export function resolveMicrosoftGraphSyncAttemptTimeoutMs(raw: string | undefined = process.env.MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MS): number {
  const value = raw === undefined || raw.trim() === '' ? NaN : Number(raw)
  return Number.isInteger(value) && value >= MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MIN_MS
    && value <= MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MAX_MS ? value : MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_DEFAULT_MS
}

/** Interactive GETs keep a short owner-visible deadline; background sync uses its existing setting. */
export function resolveMicrosoftGraphInteractiveAttemptTimeoutMs(raw: string | undefined = process.env.MICROSOFT_GRAPH_INTERACTIVE_ATTEMPT_TIMEOUT_MS): number {
  const value = raw === undefined || raw.trim() === '' ? NaN : Number(raw)
  return Number.isInteger(value) && value >= 1_000 && value <= MICROSOFT_GRAPH_REQUEST_TIMEOUT_MS
    ? value : MICROSOFT_GRAPH_METADATA_TIMEOUT_MS
}

function graphEndpoint(request: RequestInfo | URL): string {
  try {
    const url = new URL(typeof request === 'string' ? request : request instanceof URL ? request.href : request.url)
    const path = url.pathname.replace(/\([^)]*\)/g, '(:id)')
      .replace(/\/(messages|mailFolders|calendars|events|users|attachments|contacts|contactFolders)\/[^/]+/g, '/$1/:id')
    return `${url.origin}${path}`
  } catch { return '[invalid Graph endpoint]' }
}

function graphCause(error: unknown, seen = new Set<unknown>()): { name: string; code?: string; cause?: any } {
  if (!error || typeof error !== 'object') return { name: 'UnknownError' }
  if (seen.has(error)) return { name: 'CircularErrorCause' }
  seen.add(error)
  const input = error as { name?: unknown; code?: unknown; cause?: unknown }
  const name = typeof input.name === 'string' && /^[A-Za-z]*Error$/.test(input.name) ? input.name : 'Error'
  const code = typeof input.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(input.code) ? input.code : undefined
  return { name, ...(code ? { code } : {}), ...(input.cause ? { cause: graphCause(input.cause, seen) } : {}) }
}

class MicrosoftGraphRequestError extends Error {
  constructor(readonly endpoint: string, readonly timeoutMs: number, operation: string, error: unknown) {
    const cause = graphCause(error)
    const names: string[] = []
    for (let current: typeof cause | undefined = cause; current; current = current.cause)
      names.push(current.code || current.name)
    super(`Microsoft Graph request ${operation} (${timeoutMs}ms/${timeoutMs / 1000}s); endpoint=${endpoint}; cause=${names.join('>')}`, { cause })
    this.name = operation === 'timed out' ? 'MicrosoftGraphRequestTimeoutError' : 'MicrosoftGraphRequestError'
  }
  // Graph reconstructs errors, but retains this sanitized representation in GraphError.body.
  toString(): string {
    return JSON.stringify({ name: this.name, message: this.message, endpoint: this.endpoint, timeoutMs: this.timeoutMs, cause: this.cause })
  }
}

async function graphAttempt(input: {
  request: RequestInfo | URL; options?: RequestInit; timeoutMs?: number; accountId?: string | null;
  deadlineClass?: 'background' | 'interactive';
  transport?: (request: RequestInfo | URL, options: RequestInit) => Promise<Response>
}): Promise<Response> {
  const timeoutMs = Math.min(input.timeoutMs ?? MICROSOFT_GRAPH_REQUEST_TIMEOUT_MS, MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MAX_MS)
  const controller = new AbortController()
  const callerSignals = [input.options?.signal, input.request instanceof Request ? input.request.signal : undefined]
    .filter((signal): signal is AbortSignal => Boolean(signal))
  const signal = AbortSignal.any([...callerSignals, controller.signal])
  const timer = setTimeout(() => controller.abort(new DOMException('Graph request deadline reached', 'TimeoutError')), timeoutMs)
  let onAbort!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  const accountId = input.accountId ?? null
  const startedAt = new Date().toISOString()
  const startedMs = performance.now()
  const inflight = accountId ? (graphInflightByAccount.get(accountId) ?? 0) + 1 : null
  if (accountId) graphInflightByAccount.set(accountId, inflight!)
  let status: number | 'timeout' | 'error' = 'error'
  let requestId: string | null = null
  let retryAfter: string | null = null
  try {
    const read = async () => {
      if (signal.aborted) throw signal.reason
      // Do not mutate the SDK context: its retries/redirects must not inherit this attempt's signal.
      const response = await (input.transport || fetch)(input.request, { ...input.options, signal })
      status = response.status
      requestId = response.headers.get('request-id')
      retryAfter = response.headers.get('retry-after')
      const noBody = input.options?.method?.toUpperCase() === 'HEAD' || [204, 205, 304].includes(response.status) || !response.body
      const body = noBody ? null : await response.arrayBuffer()
      const buffered = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
      // RedirectHandler uses response.url when deciding whether authorization must be removed.
      Object.defineProperties(buffered, { url: { value: response.url }, type: { value: response.type }, redirected: { value: response.redirected } })
      return buffered
    }
    return await Promise.race([read(), aborted])
  } catch (error) {
    const timedOut = controller.signal.aborted || (error as any)?.code === 'PROVIDER_EGRESS_TIMEOUT'
    status = timedOut || (signal.aborted && signal.reason?.name === 'TimeoutError') ? 'timeout' : 'error'
    throw new MicrosoftGraphRequestError(graphEndpoint(input.request), timeoutMs,
      timedOut ? 'timed out' : callerSignals.some(signal => signal.aborted) ? 'aborted by caller' : 'failed', error)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
    if (accountId) {
      const remaining = (graphInflightByAccount.get(accountId) ?? 1) - 1
      if (remaining > 0) graphInflightByAccount.set(accountId, remaining)
      else graphInflightByAccount.delete(accountId)
    }
    // One JSON line per physical attempt, including body reads and all failure exits.
    // Core/worker timelines must be combined by ts+ms; this counter is explicitly process-local.
    console.info('GRAPH_REQUEST ' + JSON.stringify({
      ts: startedAt, account_id: accountId, method: graphMethod(input.request, input.options),
      endpoint: graphEndpoint(input.request), status, ms: Math.round(performance.now() - startedMs),
      request_id: requestId, inflight_for_account: inflight, retry_after: retryAfter,
      process_id: process.pid, inflight_scope: 'process',
      deadline_class: input.deadlineClass ?? 'interactive', timeout_ms: timeoutMs,
    }))
  }
}

function graphMethod(request: RequestInfo | URL, options?: RequestInit): string {
  return (options?.method ?? (request instanceof Request ? request.method : 'GET')).toUpperCase()
}

async function graphRequest(input: Parameters<typeof graphAttempt>[0] & { deadlineAt?: number; syncDeadline?: boolean }): Promise<Response> {
  const method = graphMethod(input.request, input.options)
  const endpoint = graphEndpoint(input.request)
  const signals = [input.options?.signal, input.request instanceof Request ? input.request.signal : undefined]
    .filter((signal): signal is AbortSignal => !!signal)
  const signal = AbortSignal.any(signals)
  const maxRetries = method === 'GET' ? MICROSOFT_GRAPH_GET_MAX_RETRIES : 0
  for (let attempt = 0; ; attempt++) {
    let response: Response | undefined
    let failure: unknown
    const remaining = input.deadlineAt === undefined ? Infinity : input.deadlineAt - Date.now()
    if (remaining <= 0) throw new MicrosoftGraphRequestError(endpoint, 0, 'timed out', new DOMException('Read deadline reached', 'TimeoutError'))
    // Explicit background budgets retain their existing owner. The interactive setting is read-only;
    // mutation deadlines/retries and send ambiguity handling are unchanged.
    const timeoutMs = Math.min(remaining, input.timeoutMs ?? MICROSOFT_GRAPH_REQUEST_TIMEOUT_MS,
      input.syncDeadline ? MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MAX_MS
        : method === 'GET' ? resolveMicrosoftGraphInteractiveAttemptTimeoutMs() : MICROSOFT_GRAPH_REQUEST_TIMEOUT_MS)
    try {
      response = await graphAttempt({ ...input, timeoutMs,
        deadlineClass: input.syncDeadline ? 'background' : 'interactive' })
    } catch (error) {
      if (!(error instanceof MicrosoftGraphRequestError) || error.name !== 'MicrosoftGraphRequestTimeoutError' || signal.aborted) throw error
      failure = error
    }
    const retryable = !!failure || !!response && [502, 503, 504].includes(response.status)
    const header = response?.headers.get('retry-after')
    const seconds = header === null || header === undefined ? NaN : Number(header)
    const retryAfterMs = Number.isFinite(seconds) ? Math.max(0, seconds * 1000)
      : header && Number.isFinite(Date.parse(header)) ? Math.max(0, Date.parse(header) - Date.now()) : null
    const delayMs = retryAfterMs ?? (attempt + 1) * 1000
    if (!retryable || attempt >= maxRetries || (input.deadlineAt !== undefined && Date.now() + delayMs >= input.deadlineAt)) {
      if (failure) throw failure
      // Keep the HTTP status in the folded sync error instead of Graph's empty “UnknownError”.
      if (method === 'GET' && response!.status >= 500) throw new MicrosoftGraphRequestError(endpoint, timeoutMs,
        `failed with HTTP ${response!.status}`, { name: 'Error', code: 'MICROSOFT_GRAPH_TRANSIENT_HTTP' })
      return response!
    }
    console.warn('MICROSOFT_GRAPH_GET_RETRY', { provider: 'microsoft', endpoint,
      status: response?.status ?? 'TIMEOUT', attempt: attempt + 1, next_attempt: attempt + 2,
      max_attempts: maxRetries + 1, delay_ms: delayMs, timeout_ms: timeoutMs })
    await retryWait(delayMs, undefined, { signal })
  }
}

/** Keep SDK auth/redirect/telemetry and throttling retries; GET 5xx retries have one owner. */
export function createMicrosoftGraphClient(accessToken: string, options: { deadlineMs?: number } = {}): Client {
  const accountId = microsoftGraphAccount(accessToken)
  const deadlineMs = options.deadlineMs === undefined ? undefined
    : Math.min(MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MAX_MS, Math.max(MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MIN_MS, Math.floor(options.deadlineMs)))
  const middleware = MiddlewareFactory.getDefaultMiddlewareChain({ getAccessToken: async () => accessToken })
  const retryIndex = middleware.findIndex(handler => handler instanceof RetryHandler)
  if (retryIndex >= 0) middleware[retryIndex] = new RetryHandler(new RetryHandlerOptions(undefined, undefined,
    (_delay, _attempt, request, options, response) => !(graphMethod(request, options) === 'GET' && [503, 504].includes(response.status))))
  middleware[middleware.length - 1] = { execute: async context => {
    context.response = await graphRequest({ request: context.request, options: context.options as RequestInit, accountId,
      ...(deadlineMs === undefined ? {} : { timeoutMs: deadlineMs, syncDeadline: true }) })
  } }
  return Client.initWithMiddleware({ middleware })
}

/** SDK transport only: callers retain canonical authorization and acquisition ownership. */
export function createProtectedMicrosoftMailClient(input: {
  accessToken: string
  tenantId: string
  messageId: string
  attachmentId?: string
  maxBytes: number
  deadlineAt: number
}): Client {
  const accountId = microsoftGraphAccount(input.accessToken)
  const messagePath = `/v1.0/me/messages/${encodeURIComponent(input.messageId)}`
  const attachmentPath = input.attachmentId
    ? `${messagePath}/attachments/${encodeURIComponent(input.attachmentId)}`
    : null
  return Client.initWithMiddleware({
    middleware: [
      {
        execute: async (context) => {
          if (typeof context.request !== 'string')
            throw new ProviderEgressError('Invalid Microsoft mail request')
          const url = new URL(context.request)
          const sameMessage = attachmentPath
            ? url.pathname === attachmentPath || url.pathname === `${attachmentPath}/$value`
            : url.pathname === messagePath || url.pathname === `${messagePath}/attachments`
          const exactFolder =
            !attachmentPath && /^\/v1\.0\/me\/mailFolders\/[^/]+$/u.test(url.pathname)
          if (!sameMessage && !exactFolder)
            throw new ProviderEgressError('Microsoft mail request target changed')
          const remainingMs = input.deadlineAt - Date.now()
          if (remainingMs <= 0)
            throw new ProviderEgressError('Microsoft mail read budget exhausted')
          const headers = new Headers(context.options?.headers as HeadersInit)
          headers.set('authorization', `Bearer ${input.accessToken}`)
          const timeoutMs = Math.min(remainingMs, MICROSOFT_GRAPH_REQUEST_TIMEOUT_MS)
          context.response = await graphRequest({ request: context.request, timeoutMs, deadlineAt: input.deadlineAt, accountId,
            options: { ...context.options, headers, method: context.options?.method || 'GET' } as RequestInit,
            transport: (request, options) => providerFetch(String(request), options, {
              tenantId: input.tenantId, serverPurpose: 'microsoft_mail_read', timeoutMs,
              maxBytes: input.maxBytes, maxRedirects: 0,
            }),
          })
        },
      },
    ],
  })
}

export interface OutlookMessage {
  id: string
  conversationId: string
  receivedDateTime?: string
  sentDateTime?: string
  subject?: string
  from?: OutlookRecipient
  toRecipients?: OutlookRecipient[]
  ccRecipients?: OutlookRecipient[]
  bccRecipients?: OutlookRecipient[]
  body?: OutlookItemBody
  attachments?: OutlookAttachment[]
  importance?: 'low' | 'normal' | 'high'
  isDraft?: boolean
}

export interface OutlookRecipient {
  emailAddress?: {
    address?: string
    name?: string
  }
}

export interface OutlookItemBody {
  contentType: string
  content: string
}

export interface OutlookAttachment {
  id: string
  name: string
  size: number
  isInline: boolean
}

export interface OutlookMessageListResponse {
  value?: OutlookMessage[]
  '@odata.nextLink'?: string
}

export class MicrosoftEmailService {
  constructor() {
    // Graph client will be initialized with access token
  }

  /**
   * Set OAuth credentials for the service
   *
   * @param accessToken - Valid access token
   */
  private setCredentials(accessToken: string): Client {
    return createMicrosoftGraphClient(accessToken)
  }

  /**
   * List messages from Outlook
   *
   * @param accessToken - Valid access token
   * @param options - Query options
   * @returns Array of messages
   */
  async listMessages(
    accessToken: string,
    options: {
      maxResults?: number
      skip?: number
      top?: number
      filter?: string
      select?: string[]
    } = {}
  ): Promise<OutlookMessageListResponse> {
    try {
      const graphClient = this.setCredentials(accessToken)

      const select =
        options.select?.join(',') ||
        [
          'id',
          'conversationId',
          'receivedDateTime',
          'sentDateTime',
          'subject',
          'from',
          'toRecipients',
          'ccRecipients',
          'body',
          'attachments',
          'importance',
          'isDraft',
        ].join(',')

      let request = graphClient
        .api('/me/messages')
        .top(options.top || options.maxResults || 100)
        .skip(options.skip || 0)
        .select(select)
      if (options.filter) request = request.filter(options.filter)

      const response = await request.get()

      console.log(
        '[MicrosoftEmailService] Fetched ' +
          (response.value?.length || 0) +
          ' messages from Outlook'
      )
      return response
    } catch (error) {
      console.error('[MicrosoftEmailService] Error listing messages:', error)
      throw new Error('Failed to list messages')
    }
  }

  /**
   * Get a single message with full content
   *
   * @param accessToken - Valid access token
   * @param messageId - Outlook message ID
   * @returns Full message
   */
  async getMessage(accessToken: string, messageId: string): Promise<OutlookMessage> {
    try {
      const graphClient = this.setCredentials(accessToken)
      const response = await graphClient.api(`/me/messages/${messageId}`).get()

      console.log('[MicrosoftEmailService] Fetched message: ' + messageId)
      return response
    } catch (error) {
      console.error('[MicrosoftEmailService] Error getting message:', error)
      throw new Error('Failed to get message')
    }
  }

  /**
   * Validate access token
   *
   * @param accessToken - Access token to validate
   * @returns True if token is valid
   */
  async validateAccess(accessToken: string): Promise<boolean> {
    try {
      const graphClient = this.setCredentials(accessToken)
      await graphClient.api('/me/messages').top(1).get()
      return true
    } catch {
      return false
    }
  }
}

export const microsoftEmailService = new MicrosoftEmailService()
