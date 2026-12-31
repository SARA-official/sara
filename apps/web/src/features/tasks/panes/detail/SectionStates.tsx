'use client'

/**
 * The two states every section of the drawer shares besides its content: it is still being read, or
 * it could not be read. One rendering for all of them, from the design system's own parts.
 */

import { useTranslations } from 'next-intl'

import { Alert, Button, Skeleton } from '@/design-system'
import type { TaskDetailFailure } from './contract'

import styles from './SectionStates.module.css'

/** Lines in the shape of the coming rows. The sentence is for a screen reader. */
export function SectionLoading({ label, rows = 2 }: { label: string; rows?: number }) {
  return (
    <span className={styles.loading} role="status">
      <span className={styles.srOnly}>{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <span className={styles.line} key={index}>
          <Skeleton size="xs" />
        </span>
      ))}
    </span>
  )
}

/**
 * Which section failed, why (the backend's own reason) and the one thing the reader can do about it.
 * `status`, not `alert`: nothing the reader did was lost.
 */
export function SectionFailure({
  title,
  failure,
  hint = false,
  onRetry,
}: {
  title: string
  failure: TaskDetailFailure
  /** Say that a second try is worth it when the backend says so. */
  hint?: boolean
  onRetry: () => void
}) {
  const root = useTranslations()
  return (
    <Alert
      description={root(failure.messageKey, failure.params)}
      role="status"
      title={title}
      tone="danger"
    >
      {hint && failure.retryable ? (
        <p className={styles.hint}>{root('tasks.detail.retryHint')}</p>
      ) : null}
      <span className={styles.retry}>
        <Button hitArea="always" onClick={onRetry} size="sm" type="button" variant="neutral">
          {root('tasks.actions.retry')}
        </Button>
      </span>
    </Alert>
  )
}
