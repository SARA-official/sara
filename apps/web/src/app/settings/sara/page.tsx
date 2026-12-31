import { SaraSettingsTabs } from '@/features/proactive/SaraSettingsTabs'
import { cn } from '@/design-system'
import styles from '@/components/settings/AiSettings.module.css'
import { SaraPersonalitySettings } from '@/components/settings/SaraPersonalitySettings'

export default function SaraSettingsPage() {
  return (
    <div className={cn(styles.stackWide, styles.settingsColumn)}>
      <SaraSettingsTabs active="chat" />
      <SaraPersonalitySettings />
    </div>
  )
}
