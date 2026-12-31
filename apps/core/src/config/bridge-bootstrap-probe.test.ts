import { describe, expect, it, vi } from 'vitest'
import {
  bridgeProbeElapsedMs,
  bridgeProbeIso,
  formatBridgeBootstrapStage,
  isBridgeBootstrapProbeEnabled,
  logBridgeBootstrapStage,
} from './bridge-bootstrap-probe'

describe('bridge bootstrap probe', () => {
  it('writes one line per stage, phase first', () => {
    expect(formatBridgeBootstrapStage('claim', { job: '42', claim_wait_ms: 118 })).toBe(
      '[bridge-probe] phase=claim job=42 claim_wait_ms=118'
    )
  })

  it('prints an absent field as none rather than as undefined', () => {
    // A turn with no chat_turn_id is a task run, not a broken line; `undefined` in a log column is
    // the shape that gets read as a bug in the probe instead of a fact about the turn.
    expect(
      formatBridgeBootstrapStage('bootstrap', { chat_turn: null, agent_session: undefined })
    ).toBe('[bridge-probe] phase=bootstrap chat_turn=none agent_session=none')
  })

  it('carries the context phase that splits context_ms into its stages', () => {
    // `context_ms` was one number over eleven sequential awaits. The stage names are the whole
    // point of the phase: an unnamed stage cannot be convicted of the seconds it holds.
    expect(
      formatBridgeBootstrapStage('context', {
        chat_turn: '6fc77232',
        capability_graph_ms: 20_918,
        total_ms: 31_196,
      })
    ).toBe(
      '[bridge-probe] phase=context chat_turn=6fc77232 capability_graph_ms=20918 total_ms=31196'
    )
  })

  it('never reports a negative duration', () => {
    expect(bridgeProbeElapsedMs(2_000, 1_000)).toBe(0)
    expect(bridgeProbeElapsedMs(1_000, 2_500)).toBe(1_500)
  })

  it('stamps in the form that joins against a database row', () => {
    expect(bridgeProbeIso(Date.UTC(2026, 7, 28, 9, 22, 33, 700))).toBe('2026-08-28T09:22:33.700Z')
  })

  it('is on unless it is switched off', () => {
    expect(isBridgeBootstrapProbeEnabled()).toBe(true)
    vi.stubEnv('SARA_BRIDGE_BOOTSTRAP_PROBE', '0')
    expect(isBridgeBootstrapProbeEnabled()).toBe(false)
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    logBridgeBootstrapStage('claim', { job: '42' })
    expect(log).not.toHaveBeenCalled()
    log.mockRestore()
    vi.unstubAllEnvs()
  })
})
