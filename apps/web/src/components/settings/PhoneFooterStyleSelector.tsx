'use client'

import { useTranslations } from 'next-intl'

import { SegmentedControl } from '@/design-system'
import { SettingsGroup } from './shared/SettingsControls'
import { usePhoneFooterStyle } from '@/components/layout/PhoneFooterStyleProvider'

/** Which footer the phone shows. Kept per device (cookie) and applied at once. */
export function PhoneFooterStyleSelector() {
  const t = useTranslations('settings.appearance.phoneFooter')
  const { style, setStyle } = usePhoneFooterStyle()
  return (
    <SettingsGroup
      padded
      wrapDescription
      title={t('label')}
      description={t('description')}
      data-testid="appearance-phone-footer-panel"
    >
      <SegmentedControl
        label={t('label')}
        fullWidth
        value={style}
        options={[
          { value: 'classic', label: t('classic') },
          { value: 'liquid', label: t('liquid') },
        ]}
        onValueChange={(value) => setStyle(value === 'liquid' ? 'liquid' : 'classic')}
      />
    </SettingsGroup>
  )
}
