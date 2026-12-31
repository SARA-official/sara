'use client'

import { useMemo } from 'react'
import { Button, Checkbox } from '@/design-system'

export type SelectionScope = 'page' | 'query'

interface Props {
  pageIds: readonly string[]
  selectedIds: readonly string[]
  total: number | null
  scope: SelectionScope
  pageLabel: string
  queryLabel: string
  selectedLabel: (count: number) => string
  totalLabel: (total: number | null) => string
  onScopeChange: (scope: SelectionScope) => void
  onChange: (ids: readonly string[]) => void
  disabled?: boolean
}

export function ContactsSelection({
  pageIds,
  selectedIds,
  total,
  scope,
  pageLabel,
  queryLabel,
  selectedLabel,
  totalLabel,
  onScopeChange,
  onChange,
  disabled = false,
}: Props) {
  const selected = useMemo(() => new Set(selectedIds), [selectedIds])
  const pageSelected = pageIds.length > 0 && pageIds.every((id) => selected.has(id))

  const togglePage = (checked: boolean) => {
    const next = new Set(selected)
    pageIds.forEach((id) => (checked ? next.add(id) : next.delete(id)))
    onChange([...next])
  }

  return (
    <div aria-label={pageLabel}>
      <Checkbox
        checked={pageSelected}
        onCheckedChange={(checked) => togglePage(checked === true)}
        disabled={disabled || !pageIds.length}
        aria-label={pageLabel}
      />
      <span aria-live="polite">{selectedLabel(selectedIds.length)}</span>
      <span>{totalLabel(total)}</span>
      <div role="group" aria-label={queryLabel}>
        <Button
          type="button"
          variant={scope === 'page' ? 'primary' : 'secondary'}
          onClick={() => onScopeChange('page')}
          disabled={disabled}
        >
          {pageLabel}
        </Button>
        <Button
          type="button"
          variant={scope === 'query' ? 'primary' : 'secondary'}
          onClick={() => onScopeChange('query')}
          disabled={disabled || total === null}
        >
          {queryLabel}
        </Button>
      </div>
    </div>
  )
}

export function selectionIntent(
  scope: SelectionScope,
  pageIds: readonly string[],
  selectedIds: readonly string[]
) {
  return {
    scope,
    ids: [
      ...new Set(scope === 'page' ? selectedIds.filter((id) => pageIds.includes(id)) : selectedIds),
    ],
  }
}
