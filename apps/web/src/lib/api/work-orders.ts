/**
 * Transport and types of the order projects (`/api/work`): projects, Themen (topics), milestones,
 * orders. The one place that knows the paths; hooks live in `features/tasks/data/use-project.ts`.
 */
import type { z } from 'zod'

import { WORK_ENDPOINTS, WORK_ORDER_CLOSED_STATES, WORK_ORDER_OUTCOMES } from '@sara/contracts/src/work-constants'
import type {
  WorkOrderAnswerInput,
  TaskAcceptanceCriterionPatchSchema, WorkOrderBasis, WorkMilestone, WorkMilestoneCreateInput, WorkMilestoneUpdateInput, WorkOrderCreateInput, WorkOrderDetail, WorkOrderInboxInput, WorkOrderLinkKind,
  WorkOrderPage, WorkOrderResultInput, WorkOrderState, WorkOrderUpdateInput, WorkOverview, WorkProject, WorkStand, WorkTopicCreateInput, WorkTopicDetail, WorkTopicNode,
  WorkTopicUpdateInput, WorkRuleMatches,
} from '@sara/contracts'

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'
import { TaskApiRequestError } from './tasks'

export type {
  WorkActor, WorkMilestone, WorkRef,
  WorkCounts as OrderCounts, WorkNeedsYouItem as NeedsYouItem, WorkOrderCheck as OrderCheck, WorkOrderDetail as OrderDetail, WorkOrderLinkKind as OrderLinkKind, WorkOrderVerdict as OrderVerdict, WorkOrderRun as OrderRun, WorkReleaseRule as ReleaseRule,
  WorkOrderOutcome as OrderOutcome, WorkOrderPage as OrderPage, WorkOrderReference as OrderNumberRef, WorkOrderRow as OrderRow, WorkOrderState as OrderState,
  WorkOverview as ProjectOverview, WorkRunningItem as RunningItem, WorkStand as TopicStand, WorkTopicDetail as TopicDetail, WorkTopicNode as TopicNode, WorkRule as TopicRule,
} from '@sara/contracts'

export const ORDER_OPEN_STATES = ['open', 'in_progress', 'waiting', 'in_review', 'in_acceptance'] as const
/** The end of an order. `accepted` is neither open nor ended: it waits for the release by the owner. */
export const ORDER_CLOSED_STATES = WORK_ORDER_CLOSED_STATES
export const ORDER_OUTCOMES = WORK_ORDER_OUTCOMES
export type SessionMode = WorkOrderDetail['order']['sessionMode']
/** A project that has a board, which is what this screen opens on. */
export type OrderProject = WorkProject & { boardId: string }

/** `none` lists what has no Thema or no milestone. */
export const WITHOUT = 'none'
export interface OrderFilters {
  topicId?: string | null
  /** With `topicId`: also everything below it. */
  below?: boolean
  milestoneId?: string | null
  states?: readonly WorkOrderState[]
  tagId?: string | null
  search?: string | null
  /** Every order with the texts its card shows. */
  texts?: boolean
}
export type CheckPatch = z.input<typeof TaskAcceptanceCriterionPatchSchema>

async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers = new Headers(await getAuthHeaders())
  if (body === undefined) headers.delete('Content-Type')
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    method,
    headers,
    cache: 'no-store',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  })
  const payload = response.status === 204 ? null : await response.json().catch(() => null)
  if (!response.ok) throw new TaskApiRequestError(`Work request failed (${response.status})`, response.status, payload)
  return payload as T
}

/** Create inputs as a caller writes them: only the fields it has. */
export type TopicCreateInput = Partial<WorkTopicCreateInput> & { name: string }
export type OrderCreateInput = Partial<WorkOrderCreateInput> & { title: string }
export type MilestoneCreateInput = Partial<WorkMilestoneCreateInput> & { title: string; topicId: string }
const criteria = (orderId: string, checkId?: string) => `/api/tasks/${orderId}/criteria${checkId ? `/${checkId}` : ''}`

/** Only entries that name a board and a number prefix are order projects; anything else is ignored. */
export function orderProjectsOf(page: unknown): OrderProject[] {
  const items = (page as { items?: unknown } | null)?.items
  return (Array.isArray(items) ? (items as (Partial<OrderProject> | null)[]) : [])
    .filter((entry): entry is OrderProject => typeof entry?.boardId === 'string' && typeof entry.prefix === 'string')
}

export function ordersPath(projectId: string, filters: OrderFilters, cursor: string | null): string {
  const query = new URLSearchParams()
  if (filters.topicId) {
    query.set('topic', filters.topicId)
    if (filters.below !== false && filters.topicId !== WITHOUT) query.set('below', '1')
  }
  if (filters.milestoneId) query.set('milestone', filters.milestoneId)
  if (filters.states?.length) query.set('state', filters.states.join(','))
  if (filters.tagId) query.set('tag', filters.tagId)
  if (filters.search) query.set('q', filters.search)
  if (filters.texts) query.set('texts', '1')
  if (cursor) query.set('cursor', cursor)
  return `${WORK_ENDPOINTS.orders(projectId)}?${query}`
}

export const workApi = {
  projects: async (signal?: AbortSignal): Promise<OrderProject[]> => {
    return orderProjectsOf(await request(WORK_ENDPOINTS.projects, 'GET', undefined, signal))
  },
  overview: (projectId: string, signal?: AbortSignal) => request<WorkOverview>(WORK_ENDPOINTS.overview(projectId), 'GET', undefined, signal),
  topics: (projectId: string, signal?: AbortSignal) => request<{ items: WorkTopicNode[] }>(WORK_ENDPOINTS.topics(projectId), 'GET', undefined, signal),
  milestones: (projectId: string, signal?: AbortSignal) => request<{ items: WorkMilestone[] }>(WORK_ENDPOINTS.milestones(projectId), 'GET', undefined, signal),
  orders: (projectId: string, filters: OrderFilters, cursor: string | null, signal?: AbortSignal) =>
    request<WorkOrderPage>(ordersPath(projectId, filters, cursor), 'GET', undefined, signal),
  topic: (topicId: string, signal?: AbortSignal) => request<WorkTopicDetail>(WORK_ENDPOINTS.topic(topicId), 'GET', undefined, signal),
  stands: (topicId: string, signal?: AbortSignal) => request<{ items: WorkStand[] }>(WORK_ENDPOINTS.topicStand(topicId), 'GET', undefined, signal),
  createTopic: (projectId: string, input: TopicCreateInput) => request<WorkTopicDetail>(WORK_ENDPOINTS.topics(projectId), 'POST', input),
  updateTopic: (topicId: string, patch: Partial<WorkTopicUpdateInput> & { rowVersion: number }) => request<WorkTopicDetail>(WORK_ENDPOINTS.topic(topicId), 'PATCH', patch),
  addPlace: (topicId: string, parentId: string, main: boolean) => request<WorkTopicDetail>(WORK_ENDPOINTS.topicPlaces(topicId), 'POST', { parentId, main }),
  makeMainPlace: (topicId: string, parentId: string) => request<WorkTopicDetail>(WORK_ENDPOINTS.topicPlace(topicId, parentId), 'PATCH', { main: true }),
  removePlace: (topicId: string, parentId: string) => request<WorkTopicDetail>(WORK_ENDPOINTS.topicPlace(topicId, parentId), 'DELETE'),
  writeStand: (topicId: string, body: string, baseVersion: number) => request<WorkTopicDetail>(WORK_ENDPOINTS.topicStand(topicId), 'POST', { body, baseVersion }),
  rules: (text: string, signal?: AbortSignal) => request<WorkRuleMatches>(`${WORK_ENDPOINTS.rules}?${new URLSearchParams({ q: text })}`, 'GET', undefined, signal),
  linkRule: (topicId: string, ruleId: string) => request<WorkTopicDetail>(WORK_ENDPOINTS.topicRules(topicId), 'POST', { ruleId }),
  unlinkRule: (topicId: string, linkId: string) => request<WorkTopicDetail>(WORK_ENDPOINTS.topicRule(topicId, linkId), 'DELETE'),
  releaseTopic: (topicId: string, released: boolean) => request<WorkTopicDetail>(WORK_ENDPOINTS.topicRelease(topicId), 'POST', { released }),
  createMilestone: (projectId: string, input: MilestoneCreateInput) => request<WorkMilestone>(WORK_ENDPOINTS.milestones(projectId), 'POST', input),
  updateMilestone: (milestoneId: string, input: Partial<WorkMilestoneUpdateInput>) => request<WorkMilestone>(WORK_ENDPOINTS.milestone(milestoneId), 'PATCH', input),
  releaseMilestone: (milestoneId: string, released: boolean) => request<WorkMilestone>(WORK_ENDPOINTS.milestoneRelease(milestoneId), 'POST', { released }),
  finishMilestone: (milestoneId: string) => request<WorkMilestone>(WORK_ENDPOINTS.milestoneFinish(milestoneId), 'POST'),
  order: (orderId: string, signal?: AbortSignal) => request<WorkOrderDetail>(WORK_ENDPOINTS.order(orderId), 'GET', undefined, signal),
  createOrder: (projectId: string, input: OrderCreateInput) => request<WorkOrderDetail>(WORK_ENDPOINTS.orders(projectId), 'POST', input),
  answer: (orderId: string, input: WorkOrderAnswerInput) => request<WorkOrderDetail>(WORK_ENDPOINTS.orderAnswer(orderId), 'POST', input),
  updateOrder: (orderId: string, patch: Partial<WorkOrderUpdateInput>) => request<WorkOrderDetail>(WORK_ENDPOINTS.order(orderId), 'PATCH', patch),
  inbox: (orderId: string, input: Partial<WorkOrderInboxInput> & { action: WorkOrderInboxInput['action'] }) => request<WorkOrderDetail>(WORK_ENDPOINTS.orderInbox(orderId), 'POST', input),
  result: (orderId: string, input: Partial<WorkOrderResultInput> & { outcome: WorkOrderResultInput['outcome'] }) => request<WorkOrderDetail>(WORK_ENDPOINTS.orderResult(orderId), 'POST', input),
  /** The order was held; whoever it is assigned to may begin now. */
  letGoOn: (orderId: string) => request<unknown>(`/api/tasks/${orderId}/resume`, 'POST', {}),
  reopen: (orderId: string) => request<WorkOrderDetail>(WORK_ENDPOINTS.orderReopen(orderId), 'POST'),
  sendBack: (orderId: string, reason: string) => request<WorkOrderDetail>(WORK_ENDPOINTS.orderSendBack(orderId), 'POST', { reason }),
  /** The owner releases what employees have accepted: all of these orders, or none. */
  release: (projectId: string, orderIds: readonly string[]) => request<unknown>(WORK_ENDPOINTS.ordersRelease(projectId), 'POST', { orderIds }),
  basis: (orderId: string, signal?: AbortSignal) => request<WorkOrderBasis>(WORK_ENDPOINTS.orderBasis(orderId), 'GET', undefined, signal),
  setAutomaticAcceptance: (projectId: string, automaticAcceptance: boolean) => request<WorkProject>(WORK_ENDPOINTS.project(projectId), 'PATCH', { automaticAcceptance }),
  /** Said again for an existing "after" link it only changes `afterRelease`. */
  addLink: (orderId: string, kind: WorkOrderLinkKind, otherOrderId: string, afterRelease?: boolean) =>
    request<WorkOrderDetail>(WORK_ENDPOINTS.orderLinks(orderId), 'POST', { kind, otherOrderId, ...(afterRelease === undefined ? {} : { afterRelease }) }),
  removeLink: (orderId: string, linkId: string) => request<WorkOrderDetail>(WORK_ENDPOINTS.orderLink(orderId, encodeURIComponent(linkId)), 'DELETE'),
  addCheck: (orderId: string, text: string) => request<unknown>(criteria(orderId), 'POST', { text }),
  updateCheck: (orderId: string, checkId: string, patch: CheckPatch) => request<unknown>(criteria(orderId, checkId), 'PATCH', patch),
  removeCheck: (orderId: string, checkId: string) => request<unknown>(criteria(orderId, checkId), 'DELETE'),
}
