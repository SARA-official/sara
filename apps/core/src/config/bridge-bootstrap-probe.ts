/**
 * The instrument that splits the segment between a chat turn being enqueued and its loop starting.
 *
 * Measured 2026-08-28 on a probe turn at host load ~12: the `chat_turn` row was created at
 * 09:22:33.7 and `session.resumed` was emitted at 09:23:00.6 — 26.9 s before the loop did any
 * work the runtime records. That segment is invisible in `agent_session_event`, because the first
 * event of a turn IS `session.resumed`, so nothing inside it can be attributed after the fact: the
 * same 26.9 s was equally invisible in the owner's 106-s turn, which is why the recorded table
 * looked better than the turn felt.
 *
 * Four candidates were named for it and none had a number: queue/claim handoff, context assembly,
 * prompt mass, and event-loop starvation. This exists to decide between them and nothing else — it
 * emits stamps and changes no behaviour. A fix direction is deliberately not committed until the
 * stamps say which candidate owns the seconds.
 *
 * Two lines rather than one threaded timestamp: the claim is known in the BullMQ processor and the
 * bootstrap stages are known in the canonical loop, and passing a number down through the run
 * executor to join them in one line would be a signature change on the hot path to save a join on
 * `chat_turn`. The lines carry `chat_turn` for exactly that join.
 */

/** A value a probe field can carry. `null` and `undefined` both print as `none`. */
type BridgeProbeValue = string | number | boolean | null | undefined

/**
 * `context` is the third phase, added once the first two had done their job.
 *
 * The `bootstrap` line split the 26.9 s pre-loop segment and returned a verdict: across 92 live
 * turns (2026-08-28 to 2026-09-03) `context_ms` carried the segment while `runtime_ms` stayed at
 * 130-2,100 ms and `prompt_ms` at 7-730 ms, and `context_ms` correlated -0.187 with `prompt_chars`
 * — so prompt mass, one of doc 29's four named candidates, is refuted. What `context_ms` did track
 * is idle time before the turn: median 6.6 s within five minutes of the previous turn against
 * median 42.8 s after an hour, which is a page-cache signature rather than a query-shape one.
 *
 * That leaves `context_ms` as one number over eleven sequential stages, which is one altitude too
 * coarse to accept or reject a fix against. This phase splits it the same way, and for the same
 * reason: a stage that cannot be named cannot be convicted.
 */
export type BridgeBootstrapPhase = 'claim' | 'bootstrap' | 'context'

/**
 * Whether the probe writes its lines.
 *
 * On by default, like the statement counter next to it: a probe that has to be switched on before
 * it can see anything is a probe that is off during the turn worth measuring. `0` switches it off
 * for a log consumer that needs the lines gone.
 */
export function isBridgeBootstrapProbeEnabled(): boolean {
  return (process.env.SARA_BRIDGE_BOOTSTRAP_PROBE ?? '1').trim() !== '0'
}

/** Milliseconds as a whole number, never negative, so a clock step cannot print a lie. */
export function bridgeProbeElapsedMs(fromMs: number, toMs: number): number {
  return Math.max(0, toMs - fromMs)
}

/** An epoch-millisecond stamp as ISO-8601, which is the form that joins against a database row. */
export function bridgeProbeIso(atMs: number): string {
  return new Date(atMs).toISOString()
}

/**
 * One line, `key=value` separated by spaces, in the shape the run log already uses.
 *
 * Deliberately not JSON: these lines are read next to `[ai-employee] job N statements ...` in the
 * same log, and a reader that has to switch formats between them reads neither.
 */
export function formatBridgeBootstrapStage(
  phase: BridgeBootstrapPhase,
  fields: Record<string, BridgeProbeValue>
): string {
  const body = Object.entries(fields)
    .map(([key, value]) => `${key}=${value ?? 'none'}`)
    .join(' ')
  return `[bridge-probe] phase=${phase} ${body}`
}

/**
 * Write one stage line.
 *
 * Never throws: an instrument must not be able to fail the turn it measures, and this one runs on
 * the path whose latency is the subject.
 */
export function logBridgeBootstrapStage(
  phase: BridgeBootstrapPhase,
  fields: Record<string, BridgeProbeValue>
): void {
  if (!isBridgeBootstrapProbeEnabled()) return
  try {
    console.log(formatBridgeBootstrapStage(phase, fields))
  } catch {
    // An instrument must never be able to fail the thing it measures.
  }
}
