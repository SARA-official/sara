'use client'

import * as React from 'react'

import { cn } from '../../utilities'
import type { BasePrimitiveProps } from '../_contract'
import { Checkbox } from '../Checkbox'
import { Input } from '../Input'
import { Popover, PopoverContent, PopoverTrigger } from '../Popover'
import styles from './Multiselect.module.css'

export interface MultiselectOption {
  /** Secondary text on the same row, muted and truncated (never wrapped). */
  description?: string
  disabled?: boolean
  label: string
  /** Extra text the search matches besides label and description. */
  searchText?: string
  value: string
}

export interface MultiselectListProps extends BasePrimitiveProps {
  /**
   * Label of the leading "all" row. It is checked while `value` is empty and picking it clears the rest,
   * so "nothing picked" and "all" mean the same to the caller. Unset: no such row.
   */
  allLabel?: string
  /**
   * Row density (2026-12-03, Boards v7). `compact` is the dense option row of the v7 filter popover: 6/9 px
   * padding, 10 px gap, 8 px radius, 12.5 px regular text, the 15 px `Checkbox size="sm"`, about 27 px tall on
   * a fine pointer. A coarse pointer keeps the 44 px row. Default is unchanged.
   */
  density?: 'default' | 'compact'
  emptyMessage: string
  /** Accessible name of the list. */
  label: string
  onValueChange: (value: string[]) => void
  options: readonly MultiselectOption[]
  /** The search field shows only when there are at least this many options. Default 8. */
  searchMinOptions?: number
  searchLabel: string
  searchPlaceholder: string
  value: readonly string[]
}

export interface MultiselectProps extends MultiselectListProps {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** The element that opens the list, e.g. an icon-only `Button`. It keeps its own label, size and look. */
  trigger: React.ReactElement
  /** Gap between trigger and list in px. Default 8. */
  sideOffset?: number
  align?: 'start' | 'center' | 'end'
  portalled?: boolean
}

function matches(option: MultiselectOption, query: string) {
  const needle = query.trim().toLocaleLowerCase()
  if (needle === '') return true
  return [option.label, option.description ?? '', option.searchText ?? ''].some((text) =>
    text.toLocaleLowerCase().includes(needle)
  )
}

/**
 * The list of a multiselect, usable inline (a phone sheet) or inside `Multiselect`'s popover. One compact
 * line per option: a Checkbox (empty when unselected), the label, the description muted at the end. Rows
 * never wrap, are at most the 44 px hit target tall, and only get a hover tint.
 */
export function MultiselectList({
  allLabel,
  className,
  'data-testid': dataTestId,
  density = 'default',
  emptyMessage,
  label,
  onValueChange,
  options,
  searchLabel,
  searchMinOptions = 8,
  searchPlaceholder,
  value,
}: MultiselectListProps) {
  const idPrefix = React.useId()
  const [query, setQuery] = React.useState('')
  const picked = new Set(value)
  const searching = options.length >= searchMinOptions
  const visible = searching ? options.filter((option) => matches(option, query)) : options
  const showAll = allLabel !== undefined && query.trim() === ''
  const checkboxSize = density === 'compact' ? 'sm' : 'md'

  const toggle = (optionValue: string, next: boolean) => {
    onValueChange(
      next
        ? [...value.filter((existing) => existing !== optionValue), optionValue]
        : value.filter((existing) => existing !== optionValue)
    )
  }

  return (
    <div
      className={cn(styles.root, className)}
      data-testid={dataTestId}
      data-row-density={density === 'compact' ? 'compact' : undefined}
    >
      {searching ? (
        <div className={styles.search}>
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={searchPlaceholder}
            aria-label={searchLabel}
            size="sm"
          />
        </div>
      ) : null}
      <div role="group" aria-label={label} className={styles.list}>
        {showAll ? (
          <label className={styles.row} htmlFor={`${idPrefix}-all`}>
            <Checkbox
              id={`${idPrefix}-all`}
              size={checkboxSize}
              checked={value.length === 0}
              onCheckedChange={() => onValueChange([])}
            />
            <span className={styles.label}>{allLabel}</span>
          </label>
        ) : null}
        {visible.map((option, index) => {
          const id = `${idPrefix}-${index}`
          return (
            <label key={option.value} className={styles.row} htmlFor={id}>
              <Checkbox
                id={id}
                size={checkboxSize}
                checked={picked.has(option.value)}
                disabled={option.disabled}
                onCheckedChange={(next) => toggle(option.value, next === true)}
              />
              <span className={styles.label}>{option.label}</span>
              {option.description ? <span className={styles.description}>{option.description}</span> : null}
            </label>
          )
        })}
        {visible.length === 0 ? (
          <p className={styles.empty} role="status">
            {emptyMessage}
          </p>
        ) : null}
      </div>
    </div>
  )
}

/** Popover with the multiselect list. The list stays open while options are picked. */
export function Multiselect({
  align = 'start',
  open,
  onOpenChange,
  portalled = true,
  sideOffset = 8,
  trigger,
  ...list
}: MultiselectProps) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild appearance="bare">
        {trigger}
      </PopoverTrigger>
      <PopoverContent
        align={align}
        sideOffset={sideOffset}
        className={styles.content}
        portalled={portalled}
        inset={list.density === 'compact' ? 'compact' : 'default'}
      >
        <MultiselectList {...list} />
      </PopoverContent>
    </Popover>
  )
}
