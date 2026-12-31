'use client'

import * as React from 'react'

import type { BasePrimitiveProps, InteractiveStateProps } from '../_contract'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  type SelectTriggerProps,
} from './Select'

export interface OptionSelectOption {
  /** May be empty: the "none" or "all" entry of a native select. */
  value: string
  label: React.ReactNode
  disabled?: boolean
}

export interface OptionSelectProps
  extends BasePrimitiveProps, Pick<InteractiveStateProps, 'disabled' | 'invalid' | 'loading'> {
  options: readonly OptionSelectOption[]
  value: string
  onValueChange: (value: string) => void
  /** Shown while no option matches `value`. */
  placeholder?: React.ReactNode
  size?: SelectTriggerProps['size']
  /** Fill the cell (default) or size to the value. */
  fill?: boolean
  /** Form field name: the value is posted with the form. */
  name?: string
  required?: boolean
  id?: string
  title?: string
  'aria-label'?: string
  'aria-labelledby'?: string
  'aria-describedby'?: string
  'aria-errormessage'?: string
  'aria-invalid'?: React.AriaAttributes['aria-invalid']
  'aria-required'?: React.AriaAttributes['aria-required']
}

/** Radix forbids an empty item value; the caller's empty string travels under this key. */
const EMPTY = '__sara_empty__'
const inside = (value: string) => (value === '' ? EMPTY : value)

/** `Select` from a list of options, for every place that had a native `<select>`. Works as the child of `Field`. */
export const OptionSelect = React.forwardRef<HTMLButtonElement, OptionSelectProps>(function OptionSelect(
  {
    options,
    value,
    onValueChange,
    placeholder,
    size,
    fill = true,
    name,
    required,
    disabled,
    invalid,
    loading,
    className,
    'aria-invalid': ariaInvalid,
    ...trigger
  },
  ref
) {
  const known = options.some((option) => option.value === value)
  // A required field whose empty entry is chosen counts as unanswered, so the form still refuses it.
  const unanswered = Boolean(required) && value === ''
  const emptyLabel = options.find((option) => option.value === '')?.label
  return (
    <>
      <Select
        value={known && !unanswered ? inside(value) : ''}
        onValueChange={(next) => {
          // Radix reports '' when it clears itself; only a real choice reaches the caller.
          if (next !== '') onValueChange(next === EMPTY ? '' : next)
        }}
        disabled={disabled}
        invalid={invalid || ariaInvalid === true || ariaInvalid === 'true'}
        loading={loading}
        required={required}
        className={className}
      >
        <SelectTrigger {...trigger} ref={ref} size={size} fill={fill}>
          <SelectValue placeholder={unanswered ? (emptyLabel ?? placeholder) : placeholder} />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={inside(option.value)} disabled={option.disabled}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {name ? <input type="hidden" name={name} value={value} disabled={disabled} /> : null}
    </>
  )
})
