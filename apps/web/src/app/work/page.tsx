import { Suspense } from 'react'
import { AuthGuard } from '@/components/auth/AuthGuard'
import { WorkScreen } from '@/features/work/WorkScreen'

/** The Work route is the home for the three work views. */
export default function WorkPage() {
  return (
    <AuthGuard>
      <Suspense>
        <WorkScreen />
      </Suspense>
    </AuthGuard>
  )
}
