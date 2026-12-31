/** Cache keys of an order project. Not a client module: the server fills the same entries (`server/project-seed.ts`). */
import type { OrderFilters } from '@/lib/api/work-orders'

import { taskKeys } from './query-keys'

/* Every key nests under `taskKeys.all`, so the realtime and bulk invalidations of the tasks route reach it. */
export const projectKeys = {
  list: [...taskKeys.all, 'order-projects'] as const,
  all: [...taskKeys.all, 'order-project'] as const,
  overview: (projectId: string) => [...projectKeys.all, 'overview', projectId] as const,
  orders: (projectId: string, filters: OrderFilters) => [...projectKeys.all, 'orders', projectId, filters] as const,
  tags: [...taskKeys.all, 'order-project-tags'] as const,
  topic: (topicId: string) => [...projectKeys.all, 'topic', topicId] as const,
  stands: (topicId: string) => [...projectKeys.all, 'stands', topicId] as const,
  rules: (text: string) => ['work-rules', text] as const,
  basis: (orderId: string) => [...projectKeys.all, 'basis', orderId] as const,
  order: (orderId: string) => [...projectKeys.all, 'order', orderId] as const,
}
