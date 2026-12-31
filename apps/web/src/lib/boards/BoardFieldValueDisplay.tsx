'use client'

import type { BoardEntityFieldType, BoardFieldValueInput } from '@sara/contracts'
import { useLocale, useTranslations } from 'next-intl'

import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate } from '@/i18n/formats'
import { resolveClientTimezone } from '@/lib/locale-cookie'

import { renderBoardFormattedValue } from '@/features/boards/BoardFormattedFieldValue'
import { BoardOptionValue } from '@/features/boards/BoardOptionValue'
import {
  type BoardPresentationOption,
} from '@/features/boards/boardPresentation'
import styles from '@/features/boards/BoardValue.module.css'

/**
 * BRD-M08 — one stored field value, read-only, in the write vocabulary (`BoardFieldValueInput`).
 *
 * The same per-type rules the Board table applies: a `date` is a calendar day formatted in UTC so
 * it never shifts, a `datetime` is an instant in the viewer's time zone, a checkbox is Yes/No, and
 * option-backed values are schema labels with archived and unknown keys marked. Rich text is shown
 * as plain text — never as HTML. A value with no displayable member is "No value", never blank.
 */
export function BoardFieldValueDisplay({
  fieldType,
  value,
  options,
  config,
}: {
  readonly fieldType: BoardEntityFieldType
  readonly value: BoardFieldValueInput | null
  readonly options?: readonly BoardPresentationOption[]
  readonly config?: Record<string, unknown>
}) {
  const t = useTranslations('boards.detail.value')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const empty = <span className={styles.empty}>{t('empty')}</span>
  if (value === null) return empty
  if (fieldType === 'text' && config?.format === 'phone' && value.text) return renderBoardFormattedValue(value.text, config, locale)

  const day = (date: string) => formatDisplayDate(locale, `${date}T00:00:00Z`, 'dense', 'UTC')

  switch (fieldType) {
    case 'select':
    case 'status':
      return value.option_key ? (
        <BoardOptionValue value={value.option_key} options={options} />
      ) : (
        empty
      )
    case 'multi_select':
      return value.option_keys && value.option_keys.length > 0 ? (
        <BoardOptionValue value={value.option_keys} options={options} />
      ) : (
        empty
      )
    case 'checkbox':
      return typeof value.boolean === 'boolean' ? <>{t(value.boolean ? 'yes' : 'no')}</> : empty
    case 'number':
      return typeof value.number === 'number' ? (
        <>{renderBoardFormattedValue(value.number, config ?? {}, locale)}</>
      ) : (
        empty
      )
    case 'human_hours':
      return typeof value.number === 'number' ? <>{t('hours', { hours: value.number })}</> : empty
    case 'date':
      return value.date ? <time dateTime={value.date}>{day(value.date)}</time> : empty
    case 'date_range':
      return value.date ? (
        <span>
          <time dateTime={value.date}>{day(value.date)}</time>
          {value.date_end ? (
            <>
              {' – '}
              <time dateTime={value.date_end}>{day(value.date_end)}</time>
            </>
          ) : null}
        </span>
      ) : (
        empty
      )
    case 'datetime':
      return value.datetime ? (
        <time dateTime={value.datetime}>
          {formatDisplayDate(locale, value.datetime, 'dense', resolveClientTimezone())}
        </time>
      ) : (
        empty
      )
    case 'url':
    case 'email':
    case 'text':
    case 'rich_text':
      return value.text ? (
        <span className={styles.text}>{value.text}</span>
      ) : (
        empty
      )
    default: {
      // Reference and computed kinds (user, ai_employee, relation, formula, rollup) carry their
      // value in a plain member; show it as stored, without inventing a label for it.
      const stored =
        value.text ?? (typeof value.number === 'number' ? String(value.number) : null) ?? value.date
      return stored ? <span className={styles.text}>{stored}</span> : empty
    }
  }
}
