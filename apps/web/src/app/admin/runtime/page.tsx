import { PlatformRuntimeSettingsPage } from '@/components/admin/PlatformRuntimeSettingsPage'
import { OnboardingPromptSettingsCard } from '@/components/admin/OnboardingPromptSettingsCard'

export default function AdminRuntimePage() {
  return (
    <PlatformRuntimeSettingsPage>
      <OnboardingPromptSettingsCard />
    </PlatformRuntimeSettingsPage>
  )
}
