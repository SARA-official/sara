'use client'

import { Suspense } from 'react'
import { PlatformReviewCenter } from '@/components/review-center/PlatformReviewCenter'
import styles from '@/components/admin/admin.module.css'
import { ReviewCenterState } from '@/components/review-center/ReviewCenterState'

export default function AdminReviewPage() {
  return (
    <Suspense
      fallback={
        <main className={styles.page}>
          <ReviewCenterState
            title="Loading Human Review"
            description="Preparing the workspace review context."
            busy
          />
        </main>
      }
    >
      <PlatformReviewCenter />
    </Suspense>
  )
}
