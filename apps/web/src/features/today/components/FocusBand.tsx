'use client'

import { useTranslations } from 'next-intl'

import { Button, SaraIcon } from '@/design-system'

import styles from './FocusBand.module.css'

/** Phone: "Focus until 16:30 · only what is on fire" under the top bar while a focus block is held. */
export function FocusBand({ until, onEnd }: { until: string; onEnd: () => void }) {
  const t = useTranslations('today')
  return (
    <div className={styles.root}>
      <SaraIcon name="status.running" size="sm" decorative />
      <span className={styles.text}>{t('focus.band', { time: until })}</span>
      <Button size="md" variant="ghost" compactPadding onClick={onEnd}>
        {t('focus.end')}
      </Button>
    </div>
  )
}
