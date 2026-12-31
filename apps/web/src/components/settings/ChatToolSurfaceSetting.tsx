'use client'

import { useId } from 'react'
import { useTranslations } from 'next-intl'
import { InfoPopover, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/design-system'
import { SettingRow } from './SettingRow'

export function ChatToolSurfaceSetting({ value, disabled, onChange }: {
  value: 'classic' | 'two_rail'
  disabled: boolean
  onChange: (value: 'classic' | 'two_rail') => void
}) {
  const t = useTranslations('settings.aiRuntime.toolSurface')
  const id = useId()
  return (
    <div data-chat-tool-surface>
      <SettingRow
        label={t('label')}
        htmlFor={id}
        info={<InfoPopover label={t('infoLabel')}>{t('info')}</InfoPopover>}
      >
        <Select
          value={value}
          disabled={disabled}
          onValueChange={(next) => {
            if (next === 'classic' || next === 'two_rail') onChange(next)
          }}
        >
          <SelectTrigger id={id} fill size="sm" aria-label={t('label')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="classic">{t('classic')}</SelectItem>
            <SelectItem value="two_rail">{t('twoRail')}</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>
    </div>
  )
}
