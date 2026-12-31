'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/design-system'
import styles from './EmailRecipientLines.module.css'

/** One address of a mail header, as Core returns it (to_addrs, cc_addrs, bcc_addrs, reply_to_addrs). */
export interface MailAddress {
  name: string
  email: string
}

export interface MailRecipients {
  to: MailAddress[]
  cc: MailAddress[]
  bcc: MailAddress[]
  replyTo: MailAddress[]
}

/** Addresses shown before the rest folds into the "+n" button. */
const VISIBLE_ADDRESSES = 2

/** Core's address arrays are typed unknown: keep only entries that carry an email, drop duplicates. */
export function toMailAddresses(value: unknown): MailAddress[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: MailAddress[] = []
  for (const item of value) {
    const record = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
    const email = typeof record.email === 'string' ? record.email.trim() : ''
    if (!email || seen.has(email.toLowerCase())) continue
    seen.add(email.toLowerCase())
    out.push({ name: typeof record.name === 'string' ? record.name.trim() : '', email })
  }
  return out
}

function AddressLine({
  label,
  addresses,
}: {
  label: string
  addresses: MailAddress[]
}) {
  const t = useTranslations('email.readingV2.recipients')
  const [expanded, setExpanded] = useState(false)
  if (addresses.length === 0) return null
  const shown = expanded ? addresses : addresses.slice(0, VISIBLE_ADDRESSES)
  const hidden = addresses.length - shown.length
  return (
    <div className={styles.line} data-expanded={expanded || undefined} data-recipient-line="">
      <span className={styles.label}>{label}</span>
      <span className={styles.addresses}>
        {shown.map((address) => (
          <span key={address.email} className={styles.address} title={address.name || undefined}>
            {address.email}
          </span>
        ))}
        {hidden > 0 ? (
          <Button
            variant="ghost"
            appearance="quiet"
            size="xs"
            aria-label={t('showMore', { count: hidden })}
            onClick={() => setExpanded(true)}
          >
            {`+${hidden}`}
          </Button>
        ) : null}
      </span>
    </div>
  )
}

/**
 * Who the mail went to, always visible under the sender line: An, Cc, Bcc and, only when it differs from the
 * sender, Antwort an. A line exists only when it has addresses.
 */
export function EmailRecipientLines({
  recipients,
  senderAddress,
}: {
  recipients: MailRecipients
  senderAddress: string
}) {
  const t = useTranslations('email.readingV2.recipients')
  const sender = senderAddress.trim().toLowerCase()
  const replyTo = recipients.replyTo.filter((address) => address.email.toLowerCase() !== sender)
  const groups: Array<[string, string, MailAddress[]]> = [
    ['to', t('to'), recipients.to],
    ['cc', t('cc'), recipients.cc],
    ['bcc', t('bcc'), recipients.bcc],
    ['replyTo', t('replyTo'), replyTo],
  ]
  if (groups.every(([, , list]) => list.length === 0)) return null
  return (
    <div className={styles.root} data-email-recipients="">
      {groups.map(([key, label, list]) => (
        <AddressLine
          // Folded state belongs to the mail: a different address list starts folded again.
          key={`${key}:${list.map((address) => address.email).join(',')}`}
          label={label}
          addresses={list}
        />
      ))}
    </div>
  )
}
