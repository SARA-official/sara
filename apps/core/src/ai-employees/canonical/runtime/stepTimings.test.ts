import { describe, expect, it, vi } from 'vitest'
import { fanoutRuntimeEvent } from './emitRuntimeEvent'
import type { RuntimeEventEnvelope } from './runtimeEvents'
import { beginStepWriteStatementMeasurement, createWriteStatementsFinalFence, currentStepTimingsSnapshot,
  markStepTiming, recordStepDatabaseScopeQueueWait, recordStepPoolWait, recordStepTiming,
  timeStepAwait, withoutStepTimings, withStepTimings } from './stepTimings'

describe('per-step await timings', () => {
  it('counts zero feedback wait for an instrumented turn that takes the Lean early return', async () => {
    await withStepTimings({}, () => timeStepAwait('turn.execution_ms', () =>
      withStepTimings({}, async () => {
        expect(currentStepTimingsSnapshot()['turn.utility.feedback_wait_ms']).toBe(0)
      })))
    await withStepTimings({}, async () => {
      expect(currentStepTimingsSnapshot()).not.toHaveProperty('turn.utility.feedback_wait_ms')
    })
  })

  it('accumulates a real feedback await after initializing the turn counter', async () => {
    const values: Record<string, number> = {}
    await withStepTimings(values, () => timeStepAwait('turn.execution_ms', async () => {
      await timeStepAwait('turn.utility.feedback_wait_ms', async () => { await Promise.resolve() })
      expect(currentStepTimingsSnapshot()['turn.utility.feedback_wait_ms']).toBeGreaterThan(0)
      expect(currentStepTimingsSnapshot()['turn.utility.feedback_wait_calls']).toBe(1)
    }))
  })

  it('splits actual slot admission from continuation delay without reducing the original total', async () => {
    const values: Record<string, number> = {}
    await withStepTimings(values, () => timeStepAwait('turn.execution_ms', async () => {
      const queued = recordStepDatabaseScopeQueueWait(4, true)
      const assignedAt = performance.now()
      await Promise.resolve()
      queued({ assignedAt, queued: true })
      const immediate = recordStepDatabaseScopeQueueWait(4, false)
      await Promise.resolve()
      immediate({ assignedAt: 0, queued: false })
    }))
    const prefix = 'turn.execution_connection_scope'
    expect(values[`${prefix}_calls`]).toBe(2)
    expect(values[`${prefix}_queued_calls`]).toBe(1)
    expect(values[`${prefix}_immediate_calls`]).toBe(1)
    expect(values[`${prefix}_queue_ms`]).toBeCloseTo(
      values[`${prefix}_slot_wait_ms`]! + values[`${prefix}_assigned_resume_ms`]!, 8)
    expect(values.db_scope_slot_wait_ms).toBe(values[`${prefix}_slot_wait_ms`])
    expect(values.db_scope_assigned_resume_ms).toBe(values[`${prefix}_assigned_resume_ms`])
  })

  it('keeps outer turn phases in a detached snapshot taken by a nested reply writer', async () => {
    const turn = { 'turn.main.dispatch_entered_offset_ms': 25 }
    const step = { 'executor_entered_offset_ms': 4 }
    await withStepTimings(turn, () => timeStepAwait('turn.execution_ms', () =>
      withStepTimings(step, async () => {
        const snapshot = currentStepTimingsSnapshot()
        expect(snapshot).toMatchObject({ ...turn, ...step })
        snapshot['turn.main.dispatch_entered_offset_ms'] = 99
        expect(turn['turn.main.dispatch_entered_offset_ms']).toBe(25)
        expect(step).not.toHaveProperty('turn.main.dispatch_entered_offset_ms')
      })))
    expect(currentStepTimingsSnapshot()).toEqual({})
  })

  it('keeps interleaved parallel reads isolated across awaits', async () => {
    const left: Record<string, number> = {}, right: Record<string, number> = {}
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const pending = withStepTimings(left, async () => {
      await timeStepAwait('left.await_ms', () => gate)
      markStepTiming('left.done_offset_ms')
    })
    await withStepTimings(right, async () => {
      await timeStepAwait('right.await_ms', async () => { release() })
      markStepTiming('right.done_offset_ms')
    })
    await pending
    expect(left['left.await_ms']).toBeGreaterThanOrEqual(0)
    expect(right['right.await_ms']).toBeGreaterThanOrEqual(0)
    expect(left['left.await_calls']).toBe(1)
    expect(right['right.await_calls']).toBe(1)
    expect(Object.keys(left).every(key => key.startsWith('left.'))).toBe(true)
    expect(Object.keys(right).every(key => key.startsWith('right.'))).toBe(true)
    for (const value of [...Object.values(left), ...Object.values(right)]) {
      expect(Number.isFinite(value)).toBe(true)
      expect(value).toBeGreaterThanOrEqual(0)
    }
  })

  it('preserves a cancellation/lease rejection and still records its awaited interval', async () => {
    const values: Record<string, number> = {}
    const stopped = new Error('RUN_LEASE_LOST')
    await expect(withStepTimings(values, () => timeStepAwait('fence_ms', async () => {
      throw stopped
    }))).rejects.toBe(stopped)
    expect(values.fence_ms).toBeGreaterThanOrEqual(0)
    expect(await timeStepAwait('outside_ms', async () => 7)).toBe(7)
    markStepTiming('outside_offset_ms')
    expect(values.fence_calls).toBe(1)
    expect(values.fence_pool_acquire_calls).toBe(0)
  })

  it('attributes checkout completion to captured nested phases and counts each checkout once', async () => {
    const turn: Record<string, number> = {}, step: Record<string, number> = {}
    await withStepTimings(turn, () => timeStepAwait('turn.context_ms', async () => {
      await withStepTimings(step, () => timeStepAwait('query_ms', async () => {
        const finish = recordStepPoolWait({ total: 2, idle: 1, waiting: 0 })
        finish({ requested: { total: 2, idle: 0, waiting: 1 },
          returned: { total: 2, idle: 0, waiting: 0 }, clientKind: 'reused' })
        finish()
      }))
    }))
    expect(turn['turn.context_pool_acquire_calls']).toBe(1)
    expect(step.query_pool_acquire_calls).toBe(1)
    expect(turn['turn.context_pool_acquire_wait_ms']).toBe(step.query_pool_acquire_wait_ms)
    expect(turn['turn.context_pool_acquire_wait_ms']).toBeGreaterThanOrEqual(0)
    expect(step['turn.context_ms']).toBeUndefined()
    for (const [prefix, values] of [['turn.context', turn], ['query', step]] as const) {
      expect(values[`${prefix}_pool_total_max`]).toBe(2)
      expect(values[`${prefix}_pool_idle_min`]).toBe(0)
      expect(values[`${prefix}_pool_waiting_max`]).toBe(1)
      expect(values[`${prefix}_pool_acquire_reused_calls`]).toBe(1)
      expect(values[`${prefix}_pool_acquire_new_calls`]).toBe(0)
      expect(values[`${prefix}_pool_acquire_failed_calls`]).toBe(0)
    }
  })

  it('uses gauge extrema rather than additive samples and keeps classifications separate', async () => {
    const values: Record<string, number> = {}
    await withStepTimings(values, () => timeStepAwait('pool_ms', async () => {
      recordStepPoolWait({ total: 2, idle: 2, waiting: 0 })({
        returned: { total: 3, idle: 1, waiting: 0 }, clientKind: 'new',
      })
      recordStepPoolWait({ total: 3, idle: 1, waiting: 2 })({
        requested: { total: 3, idle: 0, waiting: 3 },
        returned: { total: 3, idle: 0, waiting: 2 }, clientKind: 'reused',
      })
      recordStepPoolWait({ total: 3, idle: 1, waiting: 1 })({ clientKind: 'failed' })
    }))
    expect(values).toMatchObject({ pool_pool_acquire_calls: 3, pool_pool_total_max: 3,
      pool_pool_idle_min: 0, pool_pool_waiting_max: 3, pool_pool_acquire_new_calls: 1,
      pool_pool_acquire_reused_calls: 1, pool_pool_acquire_failed_calls: 1 })
    expect(() => recordStepPoolWait({ total: 10, idle: 0, waiting: 2 })({ clientKind: 'new' })).not.toThrow()
    expect(currentStepTimingsSnapshot()).toEqual({})
  })

  it('samples overdue loop delay at phase completion and always clears the shared timer', async () => {
    vi.useFakeTimers()
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const values: Record<string, number> = {}, child: Record<string, number> = {}
    try {
      await expect(withStepTimings(values, () => timeStepAwait('turn.block_ms', async () => {
        await withStepTimings(child, async () => {
          expect(vi.getTimerCount()).toBe(1)
          now = 100
          await timeStepAwait('child_ms', async () => undefined)
          throw new Error('fixture')
        })
      }))).rejects.toThrow('fixture')
      expect(values['turn.block_event_loop_delay_max_ms']).toBe(80)
      expect(child.child_event_loop_delay_max_ms).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
  })

  it('excludes closed phases when a deferred checkout completes under an active parent', async () => {
    const values: Record<string, number> = {}
    let finish!: () => void
    await withStepTimings(values, () => timeStepAwait('parent_ms', async () => {
      await timeStepAwait('child_ms', async () => { finish = recordStepPoolWait() })
      finish()
      expect(values.child_pool_acquire_calls).toBe(0)
      expect(values.child_pool_acquire_wait_ms).toBe(0)
      expect(values.parent_pool_acquire_calls).toBe(1)
    }))
    const settled = { ...values }
    finish()
    expect(values).toEqual(settled)
  })

  it('attributes awaited fanout stages even when best-effort realtime fails', async () => {
    const values: Record<string, number> = {}, order: string[] = []
    const report = vi.fn()
    await withStepTimings(values, () => fanoutRuntimeEvent({
      type: 'tool.requested', event_id: 'fixture-event',
    } as RuntimeEventEnvelope, {
      fanout: {
        publishRealtime: async () => { order.push('realtime'); throw new Error('fixture') },
        recordActivity: async () => { order.push('activity') },
      },
      onFanoutError: report,
    }))
    expect(order).toEqual(['realtime', 'activity'])
    expect(report).toHaveBeenCalledOnce()
    expect(values['event.tool.requested.publishRealtime_ms']).toBeGreaterThanOrEqual(0)
    expect(values['event.tool.requested.recordActivity_ms']).toBeGreaterThanOrEqual(0)
  })
})

describe('explicit before-final statement boundary', () => {
  const write = { kind: 'write' as const, operation: 'update', table: 'item',
    site: 'apps/core/src/fixture.ts:1', legacyWriteClass: true }

  it('shares a counter across parallel child snapshots and does not let another owner seal it', async () => {
    const root: Record<string, number> = {}, first: Record<string, number> = {}, second: Record<string, number> = {}
    await withStepTimings(root, async () => {
      const seal = createWriteStatementsFinalFence('tenant/parent-run')
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const left = withStepTimings(first, async () => {
        const finish = beginStepWriteStatementMeasurement(write)!
        recordStepTiming('write_statements_before_final', 999)
        await gate
        finish('succeeded')
        expect(currentStepTimingsSnapshot().write_statements_before_final).toBe(2)
      })
      const right = withStepTimings(second, async () => {
        beginStepWriteStatementMeasurement(write)!('succeeded')
        createWriteStatementsFinalFence('tenant/nested-run')()
        expect(currentStepTimingsSnapshot().write_statements_final_sealed).toBe(0)
        release()
      })
      await Promise.all([left, right])
      seal()
      expect(currentStepTimingsSnapshot()).toMatchObject({ write_statements_before_final: 2,
        write_statements_final_sealed: 1, write_statements_measurement_complete: 1,
        write_statements_final_fence_owner_conflicts: 1 })
    })
    expect(root.write_statements_before_final).toBe(2)
    const next: Record<string, number> = {}
    await withStepTimings(next, async () => {
      createWriteStatementsFinalFence('tenant/next-run')()
      beginStepWriteStatementMeasurement(write)!('succeeded')
      expect(currentStepTimingsSnapshot()).toMatchObject({ write_statements_before_final: 0,
        write_statements_after_final: 1 })
    })
    expect(root.write_statements_before_final).toBe(2)
  })

  it('makes a missing final and an invocation crossing final explicit instead of inventing a valid total', async () => {
    const unsealed: Record<string, number> = {}
    await withStepTimings(unsealed, async () => { beginStepWriteStatementMeasurement(write)!('succeeded') })
    expect(unsealed).toMatchObject({ write_statements_before_final: 1, write_statements_final_sealed: 0,
      write_statements_measurement_complete: 0, write_statements_measurement_closed: 1 })
    const values: Record<string, number> = {}
    await withStepTimings(values, async () => {
      const seal = createWriteStatementsFinalFence('tenant/run')
      const finish = beginStepWriteStatementMeasurement(write)!
      seal()
      expect(currentStepTimingsSnapshot()).toMatchObject({ write_statements_before_final_pending: 1,
        write_statements_before_final_pending_at_final: 1, write_statements_measurement_complete: 0 })
      finish('failed')
      expect(currentStepTimingsSnapshot()).toMatchObject({ write_statements_before_final: 1,
        write_statements_before_final_pending: 0, write_statements_before_final_failed: 1,
        write_statements_before_final_completed_after_final: 1, write_statements_measurement_complete: 1 })
      expect(withoutStepTimings(() => beginStepWriteStatementMeasurement(write))).toBeNull()
    })
  })

  it('freezes closed turn diagnostics when inherited detached work resumes', async () => {
    const values: Record<string, number> = {}
    let release!: () => void
    let pending!: Promise<void>
    const gate = new Promise<void>(resolve => { release = resolve })
    await withStepTimings(values, async () => {
      const finish = beginStepWriteStatementMeasurement(write)!
      finish('succeeded')
      createWriteStatementsFinalFence('tenant/run')()
      pending = (async () => {
        await gate
        expect(beginStepWriteStatementMeasurement(write)).toBeNull()
        finish('failed')
      })()
    })
    const closed = { ...values }
    release()
    await pending
    expect(values).toEqual(closed)
    expect(values.write_statements_before_final).toBe(1)
  })
})
