import type { ReactNode } from 'react'
import { boardPhoneHref, formatBoardFieldNumber } from './boardFieldFormatting'
import styles from './BoardValue.module.css'

export function renderBoardFormattedValue(
  value: unknown,
  config: Record<string, unknown>,
  locale: string,
  fallback: ReactNode = '—'
): ReactNode {
  if (typeof value === 'number') return formatBoardFieldNumber(locale, value, config)
  if (config.format === 'phone' && typeof value === 'string' && value.trim()) {
    return (
      <a
        className={styles.link}
        href={boardPhoneHref(value)}
        onClick={(event) => event.stopPropagation()}
      >
        {value}
      </a>
    )
  }
  return fallback
}
