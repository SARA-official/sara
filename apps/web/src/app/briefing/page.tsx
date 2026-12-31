import { BriefingPage } from '@/features/briefing/BriefingPage'
import { AuthGuard } from '@/components/auth/AuthGuard'

export default function Page() {
  return <AuthGuard><BriefingPage /></AuthGuard>
}
