'use client'

import { Suspense } from 'react'
import { PlatformReviewCenter } from '@/components/review-center/PlatformReviewCenter'
import styles from '@/components/admin/admin.module.css'
import { ReviewCenterState } from '@/components/review-center/ReviewCenterState'

export default function AdminCapabilitiesPage() {
  return (
    <Suspense
      fallback={
        <main className={styles.page}>
          <ReviewCenterState
            title="Loading capability administration"
            description="Preparing the exact-version governance context."
            busy
          />
        </main>
      }
    >
      <PlatformReviewCenter mode="capabilities" />
    </Suspense>
  )
}
