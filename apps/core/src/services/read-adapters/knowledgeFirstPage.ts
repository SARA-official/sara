// The bridge owns the clock. Only the original, still-awaited SDK read can
// spend its remaining time on the same paused first page. No guest token or
// second broker request is involved. Signed pages and explicit resumes pass through.
import { AsyncLocalStorage } from 'node:async_hooks'
import { currentChatRead, withChatRead } from '../../observability/logolytics'
import { getAiEmployeeChatRuntimeLimits } from '../../config/chatRuntimeLimits'
import { ReadAdapterRequestError, runReadAdapterWithDeadline, type ReadAdapterDeadlineRead, type ReadAdapterResult } from './ReadAdapter'

type Window = { signal: AbortSignal; startedAt: number; deadline: number; revalidate: () => Promise<void> }
const active = new AsyncLocalStorage<Window>()

export function withKnowledgeFirstPage<T>(window: Window, dispatch: () => Promise<T>) {
  return active.run(window, dispatch)
}

type Attempt = Parameters<typeof runReadAdapterWithDeadline<Record<string, unknown>>>[0]

export async function readKnowledgeFirstPage(input: Attempt) {
  const window = active.getStore()
  const position = input.continuation
  if (!window || !position || position.pending || position.restarting) return runReadAdapterWithDeadline(input)

  // Reserve the measured bridge and broker setup time for returning the page.
  const returnBy = window.deadline - (performance.now() - window.startedAt)
  const signal = input.signal && input.signal !== window.signal
    ? AbortSignal.any([input.signal, window.signal]) : window.signal
  let pending: ReadAdapterDeadlineRead<Record<string, unknown>> | undefined
  const attempt = { ...position, retain(read: NonNullable<typeof pending>) { pending = read } }
  const first = await runReadAdapterWithDeadline({ ...input, signal, continuation: attempt })
  if (attempt.restarting) position.restarting = true
  if (!pending) return first
  const remaining = () => Math.min(input.timeoutMs, Math.floor(returnBy - performance.now()))
  try {
    signal.throwIfAborted()
    // A digest can already be running. Rejoin its promise only. Never refetch or
    // consume a signed source page on the user's behalf.
    const runningDigest = input.emptyResult.meta.query_shape === 'current_state.deadline_unserved'
    if ((pending.demand || runningDigest) && first.meta.continuation.token === position.token &&
        !first.records.length && remaining() > 0) {
      await window.revalidate()
      signal.throwIfAborted()
      const timeoutMs = remaining()
      if (timeoutMs > 0) {
        const resume = { ...position, pending }
        const result = await runReadAdapterWithDeadline({ ...input, signal, timeoutMs, continuation: resume })
        if (resume.restarting) position.restarting = true
        return result
      }
    }
    position.retain(pending)
    return first
  } catch (error) {
    pending.demand?.controller.abort(error)
    throw error
  }
}

const filled = new AsyncLocalStorage<true>()

/** A read the model called directly. A program keeps its own wall time and its pages. */
export function withFilledPages<T>(dispatch: () => Promise<T>) {
  return filled.run(true, dispatch)
}
export const readsFilledPages = () => filled.getStore() === true

/**
 * Wait for the first filled page. An empty page at the time limit cost a whole model round that only
 * said "continue" while the read finished in the background. The user's stop ends the wait at once.
 * A read whose statements stop moving ends with its reason, before the no-progress watchdog ends the turn.
 */
export async function readFilledPage(input: Attempt & {
  readAt: (signal: AbortSignal, cursor: string) => Promise<ReadAdapterResult<Record<string, unknown>>>
}): Promise<ReadAdapterResult<Record<string, unknown>>> {
  const { readAt, continuation: position, ...attempt } = input
  const startedAt = performance.now()
  const waitWhileProgressMs = getAiEmployeeChatRuntimeLimits().noProgressAbortMs / 2
  const elapsed = () => Math.round((performance.now() - startedAt) / 1000)
  let read = input.read
  let continuation = position && { ...position, restarting: false }
  let cursor = position?.token
  let restarted = false
  const identity = currentChatRead()
  for (let retry = 0; ; retry++) {
    // A restarted transaction is another attempt at this page. Rejoining a live promise above is not.
    const run = () => runReadAdapterWithDeadline({ ...attempt, read, continuation, waitWhileProgressMs })
    const page = await (identity && retry
      ? withChatRead({ ...identity, attempt: (identity.attempt ?? 1) + retry }, run)
      : run())
    const token = page.meta.continuation.token
    // A knowledge reader ends its transaction at the limit. Start it again, at the saved order if it
    // stored a new one. The same reader ending empty twice is a failure with a reason, not a page.
    if (position && page.meta.read_outcome?.status === 'deadline' && !page.records.length) {
      const saved = !continuation?.restarting && token && token !== cursor ? token : undefined
      if (!saved && restarted) throw new ReadAdapterRequestError('unavailable',
        `This read ended at its time limit twice, ${elapsed()} s in all, and delivered no record. This establishes neither absence nor coverage. Use narrower selectors or answer without this read and name the gap.`)
      if (saved) {
        cursor = saved
        read = signal => readAt(signal, saved)
      } else restarted = true
      continuation = { ...position, pending: undefined, restarting: false }
      continue
    }
    if (performance.now() - startedAt <= input.timeoutMs) return page
    return { ...page, meta: { ...page.meta, limitations: [...page.meta.limitations, `This read took ${elapsed()} s.`] } }
  }
}
