'use client'

/**
 * One labelled query control of the toolbar row (prototype v7 lines 431-615): icon plus text label,
 * 30px high, ghost, regular weight (the prototype draws these quiet, 12.5/400, never bold).
 * "Filter", "Sort", "Columns: Status" and "Display" all use it, so the four read as one row. The
 * label stays at every width, as in the prototype's phone toolbar; the toolbar row wraps instead.
 *
 * It is a plain canonical Button (ghost, appearance toolbar = 30px, 12.5/400); nothing here
 * restyles it.
 */
import { forwardRef, useEffect, useState, type ComponentPropsWithoutRef } from 'react'
import { useLocale } from 'next-intl'

import { Badge, Button, type IconName } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatNumber } from '@/i18n/formats'

const NARROW_QUERY = '(width < 768px)'

/** True below 768px. Starts false so server and first client render agree. */
export function useNarrowToolbar(): boolean {
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(NARROW_QUERY)
    const update = () => setNarrow(query.matches)
    update()
    query.addEventListener?.('change', update)
    return () => query.removeEventListener?.('change', update)
  }, [])
  return narrow
}

type ButtonPassThrough = Omit<
  ComponentPropsWithoutRef<'button'>,
  'children' | 'color' | 'type'
>

export interface ToolbarControlProps extends ButtonPassThrough {
  icon: IconName
  label: string
  /** An active count (filters). Zero or absent draws nothing. */
  count?: number
  trailingIcon?: IconName
  disabled?: boolean
  /** A fuller accessible name than the short visible label (the sort chain, for example). */
  accessibleLabel?: string
}

export const ToolbarControl = forwardRef<HTMLButtonElement, ToolbarControlProps>(
  function ToolbarControl({ icon, label, count = 0, trailingIcon, disabled, accessibleLabel, ...rest }, ref) {
    const rawLocale = useLocale()
    const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
    const countText = count > 0 ? formatNumber(locale, count) : null
    const accessibleName = countText ? `${accessibleLabel ?? label} ${countText}` : (accessibleLabel ?? label)
    /* Labelled at every width (the prototype's phone toolbar keeps the words); the row wraps. */
    return (
      <Button
        {...rest}
        appearance="toolbar"
        aria-label={accessibleName}
        disabled={disabled}
        leadingIcon={icon}
        ref={ref}
        title={accessibleLabel ?? label}
        trailingIcon={trailingIcon}
        type="button"
        variant="ghost"
      >
        {label}
        {countText ? (
          <>
            {' '}
            <Badge aria-hidden icon={false} size="xs" tone="success">
              {countText}
            </Badge>
          </>
        ) : null}
      </Button>
    )
  }
)
