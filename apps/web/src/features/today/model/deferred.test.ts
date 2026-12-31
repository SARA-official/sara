import { describe, expect, it } from 'vitest'
import { todayDeferredResponseSchema, todayResponseSchema } from '@sara/contracts'

import { emptyTodayPage } from '../data/empty-page'
import { applyDeferredPart } from './deferred'

const row = {
  ref: 'receipt:one', title: 'Complete recorded result', href: null, tool: null,
  at: '2026-11-10T12:00:00Z', source: 'completed', source_refs: ['task:one'],
  result: { status: 'done', evidence_ref: 'receipt:one', text: '🙂'.repeat(500) },
}
function initial() {
  return todayResponseSchema.parse({
    page: { ...emptyTodayPage(), done: [] }, as_of: '2026-11-10T12:00:00Z',
    state: 'ready', stale_since: null, parts: {}, source_reads: 0,
    deferred: { snapshot: '0123456789abcdef', parts: { done: {
      path: 'page.done', href: '/api/today/parts?part=done&snapshot=0123456789abcdef', item_count: 1, initial_count: 0,
    } } },
  })
}
const response = () => todayDeferredResponseSchema.parse({
  part: 'done', path: 'page.done', snapshot: '0123456789abcdef', value: [row],
  as_of: '2026-11-10T12:00:00Z', state: 'ready', source_reads: 0,
})

describe('Today deferred done consumer', () => {
  it('accepts the shared done contract, restores the full receipt and clears pending without duplicates', () => {
    const current = initial(), unchanged = structuredClone(current)
    const next = applyDeferredPart(current, response())
    expect(next?.page.done).toEqual([row])
    expect(next?.deferred).toBeUndefined()
    expect(current).toEqual(unchanged)
    expect(applyDeferredPart(next!, response())).toBeNull()
  })
  it('keeps done pending for another snapshot or an invalid receipt', () => {
    const current = initial()
    expect(applyDeferredPart(current, { ...response(), snapshot: 'another-snapshot' })).toBeNull()
    expect(applyDeferredPart(current, { ...response(), value: [{ title: 'Incomplete receipt' }] })).toBeNull()
    expect(current.deferred?.parts.done).toBeDefined()
  })
})
