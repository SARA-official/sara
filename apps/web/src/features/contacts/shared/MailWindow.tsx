'use client'

import { useFormatter, useTranslations } from 'next-intl'
import styles from './contacts.module.css'

/**
 * The period the principal's mailboxes are complete for (Core's `coverage.mail`, decision D2).
 *
 * No mailbox is ever "fully synced" — Core never writes `last_full_sync_at` — so a mail number
 * is only honest with the period it holds for. That sentence stands **next to the number**, in
 * ordinary type: a window hidden in a tooltip would leave the number reading as all-time truth.
 */
export interface ContactsMailCoverage {
  quality: 'complete_since' | 'partial' | 'unknown'
  since: string | null
  reason_code: string | null
  accounts: ReadonlyArray<{
    account_id: string
    provider: string
    quality: string
    since: string | null
    last_sync_at: string | null
  }>
}

export interface MailWindowText {
  /** Fits next to a number or in a column head: "since 21 Apr 2024". */
  short: string
  /** For a meta line whose subject is already mail: "complete since 21 Apr 2024". */
  claim: string
  /** The whole statement, for a line of its own. */
  full: string
  /** Whether a window exists at all; `false` means the numbers are bounds or unknown. */
  known: boolean
}

/** Core's coverage as the one sentence to render; `null` when no read has answered yet. */
export function useMailWindow(
  mail: ContactsMailCoverage | null | undefined
): MailWindowText | null {
  const t = useTranslations('crm.contactsV2.mailWindow')
  const format = useFormatter()
  if (!mail) return null
  if (mail.quality === 'complete_since' && mail.since) {
    const date = format.dateTime(new Date(mail.since), { dateStyle: 'medium' })
    const mailboxes = mail.accounts.filter((account) => account.quality === 'complete_since').length
    return {
      short: t('sinceShort', { date }),
      claim: t('sinceClaim', { date }),
      full: mailboxes > 1 ? t('sinceMailboxes', { date, count: mailboxes }) : t('since', { date }),
      known: true,
    }
  }
  if (mail.quality === 'partial') {
    return {
      short: t('partialShort'),
      claim: t('partialShort'),
      full: mail.reason_code === 'mail_sync_stale' ? t('partialStale') : t('partial'),
      known: false,
    }
  }
  const reason =
    mail.reason_code === 'no_mail_account'
      ? 'unknownNoMailbox'
      : mail.reason_code === 'mail_never_synced'
        ? 'unknownNeverSynced'
        : mail.reason_code === 'mail_no_synced_messages'
          ? 'unknownNoMail'
          : 'unknown'
  return { short: t('unknownShort'), claim: t('unknownShort'), full: t(reason), known: false }
}

/**
 * The window as a line of its own, for a card head, a rail group or a list footer. It renders
 * nothing while no read has answered — a blank is honest, an invented window is not.
 */
export function MailWindow({
  mail,
  className,
  form = 'full',
}: {
  mail: ContactsMailCoverage | null | undefined
  className?: string
  form?: 'full' | 'claim' | 'short'
}) {
  const window = useMailWindow(mail)
  if (!window) return null
  return (
    <span
      className={className ? `${styles.mailWindow} ${className}` : styles.mailWindow}
      data-known={window.known || undefined}
      // The full sentence stays reachable from a shortened form, which is never the only one.
      title={form === 'full' ? undefined : window.full}
    >
      {window[form]}
    </span>
  )
}
