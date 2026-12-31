/** How the states of an order are grouped, coloured and counted. One table for every surface. */
import type { StackedBarTone, PrimitiveTone, IconName } from '@/design-system'
import { ORDER_CLOSED_STATES, type OrderCounts, type OrderFilters, type OrderState } from '@/lib/api/work-orders'

import { PINNED_TAGS } from './pinned-tag-names'
import { orderFilters, type ProjectUrl } from './project-url'

/** The columns. `accepted` is "Deine Freigabe": accepted by an employee, not yet released by the owner. */
export type OrderGroup = 'inbox' | 'open' | 'in_progress' | 'waiting' | 'in_review' | 'accepted' | 'closed'
export const ORDER_GROUPS: readonly { key: OrderGroup; count: keyof OrderCounts; tone: StackedBarTone; states: readonly OrderState[] }[] = [
  { key: 'inbox', count: 'inbox', tone: 'proposal', states: ['inbox'] },
  { key: 'open', count: 'open', tone: 'open', states: ['open'] },
  { key: 'in_progress', count: 'inProgress', tone: 'progress', states: ['in_progress'] },
  { key: 'waiting', count: 'waiting', tone: 'waiting', states: ['waiting'] },
  { key: 'in_review', count: 'inReview', tone: 'review', states: ['in_review', 'in_acceptance'] },
  { key: 'accepted', count: 'accepted', tone: 'accepted', states: ['accepted'] },
  { key: 'closed', count: 'closed', tone: 'done', states: ORDER_CLOSED_STATES },
]
/** Accepted into the plan and not finished: everything between inbox and result. */
export const ACTIVE_STATES: readonly OrderState[] = ['open', 'in_progress', 'waiting', 'in_review', 'in_acceptance', 'accepted']
/** Everything somebody still has to deal with, proposals included. */
export const NOT_CLOSED: readonly OrderState[] = ['inbox', ...ACTIVE_STATES]
/** What the Eingang lists. The questions are all of them, also those of orders that are in the plan already. */
export const inboxFilters = (url: ProjectUrl, tags: readonly { id: string; name: string }[] | undefined): OrderFilters => ({
  ...orderFilters(url, tags?.find((tag) => tag.id === url.tagId)?.name === PINNED_TAGS.questions ? NOT_CLOSED : ['inbox']),
  texts: true,
})
export const activeCount = (counts: OrderCounts) => counts.open + counts.inProgress + counts.waiting + counts.inReview + counts.accepted

export const groupOf = (state: OrderState): OrderGroup =>
  ORDER_GROUPS.find((group) => group.states.includes(state))?.key ?? 'closed'
export const toneOf = (state: OrderState): StackedBarTone =>
  state !== 'finished' && groupOf(state) === 'closed' ? 'open' : (ORDER_GROUPS.find((group) => group.states.includes(state))?.tone ?? 'open')

export const OUTCOME_LOOK: Partial<Record<OrderState, { tone: PrimitiveTone; icon: IconName }>> = {
  finished: { tone: 'success', icon: 'status.completed' },
  faulty: { tone: 'danger', icon: 'status.failed' },
}
