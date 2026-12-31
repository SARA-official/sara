/**
 * The address of an order project: `/tasks?board=<id>` plus the same `view` parameter the other
 * boards use (two more values) and the project's own selections. The URL is the state here too.
 */
import type { OrderFilters, OrderState } from '@/lib/api/work-orders'
import { ORDER_CLOSED_STATES, ORDER_OPEN_STATES, WITHOUT } from '@/lib/api/work-orders'

import type { ReadableSearchParams } from '../model/url-state'

export type ProjectView = 'overview' | 'topic' | 'inbox' | 'board' | 'table'
/** How the Kanban view is grouped: not at all, or into one band per main Thema. */
export type BoardGroup = 'none' | 'topic'
export interface ProjectUrl {
  view: ProjectView
  topicId: string | null
  milestoneId: string | null
  states: readonly OrderState[]
  tagId: string | null
  /** Only orders directly at the Thema, without those below it. */
  direct: boolean
  search: string | null
  taskId: string | null
  /** Kanban view only; the other views carry no grouping. */
  group: BoardGroup
}
const ALL_STATES: readonly OrderState[] = ['inbox', ...ORDER_OPEN_STATES, 'accepted', ...ORDER_CLOSED_STATES]
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu
const EMPTY: ProjectUrl = { view: 'overview', topicId: null, milestoneId: null, states: [], tagId: null, direct: false, search: null, taskId: null, group: 'none' }

export function parseProjectUrl(params: ReadableSearchParams): ProjectUrl {
  const uuid = (name: string) => {
    const value = params.get(name)?.trim() ?? ''
    return UUID.test(value) ? value : null
  }
  const uuidOrNone = (name: string) => (params.get(name) === WITHOUT ? WITHOUT : uuid(name))
  const topicId = uuidOrNone('topic')
  const milestoneId = uuidOrNone('milestone')
  const tagId = uuid('tag')
  const search = params.get('q')?.trim().slice(0, 200) || null
  const states = ALL_STATES.filter((state) => (params.get('state') ?? '').split(',').includes(state))
  const raw = params.get('view')
  const view: ProjectView =
    raw === 'inbox' || raw === 'board' || raw === 'table'
      ? raw
      : topicId && topicId !== WITHOUT
        ? 'topic'
        : raw !== 'overview' && (topicId || milestoneId || tagId || search || states.length > 0)
          ? 'table'
          : 'overview'
  return { view, topicId, milestoneId, states, tagId, direct: params.get('below') === '0', search, taskId: uuid('task'), group: view === 'board' && params.get('group') === 'topic' ? 'topic' : 'none' }
}

export function projectHref(boardId: string, target: Partial<ProjectUrl>): string {
  const url = { ...EMPTY, ...target }
  const query = new URLSearchParams({ board: boardId })
  if (url.view !== 'topic') query.set('view', url.view)
  if (url.topicId) query.set('topic', url.topicId)
  if (url.milestoneId) query.set('milestone', url.milestoneId)
  if (url.states.length > 0) query.set('state', url.states.join(','))
  if (url.tagId) query.set('tag', url.tagId)
  if (url.topicId && url.direct) query.set('below', '0')
  if (url.search) query.set('q', url.search)
  if (url.taskId) query.set('task', url.taskId)
  if (url.view === 'board' && url.group === 'topic') query.set('group', 'topic')
  return `/tasks?${query}`
}

export function orderFilters(url: ProjectUrl, states: readonly OrderState[] = url.states): OrderFilters {
  return { topicId: url.topicId, below: !url.direct, milestoneId: url.milestoneId, states, tagId: url.tagId, search: url.search }
}
