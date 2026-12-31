'use client'

import * as React from 'react'

import { SaraIcon } from '../../icons'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'
import styles from './SearchField.module.css'

type NativeInputProps = Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  'className' | 'value' | 'defaultValue' | 'onChange' | 'type' | 'size'
>

export interface SearchFieldProps extends BasePrimitiveProps, NativeInputProps {
  value: string
  onChange: (value: string) => void
  /** Accessible name of the clear button. Required: the field takes no copy of its own. */
  clearLabel: string
  placeholder: string
  /** Type size with a mouse: `label` (12.5 px) above a list whose rows have that size. Default 11.5 px; touch is 16 px. */
  textSize?: 'default' | 'label'
  /** Called on Enter with the current value. */
  onSubmit?: (value: string) => void
  /**
   * A search is running. The leading search icon becomes a rotating spinner of the same size and
   * place (no layout shift) and the field is aria-busy. Under reduced motion it stays still and
   * pulses its opacity instead.
   */
  loading?: boolean
  /** Spoken status while `loading` (visually hidden live region). Without it the spinner is only aria-busy. */
  loadingLabel?: string
}

/**
 * The owner's search field: focus shows by border colour (no ring), 40 px high with 16 px type on
 * touch, the native cancel button hidden, an own clear button that keeps the field focused.
 */
export const SearchField = React.forwardRef<HTMLInputElement, SearchFieldProps>(
  function SearchField(
    {
      'aria-label': ariaLabel,
      className,
      clearLabel,
      disabled,
      loading,
      loadingLabel,
      onChange,
      onKeyDown,
      onSubmit,
      placeholder,
      textSize = 'default',
      value,
      ...rest
    },
    forwardedRef
  ) {
    const localRef = React.useRef<HTMLInputElement | null>(null)
    const setRef = React.useCallback(
      (node: HTMLInputElement | null) => {
        localRef.current = node
        if (typeof forwardedRef === 'function') forwardedRef(node)
        else if (forwardedRef) forwardedRef.current = node
      },
      [forwardedRef]
    )

    return (
      <div className={cn(styles.root, className)} data-disabled={disabled || undefined}>
        <span
          className={cn(styles.icon, loading && styles.spinning)}
          data-state-shape={loading ? 'loading:spinner' : undefined}
        >
          <SaraIcon decorative name={loading ? 'status.running' : 'action.search'} size="sm" />
        </span>
        {loading && loadingLabel ? (
          <span className={styles.status} role="status">
            {loadingLabel}
          </span>
        ) : null}
        <input
          autoComplete="off"
          enterKeyHint="search"
          {...rest}
          ref={setRef}
          type="search"
          aria-busy={loading || undefined}
          aria-label={ariaLabel ?? placeholder}
          className={styles.field}
          data-text-size={textSize === 'label' ? 'label' : undefined}
          disabled={disabled}
          placeholder={placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            onKeyDown?.(event)
            if (event.defaultPrevented || event.nativeEvent.isComposing) return
            if (event.key === 'Enter' && onSubmit) onSubmit(value)
          }}
        />
        {value.length > 0 && !disabled ? (
          <button
            type="button"
            aria-label={clearLabel}
            className={styles.clear}
            // A tap on the clear button must not close the keyboard.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              onChange('')
              localRef.current?.focus()
            }}
          >
            <SaraIcon decorative name="action.close" size="sm" />
          </button>
        ) : null}
      </div>
    )
  }
)
