'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'

import { Alert } from '@/design-system'

import styles from './MailBanner.module.css'

export interface MailIssue {
  key: string
  provider: string
  account: string
}

/** Amber notice at the top of the brief while a mail account does not sync. */
export function MailBanner({ issues }: { issues: MailIssue[] }) {
  const t = useTranslations('today')
  if (issues.length === 0) return null
  return (
    <Alert tone="warning" icon="status.warning" data-today-section="mail-banner">
      <div>
        {issues.map((issue) => (
          <p key={issue.key} className={styles.line}>
            <strong>{t('mail.line', { provider: issue.provider })}</strong> {issue.account}
          </p>
        ))}
        <p className={styles.impact}>{t('mail.impact')}</p>
        <Link className={styles.link} href="/settings/integrations">
          {t('mail.fix')}
        </Link>
      </div>
    </Alert>
  )
}
