'use client'

import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'

import styles from './ColorChoice.module.css'

export interface ColorChoiceOption {
  value: string
  /** Name of the colour, already translated: the accessible name and the tooltip. */
  label: string
  /** The colour itself (CSS colour). It is data: a colour of the user's palette, not of the design system. */
  swatch: string
  disabled?: boolean
}

export interface ColorChoiceProps extends BasePrimitiveProps {
  /** Accessible name of the row. */
  label: string
  options: readonly ColorChoiceOption[]
  value: string | null
  onValueChange: (value: string) => void
  disabled?: boolean
}

/** Pick one colour from a fixed palette: a row of round toggle buttons that wraps. The picked one has a ring. */
export const ColorChoice = React.forwardRef<HTMLDivElement, ColorChoiceProps>(function ColorChoice(
  { label, options, value, onValueChange, disabled = false, className, 'data-testid': testId },
  ref
) {
  return (
    <div ref={ref} role="group" aria-label={label} data-testid={testId} className={cn(styles.root, className)}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-label={option.label}
          aria-pressed={option.value === value}
          title={option.label}
          disabled={disabled || option.disabled}
          className={styles.choice}
          onClick={() => onValueChange(option.value)}
        >
          <span
            className={styles.dot}
            style={{ '--color-choice-swatch': option.swatch } as React.CSSProperties}
            aria-hidden="true"
          />
        </button>
      ))}
    </div>
  )
})
