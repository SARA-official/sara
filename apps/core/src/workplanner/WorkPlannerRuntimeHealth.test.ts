import { describe, expect, it } from 'vitest'
import {
  classifyWorkPlannerRuntimeHealth,
  DEFAULT_WORKPLANNER_RUNTIME_HEALTH_POLICY,
  WORKPLANNER_RUNTIME_HEALTH_VERSION,
} from './WorkPlannerRuntimeHealth'
import type { WorkPlannerRunStatus } from './types'

const NOW = '2026-07-12T12:00:00.000Z'

function at(offsetMs: number) {
  return new Date(new Date(NOW).getTime() + offsetMs).toISOString()
}

function activeInput() {
  return {
    status: 'running' as const,
    now: NOW,
    created_at: at(-300_000),
    started_at: at(-240_000),
    updated_at: at(-10_000),
    semantic_progress_at: at(-30_000),
    lease_owner: 'worker-1',
    lease_until: at(30_000),
  }
}

describe('WorkPlanner runtime health', () => {
  it('reports a leased run with recent semantic progress as active', () => {
    const health = classifyWorkPlannerRuntimeHealth(activeInput())

    expect(health).toMatchObject({
      version: WORKPLANNER_RUNTIME_HEALTH_VERSION,
      classification: 'active',
      lifecycle_state: 'active',
      blocker: null,
      stale: false,
      technical_liveness: {
        state: 'live',
        lease_state: 'active',
        updated_at_state: 'fresh',
      },
      semantic_progress: {
        state: 'fresh',
        baseline: 'semantic_progress_at',
      },
      recovery_recommendations: [],
    })
  })

  it('accepts a recent runtime update as technical liveness when no lease exists', () => {
    const health = classifyWorkPlannerRuntimeHealth({
      ...activeInput(),
      lease_owner: null,
      lease_until: null,
    })

    expect(health.technical_liveness).toMatchObject({
      state: 'live',
      lease_state: 'absent',
      updated_at_state: 'fresh',
    })
    expect(health.classification).toBe('active')
  })

  it('accepts an active lease as technical liveness when updated_at is old', () => {
    const health = classifyWorkPlannerRuntimeHealth({
      ...activeInput(),
      updated_at: at(-600_000),
    })

    expect(health.technical_liveness).toMatchObject({
      state: 'live',
      lease_state: 'active',
      updated_at_state: 'stale',
    })
    expect(health.classification).toBe('active')
  })

  it('never treats a heartbeat or active lease as semantic progress', () => {
    const health = classifyWorkPlannerRuntimeHealth({
      ...activeInput(),
      updated_at: at(-1_000),
      semantic_progress_at: at(-600_000),
      lease_until: at(120_000),
    })

    expect(health.technical_liveness.state).toBe('live')
    expect(health.semantic_progress).toMatchObject({
      state: 'stale',
      baseline: 'semantic_progress_at',
      age_ms: 600_000,
    })
    expect(health.classification).toBe('stale')
    expect(health.recovery_recommendations.map((item) => item.code)).toEqual([
      'inspect_semantic_stall',
    ])
  })

  it('reports an expired lease as stale even when semantic progress is fresh', () => {
    const health = classifyWorkPlannerRuntimeHealth({
      ...activeInput(),
      lease_until: at(-30_000),
    })

    expect(health.technical_liveness).toMatchObject({
      state: 'stale',
      lease_state: 'expired',
      lease_remaining_ms: -30_000,
    })
    expect(health.semantic_progress.state).toBe('fresh')
    expect(health.classification).toBe('stale')
    expect(health.recovery_recommendations).toContainEqual(
      expect.objectContaining({ code: 'recover_lease', safe_to_automate: true })
    )
  })

  it('reports incomplete lease telemetry as recoverable staleness', () => {
    const health = classifyWorkPlannerRuntimeHealth({
      ...activeInput(),
      lease_until: null,
    })

    expect(health.technical_liveness).toMatchObject({ state: 'stale', lease_state: 'incomplete' })
    expect(health.recovery_recommendations[0]).toMatchObject({
      code: 'recover_lease',
      priority: 'high',
      safe_to_automate: true,
    })
  })

  it('uses started_at rather than updated_at when no semantic progress exists', () => {
    const health = classifyWorkPlannerRuntimeHealth({
      ...activeInput(),
      updated_at: at(-1_000),
      semantic_progress_at: null,
      started_at: at(-600_000),
      lease_until: at(120_000),
    })

    expect(health.technical_liveness.state).toBe('live')
    expect(health.semantic_progress).toMatchObject({
      state: 'stale',
      baseline: 'started_at',
      age_ms: 600_000,
    })
    expect(health.semantic_progress.reasons.join(' ')).toContain(
      'Runtime updates and lease activity were not used as semantic progress.'
    )
  })

  it('keeps a newly queued run active during the semantic start grace period', () => {
    const health = classifyWorkPlannerRuntimeHealth({
      status: 'queued',
      now: NOW,
      created_at: at(-30_000),
      updated_at: at(-10_000),
      semantic_progress_at: null,
    })

    expect(health.semantic_progress).toMatchObject({
      state: 'not_started',
      baseline: 'created_at',
      age_ms: 30_000,
    })
    expect(health.classification).toBe('active')
  })

  it('marks a queued run stale after the start grace period without using updates as progress', () => {
    const health = classifyWorkPlannerRuntimeHealth({
      status: 'queued',
      now: NOW,
      created_at: at(-300_000),
      updated_at: at(-1_000),
      semantic_progress_at: null,
    })

    expect(health.technical_liveness.state).toBe('live')
    expect(health.semantic_progress.state).toBe('stale')
    expect(health.classification).toBe('stale')
    expect(health.recovery_recommendations).toContainEqual(
      expect.objectContaining({ code: 'inspect_semantic_stall' })
    )
  })

  it('reports waiting_for_user as intentionally blocked and semantically paused', () => {
    const health = classifyWorkPlannerRuntimeHealth({
      ...activeInput(),
      status: 'waiting_for_user',
      updated_at: at(-3_600_000),
      semantic_progress_at: at(-3_600_000),
      lease_owner: null,
      lease_until: null,
    })

    expect(health).toMatchObject({
      classification: 'blocked',
      lifecycle_state: 'blocked',
      blocker: 'user_input',
      stale: false,
      technical_liveness: { state: 'idle' },
      semantic_progress: { state: 'paused' },
    })
    expect(health.recovery_recommendations).toEqual([
      expect.objectContaining({ code: 'await_user_input', safe_to_automate: false }),
    ])
  })

  it('reports a fresh background dependency wait as blocked and monitorable', () => {
    const health = classifyWorkPlannerRuntimeHealth({
      ...activeInput(),
      status: 'waiting_for_background',
      lease_owner: null,
      lease_until: null,
    })

    expect(health).toMatchObject({
      classification: 'blocked',
      lifecycle_state: 'blocked',
      blocker: 'background_dependency',
      stale: false,
      technical_liveness: { state: 'idle' },
      semantic_progress: { state: 'fresh' },
    })
    expect(health.recovery_recommendations.map((item) => item.code)).toEqual([
      'monitor_background_dependency',
    ])
  })

  it('distinguishes a stale background dependency from an ordinary blocked wait', () => {
    const health = classifyWorkPlannerRuntimeHealth({
      ...activeInput(),
      status: 'waiting_for_background',
      semantic_progress_at: at(-600_000),
      lease_owner: null,
      lease_until: null,
    })

    expect(health).toMatchObject({
      classification: 'stale',
      lifecycle_state: 'blocked',
      blocker: 'background_dependency',
      stale: true,
    })
    expect(health.recovery_recommendations.map((item) => item.code)).toEqual([
      'inspect_background_dependency',
    ])
  })

  it.each(['partial', 'completed', 'failed', 'cancelled', 'timed_out'] as WorkPlannerRunStatus[])(
    'keeps terminal status %s terminal without recovery work',
    (status) => {
      const health = classifyWorkPlannerRuntimeHealth({
        ...activeInput(),
        status,
        updated_at: at(-86_400_000),
        semantic_progress_at: at(-86_400_000),
        lease_until: at(-86_400_000),
      })

      expect(health).toMatchObject({
        classification: 'terminal',
        lifecycle_state: 'terminal',
        stale: false,
        technical_liveness: { state: 'not_applicable', lease_state: 'not_applicable' },
        semantic_progress: { state: 'not_applicable' },
        recovery_recommendations: [],
      })
    }
  )

  it('prioritizes finalizing a stalled cancellation', () => {
    const health = classifyWorkPlannerRuntimeHealth({
      ...activeInput(),
      status: 'cancel_requested',
      updated_at: at(-600_000),
      semantic_progress_at: at(-600_000),
      lease_owner: null,
      lease_until: null,
    })

    expect(health.classification).toBe('stale')
    expect(health.recovery_recommendations[0]).toMatchObject({
      code: 'finalize_cancellation',
      priority: 'critical',
      safe_to_automate: true,
    })
    expect(health.recovery_recommendations.map((item) => item.code)).toEqual([
      'finalize_cancellation',
    ])
  })

  it('reports missing and invalid telemetry as unknown instead of inventing freshness', () => {
    const missing = classifyWorkPlannerRuntimeHealth({ status: 'running', now: NOW })
    const invalid = classifyWorkPlannerRuntimeHealth({
      status: 'running',
      now: NOW,
      updated_at: 'not-a-date',
      semantic_progress_at: 'not-a-date',
      lease_owner: 'worker-1',
      lease_until: 'not-a-date',
    })

    expect(missing).toMatchObject({
      classification: 'active',
      technical_liveness: { state: 'unknown', updated_at_state: 'missing' },
      semantic_progress: { state: 'unknown' },
    })
    expect(missing.recovery_recommendations.map((item) => item.code)).toEqual([
      'inspect_runtime_state',
      'inspect_progress_telemetry',
    ])
    expect(invalid).toMatchObject({
      classification: 'stale',
      technical_liveness: { state: 'stale', lease_state: 'incomplete' },
      semantic_progress: { state: 'unknown' },
    })
  })

  it('accepts small clock skew and rejects timestamps beyond the tolerance as unknown', () => {
    const tolerated = classifyWorkPlannerRuntimeHealth({
      ...activeInput(),
      updated_at: at(4_000),
      semantic_progress_at: at(4_000),
    })
    const excessive = classifyWorkPlannerRuntimeHealth({
      ...activeInput(),
      updated_at: at(6_000),
      semantic_progress_at: at(6_000),
      lease_owner: null,
      lease_until: null,
    })

    expect(tolerated).toMatchObject({
      classification: 'active',
      technical_liveness: { updated_at_state: 'fresh', updated_at_age_ms: 0 },
      semantic_progress: { state: 'fresh', age_ms: 0 },
    })
    expect(excessive).toMatchObject({
      technical_liveness: { state: 'unknown', updated_at_state: 'invalid' },
      semantic_progress: { state: 'unknown', age_ms: null },
    })
  })

  it('supports explicit threshold policy without changing the defaults', () => {
    const health = classifyWorkPlannerRuntimeHealth({
      ...activeInput(),
      updated_at: at(-2_000),
      semantic_progress_at: at(-2_000),
      policy: {
        technical_stale_after_ms: 1_000,
        semantic_stale_after_ms: 1_000,
      },
    })

    expect(health.technical_liveness.state).toBe('live')
    expect(health.semantic_progress.state).toBe('stale')
    expect(DEFAULT_WORKPLANNER_RUNTIME_HEALTH_POLICY).toEqual({
      technical_stale_after_ms: 60_000,
      semantic_stale_after_ms: 120_000,
      semantic_start_grace_ms: 120_000,
      clock_skew_tolerance_ms: 5_000,
    })
  })

  it('rejects invalid policy and current-time inputs', () => {
    expect(() =>
      classifyWorkPlannerRuntimeHealth({
        status: 'running',
        now: NOW,
        policy: { semantic_stale_after_ms: -1 },
      })
    ).toThrow(RangeError)
    expect(() => classifyWorkPlannerRuntimeHealth({ status: 'running', now: 'invalid' })).toThrow(
      RangeError
    )
  })

  it('is deterministic for the same explicit input and current time', () => {
    const input = activeInput()
    expect(classifyWorkPlannerRuntimeHealth(input)).toEqual(classifyWorkPlannerRuntimeHealth(input))
  })
})
