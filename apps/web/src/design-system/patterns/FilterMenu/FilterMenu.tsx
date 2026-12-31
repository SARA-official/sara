'use client'

import * as React from 'react'

import { Button } from '../../primitives/Button'
import { Checkbox } from '../../primitives/Checkbox'
import { SearchField } from '../../primitives/SearchField'
import type { IconName } from '../../icons'
import { SaraIcon } from '../../icons'
import type { BasePrimitiveProps } from '../../primitives/_contract'
import { cn } from '../../utilities/cn'

import styles from './FilterMenu.module.css'
import { MenuShell, type MenuShellProps } from './MenuShell'

export interface FilterMenuSearch {
  value: string
  onChange: (value: string) => void
  placeholder: string
  clearLabel: string
  loading?: boolean
}

export interface FilterMenuProps extends MenuShellProps {
  icon?: IconName
  /** Filters that are set. Shown on the trigger; `onReset` is offered while it is above 0. */
  activeCount?: number
  /** Clears every filter. Needs `resetLabel`. */
  onReset?: () => void
  resetLabel?: string
  /** Left side of the footer: the number of results, or "3 filters active". */
  summary?: React.ReactNode
  /** Phone sheet: the button that closes it and shows the list ("Show 12 results"). */
  doneLabel?: string
  /** Search over the values. The caller filters its groups by `value`. */
  search?: FilterMenuSearch
  /** `FilterMenuGroup`s, and `FilterMenuSection`s with any canonical control. */
  children: React.ReactNode
}

/**
 * The filter menu of a list: toolbar trigger with the active count, popover on the desktop, bottom sheet on the phone,
 * reset in a footer that stays in view. The groups and their values are data of the caller.
 */
export function FilterMenu({
  icon = 'action.filterList',
  activeCount = 0,
  onReset,
  resetLabel,
  summary,
  doneLabel,
  search,
  width = '2xl',
  children,
  ...shell
}: FilterMenuProps) {
  const [ownOpen, setOwnOpen] = React.useState(false)
  const open = shell.open ?? ownOpen
  const setOpen = (next: boolean) => {
    if (shell.open === undefined) setOwnOpen(next)
    shell.onOpenChange?.(next)
  }
  const canReset = Boolean(onReset && resetLabel && activeCount > 0)
  const hasFooter = canReset || summary !== undefined || doneLabel !== undefined

  return (
    <MenuShell
      {...shell}
      open={open}
      onOpenChange={setOpen}
      icon={icon}
      width={width}
      activeCount={activeCount}
      footer={
        hasFooter ? (
          <>
            <span className={styles.summary} role={summary ? 'status' : undefined}>
              {summary}
            </span>
            {canReset ? (
              <Button variant="ghost" size="sm" onClick={onReset}>
                {resetLabel}
              </Button>
            ) : null}
            {doneLabel ? (
              <span className={styles.done}>
                <Button variant="primary" size="sm" onClick={() => setOpen(false)}>
                  {doneLabel}
                </Button>
              </span>
            ) : null}
          </>
        ) : undefined
      }
    >
      {search ? (
        <div className={styles.search}>
          <SearchField {...search} aria-label={search.placeholder} />
        </div>
      ) : null}
      {children}
    </MenuShell>
  )
}

export interface FilterMenuSectionProps extends BasePrimitiveProps {
  label: React.ReactNode
  /** Quiet text or a small control at the end of the title line. */
  aside?: React.ReactNode
  children: React.ReactNode
}

/** A titled part of the menu for any canonical control: a `Select`, `Combobox`, date fields, chips. */
export function FilterMenuSection({ label, aside, children, className, 'data-testid': testId }: FilterMenuSectionProps) {
  const id = React.useId()
  return (
    <section aria-labelledby={id} data-testid={testId} className={cn(styles.section, className)}>
      <div className={styles.sectionHead}>
        <span id={id} className={styles.sectionTitle}>
          {label}
        </span>
        {aside ? <span className={styles.sectionAside}>{aside}</span> : null}
      </div>
      <div className={styles.sectionBody}>{children}</div>
    </section>
  )
}

export interface FilterMenuOption {
  value: string
  label: string
  /** Avatar, swatch or icon before the label. Decorative. */
  leading?: React.ReactNode
  /** Number of entries, already formatted ("12", "50+", "?"). */
  count?: React.ReactNode
  /** Says what the count means or why it is not known. */
  countTitle?: string
  disabled?: boolean
}

export interface FilterMenuGroupProps extends BasePrimitiveProps {
  label: string
  aside?: React.ReactNode
  options: readonly FilterMenuOption[]
  /** The set values. */
  value: readonly string[]
  onValueChange: (value: string[]) => void
  /**
   * `multiple` (default): check boxes. `single`: one of the options, always one set (give an "All" option).
   * `optional`: at most one, choosing it again clears it.
   */
  mode?: 'multiple' | 'single' | 'optional'
  /** Shown instead of the options: loading sentence, reason, error with a retry. */
  notice?: React.ReactNode
  /** Shown when there is no option and no `notice`. */
  emptyMessage?: React.ReactNode
  /** Under the options: "Load more" for a paged catalogue. */
  footer?: React.ReactNode
}

/** A titled group of filter values. */
export function FilterMenuGroup({
  label,
  aside,
  options,
  value,
  onValueChange,
  mode = 'multiple',
  notice,
  emptyMessage,
  footer,
  className,
  'data-testid': testId,
}: FilterMenuGroupProps) {
  const id = React.useId()
  const picked = new Set(value)
  const rowRefs = React.useRef<Array<HTMLButtonElement | null>>([])
  const pickedIndex = options.findIndex((option) => picked.has(option.value) && !option.disabled)
  const tabStop = pickedIndex >= 0 ? pickedIndex : options.findIndex((option) => !option.disabled)

  const toggle = (optionValue: string, next: boolean) => {
    if (mode === 'optional') onValueChange(next ? [optionValue] : [])
    else onValueChange(next ? [...value.filter((entry) => entry !== optionValue), optionValue] : value.filter((entry) => entry !== optionValue))
  }

  const moveRadio = (event: React.KeyboardEvent, from: number) => {
    const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    let index = from
    for (let tries = 0; tries < options.length; tries += 1) {
      index = (index + step + options.length) % options.length
      const option = options[index]
      if (option && !option.disabled) {
        rowRefs.current[index]?.focus()
        onValueChange([option.value])
        return
      }
    }
  }

  const rowContent = (option: FilterMenuOption) => (
    <>
      {option.leading ? (
        <span className={styles.leading} aria-hidden="true">
          {option.leading}
        </span>
      ) : null}
      <span className={styles.optionLabel}>{option.label}</span>
      {option.count !== undefined && option.count !== null ? (
        <span className={styles.count} title={option.countTitle}>
          {option.count}
        </span>
      ) : null}
    </>
  )

  return (
    <FilterMenuSection label={label} aside={aside} className={className} data-testid={testId}>
      {notice ? (
        <div className={styles.notice}>{notice}</div>
      ) : options.length === 0 ? (
        emptyMessage ? <p className={styles.notice}>{emptyMessage}</p> : null
      ) : mode === 'single' ? (
        <div role="radiogroup" aria-label={label} className={styles.options}>
          {options.map((option, index) => {
            const checked = picked.has(option.value)
            return (
              <button
                key={option.value}
                ref={(node) => {
                  rowRefs.current[index] = node
                }}
                type="button"
                role="radio"
                aria-checked={checked}
                disabled={option.disabled}
                tabIndex={index === tabStop ? 0 : -1}
                className={styles.row}
                onClick={() => onValueChange([option.value])}
                onKeyDown={(event) => moveRadio(event, index)}
              >
                {rowContent(option)}
                <span className={styles.check} aria-hidden="true">
                  {checked ? <SaraIcon name="action.approve" size="xs" decorative /> : null}
                </span>
              </button>
            )
          })}
        </div>
      ) : (
        <div role="group" aria-label={label} className={styles.options}>
          {options.map((option, index) => (
            <label key={option.value} className={styles.row} htmlFor={`${id}-${index}`} data-disabled={option.disabled || undefined}>
              <Checkbox
                id={`${id}-${index}`}
                size="sm"
                flush
                enterToggles
                checked={picked.has(option.value)}
                disabled={option.disabled}
                onCheckedChange={(next) => toggle(option.value, next === true)}
              />
              {rowContent(option)}
            </label>
          ))}
        </div>
      )}
      {footer ? <div className={styles.groupFooter}>{footer}</div> : null}
    </FilterMenuSection>
  )
}
