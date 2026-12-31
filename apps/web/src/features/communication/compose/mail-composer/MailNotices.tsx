'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SaraIcon,
  type IconName,
} from '@/design-system'
import styles from './MailNotices.module.css'

export interface MailNotice {
  key: string
  icon: IconName
  tone: 'info' | 'warning' | 'danger' | 'success'
  text: string
  summary: string
  action?: { label: string; disabled: boolean; run: () => void }
}

function NoticeAction({ action, onRun }: { action: NonNullable<MailNotice['action']>; onRun?: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      appearance="link"
      tone="accent"
      flush
      size="sm"
      disabled={action.disabled}
      onClick={() => {
        onRun?.()
        action.run()
      }}
    >
      {action.label}
    </Button>
  )
}

/** Keep the reading order of the draft, even when a later notice needs attention first. */
export function MailNotices({ notices }: { notices: MailNotice[] }) {
  const t = useTranslations('crm.contactsV2.compose')
  const [open, setOpen] = useState(false)
  const primary =
    notices.find((item) => item.key === 'conflict') ??
    notices.find((item) => item.tone === 'danger') ??
    notices.find((item) => ['offline', 'loss', 'sendBlocked', 'sendReason', 'compose'].includes(item.key)) ??
    notices.find((item) => item.action) ??
    notices.find((item) => item.tone === 'warning') ??
    notices[0]
  if (!primary) return null
  const label = t('mail.status.show', { count: notices.length })
  return (
    <div className={styles.bar} role="status" aria-live="polite">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            align="start"
            trailingIcon="navigation.chevronUp"
            aria-label={`${label}. ${notices.map((item) => item.text).join(' ')}`}
          >
            <span className={styles.summary}>
              <span className={styles.icons}>
                {notices.map((item) => (
                  <span key={item.key} className={styles[item.tone]}>
                    <SaraIcon name={item.icon} size="sm" label={item.text} />
                  </span>
                ))}
              </span>
              <span className={styles[primary.tone]}>{primary.summary}</span>
            </span>
          </Button>
        </PopoverTrigger>
        <PopoverContent side="top" align="start" aria-label={label}>
          <div className={styles.details}>
            <div className={styles.heading}>
              <strong>{t('mail.status.title')}</strong>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                iconOnly
                icon="action.close"
                aria-label={t('close')}
                onClick={() => setOpen(false)}
              />
            </div>
            {notices.map((item) => (
              <Alert
                key={item.key}
                tone={item.tone}
                icon={item.icon}
                description={
                  <>
                    {item.text}
                    {item.action ? (
                      <div>
                        <NoticeAction action={item.action} onRun={() => setOpen(false)} />
                      </div>
                    ) : null}
                  </>
                }
              />
            ))}
          </div>
        </PopoverContent>
      </Popover>
      {primary.action ? <NoticeAction action={primary.action} /> : null}
    </div>
  )
}
