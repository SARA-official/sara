/**
 * The one retry policy for reads.
 *
 * When Core restarts it is gone for 13-34 s and answers 502/503 or refuses the connection. A read
 * that lands in that window is not a failed read, it is an early one: asked again a few seconds
 * later it succeeds. So an idempotent read (GET/HEAD) to this app's API that meets a transient
 * transport failure is asked again -- after 1 s, 2 s, 4 s, 8 s and then every 8 s -- until about
 * 90 s have passed. Only then does the caller see the failure, and its existing error state with
 * its existing retry button appears.
 *
 * The policy sits on the transport rather than in each query because that is the only place that
 * knows the status. The app reads through several hundred direct `fetch` calls whose errors
 * mostly drop the status, and through contexts that are not on TanStack Query at all. While the
 * transport waits, the caller's promise is simply still pending: a query keeps its cached rows on
 * screen, a first load keeps its skeleton, and nothing flips to an error between attempts.
 *
 * What is never asked again here: any write (POST/PUT/PATCH/DELETE -- a repeated write could apply
 * twice), any 4xx (an answer, not an outage -- 401 and 403 reach their handling at once), a 500
 * (the server answered), and a response that arrived at all with any other status.
 */

/**
 * Total time spent asking before the failure is surfaced. A real Demo publish kept Core on 502 for
 * about 63 s (measured 2026-10-08), so the first value of 40 s was too short.
 */
export const READ_RETRY_BUDGET_MS = 90_000

/** Wait before retry 1, 2, 3, 4; every later retry waits as long as the last entry. */
export const READ_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000]

/** A proxy in front of a server that is restarting: bad gateway, unavailable, gateway timeout. */
export function isTransientReadStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504
}

/**
 * `fetch` rejects with a TypeError when no response arrived at all (refused, reset, DNS, offline).
 * A cancellation is an AbortError and is never a failure to ask again.
 */
export function isTransientReadError(error: unknown): boolean {
  return error instanceof TypeError
}

/** The wait before retry number `retryIndex` (0-based). */
export function readRetryDelay(retryIndex: number): number {
  const index = Math.max(0, Math.min(Math.trunc(retryIndex), READ_RETRY_DELAYS_MS.length - 1))
  return READ_RETRY_DELAYS_MS[index]!
}

/**
 * The wait before the next attempt, or null when the budget is spent.
 *
 * `elapsedMs` is the time already spent on this read (attempts plus waits). Another attempt is
 * made only if it can start inside the budget.
 */
export function nextReadRetryDelay(retryIndex: number, elapsedMs: number): number | null {
  const delay = readRetryDelay(retryIndex)
  return elapsedMs + delay < READ_RETRY_BUDGET_MS ? delay : null
}

/** Reads only. A request without a method is a GET. */
export function isRetryableReadMethod(method: string | undefined | null): boolean {
  const normalized = (method ?? 'GET').toUpperCase()
  return normalized === 'GET' || normalized === 'HEAD'
}

/** The client-side request deadline expired (`request-deadline.ts`): the server never answered. */
export function isRequestTimeout(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'RequestTimeoutError'
}

/**
 * Query-level complement for a read that hung until its own 15 s deadline.
 *
 * A hung request has no status for the transport to see, so the query asks once more.
 */
export function retryHungRead(failureCount: number, error: unknown): boolean {
  return isRequestTimeout(error) && failureCount < 1
}

let budgetSpentAt = Number.NEGATIVE_INFINITY

/**
 * True right after the transport gave up on a read. A query must not start a second full cycle on
 * top of the first, and most errors no longer carry the status that would tell it so.
 */
export function readRetryBudgetJustSpent(now: number = Date.now()): boolean {
  return now - budgetSpentAt < 3_000
}

/**
 * The QueryClient default for `retry`.
 *
 * Transient transport failures were already waited out below, so they are not multiplied here. A
 * known 4xx is an answer and is never asked again. Everything else keeps the single retry this
 * app has always had.
 */
export function defaultQueryRetry(failureCount: number, error: unknown): boolean {
  if (isRequestTimeout(error)) return retryHungRead(failureCount, error)
  if (readRetryBudgetJustSpent()) return false
  const status = (error as { status?: unknown } | null)?.status
  if (typeof status === 'number' && status >= 400 && status < 500) return false
  return failureCount < 1
}

const pendingSignals = new WeakSet<AbortSignal>()

/**
 * True while the read bound to `signal` is being asked again. The per-request deadline uses this
 * to yield to the retry budget instead of cutting a restart wait short at 15 s.
 */
export function isReadRetryPending(signal: AbortSignal): boolean {
  return pendingSignals.has(signal)
}

export interface ReadRetryEnvironment {
  now: () => number
  /** Resolves after `ms`; rejects with the abort reason if `signal` aborts first. */
  wait: (ms: number, signal?: AbortSignal | null) => Promise<void>
  /** Resolves once the tab is visible and the browser reports a connection. Not budgeted. */
  whenUsable: (signal?: AbortSignal | null) => Promise<void>
  /** Whether this request is a read to this app's API. */
  isApiRead: (input: RequestInfo | URL, init?: RequestInit) => boolean
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The request was cancelled.', 'AbortError')
}

function browserWait(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortReason(signal!))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function browserUsable(): boolean {
  return document.visibilityState !== 'hidden' && navigator.onLine !== false
}

/** A hidden tab does not ask, and an offline browser waits for `online` rather than for a timer. */
function browserWhenUsable(signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal))
      return
    }
    if (browserUsable()) {
      resolve()
      return
    }
    const cleanup = () => {
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('online', check)
      signal?.removeEventListener('abort', onAbort)
    }
    const check = () => {
      if (!browserUsable()) return
      cleanup()
      resolve()
    }
    const onAbort = () => {
      cleanup()
      reject(abortReason(signal!))
    }
    document.addEventListener('visibilitychange', check)
    window.addEventListener('online', check)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function browserIsCoreApi(input: RequestInfo | URL): boolean {
  const request = typeof Request !== 'undefined' && input instanceof Request ? input : null
  try {
    const url = new URL(request ? request.url : String(input), window.location.href)
    if (url.origin !== window.location.origin) {
      // Local development serves the API on the port next to the web app (see api-config.ts).
      const localApi =
        window.location.port === '3000' &&
        url.hostname === window.location.hostname &&
        url.port === '3001'
      if (!localApi) return false
    }
    return url.pathname.startsWith('/api/')
  } catch {
    return false
  }
}

function browserIsApiRead(input: RequestInfo | URL, init?: RequestInit): boolean {
  const request = typeof Request !== 'undefined' && input instanceof Request ? input : null
  if (!isRetryableReadMethod(init?.method ?? request?.method) || !browserIsCoreApi(input)) return false
  // A stream is not a read that can be asked again; its owner reconnects on its own terms.
  const accept = new Headers(init?.headers ?? request?.headers).get('accept') ?? ''
  return !accept.includes('text/event-stream')
}

const browserEnvironment: ReadRetryEnvironment = {
  now: () => Date.now(),
  wait: browserWait,
  whenUsable: browserWhenUsable,
  isApiRead: browserIsApiRead,
}

/** Wrap a `fetch` so reads to the API follow the policy above. Everything else passes through. */
export function withReadRetry(
  baseFetch: typeof fetch,
  environment: ReadRetryEnvironment = browserEnvironment
): typeof fetch {
  const fetchWithReadRetry = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    if (!environment.isApiRead(input, init)) return baseFetch(input, init)

    const signal =
      init?.signal ??
      (typeof Request !== 'undefined' && input instanceof Request ? input.signal : null)
    let elapsedMs = 0
    let retryIndex = 0

    try {
      for (;;) {
        const startedAt = environment.now()
        let response: Response | null = null
        let failure: unknown = null
        try {
          response = await baseFetch(input, init)
        } catch (error) {
          if (signal?.aborted || !isTransientReadError(error)) throw error
          failure = error
        }
        elapsedMs += environment.now() - startedAt
        if (response && !isTransientReadStatus(response.status)) return response

        const delay = nextReadRetryDelay(retryIndex, elapsedMs)
        if (delay === null) {
          budgetSpentAt = Date.now()
          if (response) return response
          throw failure
        }

        if (signal) pendingSignals.add(signal)
        // The superseded answer is never read; release its connection.
        void response?.body?.cancel().catch(() => undefined)
        await environment.wait(delay, signal)
        elapsedMs += delay
        await environment.whenUsable(signal)
        retryIndex += 1
      }
    } finally {
      if (signal) pendingSignals.delete(signal)
    }
  }
  return fetchWithReadRetry as typeof fetch
}

const INSTALLED = Symbol.for('sara.read-retry.installed')
export const API_TRANSPORT_FAILURE_EVENT = 'sara:api-transport-failure'

/** Core answered that the sign-in behind this browser's token has ended. */
export const SESSION_ENDED_EVENT = 'sara:session-ended'

export function notifyApiTransportFailure(): void {
  window.dispatchEvent(new Event(API_TRANSPORT_FAILURE_EVENT))
}

/**
 * Put the policy under every `fetch` in the browser, once. Not on the server (the Core proxy has
 * its own handling) and not under test (a test's transport double must answer exactly once).
 */
export function installReadRetry(): void {
  if (typeof window === 'undefined' || process.env.NODE_ENV === 'test') return
  const host = window as unknown as Record<symbol, unknown>
  if (host[INSTALLED]) return
  host[INSTALLED] = true
  const baseFetch = window.fetch.bind(window)
  // Report the wire outcome before a read retry or a stream resume can hide it from the shell.
  window.fetch = withReadRetry(async (input, init) => {
    if (!browserIsCoreApi(input)) return baseFetch(input, init)
    const signal = init?.signal ?? (input instanceof Request ? input.signal : null)
    try {
      const response = await baseFetch(input, init)
      if (!signal?.aborted && isTransientReadStatus(response.status)) notifyApiTransportFailure()
      if (response.headers.get('x-sara-session') === 'ended') window.dispatchEvent(new Event(SESSION_ENDED_EVENT))
      return response
    } catch (error) {
      if (!signal?.aborted && isTransientReadError(error)) notifyApiTransportFailure()
      throw error
    }
  })
}
