/**
 * Event-loop stall probe.
 *
 * Logs one line every 5 s ONLY when the event loop stalled for more than the threshold in
 * that window, so a starved loop is directly visible next to the gateway and engine probes
 * in the process log. Born as fable-agent's untracked measurement probe on the Demo
 * checkout (2026-08-28); promoted to a tracked, env-gated module so it survives resets and
 * both instances can run it.
 *
 * The log line keeps the historical `[fable-probe] event_loop_lag` prefix VERBATIM: the
 * fleet's log monitors grep for exactly this string. Renaming it silently breaks them.
 *
 * On by default; `SARA_EVENT_LOOP_PROBE=0` disables. The interval is unref()ed and the
 * histogram costs nanoseconds per sample, so the probe never keeps a process alive and is
 * safe to leave on everywhere.
 */

import { monitorEventLoopDelay } from 'node:perf_hooks'

const STALL_THRESHOLD_MS = 250
const REPORT_INTERVAL_MS = 5_000

export function startEventLoopLagProbe(): void {
  if (String(process.env.SARA_EVENT_LOOP_PROBE ?? '').trim() === '0') return

  const histogram = monitorEventLoopDelay({ resolution: 20 })
  // The timer can itself run late. Use the actual window for correlation with request logs.
  let windowStartMs = Date.now()
  let threadCpuStart = process.threadCpuUsage?.()
  histogram.enable()
  setInterval(() => {
    const maxMs = histogram.max / 1e6
    const windowEndMs = Date.now()
    const threadCpuEnd = process.threadCpuUsage?.()
    let report
    if (maxMs > STALL_THRESHOLD_MS) {
      // CPU for the whole window, not a single stall. Node 20 has no thread counter.
      // Process-wide CPU would include unrelated worker threads.
      const cpuMs = threadCpuStart && threadCpuEnd
        ? (threadCpuEnd.user - threadCpuStart.user + threadCpuEnd.system - threadCpuStart.system) / 1_000
        : undefined
      report = {
        max_ms: Math.round(maxMs),
        p99_ms: Math.round(histogram.percentile(99) / 1e6),
        mean_ms: Math.round(histogram.mean / 1e6),
        window_start_ms: windowStartMs,
        window_end_ms: windowEndMs,
        thread_cpu_ms: cpuMs === undefined ? undefined : Math.round(cpuMs),
      }
    }
    histogram.reset()
    windowStartMs = windowEndMs
    threadCpuStart = threadCpuEnd
    if (report) console.log('[fable-probe] event_loop_lag', JSON.stringify(report))
  }, REPORT_INTERVAL_MS).unref()
}
