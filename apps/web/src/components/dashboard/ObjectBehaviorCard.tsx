'use client'

import Link from 'next/link'
import { useQuery } from '@tanstack/react-query'
import {
  getActivityRecents,
  getObjectBehavior,
  type ObjectBehaviorProfile,
  type RecentActivityItem,
} from '@/lib/api/activity-intelligence'
import {
  Alert,
  AlertDescription,
  Badge,
  PanelCard,
  Skeleton,
  StatTile,
  StateNotice,
} from '@/design-system'

import styles from './dashboard.module.css'

function formatDurationMs(value: string | number | null | undefined): string {
  // `null` means the recorded-close coverage could not pair the events, so no duration was
  // measured. That is NOT zero minutes, and rendering it as `0m` states a measurement the system
  // does not have -- indistinguishable, from the outside, from a real zero. A measured zero stays
  // `0m`, because a measurement of nothing is still a measurement.
  if (value === null || value === undefined || value === '') return 'n/a'
  const ms = typeof value === 'string' ? Number(value) : value
  if (!Number.isFinite(ms) || ms < 0) return 'n/a'
  if (ms === 0) return '0m'
  const totalMinutes = Math.round(ms / 60_000)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours === 0) return `${minutes}m`
  if (minutes === 0) return `${hours}h`
  return `${hours}h ${minutes}m`
}

export function ObjectBehaviorCard() {
  const recentsQuery = useQuery<RecentActivityItem[], Error>({
    queryKey: ['activity-recents', 1],
    queryFn: () => getActivityRecents(1),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })

  const target = recentsQuery.data?.[0] ?? null

  const behaviorQuery = useQuery<ObjectBehaviorProfile | null, Error>({
    queryKey: ['object-behavior', target?.object_type, target?.object_id],
    queryFn: () => getObjectBehavior(target!.object_type, target!.object_id),
    enabled: Boolean(target),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })

  const isLoading = recentsQuery.isLoading || (Boolean(target) && behaviorQuery.isLoading)
  const error = recentsQuery.error ?? behaviorQuery.error
  const profile = behaviorQuery.data ?? null

  return (
    <PanelCard
      size="lg"
      title="Object Behavior"
      description="How you have worked with your most recent object."
    >
      <div className={styles.stack}>
        {isLoading ? (
          <div className={styles.stack} role="status" aria-label="Object Behavior">
            {Array.from({ length: 4 }).map((_, index) => (
              <Skeleton size="lg" key={index} />
            ))}
          </div>
        ) : error ? (
          <Alert tone="danger">
            <AlertDescription>Object behavior could not be loaded.</AlertDescription>
          </Alert>
        ) : !target || !profile ? (
          <StateNotice kind="empty" message="No object activity recorded yet." />
        ) : (
          <>
            <Link href={target.href} className={styles.rowLink}>
              <span className={styles.strong}>{target.title}</span>
              <Badge size="xs" icon={false}>
                {target.object_type}
              </Badge>
            </Link>
            <div className={styles.kpis}>
              <StatTile appearance="plain" size="sm" label="Views" value={profile.view_count} />
              <StatTile appearance="plain" size="sm" label="Updates" value={profile.update_count} />
              <StatTile
                appearance="plain"
                size="sm"
                label="Active time"
                value={formatDurationMs(profile.total_active_duration_ms)}
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge size="xs" icon={false}>
                {profile.completed_count} completed
              </Badge>
              <Badge size="xs" icon={false}>
                {profile.postponed_count} postponed
              </Badge>
              <Badge size="xs" icon={false}>
                {profile.blocked_count} blocked
              </Badge>
              <Badge size="xs" icon={false}>
                {profile.reopened_count} reopened
              </Badge>
            </div>
          </>
        )}
      </div>
    </PanelCard>
  )
}
