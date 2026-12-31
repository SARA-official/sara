'use client'

import { useCallback, useRef, useState } from 'react'
import {
  getContactsV2ListOverview,
  type ContactsV2ListOverviewRead,
  type ContactsV2ListQuery,
} from '@/lib/api/contacts'

type ListData = NonNullable<ContactsV2ListOverviewRead['data']>

interface Loaded {
  /** The list and the snapshot the pages below belong to; any other key discards them. */
  key: string
  pages: ListData[]
}

/**
 * Continuous loading for the contacts list: the first page comes from `useContactsV2List`, the
 * following ones are read with the cursor Core signed for that same query and snapshot, and
 * appended. Nothing is dropped: the merged list is every row read so far, and `hasMore` says
 * whether Core still holds more. A cursor Core refuses (the snapshot moved) stops the loading and
 * is reported, never retried silently.
 */
export function useLoadedContactPages(
  query: ContactsV2ListQuery,
  first: ListData | undefined
): {
  data: ListData | undefined
  hasMore: boolean
  loading: boolean
  failed: boolean
  loadMore: () => void
  retry: () => void
} {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const inFlight = useRef(false)

  const key = first
    ? JSON.stringify([{ ...query, page: 1, cursor: undefined }, first.page_info.dataset_revision])
    : ''
  const pages = loaded && loaded.key === key ? loaded.pages : []
  const last = pages.length ? pages[pages.length - 1]! : first
  const hasMore = Boolean(last?.page_info.has_more && last.page_info.next_cursor)

  const loadMore = useCallback(() => {
    if (!first || !last || inFlight.current) return
    const cursor = last.page_info.has_more ? last.page_info.next_cursor : null
    if (!cursor) return
    inFlight.current = true
    setLoading(true)
    setFailed(false)
    void getContactsV2ListOverview({ ...query, page: 1, cursor })
      .then((next) => {
        if (!next.data) throw new Error('empty page')
        const page = next.data
        setLoaded((current) => ({
          key,
          pages: [...(current && current.key === key ? current.pages : []), page],
        }))
      })
      .catch(() => setFailed(true))
      .finally(() => {
        inFlight.current = false
        setLoading(false)
      })
  }, [first, last, query, key])

  if (!first) return { data: undefined, hasMore: false, loading, failed, loadMore, retry: loadMore }
  if (!pages.length) return { data: first, hasMore, loading, failed, loadMore, retry: loadMore }

  const seen = new Set(first.items.map((item) => item.id))
  const items = [...first.items]
  for (const page of pages) {
    for (const item of page.items) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      items.push(item)
    }
  }
  return {
    data: { ...first, items, page_info: pages[pages.length - 1]!.page_info },
    hasMore,
    loading,
    failed,
    loadMore,
    retry: loadMore,
  }
}
