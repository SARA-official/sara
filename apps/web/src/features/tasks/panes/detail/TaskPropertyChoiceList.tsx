'use client'

import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import { ListRow, SaraIcon, SearchField } from '@/design-system'

import styles from './TaskPropertyChoiceList.module.css'

export interface TaskPropertyChoiceOption {
  value: string
  label: string
  leading: ReactNode
  description?: string
  searchText?: string
  leadingOnly?: boolean
}

interface TaskPropertyChoiceListProps {
  label: string
  searchLabel: string
  searchPlaceholder: string
  emptyMessage: string
  options: readonly TaskPropertyChoiceOption[]
  selectedValue: string
  disabled?: boolean
  onValueChange: (value: string) => void
}

/** A searchable, directly selectable list for inside the existing Task property sheet/popover. */
export function TaskPropertyChoiceList({
  label,
  searchLabel,
  searchPlaceholder,
  emptyMessage,
  options,
  selectedValue,
  disabled = false,
  onValueChange,
}: TaskPropertyChoiceListProps) {
  const navigation = useTranslations('navigation')
  const [query, setQuery] = useState('')
  const visibleOptions = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return options
    return options.filter((option) =>
      [option.label, option.description, option.searchText]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(needle)
    )
  }, [options, query])

  function moveFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number
    switch (event.key) {
      case 'ArrowDown':
        nextIndex = (index + 1) % visibleOptions.length
        break
      case 'ArrowUp':
        nextIndex = (index - 1 + visibleOptions.length) % visibleOptions.length
        break
      case 'Home':
        nextIndex = 0
        break
      case 'End':
        nextIndex = visibleOptions.length - 1
        break
      default:
        return
    }
    event.preventDefault()
    event.stopPropagation()
    const list = event.currentTarget.closest('[role="listbox"]')
    list?.querySelectorAll<HTMLButtonElement>('[role="option"]')[nextIndex]?.focus()
  }

  const selectedIndex = visibleOptions.findIndex((option) => option.value === selectedValue)

  return (
    <div className={styles.editor}>
      <SearchField
        aria-label={searchLabel}
        clearLabel={navigation('context.rail.searchClear')}
        disabled={disabled}
        onChange={setQuery}
        placeholder={searchPlaceholder}
        value={query}
      />
      {visibleOptions.length > 0 ? (
        <div aria-label={label} className={styles.options} role="listbox">
          {visibleOptions.map((option, index) => {
            const selected = option.value === selectedValue
            return (
              <ListRow
                key={option.value}
                aria-label={option.leadingOnly ? option.label : undefined}
                aria-selected={selected}
                data-option-value={option.value}
                density="compact"
                disabled={disabled}
                divider="none"
                leading={option.leading}
                onClick={() => onValueChange(option.value)}
                onKeyDown={(event) => moveFocus(event, index)}
                role="option"
                tabIndex={selected || (selectedIndex < 0 && index === 0) ? 0 : -1}
                title={option.leadingOnly ? undefined : option.label}
                trailing={
                  <span className={styles.trailing}>
                    {option.leadingOnly || !option.description ? null : (
                      <span className={styles.description}>{option.description}</span>
                    )}
                    <span aria-hidden="true" className={styles.selected}>
                      {selected ? <SaraIcon decorative name="action.approve" size="sm" /> : null}
                    </span>
                  </span>
                }
              />
            )
          })}
        </div>
      ) : (
        <p className={styles.empty} role="status">
          {emptyMessage}
        </p>
      )}
    </div>
  )
}
