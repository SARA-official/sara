'use client'

import { useMemo, useState } from 'react'
import { Checkbox, ColorSwatch, Input, StateNotice } from '@/design-system'
import styles from './labels.module.css'
import type { ContactLabel } from './types'

interface Props {
  labels: readonly ContactLabel[]
  selectedIds: readonly string[]
  label: string
  searchLabel: string
  emptyLabel: string
  onChange: (id: string, selected: boolean) => void
  disabled?: boolean
  /** Labels whose change is in flight; their box is locked until Core answers. */
  pendingIds?: readonly string[]
  colorName?: (color: ContactLabel['color']) => string
}

export function LabelPicker({
  labels,
  selectedIds,
  label,
  searchLabel,
  emptyLabel,
  onChange,
  disabled = false,
  pendingIds = [],
  colorName = (color) => color,
}: Props) {
  const [search, setSearch] = useState('')
  const selected = useMemo(() => new Set(selectedIds), [selectedIds])
  const visible = labels.filter((item) =>
    item.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())
  )

  return (
    <fieldset disabled={disabled} aria-label={label} className={styles.picker}>
      <legend>{label}</legend>
      <Input
        size="sm"
        aria-label={searchLabel}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      {visible.length ? (
        visible.map((item) => (
          <label key={item.id}>
            <Checkbox
              size="sm"
              checked={selected.has(item.id)}
              disabled={disabled || pendingIds.includes(item.id)}
              onCheckedChange={(next) => onChange(item.id, next === true)}
            />
            <ColorSwatch color={item.color} />
            <span aria-label={`${item.name}, ${colorName(item.color)}`}>{item.name}</span>
          </label>
        ))
      ) : (
        <StateNotice kind="filteredEmpty" message={emptyLabel} />
      )}
    </fieldset>
  )
}
