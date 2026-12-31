'use client'

import * as React from 'react'

import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from './Command'

export interface CommandPreviewProps {
  closeLabel: string
  commandLabel: string
  description: React.ReactNode
  emptyLabel: React.ReactNode
  groupLabel: React.ReactNode
  items: readonly { label: string; shortcut: string; value: string }[]
  keyboardHelp: React.ReactNode
  openLabel: React.ReactNode
  resultCountLabel: (count: number) => string
  searchPlaceholder: string
  title: React.ReactNode
}

export function CommandPreview({
  closeLabel,
  commandLabel,
  description,
  emptyLabel,
  groupLabel,
  items,
  keyboardHelp,
  openLabel,
  resultCountLabel,
  searchPlaceholder,
  title,
}: CommandPreviewProps) {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const visibleItems = items.filter((item) =>
    item.label.toLocaleLowerCase().includes(query.toLocaleLowerCase())
  )

  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        {openLabel}
      </button>
      <CommandDialog
        open={open}
        onOpenChange={setOpen}
        title={title}
        description={description}
        closeLabel={closeLabel}
        label={commandLabel}
        keyboardHelp={keyboardHelp}
        resultCount={visibleItems.length}
        resultCountLabel={resultCountLabel}
        shouldFilter={false}
      >
        <CommandInput
          value={query}
          onValueChange={setQuery}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
        />
        <CommandList>
          <CommandEmpty>{emptyLabel}</CommandEmpty>
          <CommandGroup heading={groupLabel}>
            {visibleItems.map((item) => (
              <CommandItem key={item.value} value={item.value}>
                {item.label}
                <CommandShortcut>{item.shortcut}</CommandShortcut>
              </CommandItem>
            ))}
          </CommandGroup>
          <CommandSeparator />
        </CommandList>
      </CommandDialog>
      <Command label={`${commandLabel} compact`} density="compact" data-testid="command-compact-preview">
        <CommandList>
          <CommandGroup heading={groupLabel}>
            {items.map((item) => (
              <CommandItem key={item.value} value={item.value}>
                {item.label}
                <CommandShortcut>{item.shortcut}</CommandShortcut>
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </Command>
    </div>
  )
}
