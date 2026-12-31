/**
 * Without zod on purpose: the browser needs these on every page, long before it checks an answer.
 * Import this file by its path there; everything else gets it from the package as before.
 */
export const WORK_ORDER_OUTCOMES = ['accepted', 'faulty', 'cancelled', 'replaced', 'retired'] as const
export type WorkOrderOutcome = (typeof WORK_ORDER_OUTCOMES)[number]
/** The end of an order. `accepted` is not among them: an employee has accepted, the owner has not looked yet. */
export const WORK_ORDER_CLOSED_STATES = ['finished', 'faulty', 'cancelled', 'replaced', 'retired'] as const

const work = '/api/work'
export const WORK_ENDPOINTS = {
  /** Not `/projects`: that address belongs to the company projects of the Work page. */
  projects: `${work}/order-projects`,
  project: (projectId: string) => `${work}/order-projects/${projectId}`,
  overview: (projectId: string) => `${work}/projects/${projectId}/overview`,
  topics: (projectId: string) => `${work}/projects/${projectId}/topics`,
  milestones: (projectId: string) => `${work}/projects/${projectId}/milestones`,
  orders: (projectId: string) => `${work}/projects/${projectId}/orders`,
  ordersRelease: (projectId: string) => `${work}/projects/${projectId}/orders/release`,
  topic: (topicId: string) => `${work}/topics/${topicId}`,
  topicStand: (topicId: string) => `${work}/topics/${topicId}/stand`,
  topicRelease: (topicId: string) => `${work}/topics/${topicId}/release`,
  topicPlaces: (topicId: string) => `${work}/topics/${topicId}/places`,
  topicPlace: (topicId: string, parentId: string) => `${work}/topics/${topicId}/places/${parentId}`,
  topicRules: (topicId: string) => `${work}/topics/${topicId}/rules`,
  topicRule: (topicId: string, linkId: string) => `${work}/topics/${topicId}/rules/${linkId}`,
  /** Rules and decisions SARA knows, to link one of them. */
  rules: `${work}/rules`,
  milestone: (milestoneId: string) => `${work}/milestones/${milestoneId}`,
  milestoneRelease: (milestoneId: string) => `${work}/milestones/${milestoneId}/release`,
  milestoneFinish: (milestoneId: string) => `${work}/milestones/${milestoneId}/finish`,
  order: (orderId: string) => `${work}/orders/${orderId}`,
  orderAnswer: (orderId: string) => `${work}/orders/${orderId}/answer`,
  /** Rules, decisions and answers the order is judged by. */
  orderBasis: (orderId: string) => `${work}/orders/${orderId}/basis`,
  orderInbox: (orderId: string) => `${work}/orders/${orderId}/inbox`,
  orderResult: (orderId: string) => `${work}/orders/${orderId}/result`,
  orderReopen: (orderId: string) => `${work}/orders/${orderId}/reopen`,
  orderSendBack: (orderId: string) => `${work}/orders/${orderId}/send-back`,
  orderLinks: (orderId: string) => `${work}/orders/${orderId}/links`,
  orderLink: (orderId: string, linkId: string) => `${work}/orders/${orderId}/links/${linkId}`,
} as const
