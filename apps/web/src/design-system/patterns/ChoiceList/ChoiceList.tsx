'use client'

/**
 * The dense popover list of choices (prototype v7 "Columns by", "Sort by"): an uppercase section
 * label, then one plain row per choice (7px 9px, radius 8, 12.5 text, selected 600) with the check
 * (13, teal) on the right in a slot every row has, so the labels align. A radio group for assistive
 * technology. Moved from features/tasks (ChoiceRows) into the design system, decided 2026-12-04.
 */
import { SaraIcon } from '../../icons'
import { PendingSlot } from '../PendingSlot'

import styles from './ChoiceList.module.css'

export interface ChoiceListOption {
  key: string
  /** Already translated or user content (a field name). */
  label: string
  /** Drawn as designed but the backend cannot do it yet: a marked row that cannot be chosen. */
  pending?: boolean
}

export interface ChoiceListProps {
  /** Section label, shown in uppercase and used as the radio group's accessible name. */
  label: string
  options: readonly ChoiceListOption[]
  value: string | null
  onValueChange: (key: string) => void
}

export function ChoiceList({ label, options, value, onValueChange }: ChoiceListProps) {
  return (
    <div className={styles.section}>
      <p aria-hidden="true" className={styles.sectionTitle}>
        {label}
      </p>
      <div aria-label={label} className={styles.choices} role="radiogroup">
        {options.map((option) => {
          if (option.pending) {
            return (
              <div aria-disabled="true" className={styles.choice} data-pending key={option.key} role="radio" aria-checked={false}>
                <span className={styles.rowLabel}>
                  <PendingSlot variant="quiet" inline label={option.label} />
                </span>
                <span className={styles.choiceCheck} />
              </div>
            )
          }
          const checked = option.key === value
          return (
            <button
              aria-checked={checked}
              className={styles.choice}
              data-checked={checked || undefined}
              key={option.key}
              onClick={() => onValueChange(option.key)}
              role="radio"
              type="button"
            >
              <span className={styles.rowLabel}>{option.label}</span>
              <span className={styles.choiceCheck}>
                {checked ? <SaraIcon decorative name="action.approve" size="xs" /> : null}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
