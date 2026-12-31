/** Runs only on the existing background worker, outside the heartbeat tick/dispatch path. */
export function startProcessOverviewRefresh(input: {
  heartbeatEnabled: boolean
  ownsHeartbeatQueue: boolean
  intervalMs: number
  refresh(signal: AbortSignal): Promise<void>
}): { stop(): Promise<void> } {
  if (!input.heartbeatEnabled || !input.ownsHeartbeatQueue) {
    return { stop: async () => undefined }
  }
  if (!Number.isSafeInteger(input.intervalMs) || input.intervalMs <= 0) {
    throw new RangeError('Process overview refresh interval must be positive.')
  }
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending: Promise<void>
  const run = async () => {
    const startedAt = Date.now()
    const controller = new AbortController()
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      const timeout = new Promise<void>((resolve) => {
        deadline = setTimeout(() => {
          controller.abort()
          resolve()
        }, input.intervalMs)
        deadline.unref()
      })
      await Promise.race([timeout, input.refresh(controller.signal)])
    } catch {
      if (!controller.signal.aborted) {
        // The previous saved representation survives; never log source data or SQL.
        console.warn('[process-overview] Background refresh failed; keeping the saved version.')
      }
    } finally {
      clearTimeout(deadline)
      if (controller.signal.aborted) {
        console.warn('[process-overview] Background refresh exceeded the interval; abandoned, keeping the saved version.')
      }
      if (!stopped) {
        const elapsed = Date.now() - startedAt
        // A completed overrun still waits a full interval.
        const delay = elapsed >= input.intervalMs ? input.intervalMs : input.intervalMs - elapsed
        timer = setTimeout(() => { pending = run() }, controller.signal.aborted ? 0 : delay)
        timer.unref()
      }
    }
  }
  pending = run()
  return {
    async stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      await pending
    },
  }
}
