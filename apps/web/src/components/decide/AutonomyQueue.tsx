'use client'

import { useId, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import {
  Button,
  Card,
  CodeBlock,
  PageHeader,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
} from '@/design-system'
import styles from './AutonomyQueue.module.css'

/** Frame shared by /learnings, /proposals and /approvals: title, status filter, refresh, error, list. */
export function AutonomyQueue<Status extends string>({
  title,
  description,
  status,
  statuses,
  onStatusChange,
  loading,
  onRefresh,
  failure,
  children,
}: {
  title: string
  description: string
  status: Status
  statuses: readonly { value: Status; label: string }[]
  onStatusChange: (status: Status) => void
  loading: boolean
  onRefresh: () => void
  /** The sentence of a failed read or decision. */
  failure: string | null
  children: ReactNode
}) {
  const t = useTranslations('common.autonomy.actions')
  return (
    <div className={styles.page}>
      <PageHeader title={title} description={description} />
      <div className={styles.toolbar}>
        <div className={styles.filter}>
        <Select value={status} onValueChange={(value) => onStatusChange(value as Status)}>
          <SelectTrigger size="sm" aria-label={t('status')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {statuses.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        </div>
        <Button
          variant="neutral"
          size="sm"
          besideField
          leadingIcon="action.refresh"
          loading={loading}
          onClick={onRefresh}
        >
          {t('refresh')}
        </Button>
      </div>
      {failure ? <StateNotice kind="error" message={failure} /> : null}
      {children}
    </div>
  )
}

/**
 * One titled list. While its first answer is on the way it shows the shape of the entries; "nothing here" is
 * said only once the answer has arrived.
 */
export function AutonomyQueueSection({
  title,
  intro,
  state,
  emptyText,
  children,
}: {
  title: string
  intro?: ReactNode
  state: 'waiting' | 'failed' | 'empty' | 'ready'
  emptyText: string
  children: ReactNode
}) {
  const id = useId()
  return (
    <section className={styles.section} aria-labelledby={id} aria-busy={state === 'waiting'}>
      <h2 id={id} className={styles.sectionTitle}>
        {title}
      </h2>
      {intro}
      {state === 'waiting' ? (
        <div className={styles.list} aria-hidden="true">
          {[0, 1, 2].map((row) => (
            <Card key={row}>
              <div className={styles.entry}>
                <span className={styles.lineShort}>
                  <Skeleton size="sm" />
                </span>
                <Skeleton size="lg" />
                <span className={styles.lineShort}>
                  <Skeleton size="md" />
                </span>
              </div>
            </Card>
          ))}
        </div>
      ) : state === 'empty' ? (
        <StateNotice kind="empty" message={emptyText} />
      ) : state === 'ready' ? (
        <div className={styles.list}>{children}</div>
      ) : null}
    </section>
  )
}

/** A stored payload, unchanged and complete; it scrolls inside itself. */
export function AutonomyJson({
  label,
  value,
  full = false,
}: {
  label: string
  value: unknown
  full?: boolean
}) {
  return (
    <CodeBlock label={label} maxHeight={full ? undefined : 'md'}>
      {JSON.stringify(value, null, 2)}
    </CodeBlock>
  )
}

export { styles as autonomyQueueStyles }
