'use client'

import Link from 'next/link'
import { useParams } from 'next/navigation'

import { AuthGuard } from '@/components/auth/AuthGuard'
import { ThreadDetail } from '@/components/forum/ThreadDetail'
import { Button, StateNotice } from '@/design-system'
import { useAuth, getTenantId as getTenantIdFromUser } from '@/lib/supabase/auth-context'

import styles from '@/components/forum/forum.module.css'

function ThreadDetailPageContent() {
  const params = useParams<{ id: string }>()
  const { user } = useAuth()
  const tenantId = getTenantIdFromUser(user)
  const threadId = params?.id

  if (!threadId) {
    return (
      <div className={styles.page}>
        <StateNotice kind="empty" message="Invalid thread id." />
      </div>
    )
  }

  return (
    <div className={styles.page}>
      <div>
        <Button asChild variant="ghost" size="sm" leadingIcon="navigation.back">
          <Link href="/forum">Back to Forum</Link>
        </Button>
      </div>

      <ThreadDetail
        threadId={threadId}
        tenantId={tenantId}
        authorId={user?.id || ''}
        authorType="user"
      />
    </div>
  )
}

export default function ThreadDetailPage() {
  return (
    <AuthGuard>
      <ThreadDetailPageContent />
    </AuthGuard>
  )
}
