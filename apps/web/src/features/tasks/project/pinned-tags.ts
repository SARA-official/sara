'use client'

import { useProjectOrders, useProjectTags } from '../data/use-project'
import type { OrderState } from '@/lib/api/work-orders'
import { PINNED_TAGS, type PinnedTag } from './pinned-tag-names'

export { PINNED, PINNED_TAGS, type PinnedTag } from './pinned-tag-names'

/** Tag id and exact number of orders in these states; null while unknown or when the tag does not exist. */
export function usePinnedTag(projectId: string, tag: PinnedTag, states: readonly OrderState[]) {
  const tags = useProjectTags()
  const tagId = tags.data?.find((entry) => entry.name === PINNED_TAGS[tag])?.id ?? null
  const query = useProjectOrders(projectId, { tagId, states }, tagId !== null)
  return { tag, tagId, pending: tags.isPending || (tagId !== null && query.isPending), total: tagId ? query.total : null, onlyInbox: query.items.every((order) => order.state === 'inbox') }
}
