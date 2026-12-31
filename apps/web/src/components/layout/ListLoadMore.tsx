'use client'

import { useEffect, useRef, type ReactNode } from 'react'
import { Spinner } from '@/design-system'
import styles from './list-load-more.module.css'

interface Props {
  children: ReactNode
  /** The source still holds rows that are not loaded. */
  hasMore: boolean
  loading: boolean
  /** Called when the end of the list scrolls into view. */
  onLoadMore: () => void
  /** Accessible name of the spinner, e.g. "Loading more contacts". */
  label: string
}

/**
 * Continuous loading for a list: no button, no page numbers. A one pixel sentinel after the list
 * asks for the next rows when it scrolls into view; while they load a fade with a spinner sits over
 * the last rows. The fade is absolute, so the scroll height never depends on the loading state.
 */
export function ListLoadMore({ children, hasMore, loading, onLoadMore, label }: Props) {
  const sentinelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const node = sentinelRef.current
    if (!node || !hasMore || loading) return
    if (typeof IntersectionObserver === 'undefined') return
    // Created again after every read, so a sentinel that is still in view asks again.
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onLoadMore()
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasMore, loading, onLoadMore])

  return (
    <div className={styles.host}>
      {children}
      {hasMore ? <div ref={sentinelRef} className={styles.sentinel} aria-hidden="true" /> : null}
      {loading ? (
        <div className={styles.fade} role="status" aria-label={label}>
          <Spinner size="md" decorative />
        </div>
      ) : null}
    </div>
  )
}
