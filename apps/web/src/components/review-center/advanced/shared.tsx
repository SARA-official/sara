'use client'

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  type IconName,
} from '@/design-system'
import type {
  HumanStatus,
  MissingEvidence,
  TechnicalDetail,
} from '@/lib/api/review-center-advanced'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

export function formatReviewDate(
  value: string | null,
  locale: string,
  notRecorded: string,
  unavailable: string
): string {
  if (!value) return notRecorded
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return unavailable
  return formatDisplayStamp(locale, date, undefined, { style: STAMP.medium, plain: true })
}

export function EvidenceStatus({ status }: { status: HumanStatus }) {
  const t = useTranslations('settings.reviewCenter.statuses')
  const tone = ({ pass: 'success', fail: 'danger', partial: 'warning', blocked: 'danger' } as const)[
    status.value
  ]
  const icon: IconName =
    status.value === 'pass'
      ? 'status.success'
      : status.value === 'partial'
        ? 'status.notStarted'
        : status.value === 'fail'
          ? 'status.failed'
          : 'status.warning'
  return (
    <Badge tone={tone} icon={icon}>
      {(() => {
        const localized = {
          pass: t('pass'),
          fail: t('fail'),
          partial: t('partial'),
          blocked: t('blocked'),
        }[status.value]
        const normalizedLabel = status.label.trim().toLowerCase()
        const aliases: Record<string, string[]> = {
          pass: ['pass', 'passed', 'passing'],
          fail: ['fail', 'failed'],
          partial: ['partial', 'partially complete'],
          blocked: ['blocked'],
        }
        const genericLabels = new Set(aliases[status.value] ?? [])
        if (status.value === 'partial' && normalizedLabel === 'partial evidence')
          return t('partialEvidence')
        if (status.value === 'blocked' && normalizedLabel === 'blocked by missing evidence')
          return t('blockedByMissingEvidence')
        return localized && genericLabels.has(normalizedLabel) ? localized : status.label
      })()}
    </Badge>
  )
}

export function MissingEvidenceList({
  items,
  heading,
}: {
  items: MissingEvidence[]
  heading?: string
}) {
  const t = useTranslations('settings.reviewCenter.advanced.shared')
  if (items.length === 0) return null
  return (
    <ReviewNotice title={heading ?? t('labels.missingEvidence')} heading="h3">
      <ul className="grid gap-sara-3">
        {items.map((item) => (
          <li key={`${item.label}-${item.nextAction}`}>
            <p className="font-medium">{item.label}</p>
            <p>{item.impact}</p>
            <p>
              {t('labels.next')}: {item.nextAction}
            </p>
          </li>
        ))}
      </ul>
    </ReviewNotice>
  )
}

/** A standing remark on the evidence (limitation, contradiction, warning). It explains, it does not interrupt. */
export function ReviewNotice({
  title,
  heading: Heading = 'h4',
  tone = 'warning',
  className,
  children,
}: {
  title?: ReactNode
  heading?: 'h3' | 'h4' | 'h5'
  tone?: 'warning' | 'danger' | 'info' | 'success'
  className?: string
  children?: ReactNode
}) {
  return (
    <Alert
      tone={tone}
      role="group"
      icon={
        tone === 'info' ? 'status.info' : tone === 'success' ? 'status.success' : 'status.warning'
      }
      className={className}
    >
      {title ? (
        <AlertTitle>
          <Heading>{title}</Heading>
        </AlertTitle>
      ) : null}
      {children ? <AlertDescription>{children}</AlertDescription> : null}
    </Alert>
  )
}

/** Limitations as plain sentences in one notice. */
export function LimitationList({
  title,
  items,
  heading,
  className,
}: {
  title: ReactNode
  items: string[]
  heading?: 'h3' | 'h4' | 'h5'
  className?: string
}) {
  if (items.length === 0) return null
  return (
    <ReviewNotice title={title} heading={heading} className={className}>
      <ul className="grid gap-sara-1">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </ReviewNotice>
  )
}

/** Raw identifiers stay behind one closed disclosure; closed, they are not in the document. */
export function TechnicalDisclosure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Accordion type="single" collapsible>
      <AccordionItem value="technical">
        <AccordionTrigger>{label}</AccordionTrigger>
        <AccordionContent>
          <dl className="grid gap-sara-3 sm:grid-cols-2">{children}</dl>
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}

export function TechnicalValue({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-sara-color-text-secondary">{label}</dt>
      <dd className="mt-sara-1 break-all text-sara-color-text-primary">
        <code>{children}</code>
      </dd>
    </div>
  )
}

export function TechnicalDetails({ items }: { items: TechnicalDetail[] }) {
  const t = useTranslations('settings.reviewCenter.advanced.shared')
  if (items.length === 0) return null
  return (
    <TechnicalDisclosure label={t('labels.technicalDetails')}>
      {items.map((item) => (
        <TechnicalValue key={item.label} label={item.label}>
          {item.value}
        </TechnicalValue>
      ))}
    </TechnicalDisclosure>
  )
}
