import { AuthGuard } from '@/components/auth/AuthGuard'
import { TimelinePage } from '@/components/timeline/TimelinePage'

export default function TimelineRoutePage() {
  return (
    <AuthGuard>
      <TimelinePage />
    </AuthGuard>
  )
}
