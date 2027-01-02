'use client'

/**
 * One statement on the object wiki page, with everything needed to judge it: the machine states
 * behind it, when it was observed and how long it holds, the human-readable sources it cites with
 * their unit ids, and the actions that change it.
 */

import Link from 'next/link'
import type { ReactNode } from 'react'
import { useTranslations, useFormatter } from 'next-intl'
import { Alert, AlertDescription, Badge, type BadgeProps } from '@/design-system'

import { cn } from '@/lib/utils'
import { wikiLimitationLabel } from './wiki-code-labels'
import type { WikiConfirmationState, WikiItem, WikiSupportState } from '@sara/contracts'
import {
  ObjectWikiItemActions,
  type ObjectWikiItemActionInput,
  type ObjectWikiItemActionState,
} from '@/components/knowledge/ObjectWikiItemActions'
import { Disclosure, DisclosureRow } from './Disclosure'
import styles from './knowledge.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type BadgeLook = Pick<BadgeProps, 'tone' | 'icon'>

const PLAIN: BadgeLook = { icon: false }

const SUPPORT_LOOK: Record<WikiSupportState, BadgeLook> = {
  supported: { tone: 'success' },
  partially_supported: { tone: 'warning' },
  unknown: PLAIN,
  contradicted: { tone: 'danger' },
  not_supported: { tone: 'danger' },
}

const CONFIRMATION_LOOK: Record<WikiConfirmationState, BadgeLook> = {
  unreviewed: PLAIN,
  system_confirmed: { tone: 'info' },
  user_confirmed: { tone: 'success' },
  user_rejected: { tone: 'danger' },
  review_required: { tone: 'warning' },
}

export interface ObjectWikiItemProps {
  item: WikiItem
  actionsEnabled: boolean
  actionsReason?: string | null
  stale?: boolean
  actionState?: ObjectWikiItemActionState
  onAction: (input: ObjectWikiItemActionInput) => void
  onReload?: () => void
  onDismiss?: (itemKey: string) => void
  className?: string
  selection?: ReactNode
}

export function ObjectWikiItem({
  item,
  actionsEnabled,
  actionsReason,
  stale,
  actionState,
  onAction,
  onReload,
  onDismiss,
  className,
  selection,
}: ObjectWikiItemProps) {
  const t = useTranslations('knowledge')
  const format = useFormatter()

  function dateTime(value: string | null): string | null {
    if (!value) return null
    const parsed = new Date(value)
    if (Number.isNaN(parsed.getTime())) return null
    return formatDisplayStamp(null, parsed, undefined, { style: STAMP.medium, plain: true })
  }

  const observed = dateTime(item.observed_at)
  const validFrom = dateTime(item.valid_from)
  const validUntil = dateTime(item.valid_until)
  const timeParts = [
    validFrom ? t('wiki.item.validFrom', { value: validFrom }) : null,
    validUntil ? t('wiki.item.validUntil', { value: validUntil }) : null,
  ].filter((part): part is string => Boolean(part))

  // The SOURCE date, promoted (owner ask): `observed_at` carries when the fact
  // was observed in the world — for an email unit the mail's sent time — so it leads the item
  // instead of hiding in the muted meta line. Date only up here; the full timestamp stays in the
  // tooltip.
  function sourceDate(value: string | null): string | null {
    if (!value) return null
    const parsed = new Date(value)
    if (Number.isNaN(parsed.getTime())) return null
    return format.dateTime(parsed, { dateStyle: 'medium' })
  }
  const observedDate = sourceDate(item.observed_at)

  return (
    <li
      className={cn(styles.item, className)}
      data-testid="object-wiki-item"
      data-section={item.section}
      data-contested={item.contested ? 'true' : 'false'}
      data-rendering={item.rendering}
    >
      <div className="flex items-start gap-3">
        {selection}
        <p className={`${styles.reading} min-w-0 flex-1 text-sara-color-text-primary`}>
          {item.statement}
        </p>
        {observedDate && item.observed_at ? (
          <time
            dateTime={item.observed_at}
            title={observed ? t('wiki.item.observedAt', { value: observed }) : undefined}
            className={`${styles.smallStrong} shrink-0 tabular-nums text-sara-color-text-primary`}
            data-testid="object-wiki-item-source-date"
          >
            {observedDate}
          </time>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Badge size="xs" {...SUPPORT_LOOK[item.support_state]}>
          {t(`wiki.item.support.${item.support_state}`)}
        </Badge>
        <Badge size="xs" {...CONFIRMATION_LOOK[item.confirmation_state]}>
          {t(`wiki.item.confirmation.${item.confirmation_state}`)}
        </Badge>
        {item.contested ? (
          <Badge size="xs" tone="danger" data-testid="object-wiki-contested-chip">
            {t('wiki.item.contested')}
          </Badge>
        ) : null}
        {item.rendering === 'deterministic' ? (
          <Badge size="xs" icon={false}>
            {t('wiki.item.verbatim')}
          </Badge>
        ) : null}
      </div>

      {item.contested ? (
        <Alert tone="danger" density="compact" data-testid="object-wiki-contested-banner">
          <AlertDescription>{t('wiki.item.contestedBanner')}</AlertDescription>
        </Alert>
      ) : null}

      {timeParts.length > 0 ? (
        <p className={`${styles.meta} text-sara-color-text-muted`}>{timeParts.join(' · ')}</p>
      ) : !observedDate ? (
        <p className={`${styles.meta} text-sara-color-text-muted`}>{t('wiki.item.noTime')}</p>
      ) : null}

      {item.limitations.length > 0 ? (
        <p className={`${styles.meta} text-sara-color-text-muted`}>
          {t('wiki.item.limitations', {
            value: item.limitations.map((value) => wikiLimitationLabel(t, value)).join(', '),
          })}
        </p>
      ) : null}

      {item.statement_truncated || item.limitations_truncated ? (
        <Alert tone="info" density="compact" data-testid="object-wiki-item-content-incomplete">
          <AlertDescription>
            {item.statement_truncated ? t('wiki.completeness.statement') : null}
            {item.statement_truncated && item.limitations_truncated ? ' ' : null}
            {item.limitations_truncated ? t('wiki.completeness.itemLimitations') : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <DisclosureRow>
        {item.sources.length > 0 ? (
          <Disclosure
            data-testid="object-wiki-sources"
            label={t('wiki.item.sources.toggle', { count: item.sources.length })}
          >
            <ul className="space-y-1">
              {item.sources.map((source) => (
                <li
                  key={source.source_ref}
                  className="min-w-0 break-words text-sara-color-text-muted"
                >
                  {source.href ? (
                    <Link className="underline" href={source.href}>
                      {source.label}
                    </Link>
                  ) : (
                    <span>{source.label}</span>
                  )}
                  <span className="ml-1 text-sara-color-text-muted">({source.source_ref})</span>
                </li>
              ))}
            </ul>
            <p className="mt-2 break-words text-sara-color-text-muted">
              {t('wiki.item.technical.unitIds')}: {item.unit_ids.join(', ')}
            </p>
          </Disclosure>
        ) : null}

        <Disclosure data-testid="object-wiki-technical" label={t('wiki.item.technical.toggle')}>
          <dl className="space-y-1 text-sara-color-text-muted">
            <div className="flex flex-wrap gap-1">
              <dt className={styles.smallStrong}>{t('wiki.item.technical.itemKey')}:</dt>
              <dd className="min-w-0 break-all">{item.item_key}</dd>
            </div>
            <div className="flex flex-wrap gap-1">
              <dt className={styles.smallStrong}>{t('wiki.item.technical.unitIds')}:</dt>
              <dd className="min-w-0 break-all">{item.unit_ids.join(', ')}</dd>
            </div>
            <div className="flex flex-wrap gap-1">
              <dt className={styles.smallStrong}>{t('wiki.item.technical.headVersions')}:</dt>
              <dd className="min-w-0 break-all">
                {item.unit_heads
                  .map((head) => `${head.head_key_hash}@${head.head_version}`)
                  .join(', ')}
              </dd>
            </div>
            <div className="flex flex-wrap gap-1">
              <dt className={styles.smallStrong}>{t('wiki.item.technical.rendering')}:</dt>
              <dd>{item.rendering}</dd>
            </div>
          </dl>
        </Disclosure>
      </DisclosureRow>

      <div>
        <ObjectWikiItemActions
          item={item}
          enabled={actionsEnabled}
          disabledReason={actionsReason}
          stale={stale}
          state={actionState}
          onAction={onAction}
          onReload={onReload}
          onDismiss={onDismiss}
        />
      </div>
    </li>
  )
}
