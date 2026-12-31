/**
 * The Kanban view's own rules, kept apart from the screen so they can be read and tested alone:
 * which column a card is in, which band (main Thema) it belongs to, and what a band's numbers may say.
 */
import { WITHOUT, type OrderCounts, type OrderRow, type TopicNode } from '@/lib/api/work-orders'

import { ORDER_GROUPS, type OrderGroup } from './order-states'

/** A band's key and a column's group, in one status string: the board draws one column per status. */
const SEP = '|'
export const columnKey = (lane: string, group: OrderGroup) => `${lane}${SEP}${group}`
export function parseColumnKey(key: string): { lane: string; group: OrderGroup } {
  const at = key.lastIndexOf(SEP)
  return at < 0 ? { lane: '', group: key as OrderGroup } : { lane: key.slice(0, at), group: key.slice(at + 1) as OrderGroup }
}

export interface Lane {
  /** The main Thema's id, or `none` for orders that have no Thema. */
  key: string
  name: string
  /** Counts of everything below the main Thema, from the project overview. */
  totals: OrderCounts
}

/** The main Thema an order sits under: the top of its chain of main places. `none` without a Thema. */
export function laneResolver(topics: readonly TopicNode[]): (topicId: string | null | undefined) => string {
  const main = new Map(topics.filter((node) => node.isMainPlace).map((node) => [node.id, node]))
  return (topicId) => {
    if (!topicId) return WITHOUT
    let node = main.get(topicId)
    for (let step = 0; node?.parentId && step < 64; step += 1) node = main.get(node.parentId)
    return node?.id ?? WITHOUT
  }
}

/** The bands in the order of the tree. A band with nothing in it is not drawn. */
export function lanesOf(topics: readonly TopicNode[], withoutTopic: OrderCounts | undefined, noTopicName: string): Lane[] {
  const lanes: Lane[] = topics
    .filter((node) => node.isMainPlace && node.parentId === null)
    .map((node) => ({ key: node.id, name: node.name, totals: node.totals }))
  if (withoutTopic) lanes.push({ key: WITHOUT, name: noTopicName, totals: withoutTopic })
  return lanes
}

export const countIn = (counts: OrderCounts, group: OrderGroup) => counts[ORDER_GROUPS.find((entry) => entry.key === group)!.count]
export const sumOf = (counts: OrderCounts, groups: readonly OrderGroup[]) => groups.reduce((sum, group) => sum + countIn(counts, group), 0)

/**
 * What a cell (one band, one column) may claim as its number. The overview counts are exact for the
 * whole project; once anything narrows the list they no longer apply, and then only a column that is
 * loaded completely can be counted. Otherwise there is no number: never the length of what happens
 * to be loaded.
 */
export function cellTotal(opts: { narrowed: boolean; overview: number | null; columnComplete: boolean; inCell: number }): number | null {
  if (!opts.narrowed) return opts.overview
  return opts.columnComplete ? opts.inCell : null
}

/** Cards of the group that belong to the band. */
export const cardsOfLane = (items: readonly OrderRow[], laneOf: (topicId: string | null | undefined) => string, lane: string) =>
  items.filter((order) => laneOf(order.topic?.id) === lane)

/** Whether Eingang (or any other column) starts folded: the remembered choice, else only Eingang is. */
export const DEFAULT_FOLDED: readonly OrderGroup[] = ['inbox']
