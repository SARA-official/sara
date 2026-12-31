'use client'

import { forwardRef, useId, type ReactElement, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  Card,
  InfoPopover,
  Skeleton,
  StatTile,
  type ButtonProps,
  type IconName,
} from '@/design-system'
import styles from './detail.module.css'

/** Core's count: exact, a known lower bound, or unknown. Never rendered as a bare 0 when unknown. */
export type DetailCount =
  | { value: number; relation: 'exact' }
  | { value: number; relation: 'lower_bound' }
  | { value: null; relation: 'unknown' }

/** "12", "12+" or "?", with the full meaning for screen readers and on hover. */
export function CountValue({ count, reason }: { count: DetailCount | null; reason?: string }) {
  const t = useTranslations('crm.contactsV2.detail3')
  if (!count || count.relation === 'unknown') {
    const label = reason ?? t('countUnknown')
    return (
      <span data-unknown="true" title={label}>
        <span aria-hidden>?</span>
        <span className="sr-only">{label}</span>
      </span>
    )
  }
  if (count.relation === 'lower_bound') {
    const label = t('countAtLeast', { count: count.value })
    return (
      <span title={label}>
        <span aria-hidden>{count.value}+</span>
        <span className="sr-only">{label}</span>
      </span>
    )
  }
  return <span>{count.value}</span>
}

type TextActionProps =
  | Omit<
      Extract<ButtonProps, { asChild?: false; children: ReactNode }>,
      'variant' | 'appearance' | 'tone' | 'flush' | 'size'
    >
  | { asChild: true; className?: string; trailingIcon?: IconName; children: ReactElement }

/** The text action of a card head, a row or a sentence (button or link): one canonical look on the page. */
export const TextAction = forwardRef<HTMLButtonElement, TextActionProps>(
  function TextAction(props, ref) {
    return (
      <Button
        {...(props as ButtonProps)}
        ref={ref}
        variant="ghost"
        appearance="link"
        tone="accent"
        size="3xs"
        flush
      />
    )
  }
)

interface CardProps {
  title: string
  /** Shown beside the title; pass a node for counts that may be partial or unknown. */
  count?: ReactNode
  meta?: ReactNode
  action?: ReactNode
  children?: ReactNode
  className?: string
}

export function DetailCard({ title, count, meta, action, children, className }: CardProps) {
  const headingId = useId()
  return (
    <Card role="region" className={className} aria-labelledby={headingId}>
      <div className={styles.cardHead}>
        <h2 id={headingId} className={styles.cardTitle}>
          {title}
        </h2>
        {meta ? <span className={styles.cardMeta}>{meta}</span> : null}
        {count !== undefined && count !== null ? (
          <span className={styles.cardCount}>{count}</span>
        ) : null}
        {action}
      </div>
      {children}
    </Card>
  )
}

/** Three rows in the shape of a list (glyph, title, meta) while Core answers; a label is announced. */
export function LoadingRows({ label }: { label?: string }) {
  return (
    <div role={label ? 'status' : undefined} className={styles.loading}>
      {label ? <span className="sr-only">{label}</span> : null}
      {[0, 1, 2].map((row) => (
        <div key={row} className={styles.loadingRow}>
          <Skeleton size="sm" className={styles.loadingTitle} />
          <Skeleton size="xs" className={styles.loadingMeta} />
        </div>
      ))}
    </div>
  )
}

/** Placeholder of the KPI grid; the grid itself comes from the caller. */
export function LoadingTiles({ label, className }: { label: string; className: string }) {
  return (
    <div role="status" className={className}>
      <span className="sr-only">{label}</span>
      {[0, 1, 2, 3, 4, 5].map((tile) => (
        <Skeleton key={tile} size="lg" />
      ))}
    </div>
  )
}

/** The explanation of a number: on hover as before, and as a popover for touch and keyboard. */
export function InfoHint({ label, info }: { label: string; info: string }) {
  return (
    <InfoPopover label={label} triggerProps={{ title: info }}>
      {info}
    </InfoPopover>
  )
}

export function Kpi({
  icon,
  label,
  info,
  count,
  reason,
}: {
  icon: IconName
  label: string
  /** What the number counts and over which scope; the tile shows it on hover and to readers. */
  info?: string
  count: DetailCount | null
  reason?: string
}) {
  return (
    <StatTile
      size="sm"
      icon={icon}
      label={label}
      value={<CountValue count={count} reason={reason} />}
      info={info ? <InfoHint label={label} info={info} /> : undefined}
    />
  )
}

export interface Fact {
  label: string
  /** `null` renders the fallback in muted text; never an invented value. */
  value: ReactNode | null
  fallback?: string
}

export function Facts({ rows }: { rows: Fact[] }) {
  return (
    <dl className={styles.facts}>
      {rows.map((row) => (
        <div key={row.label} style={{ display: 'contents' }}>
          <dt>{row.label}</dt>
          <dd data-empty={row.value === null || undefined}>{row.value ?? row.fallback ?? '—'}</dd>
        </div>
      ))}
    </dl>
  )
}

export function Disclosure({
  title,
  count,
  hint,
  defaultOpen = false,
  variant = 'card',
  children,
}: {
  title: string
  count?: ReactNode
  hint?: string
  defaultOpen?: boolean
  /** `plain` inside a card, `card` (default) directly on the page. */
  variant?: 'card' | 'plain'
  children: ReactNode
}) {
  return (
    <Accordion
      type="single"
      collapsible
      variant={variant}
      defaultValue={defaultOpen ? 'section' : undefined}
    >
      <AccordionItem value="section">
        <AccordionTrigger description={hint}>
          {title}
          {count !== undefined && count !== null ? (
            <>
              {' '}
              <span className={styles.titleCount}>{count}</span>
            </>
          ) : null}
        </AccordionTrigger>
        <AccordionContent>{children}</AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}

/** Initials for the avatar fallback: first and last name, else the first letters shown. */
export function initialsOf(detail: {
  first_name: string
  last_name: string
  display_name: string
}) {
  const pick = (value: string) => value.trim().charAt(0)
  const both = `${pick(detail.first_name)}${pick(detail.last_name)}`.toUpperCase()
  if (both.trim()) return both
  return detail.display_name.trim().slice(0, 2).toUpperCase()
}
