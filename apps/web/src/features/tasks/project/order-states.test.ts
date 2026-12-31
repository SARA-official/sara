import { describe, expect, it } from 'vitest'

import { ORDER_CLOSED_STATES, ORDER_OPEN_STATES, type OrderCounts } from '@/lib/api/work-orders'

import { activeCount, ACTIVE_STATES, groupOf, ORDER_GROUPS, toneOf } from './order-states'
import { releaseOf, ruleOf } from './release-rule'

describe('states and columns', () => {
  it('puts every state into exactly one column', () => {
    const all = ['inbox', ...ORDER_OPEN_STATES, 'accepted', ...ORDER_CLOSED_STATES]
    expect(ORDER_GROUPS.flatMap((group) => group.states)).toEqual(all)
    expect(['in_review', 'in_acceptance'].map((state) => groupOf(state as 'in_review'))).toEqual(['in_review', 'in_review'])
    expect([groupOf('accepted'), groupOf('finished'), groupOf('faulty')]).toEqual(['accepted', 'closed', 'closed'])
  })
  it('counts the columns between inbox and end as active, the release included', () => {
    const counts: OrderCounts = { inbox: 1, open: 2, inProgress: 4, waiting: 8, inReview: 16, accepted: 32, closed: 64 }
    expect(activeCount(counts)).toBe(62)
    expect(ORDER_GROUPS.filter((group) => group.states.every((state) => ACTIVE_STATES.includes(state))).reduce((sum, group) => sum + counts[group.count], 0)).toBe(62)
  })
  it('shows an end without acceptance not as done', () => {
    expect([toneOf('finished'), toneOf('accepted'), toneOf('cancelled')]).toEqual(['done', 'accepted', 'open'])
  })
})

describe('release rule', () => {
  it('keeps "nothing said here" apart from yes and no', () => {
    expect([null, true, false].map((own) => ruleOf(releaseOf(own)))).toEqual([null, true, false])
  })
})
