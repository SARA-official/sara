import { describe, expect, it } from 'vitest'
import { projectSystemCFeedback, type SystemCFeedbackHandle, type SystemCFeedbackRow } from './SystemCFeedback'

const now = new Date('2026-11-10T12:00:00.000Z')

function row(entry_ref: string, created_at: string, verdict: string, extra: {
  id?: string
  comment?: string | null
  source_refs?: string[]
} = {}): SystemCFeedbackRow {
  return {
    id: extra.id ?? `feedback-${entry_ref}`,
    created_at,
    label_json: {
      origin: 'today.system_c',
      entry_ref,
      verdict,
      comment: extra.comment ?? null,
      source_refs: extra.source_refs ?? [`object:${entry_ref}`],
      section_before: 'important',
      section_after: null,
    },
  }
}

function handles(...refs: string[]): Record<number, SystemCFeedbackHandle> {
  return Object.fromEntries(refs.map((ref, index) => [index + 1, { ref }]))
}

describe('System C feedback projection', () => {
  it('maps the three verdicts only through exact admitted refs and preserves comments', () => {
    const comment = '  Bitte später prüfen.\nNicht kürzen.  '
    const rows = [
      row('entry-a', '2026-11-10T10:00:00.000Z', 'wichtiger', { source_refs: ['task:alpha'] }),
      row('entry-b', '2026-11-10T09:00:00.000Z', 'unwichtiger', { source_refs: ['mail:beta'] }),
      row('entry-c', '2026-11-10T08:00:00.000Z', 'falsch_eingeordnet', { source_refs: ['event:gamma'], comment }),
    ]
    const admitted = {
      8: { ref: 'task:alpha' },
      6: { ref: 'other:object', source_refs: ['task:alpha'] },
      2: { ref: 'mail:beta' },
      5: { ref: 'event:gamma' },
      1: { ref: 'prefix-task:alpha-suffix' },
    }

    const result = projectSystemCFeedback(rows, admitted, now)

    expect(result.feedback).toEqual([
      { handle: 8, verdict: 'wichtiger' },
      { handle: 2, verdict: 'unwichtiger' },
      { handle: 5, verdict: 'falsch_eingeordnet', comment },
    ])
    expect(JSON.stringify(result.feedback)).not.toContain('entry-')
    expect(JSON.stringify(result.feedback)).not.toContain('object:')
    expect(JSON.stringify(result.feedback)).not.toContain('feedback-')
  })

  it('uses the newest row per entry, with descending id as a timestamp tie-breaker', () => {
    const rows = [
      row('same', '2026-11-10T11:00:00.000Z', 'wichtiger', { id: 'a', comment: 'old time' }),
      row('same', '2026-11-10T11:30:00.000Z', 'unwichtiger', { id: 'a', comment: 'tie low id' }),
      row('same', '2026-11-10T11:30:00.000Z', 'falsch_eingeordnet', { id: 'z', comment: 'tie winner' }),
    ]

    expect(projectSystemCFeedback(rows, handles('object:same'), now).feedback)
      .toEqual([{ handle: 1, verdict: 'falsch_eingeordnet', comment: 'tie winner' }])
  })

  it('includes the exact 30-day cutoff, excludes older and future rows, and leaves inputs unchanged', () => {
    const rows = [
      row('cutoff', '2026-10-11T12:00:00.000Z', 'wichtiger'),
      row('older', '2026-10-11T11:59:59.999Z', 'wichtiger'),
      row('future', '2026-11-10T12:00:00.001Z', 'wichtiger'),
    ]
    const before = structuredClone(rows)

    const result = projectSystemCFeedback(rows, handles('object:cutoff', 'object:older', 'object:future'), now)

    expect(result.feedback).toEqual([{ handle: 1, verdict: 'wichtiger' }])
    expect(result.retained_count).toBe(1)
    expect(rows).toEqual(before)
  })

  it('caps at the latest 40 distinct entries before handle mapping and reports every omission', () => {
    const rows = Array.from({ length: 42 }, (_, index) => {
      const n = index + 1
      return row(`entry-${n}`, new Date(now.getTime() - n * 60_000).toISOString(), 'wichtiger')
    })
    const admitted = Object.fromEntries(rows.slice(0, 40).map((item, index) => [index + 1, {
      ref: `object:entry-${index + 1}`,
    }]))

    const result = projectSystemCFeedback(rows, admitted, now)

    expect(result.feedback).toHaveLength(40)
    expect(result.retained_count).toBe(40)
    expect(result.omitted_count).toBe(2)
    expect(result.limitations.join(' ')).toContain('latest 40')
    expect(result.feedback[0]).toEqual({ handle: 1, verdict: 'wichtiger' })
  })

  it('omits entries without an exact current handle and gives a factual limitation', () => {
    const rows = [
      row('missing', '2026-11-10T10:00:00.000Z', 'wichtiger', { source_refs: ['task:42'] }),
    ]
    const result = projectSystemCFeedback(rows, { 3: { ref: 'task:420' } }, now)

    expect(result.feedback).toEqual([])
    expect(result.retained_count).toBe(1)
    expect(result.omitted_count).toBe(1)
    expect(result.limitations.join(' ')).toContain('no admitted current source handle')
    expect(result.limitations.join(' ')).not.toContain('task:42')
  })
})
