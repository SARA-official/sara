'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import { resolveClientTimezone } from '@/lib/locale-cookie'
import type { UserNotification } from '@/lib/api/notifications'

/**
 * The ONE display formatter for "Info von SARA": /work, Heute and the bell all use it.
 * Stored text is never rewritten; machine text (ISO times, reason codes, a bare sender address)
 * is turned into plain text when it is shown.
 */

import { humanizeInfoText } from '@sara/contracts/src/sara-info-text'
import { formatDisplayStamp } from '@/i18n/formats'
export { humanizeInfoText, type HumanizeContext } from '@sara/contracts/src/sara-info-text'

const REASON_CODES = new Set(['worker_failed', 'wake_start_unconfirmed'])

export interface MailInfoFacts {
  sender: string | null
  subject: string
  /** Already formatted: the time inside the new body, else the notification time. */
  when: string
}

export interface SaraInfoText {
  humanize(text: string): string
  /** "Sa., 7. Nov., 05:25" in the user's zone. */
  formatTime(iso: string): string
  /** "vor 2 Std." */
  relative(iso: string): string
  /** Sender, subject and time of the mail behind a mail-processing info; null for every other info. */
  mailFacts(notification: UserNotification): MailInfoFacts | null
}

export function useSaraInfoText(): SaraInfoText {
  const t = useTranslations('notifications.saraInfo')
  const locale = useLocale()
  const [timeZone, setTimeZone] = useState<string | null>(null)
  useEffect(() => { setTimeZone(resolveClientTimezone()) }, [])
  const zone = timeZone ?? undefined
  const formatTime = (iso: string) => {
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return ''
    return formatDisplayStamp(locale, date, zone, { style: { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, plain: true })
  }
  const relative = (iso: string) => {
    const minutes = Math.round((new Date(iso).getTime() - Date.now()) / 60_000)
    if (Number.isNaN(minutes)) return ''
    const formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' })
    const abs = Math.abs(minutes)
    if (abs < 60) return formatter.format(minutes, 'minute')
    if (abs < 60 * 24) return formatter.format(Math.round(minutes / 60), 'hour')
    return formatter.format(Math.round(minutes / 1440), 'day')
  }
  const humanize = (text: string) => humanizeInfoText(text, {
    formatTime,
    reason: (code) => (REASON_CODES.has(code) ? t(`reasons.${code}`) : null),
    fallbackReason: t('fallbackReason'),
    addressWithoutName: (domain) => t('addressWithoutName', { domain }),
  })
  const mailFacts = (notification: UserNotification): MailInfoFacts | null => {
    if (notification.entity_type !== 'email_message' || notification.metadata?.provenance?.actor !== 'mail_processing') return null
    const body = notification.body ?? ''
    // New template: "Neue Mail von <Name> (<time>): …". Older rows: "<sender> · <reason> · …".
    const fresh = /^Neue Mail von (.+?) \((.+?)\):/.exec(body)
    const sender = fresh ? fresh[1]! : (body.split(' · ')[0] ?? '').trim()
    return {
      sender: sender ? humanize(sender) : null,
      subject: notification.title,
      when: fresh ? fresh[2]! : formatTime(notification.created_at),
    }
  }
  return { humanize, formatTime, relative, mailFacts }
}
