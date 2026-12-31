'use client'

import { useTranslations } from 'next-intl'
import { InfoPopover } from '@/design-system'
import type { RuntimeProfile } from '@/lib/api/ai-runtime'
import styles from './AiSettings.module.css'

type Warning = NonNullable<RuntimeProfile['warnings']>[number]

/** Core owns both the adjustment and its warning; the browser only presents it. */
export function isThinkingAdjustmentWarning(warning: Pick<Warning, 'code'>): boolean {
  return warning.code === 'THINKING_LEVEL_ADJUSTED'
}

export function ThinkingLevelInfo({
  label,
  help,
  detail,
  storedValue,
  warnings,
}: {
  label: string
  help?: string
  detail?: string
  storedValue?: string | null
  warnings?: readonly Warning[]
}) {
  const t = useTranslations('settings.aiRuntime')
  return (
    <InfoPopover label={t('core.reasoning.infoLabel', { label })}>
      <div className={styles.stack}>
        <p>{help ?? t('chatConfiguration.effortHelp')}</p>
        {detail ? <p>{detail}</p> : null}
        {storedValue ? <p>{t('core.reasoning.storedChoice', { value: storedValue })}</p> : null}
        {warnings?.filter(isThinkingAdjustmentWarning).map((warning, index) => (
          <p key={`${warning.code}:${index}`}>{warning.message}</p>
        ))}
      </div>
    </InfoPopover>
  )
}
