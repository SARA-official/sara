import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import type { UiLocale } from '@/i18n/config'
import { formatDisplayDate, formatDisplayTime } from '@/i18n/formats'
import type { OutboundDraft } from '@/lib/api/outbound'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Button } from '@/design-system'
import styles from './decision-options.module.css'

const calendarFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit' })
function validDate(value: string | null | undefined): Date | null {
  const date = value ? new Date(value) : null
  return date && Number.isFinite(date.getTime()) ? date : null
}
function calendarDay(date: Date): number {
  const parts = calendarFormat.formatToParts(date)
  const part = (type: string) => Number(parts.find(value => value.type === type)?.value)
  return Date.UTC(part('year'), part('month') - 1, part('day')) / 86400000
}
export function ageInDays(value: string | null | undefined, now = new Date()): number | null {
  const date = validDate(value)
  return date ? calendarDay(now) - calendarDay(date) : null
}
type Translate = (key: string, values?: Record<string, string | number>) => string

export function draftAgeLine(draft: OutboundDraft, locale: UiLocale, t: Translate, now = new Date()) {
  const ageText = (days: number) => days === 0
    ? t('today')
    : t(days < 0 ? 'future' : 'past', { days: Math.abs(days) })
  const reply = draft.decision_context?.reply
  const mailDate = validDate(reply?.date)
  const created = validDate(draft.created_at)
  const mailAge = ageInDays(reply?.date, now)
  const draftAge = ageInDays(draft.created_at, now)
  return {
    text: reply
      ? t('reply', {
          sender: reply.from_name || reply.from_email || t('unknownSender'),
          date: mailDate && mailAge !== null
            ? `${formatDisplayDate(locale, mailDate)} (${ageText(mailAge)})`
            : t('unknownDate'),
        })
      : t('missingEmail'),
    old: reply ? mailAge !== null && mailAge > 7 : draftAge !== null && draftAge > 7,
    draft: created && draftAge !== null && (draftAge > 3 || (mailAge !== null && draftAge > mailAge + 1))
      ? t('draft', { date: formatDisplayDate(locale, created), age: ageText(draftAge) }) : null,
  }
}

export function DraftAgeLine({ draft }: { draft: OutboundDraft }) {
  const locale = useLocale() as UiLocale
  const t = useTranslations('common.decideDetails')
  const age = draftAgeLine(draft, locale, t)
  return <div className={styles.age} data-decision-age="" data-old={age.old}>
    <p>{age.text}</p>{age.draft ? <p>{age.draft}</p> : null}
  </div>
}

export function DecisionDetails({ createdAt, origin = 'unknown', reason, context }: {
  createdAt?: string | null
  origin?: NonNullable<OutboundDraft['decision_context']>['origin']
  reason?: string | null
  context?: OutboundDraft['decision_context']
}) {
  const locale = useLocale() as UiLocale
  const t = useTranslations('common.decideDetails')
  const created = validDate(createdAt)
  const mail = context?.reply
  const mailDate = validDate(mail?.date)
  return <Accordion type="single" collapsible data-decision-details="">
    <AccordionItem value="details">
      <AccordionTrigger>{t('details')}</AccordionTrigger>
      <AccordionContent contentClassName={styles.details}>
        <p>{created ? t('created', { date: formatDisplayDate(locale, created), time: formatDisplayTime(locale, created) }) : t('unknownTime')}</p>
        <p>{t(`origin.${context?.origin ?? origin}`)}</p>
        {reason ? <p>{reason}</p> : null}
        {context?.chat_href ? <Button asChild variant="neutral" size="sm" trailingIcon="navigation.forward"><Link href={context.chat_href}>{t('openChat')}</Link></Button> : null}
        {context ? mail ? <>
          <p className={styles.strong}>{t('originalEmail')}</p>
          <p>{mail.from_name}{mail.from_name && mail.from_email ? ' · ' : ''}{mail.from_email}</p>
          <p>{mailDate ? `${formatDisplayDate(locale, mailDate)}, ${formatDisplayTime(locale, mailDate)}` : t('unknownDate')}</p>
          <p className={styles.strong}>{mail.subject}</p>
          {mail.excerpt ? <p className={styles.excerpt}>{mail.excerpt}</p> : null}
          <Button asChild variant="neutral" size="sm" trailingIcon="navigation.forward"><Link href={`/emails?message=${encodeURIComponent(mail.id)}`}>{t('openEmail')}</Link></Button>
        </> : <p>{t('missingEmail')}</p> : null}
      </AccordionContent>
    </AccordionItem>
  </Accordion>
}
