'use client'

import { Suspense } from 'react'
import { PlatformReviewCenter } from '@/components/review-center/PlatformReviewCenter'
import styles from '@/components/admin/admin.module.css'
import { ReviewCenterState } from '@/components/review-center/ReviewCenterState'

export default function AdminReviewersPage() {
  return (
    <Suspense
      fallback={
        <main className={styles.page}>
          <ReviewCenterState
            title="Loading reviewer administration"
            description="Preparing the workspace reviewer context."
            busy
          />
        </main>
      }
    >
      <PlatformReviewCenter mode="reviewers" />
    </Suspense>
  )
}
