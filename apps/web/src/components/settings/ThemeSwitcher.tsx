'use client'

import { type ThemeMode } from '@sara/contracts'
import { useTranslations } from 'next-intl'
import { useTheme } from 'next-themes'
import { useEffect, useRef, useState } from 'react'
import { Card, SaraIcon, useToast, type IconName } from '@/design-system'
import { SettingsGroup } from './shared/SettingsControls'
import {
  updateAppearancePreferences,
  useAppearancePreferences,
} from '@/design-system/providers/AppearanceSynchronizer'
import { useAuth } from '@/lib/supabase/auth-context'

import styles from './AppearanceSettingsPage.module.css'

const themeOptions: ReadonlyArray<{
  value: ThemeMode
  icon: IconName
  labelKey: string
}> = [
  {
    value: 'light',
    icon: 'status.themeLight',
    labelKey: 'appearance.themeMode.options.light',
  },
  {
    value: 'dark',
    icon: 'status.themeDark',
    labelKey: 'appearance.themeMode.options.dark',
  },
  {
    value: 'system',
    icon: 'status.themeSystem',
    labelKey: 'appearance.themeMode.options.system',
  },
]

interface ThemeSwitcherProps {
  currentTheme?: ThemeMode
  onThemeChange?: (theme: ThemeMode) => void
}

export function ThemeSwitcher({ onThemeChange }: ThemeSwitcherProps) {
  const { user } = useAuth()
  const { setTheme } = useTheme()
  const appearance = useAppearancePreferences()
  const t = useTranslations('settings')
  const { toast } = useToast()
  const [mounted, setMounted] = useState(false)
  const lastReportedTheme = useRef(appearance.theme)

  useEffect(() => setMounted(true), [])
  useEffect(() => {
    if (lastReportedTheme.current === appearance.theme) return
    lastReportedTheme.current = appearance.theme
    onThemeChange?.(appearance.theme)
  }, [appearance.theme, onThemeChange])

  const storedTheme = appearance.theme

  const changeTheme = async (candidate: ThemeMode) => {
    if (candidate === storedTheme) return
    setTheme(candidate)
    const result = await updateAppearancePreferences({ theme: candidate }, user?.id ?? null)

    if (result.status !== 'rolled-back') return
    setTheme(result.value.theme)
    toast({
      variant: 'destructive',
      title: t('appearance.saveErrorTitle'),
      description: t('appearance.saveErrorDescription'),
    })
  }

  return (
    <SettingsGroup
      padded
      wrapDescription
      titleId="appearance-theme-heading"
      title={t('appearance.themeMode.label')}
      description={
        <span id="appearance-theme-description">{t('appearance.themeMode.description')}</span>
      }
      data-testid="appearance-theme-mode-panel"
    >
      <div
        role="group"
        className={styles.themeModes}
        aria-labelledby="appearance-theme-heading"
        aria-describedby="appearance-theme-description"
        data-testid="appearance-theme-options"
      >
        {themeOptions.map((option) => (
          <Card
            key={option.value}
            interactive
            selected={mounted && storedTheme === option.value}
            onActivate={() => void changeTheme(option.value)}
            data-testid={`appearance-theme-option-${option.value}`}
          >
            <span className={styles.modeOption}>
              <SaraIcon name={option.icon} size="lg" decorative />
              <span className={styles.optionTitle}>{t(option.labelKey)}</span>
            </span>
          </Card>
        ))}
      </div>
    </SettingsGroup>
  )
}
