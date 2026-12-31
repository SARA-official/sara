'use client'

import { defaultFilter } from 'cmdk'
import * as React from 'react'

import { SaraIcon } from '../../icons'
import { cn } from '../../utilities'
import type { BasePrimitiveProps, InteractiveStateProps, PrimitiveSize } from '../_contract'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '../Command'
import { Popover, PopoverContent, PopoverTrigger } from '../Popover'
import styles from './Combobox.module.css'

export interface ComboboxOption {
  description?: React.ReactNode
  disabled?: boolean
  /** Optional heading for an adjacent group of choices. Unset preserves the existing flat list. */
  groupLabel?: string
  label: string
  /** Avatar or icon before the label, in the list and in the trigger of a single selection. Decorative: the label names the option. */
  leading?: React.ReactNode
  /** Further words the search finds. Never shown, so it is the place for an ID or a code that should be found. */
  searchText?: string
  /** Identity only: the search never looks at it. */
  value: string
}

interface ComboboxCopyProps {
  emptyMessage: React.ReactNode
  label: string
  placeholder: React.ReactNode
  searchLabel: string
  searchPlaceholder: string
}

interface StaticOptionSource {
  errorMessage?: never
  loadOptions?: never
  /** Sentence shown in the list while `optionsLoading` and there are no options yet. */
  loadingMessage?: React.ReactNode
  options: readonly ComboboxOption[]
  retryLabel?: never
}

interface AsyncOptionSource {
  errorMessage: React.ReactNode
  loadOptions: (query: string, signal: AbortSignal) => Promise<readonly ComboboxOption[]>
  loadingMessage: React.ReactNode
  options?: readonly ComboboxOption[]
  retryLabel: string
}

interface SingleSelection {
  multiple?: false
  onValueChange: (value: string | null) => void
  value: string | null
}

interface MultipleSelection {
  multiple: true
  onValueChange: (value: string[]) => void
  value: readonly string[]
}

export type ComboboxProps = BasePrimitiveProps &
  Pick<InteractiveStateProps, 'disabled' | 'invalid' | 'loading'> &
  ComboboxCopyProps &
  (StaticOptionSource | AsyncOptionSource) &
  (SingleSelection | MultipleSelection) & {
    /** Id of the element with the combobox role, so a `<Label htmlFor>` or `Field` reaches it. */
    id?: string
    'aria-labelledby'?: string
    'aria-describedby'?: string
    'aria-errormessage'?: string
    /** Set by `Field`; same effect as `invalid`. */
    'aria-invalid'?: React.AriaAttributes['aria-invalid']
    defaultInputValue?: string
    inputValue?: string
    onInputValueChange?: (value: string) => void
    open?: boolean
    onOpenChange?: (open: boolean) => void
    popoverClassName?: string
    portalled?: boolean
    size?: PrimitiveSize
    /**
     * Replaces the field-style trigger, e.g. an icon-only `Button`. The primitive injects the combobox
     * role and aria attributes and the ref; the element keeps its own label, size and look. The list then
     * opens at `--sara-measure-sidebar` width instead of following the (narrow) trigger.
     */
    trigger?: React.ReactElement<React.HTMLAttributes<HTMLElement>>
    /** Gap between trigger and list in px (Radix `sideOffset`). Default 4 keeps the list off the trigger edge. */
    sideOffset?: number
    /**
     * Single selection: the closed field shows the description after the label, muted and on the same line. For options
     * that may share a name (accounts, boards). Default false.
     */
    showSelectedDescription?: boolean
    /** Show the search field. Default true; pass false for short lists. */
    showSearch?: boolean
    /**
     * The caller fetches `options` itself: the list shows `loadingMessage` while it is empty. The trigger and the
     * search field stay usable (`loading` in contrast blocks the whole control).
     */
    optionsLoading?: boolean
    /** Waits this long after the last keystroke before `loadOptions` runs. Default 0. */
    debounceMs?: number
    /** A quiet line under the options that is no choice: "37 more matches, type more". Also shown when none is left. */
    note?: React.ReactNode
    /** Whether the list filters `options` by the typed text. Default true; false when the server already matched. */
    shouldFilter?: boolean
  }

/** cmdk scores the item's `value` first; here that is an identity, often a UUID that contains almost every short input. */
const scoreVisibleText = (_value: string, search: string, keywords?: string[]) =>
  defaultFilter((keywords ?? []).join(' '), search)

/** What a reader can see of an option, plus the words the caller names. */
const searchWords = (option: ComboboxOption): string[] => [
  option.label,
  option.searchText ?? '',
  typeof option.description === 'string' || typeof option.description === 'number' ? String(option.description) : '',
  option.groupLabel ?? '',
]

type LoadState = 'idle' | 'loading' | 'empty' | 'error' | 'success'

const sizeClass: Record<PrimitiveSize, string> = {
  xs: styles.sizeXs,
  sm: styles.sizeSm,
  md: styles.sizeMd,
  lg: styles.sizeLg,
}

export const Combobox = React.forwardRef<HTMLButtonElement, ComboboxProps>(
  function Combobox(props, ref) {
    const {
      className,
      'data-testid': dataTestId,
      'aria-describedby': ariaDescribedBy,
      'aria-errormessage': ariaErrorMessage,
      'aria-invalid': ariaInvalid,
      'aria-labelledby': ariaLabelledBy,
      defaultInputValue = '',
      disabled = false,
      emptyMessage,
      id,
      inputValue,
      invalid: invalidProp = false,
      label,
      loading = false,
      multiple = false,
      onInputValueChange,
      onOpenChange,
      open,
      popoverClassName,
      portalled = true,
      placeholder,
      searchLabel,
      searchPlaceholder,
      size = 'md',
      trigger,
      sideOffset = 4,
      showSearch = true,
      showSelectedDescription = false,
      optionsLoading = false,
      shouldFilter = true,
      debounceMs = 0,
      note,
    } = props
    const invalid = invalidProp || ariaInvalid === true || ariaInvalid === 'true'
    const loadOptions = 'loadOptions' in props ? props.loadOptions : undefined
    const [internalOpen, setInternalOpen] = React.useState(false)
    const [internalInputValue, setInternalInputValue] = React.useState(defaultInputValue)
    const [loadedOptions, setLoadedOptions] = React.useState<readonly ComboboxOption[]>(
      props.options ?? []
    )
    const [knownOptions, setKnownOptions] = React.useState<readonly ComboboxOption[]>(
      props.options ?? []
    )
    const [loadState, setLoadState] = React.useState<LoadState>(loadOptions ? 'loading' : 'success')
    const [retryVersion, setRetryVersion] = React.useState(0)
    const [renderedListId, setRenderedListId] = React.useState<string>()
    const requestSequence = React.useRef(0)
    const openedByTyping = React.useRef(false)
    const resolvedOpen = open ?? internalOpen
    const resolvedInputValue = inputValue ?? internalInputValue
    const selectedValues = React.useMemo(
      () => new Set(multiple ? props.value : props.value ? [props.value] : []),
      [multiple, props.value]
    )
    const visibleOptions = loadOptions ? loadedOptions : (props.options ?? [])
    const selectionOptions = loadOptions ? knownOptions : visibleOptions
    const selectedOptions = React.useMemo(
      () => selectionOptions.filter((option) => selectedValues.has(option.value)),
      [selectedValues, selectionOptions]
    )

    React.useEffect(() => {
      if (!loadOptions) return

      const sequence = ++requestSequence.current
      const controller = new AbortController()
      setLoadState('loading')

      const wait =
        debounceMs > 0 && resolvedInputValue !== ''
          ? new Promise<void>((resolve) => window.setTimeout(resolve, debounceMs))
          : Promise.resolve()

      wait
        .then(() => (controller.signal.aborted ? [] : loadOptions(resolvedInputValue, controller.signal)))
        .then((nextOptions) => {
          if (controller.signal.aborted || requestSequence.current !== sequence) return
          setLoadedOptions(nextOptions)
          setKnownOptions((currentOptions) => {
            const merged = new Map(currentOptions.map((option) => [option.value, option]))
            nextOptions.forEach((option) => merged.set(option.value, option))
            return [...merged.values()]
          })
          setLoadState(nextOptions.length === 0 ? 'empty' : 'success')
        })
        .catch(() => {
          if (controller.signal.aborted || requestSequence.current !== sequence) return
          setLoadedOptions([])
          setLoadState('error')
        })

      return () => controller.abort()
    }, [debounceMs, loadOptions, resolvedInputValue, retryVersion])

    const setOpen = (nextOpen: boolean, typedText?: string) => {
      if (open === undefined) setInternalOpen(nextOpen)
      onOpenChange?.(nextOpen)
      if (!nextOpen) return
      openedByTyping.current = typedText !== undefined
      // Every opening starts with a fresh search; a controlled `inputValue` stays with its owner until someone types.
      const nextInput = typedText ?? (inputValue === undefined ? defaultInputValue : resolvedInputValue)
      if (nextInput !== resolvedInputValue) setInput(nextInput)
    }

    const captureList = React.useCallback((node: HTMLDivElement | null) => {
      setRenderedListId(node?.id)
    }, [])

    const setInput = (nextInput: string) => {
      if (inputValue === undefined) setInternalInputValue(nextInput)
      if (loadOptions) setLoadState('loading')
      onInputValueChange?.(nextInput)
    }

    /** The closed field answers like a native select: an arrow opens the list, a character opens it filtered. */
    const openFromKeyboard = (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.defaultPrevented || resolvedOpen || disabled || loading) return
      if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return
      const arrow = event.key === 'ArrowDown' || event.key === 'ArrowUp'
      // Space and Enter keep pressing the trigger; without a search field there is nowhere to type.
      const character = showSearch && event.key.length === 1 && event.key !== ' '
      if (!arrow && !character) return
      event.preventDefault()
      event.stopPropagation()
      setOpen(true, arrow ? undefined : event.key)
    }

    const continueTyping = (event: Event) => {
      if (!openedByTyping.current) return
      openedByTyping.current = false
      const field = (event.currentTarget as HTMLElement | null)?.querySelector('input')
      if (!field) return
      // By default the popover selects the text of its first field, and the second letter would replace the first.
      event.preventDefault()
      field.focus({ preventScroll: true })
      field.setSelectionRange(field.value.length, field.value.length)
    }

    const selectOption = (option: ComboboxOption) => {
      if (multiple && props.multiple) {
        const nextValues = selectedValues.has(option.value)
          ? props.value.filter((value) => value !== option.value)
          : [...props.value, option.value]
        props.onValueChange(nextValues)
        return
      }

      if (!multiple && !props.multiple) {
        props.onValueChange(option.value)
        setOpen(false)
      }
    }

    const isBusy = loading || loadState === 'loading'
    const visualState = isBusy ? 'loading' : disabled ? 'disabled' : invalid ? 'invalid' : 'idle'
    const triggerText =
      selectedOptions.length > 0
        ? selectedOptions.map((option) => option.label).join(', ')
        : placeholder
    const triggerLeading =
      !multiple && selectedOptions.length === 1 ? selectedOptions[0]!.leading : undefined

    const triggerDescription =
      showSelectedDescription && !multiple && selectedOptions.length === 1 ? selectedOptions[0]!.description : undefined
    const triggerTitle =
      !multiple && typeof triggerText === 'string' && selectedOptions.length === 1
        ? typeof triggerDescription === 'string'
          ? `${triggerText}, ${triggerDescription}`
          : triggerText
        : undefined

    return (
      <Popover open={resolvedOpen} onOpenChange={(nextOpen) => setOpen(nextOpen)}>
        <PopoverTrigger asChild appearance={trigger ? 'bare' : undefined}>
          {trigger ? (
            React.cloneElement(trigger, {
              ref,
              ...(id ? { id } : null),
              role: 'combobox',
              'aria-busy': isBusy || undefined,
              'aria-controls': resolvedOpen ? renderedListId : undefined,
              'aria-describedby': ariaDescribedBy,
              'aria-expanded': resolvedOpen,
              'aria-haspopup': 'listbox',
              'data-testid': dataTestId,
              disabled: disabled || loading,
              onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
                trigger.props.onKeyDown?.(event)
                openFromKeyboard(event)
              },
            } as React.Attributes)
          ) : (
          <button
            ref={ref}
            id={id}
            type="button"
            role="combobox"
            aria-busy={isBusy || undefined}
            aria-controls={resolvedOpen ? renderedListId : undefined}
            aria-describedby={ariaDescribedBy}
            aria-errormessage={ariaErrorMessage}
            aria-expanded={resolvedOpen}
            aria-haspopup="listbox"
            aria-invalid={invalid || undefined}
            aria-label={ariaLabelledBy ? undefined : label}
            aria-labelledby={ariaLabelledBy}
            className={cn(styles.trigger, sizeClass[size], className)}
            data-invalid={invalid || undefined}
            data-load-state={loadState}
            data-loading={isBusy || undefined}
            data-state={visualState}
            data-testid={dataTestId}
            disabled={disabled || loading}
            onKeyDown={openFromKeyboard}
            title={triggerTitle}
          >
            <span className={styles.triggerValue}>
              {triggerLeading ? (
                <span className={styles.leading} aria-hidden="true">
                  {triggerLeading}
                </span>
              ) : null}
              <span
                className={cn(
                  styles.triggerText,
                  !multiple && styles.triggerTextSingle,
                  selectedOptions.length === 0 && styles.triggerPlaceholder
                )}
              >
                {triggerText}
                {triggerDescription ? <span className={styles.triggerDescription}> {triggerDescription}</span> : null}
              </span>
            </span>
            <span className={styles.triggerIcons} aria-hidden="true">
              {isBusy ? (
                <span className={styles.spinner} data-state-shape="loading:spinner">
                  <SaraIcon name="status.running" size="sm" decorative />
                </span>
              ) : invalid ? (
                <span data-state-shape="invalid:icon">
                  <SaraIcon name="status.danger" size="sm" decorative />
                </span>
              ) : null}
              <SaraIcon name="action.expand" size="sm" decorative />
            </span>
          </button>
          )}
        </PopoverTrigger>
        <PopoverContent
          align="start"
          sideOffset={sideOffset}
          className={cn(styles.content, trigger && styles.contentAuto, popoverClassName)}
          portalled={portalled}
          onOpenAutoFocus={continueTyping}
        >
          <Command
            label={searchLabel}
            filter={scoreVisibleText}
            shouldFilter={shouldFilter && !loadOptions}
            className={styles.command}
          >
            {showSearch ? (
              <CommandInput
                value={resolvedInputValue}
                onValueChange={setInput}
                placeholder={searchPlaceholder}
                disabled={loading}
              />
            ) : null}
            <CommandList ref={captureList} data-load-state={loadState}>
              {loadState === 'loading' && 'loadOptions' in props ? (
                <div className={styles.state} role="status" aria-live="polite">
                  <span className={styles.spinner} data-state-shape="loading:spinner">
                    <SaraIcon name="status.running" size="sm" decorative />
                  </span>
                  {props.loadingMessage}
                </div>
              ) : loadState === 'error' && 'loadOptions' in props ? (
                <div className={cn(styles.state, styles.errorState)} role="alert">
                  <span data-state-shape="error:icon">
                    <SaraIcon name="status.danger" size="sm" decorative />
                  </span>
                  <span>{props.errorMessage}</span>
                  <button
                    type="button"
                    className={styles.retry}
                    onClick={() => {
                      setLoadState('loading')
                      setRetryVersion((version) => version + 1)
                    }}
                  >
                    <SaraIcon name="action.retry" size="sm" decorative />
                    {props.retryLabel}
                  </button>
                </div>
              ) : optionsLoading && visibleOptions.length === 0 && props.loadingMessage ? (
                <div className={styles.state} role="status" aria-live="polite">
                  <span className={styles.spinner} data-state-shape="loading:spinner">
                    <SaraIcon name="status.running" size="sm" decorative />
                  </span>
                  {props.loadingMessage}
                </div>
              ) : (
                <>
                  <CommandEmpty>
                    <span data-load-state="empty">{emptyMessage}</span>
                  </CommandEmpty>
                  {visibleOptions.reduce<Array<{ heading?: string; options: ComboboxOption[] }>>(
                    (groups, option) => {
                      const heading = option.groupLabel || undefined
                      const lastGroup = groups[groups.length - 1]
                      if (lastGroup && lastGroup.heading === heading) lastGroup.options.push(option)
                      else groups.push({ heading, options: [option] })
                      return groups
                    },
                    []
                  ).map((group, groupIndex) => (
                    <CommandGroup
                      key={`${group.heading ?? 'ungrouped'}-${groupIndex}`}
                      heading={group.heading}
                    >
                      {group.options.map((option) => {
                        const selected = selectedValues.has(option.value)
                        return (
                          <CommandItem
                            key={option.value}
                            value={option.value}
                            keywords={searchWords(option)}
                            data-option-value={option.value}
                            disabled={option.disabled}
                            onSelect={() => selectOption(option)}
                            data-checked={selected || undefined}
                          >
                            <span
                              className={cn(styles.check, !selected && styles.checkHidden)}
                              data-state-shape={selected ? 'selected:check' : undefined}
                              aria-hidden="true"
                            >
                              <SaraIcon name="action.approve" size="sm" decorative />
                            </span>
                            {option.leading ? (
                              <span className={styles.leading} aria-hidden="true">
                                {option.leading}
                              </span>
                            ) : null}
                            <span className={styles.optionText}>
                              <span>{option.label}</span>
                              {option.description ? (
                                <span className={styles.description}>{option.description}</span>
                              ) : null}
                            </span>
                          </CommandItem>
                        )
                      })}
                    </CommandGroup>
                  ))}
                </>
              )}
            </CommandList>
            {note && loadState !== 'loading' && loadState !== 'error' ? (
              <div className={styles.note} role="status">
                {note}
              </div>
            ) : null}
          </Command>
        </PopoverContent>
      </Popover>
    )
  }
)
