import { describe, expect, it } from 'vitest'
import type { ProactiveHistoryEntry } from '@/lib/api/proactive'
import { durationSeconds, formatDuration, mergeWakesAndRuns, rowOutcome } from './proactiveHistoryModel'

const wake = (id: string, at: string, turn: string | null, value: Record<string, unknown> = {}): ProactiveHistoryEntry =>
  ({ kind: 'wake', id, at, value: { chat_turn_id: turn, created_at: at, ...value } })
const run = (id: string, at: string, turn: string | null, value: Record<string, unknown> = {}): ProactiveHistoryEntry =>
  ({ kind: 'run', id, at, value: { chat_turn_id: turn, started_at: at, ...value } })

describe('mergeWakesAndRuns', () => {
  it('joins a wake-up and its run into one row', () => {
    const rows = mergeWakesAndRuns([run('r', '2026-11-03T10:00:05Z', 't1'), wake('w', '2026-11-03T10:00:00Z', 't1')])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ key: 'wake:w', wake: { id: 'w' }, run: { id: 'r' } })
  })
  it('keeps a run without a wake-up and a wake-up without a run as their own rows', () => {
    const rows = mergeWakesAndRuns([run('r1', '2026-11-03T11:00:00Z', null), wake('w1', '2026-11-03T10:00:00Z', 'x')])
    expect(rows.map((row) => [row.key, row.wake !== null, row.run !== null])).toEqual([
      ['run:r1', false, true],
      ['wake:w1', true, false],
    ])
  })
  it('attaches the run once both halves are loaded from different pages', () => {
    const first = [wake('w', '2026-11-03T10:00:00Z', 't1')]
    expect(mergeWakesAndRuns(first)[0]?.run).toBeNull()
    const all = [...first, run('r', '2026-11-03T10:00:05Z', 't1')]
    expect(mergeWakesAndRuns(all)).toHaveLength(1)
    expect(mergeWakesAndRuns(all)[0]?.run?.id).toBe('r')
  })
  it('keeps memory passes in the wake details and uses the main run for its result', () => {
    const entries = [
      run('memory', '2026-11-03T10:05:00Z', 't', { outcome: 'failed' }),
      run('main', '2026-11-03T10:00:05Z', 't', { outcome: 'completed' }),
      wake('wake', '2026-11-03T10:00:00Z', 't'),
    ]
    for (const input of [entries, [...entries].reverse()]) {
      const rows = mergeWakesAndRuns(input)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.runs.map((run) => run.id)).toEqual(['main', 'memory'])
      expect(rowOutcome(rows[0]!)).toBe('completed')
    }
  })
  it('reconciles memory and main runs arriving on different pages, also for message turns', () => {
    const memory = run('memory', '2026-11-03T10:05:00Z', 't')
    const main = run('main', '2026-11-03T10:00:05Z', 't')
    expect(mergeWakesAndRuns([memory])).toHaveLength(1)
    const messageRows = mergeWakesAndRuns([memory, main])
    expect(messageRows).toHaveLength(1)
    expect(messageRows[0]?.run?.id).toBe('main')
    const rows = mergeWakesAndRuns([memory, main, wake('wake', '2026-11-03T10:00:00Z', 't')])
    expect(rows).toHaveLength(1)
    expect(rows[0]?.runs).toHaveLength(2)
    expect(rows[0]?.key).toBe('wake:wake')
  })
  it('orders newest first and drops working notes', () => {
    const rows = mergeWakesAndRuns([
      { kind: 'context', id: 'c', at: '2026-11-03T12:00:00Z', value: {} },
      wake('a', '2026-11-03T09:00:00Z', null),
      wake('b', '2026-11-03T10:00:00Z', null),
    ])
    expect(rows.map((row) => row.key)).toEqual(['wake:b', 'wake:a'])
  })
})

describe('durations and outcome', () => {
  it('formats seconds and minutes', () => {
    expect(formatDuration(12, 'en')).toBe('12 sec')
    expect(formatDuration(64, 'en')).toBe('1 min 4 sec')
    expect(formatDuration(0, 'en')).toBe('0 sec')
  })
  it('uses the run for the duration, the wake-up without a run, and null while unfinished', () => {
    const merged = mergeWakesAndRuns([wake('w', '2026-11-03T10:00:00Z', 't', { processed_at: '2026-11-03T10:05:00Z' }),
      run('r', '2026-11-03T10:00:05Z', 't', { finished_at: '2026-11-03T10:00:17Z' })])[0]!
    expect(durationSeconds(merged)).toBe(12)
    expect(durationSeconds(mergeWakesAndRuns([wake('w', '2026-11-03T10:00:00Z', null, { processed_at: '2026-11-03T10:00:03Z' })])[0]!)).toBe(3)
    expect(durationSeconds(mergeWakesAndRuns([run('r', '2026-11-03T10:00:00Z', null, { finished_at: null })])[0]!)).toBeNull()
  })
  it('lets a failed wake-up win, otherwise shows the run result', () => {
    const base = (w: string, r: string) => mergeWakesAndRuns([wake('w', '2026-11-03T10:00:00Z', 't', { outcome: w }), run('r', '2026-11-03T10:00:05Z', 't', { outcome: r })])[0]!
    expect(rowOutcome(base('completed', 'done_candidate'))).toBe('done_candidate')
    expect(rowOutcome(base('failed', 'completed'))).toBe('failed')
  })
})
