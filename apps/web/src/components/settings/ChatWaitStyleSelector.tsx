'use client'

import { useTranslations } from 'next-intl'

import { SegmentedControl } from '@/design-system'
import { SettingsGroup } from './shared/SettingsControls'
import { useChatWaitStyle } from '@/components/layout/ChatWaitStyleProvider'

/** How the chat shows that SARA is working. Kept per device (cookie) and applied at once. */
export function ChatWaitStyleSelector() {
  const t = useTranslations('settings.appearance.chatWait')
  const { style, setStyle } = useChatWaitStyle()
  return (
    <SettingsGroup
      padded
      wrapDescription
      title={t('label')}
      description={t('description')}
      data-testid="appearance-chat-wait-panel"
    >
      <SegmentedControl
        label={t('label')}
        fullWidth
        value={style}
        options={[
          { value: 'dots', label: t('dots') },
          { value: 'stage', label: t('stage') },
        ]}
        onValueChange={(value) => setStyle(value === 'stage' ? 'stage' : 'dots')}
      />
    </SettingsGroup>
  )
}
