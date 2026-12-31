'use client'

import Link from 'next/link'
import { useQuery } from '@tanstack/react-query'
import { getSupportLevelOverview, type SupportLevelOverview } from '@/lib/api/activity-intelligence'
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

const SUPPORT_LEVEL_LIMIT = 8

const FRICTION_REASON_LABELS: Record<string, string> = {
  forgot: 'Forgot about it',
  hate_this: 'Avoided',
  unclear: 'Unclear next step',
  too_big: 'Too big',
  missing_information: 'Missing information',
  waiting_for_someone: 'Waiting for someone',
}

function formatFrictionReason(reason: string | null): string {
  if (!reason) return 'No reason recorded'
  return FRICTION_REASON_LABELS[reason] ?? reason
}

function supportLevelTone(level: number): 'danger' | 'neutral' {
  return level >= 4 ? 'danger' : 'neutral'
}

export function SupportLevelCard() {
  const supportLevelQuery = useQuery<SupportLevelOverview, Error>({
    queryKey: ['activity-support-level', SUPPORT_LEVEL_LIMIT],
    queryFn: () => getSupportLevelOverview(SUPPORT_LEVEL_LIMIT),
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })

  const overview = supportLevelQuery.data
  const items = overview?.items ?? []

  return (
    <PanelCard
      size="lg"
      title="Support Level"
      description="Work that has needed the most hand-holding recently."
    >
      <div className={styles.stack}>
        {supportLevelQuery.isLoading ? (
          <div className={styles.stack} role="status" aria-label="Support Level">
            {Array.from({ length: 4 }).map((_, index) => (
              <Skeleton size="lg" key={index} />
            ))}
          </div>
        ) : supportLevelQuery.error ? (
          <Alert tone="danger">
            <AlertDescription>Support level could not be loaded.</AlertDescription>
          </Alert>
        ) : items.length === 0 ? (
          <StateNotice kind="empty" message="Nothing has needed extra support recently." />
        ) : (
          <>
            <div className={styles.kpis}>
              <StatTile
                appearance="plain"
                size="sm"
                label="Needs support"
                value={overview?.summary.tasks_needing_support ?? 0}
              />
              <StatTile
                appearance="plain"
                size="sm"
                label="High escalation"
                value={overview?.summary.elevated_support_count ?? 0}
              />
              <StatTile
                appearance="plain"
                size="sm"
                label="Most common reason"
                value={formatFrictionReason(overview?.summary.most_common_friction_reason ?? null)}
              />
            </div>
            <div className={styles.rows}>
              {items.map((item) => (
                <Link
                  key={`${item.object_type}:${item.object_id}`}
                  href={item.href}
                  className={styles.rowLink}
                >
                  <span className={styles.truncate}>{item.title}</span>
                  <div className={styles.inline}>
                    <span>{formatFrictionReason(item.friction_reason)}</span>
                    <Badge
                      size="xs"
                      tone={supportLevelTone(item.support_level)}
                      icon={item.support_level >= 4 ? 'status.danger' : false}
                    >
                      Level {item.support_level}
                    </Badge>
                  </div>
                </Link>
              ))}
            </div>
          </>
        )}
      </div>
    </PanelCard>
  )
}
