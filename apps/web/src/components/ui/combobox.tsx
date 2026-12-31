'use client'

import * as React from 'react'
import { Check, ChevronsUpDown, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'

export interface ComboboxOption {
  value: string
  label: string
  searchText?: string
  icon?: React.ReactNode
  description?: string
  avatar?: React.ReactNode
}

export interface ComboboxProps {
  options: ComboboxOption[]
  value: string
  onChange: (value: string) => void
  searchValue?: string
  onSearchValueChange?: (value: string) => void
  placeholder?: string
  searchPlaceholder?: string
  emptyMessage?: string
  /** The options are being fetched: the list shows `loadingMessage` instead of `emptyMessage`. */
  loading?: boolean
  loadingMessage?: string
  /**
   * Whether the list filters `options` by the typed text itself (default). Callers that search on
   * the server pass `false`: the server already decided what matches, and a second client-side
   * filter would hide matches whose visible text does not contain the query.
   */
  shouldFilter?: boolean
  className?: string
  contentClassName?: string
  disabled?: boolean
  /**
   * The id of the element that carries `role="combobox"`.
   *
   * A form field is labelled by a `<label for>` pointing at the element with the widget role, and
   * until this existed the trigger had no id at all — so every `<label for>` aimed at a combobox
   * resolved to nothing and the control was announced as an unnamed button. It goes on the trigger,
   * not on the wrapper, because the wrapper is not the widget.
   */
  id?: string
  /** Element(s) naming the trigger, for callers that render their own visible label. */
  'aria-labelledby'?: string
  /** Element(s) describing the trigger — a hint, a format note, an error message. */
  'aria-describedby'?: string
}

export function Combobox({
  options,
  value,
  onChange,
  searchValue,
  onSearchValueChange,
  placeholder = 'Select an option...',
  searchPlaceholder = 'Search...',
  emptyMessage = 'No results found.',
  loading = false,
  loadingMessage = 'Loading…',
  shouldFilter = true,
  className,
  contentClassName,
  disabled = false,
  id,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
}: ComboboxProps) {
  const [open, setOpen] = React.useState(false)
  const [internalSearchValue, setInternalSearchValue] = React.useState('')

  const selectedOption = options.find((option) => option.value === value)
  const effectiveSearchValue = searchValue !== undefined ? searchValue : internalSearchValue
  const handleSearchValueChange = (next: string) => {
    if (onSearchValueChange) {
      onSearchValueChange(next)
      return
    }
    setInternalSearchValue(next)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-labelledby={ariaLabelledBy}
          aria-describedby={ariaDescribedBy}
          // While the list is open, focus lives in its search field; the trigger keeps the field's
          // focus look so it is clear which field the open list belongs to.
          className={cn(
            'w-full justify-between data-[state=open]:border-primary data-[state=open]:ring-[3px] data-[state=open]:ring-primary/15',
            className
          )}
          disabled={disabled}
        >
          {selectedOption ? (
            <span className="flex min-w-0 items-center gap-2">
              {selectedOption.avatar || selectedOption.icon}
              <span className="min-w-0 text-left">
                <span className="block truncate">{selectedOption.label}</span>
                {selectedOption.description ? (
                  <span className="block truncate text-xs font-medium text-muted-foreground">
                    {selectedOption.description}
                  </span>
                ) : null}
              </span>
            </span>
          ) : (
            <span className="text-muted-foreground">{placeholder}</span>
          )}
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        // Exactly as wide as its field (never narrower than a readable list, never wider than the
        // viewport), so the list visibly belongs to the trigger it opened from.
        className={cn(
          'w-[var(--radix-popover-trigger-width)] min-w-[16rem] max-w-[calc(100vw-2rem)] p-0',
          contentClassName
        )}
        align="start"
      >
        <Command shouldFilter={shouldFilter}>
          <CommandInput
            className="h-11"
            placeholder={searchPlaceholder}
            value={effectiveSearchValue}
            onValueChange={handleSearchValueChange}
          />
          <CommandList aria-busy={loading || undefined}>
            {loading && options.length === 0 ? (
              <div
                role="status"
                className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground"
              >
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                {loadingMessage}
              </div>
            ) : (
              <CommandEmpty>{emptyMessage}</CommandEmpty>
            )}
            <CommandGroup>
              {options.map((option) => (
                <CommandItem
                  className="min-h-11"
                  key={option.value}
                  value={option.searchText || option.label}
                  onSelect={() => {
                    onChange(option.value)
                    setOpen(false)
                  }}
                >
                  <Check
                    className={cn(
                      'mr-2 h-4 w-4',
                      value === option.value ? 'opacity-100' : 'opacity-0'
                    )}
                  />
                  {option.avatar || option.icon}
                  <div className="min-w-0">
                    <div className="truncate">{option.label}</div>
                    {option.description ? (
                      <div className="truncate text-xs font-medium text-muted-foreground">
                        {option.description}
                      </div>
                    ) : null}
                  </div>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
