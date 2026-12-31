'use client'

import { useId, type ReactNode } from 'react'

import {
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/design-system'

import styles from './BoardForm.module.css'

export interface OptionSelectOption<T extends string = string> {
  readonly value: T
  readonly label: ReactNode
  readonly disabled?: boolean
}

/** The canonical Select has no empty value; an empty choice travels as this key and comes back as ''. */
const EMPTY = '__empty__'

/**
 * One choice from a short list of plain options: the canonical Label and Select, unchanged.
 * `bare` leaves the visible label to the host and only names the control.
 */
export function OptionSelect<T extends string>({
  id,
  label,
  name,
  bare = false,
  value,
  options,
  disabled,
  placeholder,
  describedBy,
  size = 'sm',
  onChange,
}: {
  readonly id?: string
  readonly label: ReactNode
  /** Accessible name when it differs from a plain text label. */
  readonly name?: string
  readonly bare?: boolean
  readonly value: T
  readonly options: readonly OptionSelectOption<T>[]
  readonly disabled?: boolean
  readonly placeholder?: string
  readonly describedBy?: string
  readonly size?: 'xs' | 'sm' | 'md'
  readonly onChange: (value: T) => void
}) {
  const ownId = useId()
  const controlId = id ?? ownId
  const offersEmpty = options.some((option) => option.value === '')
  const select = (
    <Select
      value={value === '' ? (offersEmpty ? EMPTY : '') : value}
      onValueChange={(next) => onChange((next === EMPTY ? '' : next) as T)}
      disabled={disabled}
    >
      <SelectTrigger
        id={controlId}
        size={size}
        fill
        aria-label={name ?? (typeof label === 'string' ? label : undefined)}
        aria-describedby={describedBy}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem
            key={option.value || EMPTY}
            value={option.value || EMPTY}
            disabled={option.disabled}
          >
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
  if (bare) return select
  return (
    <div className={styles.field}>
      <Label htmlFor={controlId}>{label}</Label>
      {select}
    </div>
  )
}
