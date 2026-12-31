'use client'

import { type A11yPreferences, type DensityMode, type TextScale } from '@sara/contracts'
import { useTranslations } from 'next-intl'

import { Card, SaraIcon, SegmentedControl, Switch, useToast, type IconName } from '@/design-system'
import {
  updateAppearancePreferences,
  useAppearancePreferences,
} from '@/design-system/providers/AppearanceSynchronizer'
import { useAuth } from '@/lib/supabase/auth-context'

import styles from './AppearanceSettingsPage.module.css'
import { InlineRow, SettingsGroup } from './shared/SettingsControls'

const densityOptions: ReadonlyArray<{
  value: DensityMode
  icon: IconName
}> = [
  { value: 'comfortable', icon: 'action.columns' },
  { value: 'compact', icon: 'editor.alignJustify' },
]

const textScaleOptions: ReadonlyArray<{
  value: TextScale
  key: 'normal' | 'large' | 'xLarge'
}> = [
  { value: 'normal', key: 'normal' },
  { value: 'large', key: 'large' },
  { value: 'x-large', key: 'xLarge' },
]

function normalizeA11y(value: Partial<A11yPreferences>): A11yPreferences {
  return {
    contrastMode: value.contrastMode === 'high' ? 'high' : 'normal',
    textScale:
      value.textScale === 'large' || value.textScale === 'x-large' ? value.textScale : 'normal',
    readingSpacing: value.readingSpacing === 'increased' ? 'increased' : 'normal',
    reducedMotion: value.reducedMotion === 'always' ? 'always' : 'system',
  }
}

export function DensitySelector() {
  const { user } = useAuth()
  const store = useAppearancePreferences()
  const t = useTranslations('settings.appearance')
  const { toast } = useToast()
  const density = store.density
  const a11y = normalizeA11y(store)

  const reportFailure = () =>
    toast({
      variant: 'destructive',
      title: t('saveErrorTitle'),
      description: t('saveErrorDescription'),
    })

  const changeDensity = async (candidate: DensityMode) => {
    if (candidate === density) return
    const result = await updateAppearancePreferences({ density: candidate }, user?.id ?? null)
    if (result.status === 'rolled-back') reportFailure()
  }

  const changeAccessibility = async (patch: Partial<A11yPreferences>) => {
    const result = await updateAppearancePreferences(patch, user?.id ?? null)
    if (result.status === 'rolled-back') reportFailure()
  }

  return (
    <>
      <SettingsGroup
        padded
        wrapDescription
        titleId="appearance-density-heading"
        title={t('density.label')}
        description={<span id="appearance-density-description">{t('density.description')}</span>}
        data-testid="appearance-density-panel"
      >
        <div
          role="group"
          className={styles.densities}
          aria-labelledby="appearance-density-heading"
          aria-describedby="appearance-density-description"
          data-testid="appearance-density-options"
        >
          {densityOptions.map((option) => (
            <Card
              key={option.value}
              interactive
              selected={density === option.value}
              onActivate={() => void changeDensity(option.value)}
              data-testid={`appearance-density-option-${option.value}`}
            >
              <span className={styles.densityOption}>
                <SaraIcon name={option.icon} size="lg" decorative />
                <span className={styles.stacked}>
                  <span className={styles.optionTitle}>
                    {t(`density.options.${option.value}.label`)}
                  </span>
                  <span className={styles.optionText}>
                    {t(`density.options.${option.value}.description`)}
                  </span>
                </span>
              </span>
            </Card>
          ))}
        </div>
      </SettingsGroup>

      <SettingsGroup
        wrapDescription
        titleId="appearance-accessibility-heading"
        title={t('accessibility.label')}
        description={
          <span id="appearance-accessibility-description">{t('accessibility.description')}</span>
        }
      >
        <div
          role="group"
          className={styles.rows}
          aria-labelledby="appearance-accessibility-heading"
          aria-describedby="appearance-accessibility-description"
          data-testid="appearance-accessibility-controls"
        >
          <InlineRow label={t('accessibility.textScale.label')} wide={false}>
            <SegmentedControl
              size="sm"
              label={t('accessibility.textScale.label')}
              value={a11y.textScale}
              options={textScaleOptions.map((option) => ({
                value: option.value,
                label: t(`accessibility.textScale.options.${option.key}`),
              }))}
              onValueChange={(value) => void changeAccessibility({ textScale: value as TextScale })}
            />
          </InlineRow>
          {/* Label and hint switch the setting too, not only the switch itself. */}
          <InlineRow
            htmlFor="appearance-reading-spacing"
            label={t('accessibility.readingSpacing.label')}
            hint={
              <label
                htmlFor="appearance-reading-spacing"
                data-testid="appearance-reading-spacing-description"
              >
                {t('accessibility.readingSpacing.description')}
              </label>
            }
            wide={false}
          >
            <Switch
              id="appearance-reading-spacing"
              aria-label={t('accessibility.readingSpacing.label')}
              checked={a11y.readingSpacing === 'increased'}
              onCheckedChange={(checked) =>
                void changeAccessibility({ readingSpacing: checked ? 'increased' : 'normal' })
              }
            />
          </InlineRow>
          <InlineRow
            htmlFor="appearance-reduced-motion"
            label={t('accessibility.reducedMotion.label')}
            hint={
              <label htmlFor="appearance-reduced-motion">
                {t('accessibility.reducedMotion.description')}
              </label>
            }
            wide={false}
          >
            <Switch
              id="appearance-reduced-motion"
              aria-label={t('accessibility.reducedMotion.label')}
              checked={a11y.reducedMotion === 'always'}
              onCheckedChange={(checked) =>
                void changeAccessibility({ reducedMotion: checked ? 'always' : 'system' })
              }
            />
          </InlineRow>
        </div>
      </SettingsGroup>
    </>
  )
}
