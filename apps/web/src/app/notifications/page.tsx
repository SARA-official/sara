import { AuthGuard } from '@/components/auth/AuthGuard'
import { NotificationsPage } from '@/components/notifications/NotificationsPage'

export default function NotificationsRoute() {
  return (
    <AuthGuard>
      <NotificationsPage />
    </AuthGuard>
  )
}
