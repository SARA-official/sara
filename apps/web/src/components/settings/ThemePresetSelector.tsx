'use client'

import { useTranslations } from 'next-intl'
import { Button, Card, useToast } from '@/design-system'
import { SettingsGroup } from './shared/SettingsControls'
import {
  updateAppearancePreferences,
  useAppearancePreferences,
} from '@/design-system/providers/AppearanceSynchronizer'
import {
  THEME_PRESETS,
  type ThemeCategory,
  type ThemePresetSelection,
} from '@/design-system/themes/tokens'
import { useAuth } from '@/lib/supabase/auth-context'

import styles from './AppearanceSettingsPage.module.css'

const CATEGORY_ORDER: readonly ThemeCategory[] = ['calm', 'atmospheric', 'bold']

interface ThemePresetSelectorProps {
  onCreateCustom: () => void
}

export function ThemePresetSelector({ onCreateCustom }: ThemePresetSelectorProps) {
  const { user } = useAuth()
  const appearance = useAppearancePreferences()
  const t = useTranslations('settings')
  const { toast } = useToast()

  const reportFailure = () =>
    toast({
      variant: 'destructive',
      title: t('appearance.saveErrorTitle'),
      description: t('appearance.saveErrorDescription'),
    })

  const choosePreset = async (themePreset: ThemePresetSelection) => {
    if (themePreset === appearance.themePreset) return
    const result = await updateAppearancePreferences({ themePreset }, user?.id ?? null)
    if (result.status === 'rolled-back') reportFailure()
  }

  return (
    <SettingsGroup
      padded
      wrapDescription
      titleId="appearance-preset-heading"
      title={t('appearance.themePresets.label')}
      description={
        <span id="appearance-preset-description">{t('appearance.themePresets.description')}</span>
      }
      headerAction={
        <Button
          variant="secondary"
          size="sm"
          onClick={onCreateCustom}
          data-testid="appearance-preset-custom-create"
        >
          {t('appearance.customTheme.create')}
        </Button>
      }
      data-testid="appearance-theme-presets-panel"
    >
      <div
        className={styles.groups}
        role="group"
        aria-labelledby="appearance-preset-heading"
        aria-describedby="appearance-preset-description"
      >
        {CATEGORY_ORDER.map((category) => (
          <section key={category}>
            <h3 className={styles.categoryTitle}>
              {t(`appearance.themePresets.categories.${category}`)}
            </h3>
            <div className={styles.gallery}>
              {THEME_PRESETS.filter((preset) => preset.category === category).map((preset) => (
                <Card
                  key={preset.id}
                  size="sm"
                  interactive
                  selected={appearance.themePreset === preset.id}
                  onActivate={() => void choosePreset(preset.id)}
                  data-testid={`appearance-preset-${preset.id}`}
                >
                  <span className={styles.stacked}>
                    <span className={styles.swatches} aria-hidden="true">
                      <span style={{ backgroundColor: preset.light.bgCanvas }} />
                      <span style={{ backgroundColor: preset.light.bgPanel }} />
                      <span style={{ backgroundColor: preset.light.actionPrimary }} />
                      <span style={{ backgroundColor: preset.light.textPrimary }} />
                    </span>
                    <span className={styles.optionTitle}>{t(preset.nameKey)}</span>
                    <span className={styles.optionText}>{t(preset.descriptionKey)}</span>
                  </span>
                </Card>
              ))}
            </div>
          </section>
        ))}

        {appearance.customTheme ? (
          <section>
            <h3 className={styles.categoryTitle}>
              {t('appearance.themePresets.categories.custom')}
            </h3>
            <Card
              size="sm"
              interactive
              selected={appearance.themePreset === 'custom'}
              onActivate={() => void choosePreset('custom')}
              data-testid="appearance-preset-custom"
            >
              <span className={styles.stacked}>
                <span className={styles.optionTitle}>{appearance.customTheme.name}</span>
                <span className={styles.optionText}>
                  {t('appearance.customTheme.savedDescription')}
                </span>
              </span>
            </Card>
          </section>
        ) : null}
      </div>
    </SettingsGroup>
  )
}
