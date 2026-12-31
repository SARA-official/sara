'use client'

import { useMemo } from 'react'
import Link from 'next/link'

import { AuthGuard } from '@/components/auth/AuthGuard'
import { ForumStats } from '@/components/forum/ForumStats'
import { ThreadList } from '@/components/forum/ThreadList'
import { Button, Card, PageHeader, Skeleton } from '@/design-system'
import { useAuth, getTenantId as getTenantIdFromUser } from '@/lib/supabase/auth-context'

import styles from '@/components/forum/forum.module.css'

function ForumPageContent() {
  const { user } = useAuth()
  const tenantId = useMemo(() => getTenantIdFromUser(user), [user])

  if (!tenantId) {
    return (
      <div className={styles.page} aria-busy="true">
        <div className={styles.w50}>
          <Skeleton size="lg" />
        </div>
        <Card>
          <div className={styles.stack}>
            <Skeleton size="lg" />
            <Skeleton size="lg" />
            <Skeleton size="lg" />
          </div>
        </Card>
      </div>
    )
  }

  return (
    <div className={styles.page}>
      <PageHeader
        title="Forum"
        description="Central space for team discussions, decisions, and contextual updates."
        actions={
          <>
            <Button
              variant="neutral"
              leadingIcon="action.refresh"
              onClick={() => window.location.reload()}
            >
              Refresh
            </Button>
            {user ? (
              <Button asChild leadingIcon="action.create">
                <Link href="/forum/new">New Thread</Link>
              </Button>
            ) : null}
          </>
        }
      />

      <ForumStats tenantId={tenantId} />

      <ThreadList
        params={{
          tenant_id: tenantId,
          page: 1,
          limit: 20,
          sort_by: 'last_activity_at',
          sort_order: 'desc',
          status: 'active',
        }}
        showScope
      />
    </div>
  )
}

export default function ForumPage() {
  return (
    <AuthGuard>
      <ForumPageContent />
    </AuthGuard>
  )
}
