import { describe, expect, it } from 'vitest'
import type { WikiItem, WikiSectionKey } from '@sara/contracts'

import { orderContactProfileItems } from './ContactWikiProjection'

function entry(key: string, section: WikiSectionKey, date: string | null, source = key) {
  return { section, item: {
    item_key: key, observed_at: date, sources: [{ source_ref: source }],
  } as WikiItem }
}

describe('contact profile overview order', () => {
  it('puts dated facts from distinct work sections and sources before repeated conversations and views', () => {
    const older = entry('older', 'current', '2026-03-01', 'old-topic')
    const input = [
      entry('role', 'identity', '2026-09-01', 'profile'),
      older,
      entry('newer', 'current', '2026-10-01', 'project'),
      entry('change', 'recent_changes', '2026-10-25', 'project'),
      entry('decision', 'decisions', '2026-09-20', 'decision'),
      entry('task', 'commitments', '2026-09-15', 'task'),
      entry('same-conversation', 'commitments', '2026-09-10', 'project'),
      entry('question', 'questions', '2026-10-25', 'question'),
      entry('source', 'sources', '2026-10-25', 'project'),
    ]
    const original = [...input]
    const ranked = orderContactProfileItems(input)
    expect(ranked.map((row) => row.item.item_key)).toEqual([
      'role', 'newer', 'decision', 'task', 'older', 'same-conversation', 'change', 'question', 'source',
    ])
    expect(input).toEqual(original)
    // A paged continuation is a permutation of the complete original records, with no cut.
    expect([...ranked.slice(0, 4), ...ranked.slice(4)]).toHaveLength(input.length)
    expect(new Set(ranked)).toEqual(new Set(input))
  })

  it('keeps undated and sourceless facts with stable ties and handles an empty profile', () => {
    const a = entry('a', 'current', null)
    a.item.sources = []
    const b = entry('b', 'current', null)
    expect(orderContactProfileItems([b, a])).toEqual([a, b])
    expect(orderContactProfileItems([])).toEqual([])
  })
})
