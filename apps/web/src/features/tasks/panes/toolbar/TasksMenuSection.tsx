'use client'

/**
 * The two pieces the filter menu and the sort menu share: a titled section and a choice group.
 *
 * The visible section title is `aria-hidden`, and that is deliberate rather than careless. The
 * control inside each section already carries the same word as its accessible name — the radio
 * group is named "Status", the board combobox is named "Board" — so leaving the heading in the
 * accessibility tree would announce every section twice. Sighted readers keep the title; screen
 * readers get it once, attached to the thing it names.
 *
 * The choices are radios, not menu items: a filter has a current value and `menuitem` cannot carry
 * one. Each radio is named by the visible text beside it through `aria-labelledby`, so the
 * accessible name and the printed name are the same string (WCAG 2.5.3) rather than two strings
 * that can drift.
 */

import { useId, type ReactNode } from 'react'

import { RadioGroup, RadioGroupItem } from '@/design-system'

import styles from './TasksMenuPanel.module.css'

export interface TasksMenuSectionProps {
  title: string
  children: ReactNode
}

export function TasksMenuSection({ title, children }: TasksMenuSectionProps) {
  return (
    <div className={styles.section}>
      <p aria-hidden="true" className={styles.sectionTitle}>
        {title}
      </p>
      {children}
    </div>
  )
}

export interface TasksMenuChoiceOption {
  /** Already translated, or user content. This component never translates. */
  label: string
  /** A machine key, or the "any" sentinel. Never a display label (6B.2). */
  value: string
}

export interface TasksMenuChoiceProps {
  title: string
  options: readonly TasksMenuChoiceOption[]
  value: string
  onValueChange: (value: string) => void
}

export function TasksMenuChoice({ title, options, value, onValueChange }: TasksMenuChoiceProps) {
  const groupId = useId()

  return (
    <RadioGroup
      aria-label={title}
      className={styles.choices}
      onValueChange={onValueChange}
      value={value}
    >
      {options.map((option) => {
        const labelId = `${groupId}-${option.value}`
        return (
          <span className={styles.choice} key={option.value}>
            <RadioGroupItem
              aria-labelledby={labelId}
              className={styles.radio}
              value={option.value}
            />
            <span className={styles.choiceLabel} id={labelId}>
              {option.label}
            </span>
          </span>
        )
      })}
    </RadioGroup>
  )
}
