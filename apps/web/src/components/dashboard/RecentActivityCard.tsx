'use client'

import Link from 'next/link'
import { useQuery } from '@tanstack/react-query'
import {
  Alert,
  AlertDescription,
  PanelCard,
  SaraIcon,
  Skeleton,
  StateNotice,
  type IconName,
} from '@/design-system'
import type { ActivityDestinationType } from '@sara/contracts'
import { getActivityRecents, type RecentActivityItem } from '@/lib/api/activity-intelligence'

import styles from './dashboard.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const RECENTS_LIMIT = 8

const OBJECT_TYPE_ICON: Record<ActivityDestinationType, IconName> = {
  task: 'entity.task',
  task_board: 'navigation.views',
  note: 'entity.note',
  chat_thread: 'navigation.chat',
  contact: 'entity.contact',
  company: 'entity.company',
  initiative: 'entity.initiative',
  approval: 'navigation.approvals',
  email_message: 'entity.email',
}

function formatTs(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

export function RecentActivityCard() {
  const recentsQuery = useQuery<RecentActivityItem[], Error>({
    queryKey: ['activity-recents', RECENTS_LIMIT],
    queryFn: () => getActivityRecents(RECENTS_LIMIT),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })

  const items = recentsQuery.data ?? []

  return (
    <PanelCard
      size="lg"
      title="Recently Worked On"
      description="Objects you opened most recently, across tasks, notes, and more."
    >
      <div className={styles.stack}>
        {recentsQuery.isLoading ? (
          <div className={styles.stack} role="status" aria-label="Recently Worked On">
            {Array.from({ length: 4 }).map((_, index) => (
              <Skeleton size="lg" key={index} />
            ))}
          </div>
        ) : recentsQuery.error ? (
          <Alert tone="danger">
            <AlertDescription>Recent activity could not be loaded.</AlertDescription>
          </Alert>
        ) : items.length === 0 ? (
          <StateNotice kind="empty" message="Nothing opened yet." />
        ) : (
          <div className={styles.rows}>
            {items.map((item) => (
              <Link
                key={`${item.object_type}:${item.object_id}`}
                href={item.href}
                className={styles.rowLink}
              >
                <span className={styles.rowTitle}>
                  <SaraIcon
                    name={OBJECT_TYPE_ICON[item.object_type] ?? 'entity.note'}
                    size="md"
                    decorative
                    className={styles.muted}
                  />
                  <span className={styles.truncate}>{item.title}</span>
                </span>
                <span className={styles.metaFixed}>{formatTs(item.last_opened_at)}</span>
              </Link>
            ))}
          </div>
        )}
      </div>
    </PanelCard>
  )
}
