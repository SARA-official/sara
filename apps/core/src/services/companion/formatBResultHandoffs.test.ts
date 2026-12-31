import { describe, expect, it } from 'vitest'
import type { BResultHandoff } from '../BResultService'
import { formatBResultHandoffs, HANDOFF_FULL_TEXT_CHARACTERS } from './formatBResultHandoffs'

function handoff(index: number, text = 'TEST original'): BResultHandoff {
  return {
    id: `handoff-${index}`, result_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    created_at: new Date(Date.UTC(2026, 10, 18, 0, 0, index)), title: `TEST ${index}`,
    original_sentence: text, source_label: 'TEST source', completed: false,
    urgency: 'normal', needs_decision: false, decision_question: null, options: [],
  }
}

describe('Handoff context', () => {
  it('includes the newest whole texts independently of the size of the 170-entry directory', () => {
    const rows = Array.from({ length: 170 }, (_, index) => ({
      ...handoff(index, `TEST body ${index}: ${'x'.repeat(1800)}`),
      title: `TEST ${index} ${'x'.repeat(220)}. The rest of the title is read by reference.`,
    }))
    const original = structuredClone(rows)
    const text = formatBResultHandoffs(rows)
    const [directory, bodies = ''] = text.split('\nFull text:\n')
    const entries = directory.split('\n').filter(line => line.startsWith('- TEST '))
    expect(directory.length).toBeGreaterThan(30_000)
    expect(entries).toEqual(rows.map((row, index) =>
      `- TEST ${index} ${'x'.repeat(220)}.… (Volltext über den Verweis) | Wednesday, 18 November 2026 | b_result:${row.result_id}`).reverse())
    expect(directory).not.toContain('The rest of the title')
    expect(bodies.length).toBeLessThanOrEqual(HANDOFF_FULL_TEXT_CHARACTERS)
    const count = Number(text.match(/\n(\d+) von 170 Übergaben im Volltext/)![1])
    expect(count).toBeGreaterThan(0)
    expect(count).toBeLessThan(rows.length)
    for (const row of rows.slice(-count)) expect(bodies).toContain(row.original_sentence)
    for (const row of rows.slice(0, -count)) expect(bodies).not.toContain(row.original_sentence)
    const shortTitleNotice = formatBResultHandoffs(rows.map(row => ({ ...row, title: 'TEST short title' })))
    expect(bodies).toBe(shortTitleNotice.split('\nFull text:\n')[1])
    expect(rows).toEqual(original)
  })

  it('includes the newest body whole even when it alone exceeds the full-text budget', () => {
    const newest = handoff(2, 'x'.repeat(20_001))
    const oldest = handoff(1)
    const text = formatBResultHandoffs([oldest, newest])
    expect(text).toContain('1 von 2 Übergaben im Volltext, die übrigen als Liste; Volltext über den Verweis lesbar')
    const bodies = text.split('\nFull text:\n')[1]!
    expect(bodies).toContain(newest.original_sentence)
    expect(bodies).not.toContain(oldest.original_sentence)
    expect(text.match(/^- TEST /gm)).toHaveLength(2)
  })

  it('preserves body text, decision and completion state and keeps each title on one line', () => {
    const row = { ...handoff(1, 'TEST line one\nTEST line two'), title: 'TEST title\ncontinued',
      created_at: '2026-11-17T23:30:00Z',
      completed: true, needs_decision: true, decision_question: 'TEST decision?' }
    const text = formatBResultHandoffs([row])
    expect(text).toContain('1 von 1 Übergaben im Volltext')
    expect(text).toContain('- TEST title continued | Wednesday, 18 November 2026 |')
    expect(text).toContain('TEST line one\nTEST line two')
    expect(text).toContain('completed: true) Decision: TEST decision?')
  })
})
