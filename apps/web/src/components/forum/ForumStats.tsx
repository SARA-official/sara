'use client'

import { Badge, Card, Skeleton, StatTile, StateNotice } from '@/design-system'
import { useForumStats } from '@/lib/forum-queries'

import styles from './forum.module.css'

interface ForumStatsProps {
  tenantId: string
}

export function ForumStats({ tenantId }: ForumStatsProps) {
  const { data: stats, isLoading, isError, error, refetch, isFetching } = useForumStats(tenantId)

  if (isLoading) {
    return (
      <div className={styles.stats} aria-busy="true">
        {[...Array(4)].map((_, i) => (
          <Card key={i} size="sm">
            <div className={styles.stat}>
              <div className={styles.w75}>
                <Skeleton size="sm" />
              </div>
              <div className={styles.w25}>
                <Skeleton size="sm" />
              </div>
            </div>
          </Card>
        ))}
      </div>
    )
  }

  if (isError) {
    return (
      <Card>
        <StateNotice
          kind="error"
          message={error instanceof Error ? error.message : 'Failed to load forum stats'}
          action={{ label: 'Retry', onAction: () => (isFetching ? undefined : void refetch()) }}
        />
      </Card>
    )
  }

  const statCards = [
    { title: 'Total Threads', value: stats?.total_threads || 0 },
    { title: 'Active Threads', value: stats?.active_threads || 0 },
    { title: 'Total Posts', value: stats?.total_posts || 0 },
    { title: 'Total Reactions', value: stats?.total_reactions || 0 },
  ]

  const scope = stats?.threads_by_scope
  const scopeEntries = scope
    ? [
        { key: 'Global', value: scope.global },
        { key: 'Projects', value: scope.project },
        { key: 'Companies', value: scope.company },
        { key: 'Contacts', value: scope.contact },
        { key: 'Tasks', value: scope.task },
      ]
    : []

  return (
    <div className={styles.stack}>
      <div className={styles.stats}>
        {statCards.map((card) => (
          <StatTile key={card.title} label={card.title} value={card.value.toLocaleString()} />
        ))}
      </div>

      {scopeEntries.length > 0 ? (
        <div className={styles.row}>
          <span className={styles.eyebrow}>Threads by Scope</span>
          {scopeEntries.map((entry) => (
            <Badge key={entry.key} icon={false}>
              {entry.key}: {entry.value}
            </Badge>
          ))}
        </div>
      ) : null}
    </div>
  )
}
