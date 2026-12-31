'use client'

import { useTranslations } from 'next-intl'
import { useId } from 'react'

import {
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from '@/design-system'

import styles from './EmailsFilterPopover.module.css'

export type EmailsFilterTimeframe = 'today' | 'last_7d' | 'last_30d' | 'last_90d' | 'all' | 'custom'

export interface EmailsFilterPopoverProps {
  timeframe: EmailsFilterTimeframe
  onTimeframeChange: (value: EmailsFilterTimeframe) => void
  /** yyyy-mm-dd, only used when timeframe is custom. */
  dateFrom: string
  dateTo: string
  onDateFromChange: (value: string) => void
  onDateToChange: (value: string) => void
  knownSenderOnly: boolean
  onKnownSenderOnlyChange: (value: boolean) => void
  includeSkipped: boolean
  onIncludeSkippedChange: (value: boolean) => void
  /** SARA's sorted-out mails (gate drop or quarantine, route suppress) are hidden from the list. A view setting, remembered per browser. */
  hideSorted: boolean
  onHideSortedChange: (value: boolean) => void
  onReset: () => void
  /** Reset is disabled while nothing is filtered. */
  hasActiveFilters: boolean
}

const TIMEFRAMES: ReadonlyArray<{ value: EmailsFilterTimeframe; key: string }> = [
  { value: 'today', key: 'periodToday' },
  { value: 'last_7d', key: 'period7d' },
  { value: 'last_30d', key: 'period30d' },
  { value: 'last_90d', key: 'period90d' },
  { value: 'all', key: 'periodAll' },
  { value: 'custom', key: 'periodCustom' },
]

/**
 * Content of the toolbar filter popover. Presentational: every value and handler comes from the parent.
 * The mailbox filter has its own toolbar button (EmailsToolbar); there is no Rolle control.
 */
export function EmailsFilterPopover(props: EmailsFilterPopoverProps) {
  const t = useTranslations('email.listV2.filterPopover')
  const id = useId()

  return (
    <div className={styles.root}>
      <div className={styles.field}>
        <Label htmlFor={`${id}-period`}>{t('period')}</Label>
        <Select
          value={props.timeframe}
          onValueChange={(value) => props.onTimeframeChange(value as EmailsFilterTimeframe)}
        >
          <SelectTrigger id={`${id}-period`} fill>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TIMEFRAMES.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {t(option.key)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {props.timeframe === 'custom' ? (
        <div className={styles.dates}>
          <div className={styles.field}>
            <Label htmlFor={`${id}-from`}>{t('from')}</Label>
            <Input
              id={`${id}-from`}
              type="date"
              value={props.dateFrom}
              onChange={(event) => props.onDateFromChange(event.target.value)}
            />
          </div>
          <div className={styles.field}>
            <Label htmlFor={`${id}-to`}>{t('to')}</Label>
            <Input
              id={`${id}-to`}
              type="date"
              value={props.dateTo}
              onChange={(event) => props.onDateToChange(event.target.value)}
            />
          </div>
        </div>
      ) : null}

      <div className={styles.switchRow}>
        <Label htmlFor={`${id}-known`}>{t('knownSenders')}</Label>
        <Switch
          flush
          id={`${id}-known`}
          checked={props.knownSenderOnly}
          onCheckedChange={props.onKnownSenderOnlyChange}
        />
      </div>
      <div className={styles.switchRow}>
        <Label htmlFor={`${id}-skipped`}>{t('includeSkipped')}</Label>
        <Switch
          flush
          id={`${id}-skipped`}
          checked={props.includeSkipped}
          onCheckedChange={props.onIncludeSkippedChange}
        />
      </div>
      <div className={styles.switchRow}>
        <Label htmlFor={`${id}-sorted`}>{t('hideSorted')}</Label>
        <Switch
          flush
          id={`${id}-sorted`}
          checked={props.hideSorted}
          onCheckedChange={props.onHideSortedChange}
        />
      </div>

      <div className={styles.footer}>
        <Button variant="ghost" size="sm" disabled={!props.hasActiveFilters} onClick={props.onReset}>
          {t('reset')}
        </Button>
      </div>
    </div>
  )
}
