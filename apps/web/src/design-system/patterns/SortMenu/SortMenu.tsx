'use client'

import * as React from 'react'

import { SaraIcon, type IconName } from '../../icons'
import { SegmentedControl } from '../../primitives/SegmentedControl'
import { FilterMenuSection } from '../FilterMenu'
import { MenuShell, type MenuShellProps } from '../FilterMenu/MenuShell'
import styles from '../FilterMenu/FilterMenu.module.css'

export type SortDirection = 'asc' | 'desc'

export interface SortMenuOption {
  value: string
  label: string
  icon?: IconName
  /**
   * How the two directions of this field read ("Newest first", "Oldest first"). The word of the current direction
   * stands on the chosen row.
   */
  directionLabels?: Record<SortDirection, string>
  /** The direction a first click means. Default `asc`. The arrow is the table head's: up ascending, down descending. */
  naturalDirection?: SortDirection
  disabled?: boolean
}

export interface SortMenuSection {
  id: string
  label: string
  options: readonly { value: string; label: string; icon?: IconName; disabled?: boolean }[]
  value: string | null
  onValueChange: (value: string) => void
  /** Close the menu after a choice. Default true. */
  closeOnSelect?: boolean
}

export interface SortMenuProps extends MenuShellProps {
  icon?: IconName
  /** Title of the first section ("Sort by"). */
  sortLabel: string
  options: readonly SortMenuOption[]
  value: string | null
  direction?: SortDirection
  /**
   * A field was chosen, or the chosen one again: then `direction` is the other one. Without `direction` in the props
   * the menu only chooses a field.
   */
  onSortChange: (value: string, direction: SortDirection) => void
  /** Hover text of the chosen row while a second click turns the direction ("Click again for Z to A"). */
  flipTitle?: string
  /** Adds a row with a two-way switch, for menus whose rows do not flip. Both words are needed. */
  directionControl?: { label: string; asc: string; desc: string }
  /** Further choices about the same list: structure, grouping. */
  sections?: readonly SortMenuSection[]
  /** Close the menu after a field was chosen. Default false: the direction is often changed next. */
  closeOnSelect?: boolean
  children?: React.ReactNode
}

/**
 * The sort menu of a list: same trigger, popover and phone sheet as `FilterMenu`. Choosing the current field again
 * turns the direction, unless `directionControl` draws a switch for it.
 */
export function SortMenu({
  icon = 'action.sortOrder',
  sortLabel,
  options,
  value,
  direction,
  onSortChange,
  flipTitle,
  directionControl,
  sections = [],
  closeOnSelect = false,
  width = 'lg',
  children,
  ...shell
}: SortMenuProps) {
  const [ownOpen, setOwnOpen] = React.useState(false)
  const open = shell.open ?? ownOpen
  const setOpen = (next: boolean) => {
    if (shell.open === undefined) setOwnOpen(next)
    shell.onOpenChange?.(next)
  }
  const flips = direction !== undefined && !directionControl

  return (
    <MenuShell {...shell} mobileFit="content" open={open} onOpenChange={setOpen} icon={icon} width={width}>
      <FilterMenuSection label={sortLabel}>
        <div role="group" aria-label={sortLabel} className={styles.options}>
          {options.map((option) => {
            const on = option.value === value
            const natural = option.naturalDirection ?? 'asc'
            const other: SortDirection = direction === 'asc' ? 'desc' : 'asc'
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={on}
                title={on && flips ? flipTitle : undefined}
                disabled={option.disabled}
                className={styles.row}
                onClick={() => {
                  if (on && flips) onSortChange(option.value, other)
                  else onSortChange(option.value, flips ? natural : (direction ?? natural))
                  if (closeOnSelect) setOpen(false)
                }}
              >
                {option.icon ? (
                  <span className={styles.leading}>
                    <SaraIcon name={option.icon} size="sm" decorative />
                  </span>
                ) : null}
                <span className={styles.optionLabel}>{option.label}</span>
                {on && direction && option.directionLabels ? (
                  <span className={styles.count}>{option.directionLabels[direction]}</span>
                ) : null}
                <span
                  className={styles.check}
                  data-direction={on && flips && direction === 'asc' ? 'flipped' : undefined}
                  aria-hidden="true"
                >
                  {on ? <SaraIcon name={flips ? 'action.expand' : 'action.approve'} size="xs" decorative /> : null}
                </span>
              </button>
            )
          })}
        </div>
      </FilterMenuSection>
      {directionControl && direction && value !== null ? (
        <div className={styles.directionRow}>
          <span>{directionControl.label}</span>
          <SegmentedControl
            label={directionControl.label}
            size="compact"
            value={direction}
            onValueChange={(next) => onSortChange(value, next as SortDirection)}
            options={[
              { value: 'asc', label: directionControl.asc },
              { value: 'desc', label: directionControl.desc },
            ]}
          />
        </div>
      ) : null}
      {sections.map((section) => (
        <FilterMenuSection key={section.id} label={section.label}>
          <div role="group" aria-label={section.label} className={styles.options}>
            {section.options.map((option) => {
              const on = option.value === section.value
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={on}
                  disabled={option.disabled}
                  className={styles.row}
                  onClick={() => {
                    section.onValueChange(option.value)
                    if (section.closeOnSelect ?? true) setOpen(false)
                  }}
                >
                  {option.icon ? (
                    <span className={styles.leading}>
                      <SaraIcon name={option.icon} size="sm" decorative />
                    </span>
                  ) : null}
                  <span className={styles.optionLabel}>{option.label}</span>
                  <span className={styles.check} aria-hidden="true">
                    {on ? <SaraIcon name="action.approve" size="xs" decorative /> : null}
                  </span>
                </button>
              )
            })}
          </div>
        </FilterMenuSection>
      ))}
      {children}
    </MenuShell>
  )
}
