import { READ_RETRY_BUDGET_MS, isReadRetryPending } from './read-retry'

/**
 * An upper bound on a request, including the awaits that happen before it.
 *
 * A query whose promise never settles is not slow, it is stuck: TanStack Query keeps
 * `isPending` true forever and the screen keeps showing a spinner with nothing behind it. No
 * retry, no error, no way out. A request without a deadline has that failure mode by
 * construction, so the fix is structural rather than a matter of choosing a good timeout.
 *
 * `guard` is the part that is easy to leave out. Binding an `AbortSignal` to `fetch` bounds the
 * network call and nothing else, while a typical API function first awaits something like an auth
 * header — a token refresh that can hang on a phone waking from sleep with a stale session. That
 * await is outside `fetch` and outside the signal, and it produces exactly the same permanent
 * spinner. `guard` races any pre-flight promise against the same deadline so the whole call is
 * bounded, not just its last step.
 */

/**
 * How long a request may take before it is abandoned.
 *
 * Deliberately more generous than the 8 s used for small status probes: this bounds paged list
 * reads over a mobile link, where several seconds is slow but legitimate. The number is not a
 * service-level target and tightening it is not the point — the point is that one exists.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

export interface RequestDeadlineOptions {
  /** The caller's own cancellation, e.g. the signal TanStack Query passes to a `queryFn`. */
  signal?: AbortSignal
  timeoutMs?: number
}

export interface RequestDeadlineContext {
  /** Pass to `fetch`. Aborts on the caller's signal or on the deadline, whichever comes first. */
  signal: AbortSignal
  /**
   * Bound a promise that is not `fetch`.
   *
   * Rejects with the same error the deadline would produce, so an auth refresh that never returns
   * fails the request instead of silently holding it open.
   */
  guard: <T>(work: Promise<T>) => Promise<T>
}

/** Thrown when the deadline expires. Distinct from a cancellation, which is not a failure. */
export class RequestTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RequestTimeoutError'
  }
}

/** The DOM's own cancellation error, so callers can tell "we gave up" from "you navigated away". */
function cancellation(): DOMException {
  return new DOMException('The request was cancelled.', 'AbortError')
}

/**
 * Run `work` under a deadline, cleaning up the timer and listener on every exit path.
 *
 * A caller that has already cancelled never starts the request at all: reaching the network to
 * discover that is a round trip spent on an answer nobody is waiting for.
 */
export async function runWithRequestDeadline<T>(
  options: RequestDeadlineOptions & { timeoutMessage: string },
  work: (context: RequestDeadlineContext) => Promise<T>
): Promise<T> {
  if (options.signal?.aborted) throw cancellation()

  const controller = new AbortController()
  let timedOut = false
  const expire = () => {
    timedOut = true
    controller.abort()
  }
  let timeoutId: ReturnType<typeof setTimeout> = setTimeout(() => {
    // The read is being asked again because Core is restarting (read-retry.ts). The deadline bounds
    // a request that hangs, not that wait: it yields once, for the length of the retry budget, and
    // then holds unconditionally -- so a deadline still always exists.
    if (isReadRetryPending(controller.signal)) {
      timeoutId = setTimeout(expire, READ_RETRY_BUDGET_MS)
      return
    }
    expire()
  }, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)

  const abortFromCaller = () => controller.abort()
  options.signal?.addEventListener('abort', abortFromCaller, { once: true })

  const failure = () =>
    timedOut ? new RequestTimeoutError(options.timeoutMessage) : cancellation()

  try {
    const guard = <V>(promise: Promise<V>): Promise<V> => {
      // Never leaves a rejection unhandled: the race settles on whichever comes first, and the
      // loser's result is discarded rather than thrown into an empty stack.
      const aborted = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) {
          reject(failure())
          return
        }
        controller.signal.addEventListener('abort', () => reject(failure()), { once: true })
      })
      return Promise.race([promise, aborted])
    }

    return await work({ signal: controller.signal, guard })
  } catch (error) {
    // `fetch` reports an aborted request as a bare AbortError, which says nothing about whether
    // the user navigated away or the request ran out of time. The flag knows; the error does not.
    if (timedOut) throw new RequestTimeoutError(options.timeoutMessage)
    throw error
  } finally {
    clearTimeout(timeoutId)
    options.signal?.removeEventListener('abort', abortFromCaller)
  }
}
