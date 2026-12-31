'use client'

import { useTranslations } from 'next-intl'
import { useState } from 'react'

import { InstallSettingsCard } from '@/components/pwa/InstallSettingsCard'
import { Alert, AlertDescription } from '@/design-system'
import { useAppearancePreferences } from '@/design-system/providers/AppearanceSynchronizer'

import { ChatWaitStyleSelector } from './ChatWaitStyleSelector'
import { CustomThemeEditor } from './CustomThemeEditor'
import { DensitySelector } from './DensitySelector'
import { PhoneFooterStyleSelector } from './PhoneFooterStyleSelector'
import { ThemePresetSelector } from './ThemePresetSelector'
import { ThemeSwitcher } from './ThemeSwitcher'
import { SettingsPageFrame } from './shared/SettingsPageFrame'
import styles from './AppearanceSettingsPage.module.css'

export function AppearanceSettingsPage() {
  const t = useTranslations('settings.appearance')
  const appearance = useAppearancePreferences()
  const [creatingCustomTheme, setCreatingCustomTheme] = useState(false)
  const showCustomThemeEditor = creatingCustomTheme || appearance.themePreset === 'custom'

  return (
    <SettingsPageFrame
      title={<span data-testid="appearance-title">{t('page.title')}</span>}
      description={<span data-testid="appearance-description">{t('page.description')}</span>}
    >
      <ThemePresetSelector onCreateCustom={() => setCreatingCustomTheme(true)} />
      {showCustomThemeEditor ? (
        <CustomThemeEditor onClose={() => setCreatingCustomTheme(false)} />
      ) : null}
      <ThemeSwitcher />
      <DensitySelector />
      <div className={styles.pair}>
        <PhoneFooterStyleSelector />
        <ChatWaitStyleSelector />
      </div>
      <InstallSettingsCard />

      <Alert icon="status.success" title={<h2>{t('page.persistenceTitle')}</h2>}>
        <AlertDescription data-testid="appearance-persistence-description">
          {t('page.persistenceDescription')}
        </AlertDescription>
      </Alert>
    </SettingsPageFrame>
  )
}
