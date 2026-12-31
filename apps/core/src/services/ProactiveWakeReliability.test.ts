import { describe, expect, it } from 'vitest'
import { nextProactiveWake } from './ProactiveSchedule'
import { proactiveFailureDetails, latestProactiveSlot, proactiveCadenceKey, proactiveConfirmationMs,
  proactiveTerminalClock, proactiveTurnOutcome, type ProactiveWakeSlot } from './ProactiveWakeReliability'

const settings = { interval_minutes: 30 as const }
const due = new Date('2026-11-06T09:30:00Z')
const slot: ProactiveWakeSlot = { scheduled_due_at: due.toISOString(), next_due_at: '2026-11-06T10:00:00.000Z',
  attempt: 1, cadence_key: proactiveCadenceKey(settings), confirmation_deadline_at: '2026-11-06T09:36:00.000Z', catch_up_slots: 0 }

describe('9.8 W1 fixed slots', () => {
  it('keeps 48 slots on the 30 minute grid over 24h despite varying run durations and chat turns', async () => {
    let planned = due
    for (let i = 0; i < 48; i++) {
      const next = nextProactiveWake(settings, planned)!
      const completedAt = new Date(planned.getTime() + (i % 8 + 1) * 60_000)
      const actual = proactiveTerminalClock({ enabled: true, current: null, outcome: 'completed', completedAt,
        slot: { ...slot, scheduled_due_at: planned.toISOString(), next_due_at: next.toISOString() } })
      expect(actual).toEqual(new Date(due.getTime() + (i + 1) * 30 * 60_000))
      expect(proactiveTerminalClock({ enabled: true, current: actual, outcome: 'completed',
        completedAt: new Date(completedAt.getTime() + 60_000) })).toEqual(actual)
      planned = next
    }
  })
  it('uses exactly 20% of the selected interval, including v2 with legacy interval null', () => {
    expect(proactiveConfirmationMs(settings)).toBe(360_000)
    expect(proactiveConfirmationMs({ interval_minutes: null, schedule: {
      mode: 'interval', interval_minutes: 15, working_hours_only: false } })).toBe(180_000)
  })
  it.each([1, 2])('retries failed attempt %s two minutes after its outcome without moving the slot', attempt => {
    expect(proactiveTerminalClock({ enabled: true, current: due, outcome: 'failed',
      completedAt: new Date('2026-11-06T09:31:00Z'), slot: { ...slot, attempt } }))
      .toEqual(new Date('2026-11-06T09:33:00Z'))
  })
  it('after three failures returns to the fixed grid; disabling still wins', () => {
    expect(proactiveTerminalClock({ enabled: true, current: due, outcome: 'failed', completedAt: due,
      slot: { ...slot, attempt: 3 } })).toEqual(new Date(slot.next_due_at!))
    expect(proactiveTerminalClock({ enabled: false, current: due, outcome: 'failed', completedAt: due, slot })).toBeNull()
  })
  it('keeps human and manual turn completions from inventing a null/null schedule', () => {
    expect(proactiveTerminalClock({ enabled: true, current: null, outcome: 'completed', completedAt: due })).toBeNull()
  })
  it('catches up exactly once after downtime, with explicit skipped slots and the original grid', async () => {
    const recovered = await latestProactiveSlot(due, new Date('2026-11-06T11:12:00Z'),
      async after => nextProactiveWake(settings, after))
    expect(recovered).toEqual({ due: new Date('2026-11-06T11:00:00Z'),
      next: new Date('2026-11-06T11:30:00Z'), skipped: 3 })
    expect(proactiveTerminalClock({ enabled: true, current: due, outcome: 'completed',
      completedAt: new Date('2026-11-06T11:18:00Z'), slot: { ...slot,
        scheduled_due_at: recovered.due.toISOString(), next_due_at: recovered.next!.toISOString() } }))
      .toEqual(recovered.next)
  })
  it.each(['completed', 'failed', 'cancelled'])('wake outcome is the actual terminal turn status %s', status => {
    expect(proactiveTurnOutcome(status)).toBe(status)
  })
  it('a prompt edit does not change cadence identity', () => {
    expect(proactiveCadenceKey({ ...settings, system_prompt: 'changed' } as typeof settings))
      .toBe(proactiveCadenceKey(settings))
  })
})

it('keeps the typed pre-run failure even when no session run exists', () => {
  expect(proactiveFailureDetails(null, { cause: { original_error: {
    code: 'CONTEXT_DELIVERY_MANIFEST_BYTE_OVERFLOW', message: 'private' } } }, false))
    .toEqual({ failure_stage: 'before_run', cause_code: 'CONTEXT_DELIVERY_MANIFEST_BYTE_OVERFLOW' })
})

it('preserves the last preparation marker separately from the inner cause', () => {
  expect(proactiveFailureDetails({ cause: { preparation_phase: 'turn.bindings.capture',
    original_error: { code: 'CHAT_PREPARATION_TIMEOUT', cause: { code: '57014', stack: 'private' } } } }, null, true))
    .toEqual({ failure_stage: 'run', last_preparation_phase: 'turn.bindings.capture', cause_code: '57014' })
  expect(proactiveFailureDetails({ code: 'SECRET', message: 'private' }, null, true))
    .toEqual({ failure_stage: 'run' })
})
