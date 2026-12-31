import { AuthGuard } from '@/components/auth/AuthGuard'
import './calendar-print.css'

export default function CalendarLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return <AuthGuard>{children}</AuthGuard>
}
