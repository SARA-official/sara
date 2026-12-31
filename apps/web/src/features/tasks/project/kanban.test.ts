import { describe, expect, it } from 'vitest'

import type { OrderCounts, TopicNode } from '@/lib/api/work-orders'

import { cardsOfLane, cellTotal, columnKey, lanesOf, laneResolver, parseColumnKey, sumOf } from './kanban'

const counts = (patch: Partial<OrderCounts> = {}): OrderCounts => ({ inbox: 0, open: 0, inProgress: 0, waiting: 0, inReview: 0, accepted: 0, closed: 0, ...patch })
const node = (id: string, parentId: string | null, isMainPlace = true, totals = counts()): TopicNode =>
  ({ id, name: `T-${id}`, label: null, parentId, isMainPlace, level: 1, state: 'ok', released: false, archived: false, responsible: null, counts: counts(), totals })

const tree = [node('a', null, true, counts({ open: 3 })), node('a1', 'a'), node('a11', 'a1'), node('b', null), node('a1', 'b', false)]

describe('kanban keys', () => {
  it('round-trips a band and a column', () => {
    expect(parseColumnKey(columnKey('0f9b-uuid', 'in_progress'))).toEqual({ lane: '0f9b-uuid', group: 'in_progress' })
    expect(parseColumnKey(columnKey('none', 'inbox'))).toEqual({ lane: 'none', group: 'inbox' })
  })
})

describe('laneResolver', () => {
  const laneOf = laneResolver(tree)
  it('walks the main places up to the main Thema', () => {
    expect(laneOf('a11')).toBe('a')
    expect(laneOf('a1')).toBe('a')
    expect(laneOf('b')).toBe('b')
  })
  it('puts an order without a Thema, or with an unknown one, in the band for no Thema', () => {
    expect(laneOf(null)).toBe('none')
    expect(laneOf('missing')).toBe('none')
  })
})

describe('lanesOf', () => {
  it('lists main Themen in tree order and the orders without a Thema last', () => {
    expect(lanesOf(tree, counts({ open: 1 }), 'Ohne Thema').map((lane) => lane.key)).toEqual(['a', 'b', 'none'])
  })
  it('sums the exact counts of a band', () => {
    expect(sumOf(lanesOf(tree, undefined, 'x')[0]!.totals, ['open', 'closed'])).toBe(3)
  })
})

describe('cellTotal', () => {
  it('uses the overview while nothing narrows the list', () => {
    expect(cellTotal({ narrowed: false, overview: 7, columnComplete: false, inCell: 2 })).toBe(7)
  })
  it('counts a narrowed cell only when its column is loaded completely', () => {
    expect(cellTotal({ narrowed: true, overview: 7, columnComplete: true, inCell: 2 })).toBe(2)
    expect(cellTotal({ narrowed: true, overview: 7, columnComplete: false, inCell: 2 })).toBeNull()
  })
})

describe('cardsOfLane', () => {
  it('keeps the cards of one band in order', () => {
    const rows = [{ id: '1', topic: { id: 'a11', name: '' } }, { id: '2', topic: null }, { id: '3', topic: { id: 'b', name: '' } }] as never
    expect(cardsOfLane(rows, laneResolver(tree), 'a').map((order) => order.id)).toEqual(['1'])
    expect(cardsOfLane(rows, laneResolver(tree), 'none').map((order) => order.id)).toEqual(['2'])
  })
})
