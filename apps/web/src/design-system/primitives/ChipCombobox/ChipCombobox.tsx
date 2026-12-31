'use client'

import * as React from 'react'

import { SaraIcon } from '../../icons'
import { cn } from '../../utilities'
import { Badge } from '../Badge'
import { Button } from '../Button'
import { Popover, PopoverAnchor, PopoverContent } from '../Popover'
import styles from './ChipCombobox.module.css'

export interface ChipComboboxChip {
  value: string
  label: string
  /** Native tooltip of the chip, e.g. the address behind a name. */
  title?: string
}

export interface ChipComboboxOption {
  value: string
  label: string
  /** Second line, e.g. the address. */
  description?: string
  /** Quiet text at the end of the row, e.g. the company. */
  meta?: string
}

export interface ChipComboboxProps {
  /** Id of the text input (for an external `<label htmlFor>`). */
  id?: string
  /** Accessible name of the input. */
  label: string
  placeholder?: string
  disabled?: boolean
  /** Selected chips, in order. Controlled. */
  chips: readonly ChipComboboxChip[]
  /** Called with the picked option's value and the option, or with a parsed free text and `null`. */
  onAdd: (value: string, option: ChipComboboxOption | null) => void
  onRemove: (value: string) => void
  /** Accessible name of a chip's remove button. */
  removeLabel: (chip: ChipComboboxChip) => string
  /**
   * Validates typed text. A returned value is added as a chip on Enter, comma, semicolon and blur;
   * `null` keeps the text in the input. Without it only options can be added.
   */
  parseText?: (text: string) => string | null
  /** Current search results for `inputValue`. The list shows once the text has `minChars` characters. */
  options: readonly ChipComboboxOption[]
  inputValue: string
  onInputValueChange: (value: string) => void
  /** Characters needed before the list opens. Default 1. */
  minChars?: number
  /** A search is running: nothing is shown for it, but the empty message waits for the answer. */
  loading?: boolean
  emptyMessage: React.ReactNode
  /** Set when the search failed; shows with `retryLabel` and `onRetry`. */
  errorMessage?: React.ReactNode
  retryLabel?: string
  onRetry?: () => void
  /** Quiet line under the results, e.g. "25 of 130, keep typing to narrow down". */
  footer?: React.ReactNode
  /**
   * Shows at most this many lines of chips; the rest collapses into a "+n" chip that expands the field on click
   * (it collapses again when focus leaves). Needs `moreLabel`. Without it all chips show.
   */
  maxLines?: number
  /** Accessible name of the "+n" chip, e.g. "Show 3 more recipients". */
  moreLabel?: (hidden: number) => string
  /** `boxed` draws the frame of a form field (`Input`), growing with the chips; the placeholder stays, so it is clear that more fits. Default: the host row owns the frame. */
  appearance?: 'bare' | 'boxed'
  /** False for a field of free words: a plain text box, no list and no combobox role. Default true. */
  suggestions?: boolean
  className?: string
}

/** How many removals Ctrl/Cmd+Z can bring back. */
export const CHIP_UNDO_DEPTH = 10

/**
 * Multi-select combobox with the chips inside the field: type to search, arrows and Enter to pick,
 * comma, Enter or blur to add a valid typed value, Backspace on an empty input removes the last chip.
 * Presentational: the consumer runs the search and owns the chips.
 */
export function ChipCombobox({
  id,
  label,
  placeholder,
  disabled = false,
  chips,
  onAdd,
  onRemove,
  removeLabel,
  parseText,
  options,
  inputValue,
  onInputValueChange,
  minChars = 1,
  loading = false,
  emptyMessage,
  errorMessage,
  retryLabel,
  onRetry,
  footer,
  maxLines,
  moreLabel,
  appearance = 'bare',
  suggestions = true,
  className,
}: ChipComboboxProps) {
  const generated = React.useId()
  const inputId = id ?? `${generated}-input`
  const listId = `${generated}-list`
  const rootRef = React.useRef<HTMLDivElement>(null)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const [focused, setFocused] = React.useState(false)
  const [active, setActive] = React.useState(0)
  // Arrow keys express a choice of suggestion; until one is pressed, Enter prefers the typed address.
  const arrowedRef = React.useRef(false)
  // Escape closes the list first (and only then lets the surrounding layer see the key).
  const [dismissed, setDismissed] = React.useState(false)
  // Last removed values (newest last): Ctrl/Cmd+Z in the field brings them back.
  const removedRef = React.useRef<string[]>([])
  const [expanded, setExpanded] = React.useState(false)
  const [width, setWidth] = React.useState(0)
  const [shown, setShown] = React.useState(chips.length)
  const measuredKey = React.useRef('')
  const limit = Boolean(maxLines && moreLabel && !expanded)
  const visibleChips = limit ? chips.slice(0, Math.min(shown, chips.length)) : chips
  const hiddenCount = chips.length - visibleChips.length

  const chosen = React.useMemo(() => new Set(chips.map((chip) => chip.value.toLowerCase())), [chips])
  const visible = React.useMemo(
    () => options.filter((option) => !chosen.has(option.value.toLowerCase())),
    [options, chosen]
  )
  const text = inputValue.trim()
  const searching = text.length >= minChars
  // While the first search runs there is nothing to show yet: the list stays closed rather than empty.
  const waiting = loading && visible.length === 0 && !errorMessage
  const open = suggestions && focused && !disabled && searching && !dismissed && !waiting
  const activeIndex = Math.min(active, Math.max(visible.length - 1, 0))

  React.useEffect(() => {
    const root = rootRef.current
    if (!root || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setWidth(Math.round(root.getBoundingClientRect().width)))
    observer.observe(root)
    return () => observer.disconnect()
  }, [])

  // Fit the chips into `maxLines` lines: start from all of them, drop the last visible one until the chips and
  // the "+n" chip fit. A new width, chip count or mode starts the fit again.
  React.useLayoutEffect(() => {
    const root = rootRef.current
    if (!limit || !root || !maxLines) return
    const key = `${chips.length}|${width}`
    if (measuredKey.current !== key) {
      measuredKey.current = key
      if (shown !== chips.length) {
        setShown(chips.length)
        return
      }
    }
    const tops = new Set<number>()
    root.querySelectorAll<HTMLElement>('[data-chip-item]').forEach((node) => tops.add(Math.round(node.offsetTop + node.offsetHeight / 2)))
    if (tops.size > maxLines && shown > 0) setShown(shown - 1)
  }, [limit, maxLines, chips.length, width, shown])

  React.useEffect(() => setActive(0), [options, inputValue])
  React.useEffect(() => {
    arrowedRef.current = false
  }, [inputValue])
  React.useEffect(() => setDismissed(false), [inputValue])

  const clear = () => onInputValueChange('')
  const remove = (value: string) => {
    removedRef.current = [...removedRef.current, value].slice(-CHIP_UNDO_DEPTH)
    onRemove(value)
  }
  // Ctrl/Cmd+Z: the newest removed value that is not back already. Typed text keeps the browser's own undo.
  const undoRemoval = (event: React.KeyboardEvent<HTMLElement>) => {
    if (disabled || event.shiftKey || event.altKey || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z') return
    if (inputValue !== '') return
    let value = removedRef.current.pop()
    while (value !== undefined && chosen.has(value.toLowerCase())) value = removedRef.current.pop()
    if (value === undefined) return
    event.preventDefault()
    onAdd(value, null)
  }
  const pick = (option: ChipComboboxOption) => {
    onAdd(option.value, option)
    clear()
  }
  const commitText = (raw: string): boolean => {
    const value = parseText?.(raw.trim())
    if (!value) return false
    if (!chosen.has(value.toLowerCase())) onAdd(value, null)
    clear()
    return true
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      if (!open) return
      event.preventDefault()
      setDismissed(true)
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!searching || disabled) return
      if (dismissed) {
        event.preventDefault()
        setDismissed(false)
        return
      }
      if (!open || visible.length === 0) return
      event.preventDefault()
      arrowedRef.current = true
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((activeIndex + step + visible.length) % visible.length)
    } else if (event.key === 'Enter') {
      if (!text) return
      event.preventDefault()
      const option = open ? visible[activeIndex] : undefined
      // A valid typed address wins over the highlighted suggestion unless arrows were used or a visible
      // suggestion is that very address (case-insensitive): "test102" must not become "test1072".
      const typed = parseText?.(text)
      const typedIsSuggested =
        typed !== null && typed !== undefined && visible.some((item) => item.value.toLowerCase() === typed.toLowerCase())
      if (option && (arrowedRef.current || !typed || typedIsSuggested)) pick(option)
      else commitText(text)
    } else if (event.key === ',' || event.key === ';') {
      if (!text) {
        event.preventDefault()
        return
      }
      if (parseText?.(text)) {
        event.preventDefault()
        commitText(text)
      }
    } else if (event.key === 'Backspace' && inputValue === '' && chips.length > 0) {
      remove(chips[chips.length - 1].value)
    }
  }

  return (
    <Popover open={open} modal={false}>
      <PopoverAnchor asChild>
        <div
          ref={rootRef}
          className={cn(styles.field, className)}
          data-appearance={appearance === 'boxed' ? 'boxed' : undefined}
          data-disabled={disabled || undefined}
          onClick={() => inputRef.current?.focus()}
          onKeyDown={undoRemoval}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setExpanded(false)
          }}
        >
          {visibleChips.map((chip) => (
            <Badge key={chip.value} variant="secondary" size="sm" icon={false} className={styles.chip} data-chip-item="">
              <span className={styles.chipInner}>
              <span className={styles.chipLabel} title={chip.title}>
                {chip.label}
              </span>
              <span className={styles.chipRemove}>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  iconOnly
                  icon="action.close"
                  aria-label={removeLabel(chip)}
                  disabled={disabled}
                  onClick={(event) => {
                    event.stopPropagation()
                    remove(chip.value)
                    inputRef.current?.focus()
                  }}
                />
              </span>
              </span>
            </Badge>
          ))}
          {hiddenCount > 0 && moreLabel ? (
            <span className={styles.more} data-chip-item="">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-label={moreLabel(hiddenCount)}
                onClick={(event) => {
                  event.stopPropagation()
                  setExpanded(true)
                  inputRef.current?.focus()
                }}
              >
                {`+${hiddenCount}`}
              </Button>
            </span>
          ) : null}
          <input
            ref={inputRef}
            data-idle={appearance !== 'boxed' && !focused && inputValue === '' && chips.length > 0 ? '' : undefined}
            id={inputId}
            className={styles.input}
            type="text"
            role={suggestions ? 'combobox' : undefined}
            aria-label={label}
            aria-autocomplete={suggestions ? 'list' : undefined}
            aria-haspopup={suggestions ? 'listbox' : undefined}
            aria-expanded={suggestions ? open : undefined}
            aria-controls={open ? listId : undefined}
            aria-activedescendant={open && visible[activeIndex] ? `${listId}-${activeIndex}` : undefined}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            disabled={disabled}
            placeholder={chips.length === 0 || appearance === 'boxed' ? placeholder : undefined}
            value={inputValue}
            onChange={(event) => onInputValueChange(event.target.value)}
            onKeyDown={onKeyDown}
            onFocus={() => {
              setFocused(true)
              setDismissed(false)
            }}
            onBlur={() => {
              setFocused(false)
              if (text) commitText(text)
            }}
          />
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        className={styles.content}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          if (rootRef.current?.contains(event.target as Node)) event.preventDefault()
        }}
      >
        {errorMessage ? (
          <div className={styles.state} role="alert">
            <SaraIcon name="status.danger" size="sm" decorative />
            <span>{errorMessage}</span>
            {onRetry && retryLabel ? (
              <Button type="button" variant="ghost" size="xs" onMouseDown={(e) => e.preventDefault()} onClick={onRetry}>
                {retryLabel}
              </Button>
            ) : null}
          </div>
        ) : null}
        {!errorMessage && !loading && visible.length === 0 ? (
          <div className={styles.state} role="status" aria-live="polite">
            {emptyMessage}
          </div>
        ) : null}
        {visible.length > 0 ? (
          <div id={listId} role="listbox" aria-label={label} className={styles.list}>
            {visible.map((option, index) => (
              <div
                key={option.value}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === activeIndex}
                data-active={index === activeIndex || undefined}
                className={styles.option}
                // Keep the focus in the input: a click must not blur (and commit) the typed text.
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setActive(index)}
                onClick={() => pick(option)}
              >
                <span className={styles.optionText}>
                  <span className={styles.optionLabel}>{option.label}</span>
                  {option.description ? <span className={styles.optionDescription}>{option.description}</span> : null}
                </span>
                {option.meta ? <span className={styles.optionMeta}>{option.meta}</span> : null}
              </div>
            ))}
          </div>
        ) : null}
        {footer ? <div className={styles.footer}>{footer}</div> : null}
      </PopoverContent>
    </Popover>
  )
}
