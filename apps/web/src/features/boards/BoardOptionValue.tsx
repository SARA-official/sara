'use client'

import { useTranslations } from 'next-intl'

import { Badge } from '@/design-system'

import { describeBoardOption } from './boardFieldOptions'
import type { BoardPresentationOption } from './boardPresentation'
import styles from './BoardValue.module.css'

/**
 * BRD6 — render one option-backed cell: an option key (`select`/`status`) or option keys in the
 * user's order (`multi_select`), as schema labels. An archived option is marked archived; a key the
 * schema does not list renders as the key with a muted marker, so a value never shows as blank.
 */
export function BoardOptionValue({
  value,
  options,
}: {
  readonly value: unknown
  readonly options: readonly BoardPresentationOption[] | undefined
}) {
  const t = useTranslations('boards.options')
  const keys =
    typeof value === 'string'
      ? [value]
      : Array.isArray(value)
        ? value.filter((key): key is string => typeof key === 'string')
        : []
  if (keys.length === 0) return <span className={styles.empty}>—</span>
  return (
    <span className={styles.options}>
      {keys.map((key) => {
        const option = describeBoardOption(options, key)
        return (
          <Badge
            key={key}
            size="xs"
            icon={false}
            data-option-key={key}
            data-option-state={option.state}
          >
            <span>{option.label}</span>
            {option.state !== 'live' ? (
              <span className={styles.marker}> {t(`marker.${option.state}`)}</span>
            ) : null}
          </Badge>
        )
      })}
    </span>
  )
}
