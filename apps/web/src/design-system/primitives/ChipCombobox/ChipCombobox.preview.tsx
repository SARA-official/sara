'use client'

import * as React from 'react'

import { ChipCombobox, type ChipComboboxChip, type ChipComboboxOption } from './ChipCombobox'

export interface ChipComboboxPreviewProps {
  label: string
  placeholder: string
  emptyMessage: string
  removeLabel: string
  options: readonly ChipComboboxOption[]
}

export function ChipComboboxPreview({
  label,
  placeholder,
  emptyMessage,
  removeLabel,
  options,
}: ChipComboboxPreviewProps) {
  const [chips, setChips] = React.useState<ChipComboboxChip[]>([])
  const [text, setText] = React.useState('')
  const needle = text.trim().toLowerCase()
  return (
    <ChipCombobox
      label={label}
      placeholder={placeholder}
      chips={chips}
      options={options.filter((o) => o.label.toLowerCase().includes(needle))}
      inputValue={text}
      onInputValueChange={setText}
      emptyMessage={emptyMessage}
      removeLabel={(chip) => `${removeLabel} ${chip.label}`}
      onAdd={(value, option) => setChips((current) => [...current, { value, label: option?.label ?? value }])}
      onRemove={(value) => setChips((current) => current.filter((chip) => chip.value !== value))}
    />
  )
}
