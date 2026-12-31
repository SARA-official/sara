import { Suspense } from 'react'
import { AuthGuard } from '@/components/auth/AuthGuard'
import { DecideView } from '@/components/decide/DecideView'

export default function DecidePage() {
  return (
    <AuthGuard>
      <Suspense fallback={null}>
        <DecideView />
      </Suspense>
    </AuthGuard>
  )
}
