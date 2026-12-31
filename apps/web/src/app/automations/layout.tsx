import { AuthGuard } from '@/components/auth/AuthGuard'
import { AutomationsSettingsFrame } from '@/components/processes/AutomationsSettingsFrame'

export default function AutomationsLayout({ children }: { children: React.ReactNode }) {
  return (
    <AuthGuard>
      <AutomationsSettingsFrame>{children}</AutomationsSettingsFrame>
    </AuthGuard>
  )
}
