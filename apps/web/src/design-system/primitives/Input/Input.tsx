import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'

import { SaraIcon } from '../../icons'
import { cn } from '../../utilities'
import type { BasePrimitiveProps, InteractiveStateProps } from '../_contract'
import styles from './Input.module.css'

const inputVariants = cva(styles.input, {
  variants: {
    size: {
      xs: styles.sizeXs,
      sm: styles.sizeSm,
      md: styles.sizeMd,
      lg: styles.sizeLg,
    },
    appearance: {
      boxed: undefined,
      bare: styles.bare,
    },
  },
  defaultVariants: { size: 'md', appearance: 'boxed' },
})

type NativeInputProps = Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  'className' | 'disabled' | 'size'
>

type InputAppearance = NonNullable<VariantProps<typeof inputVariants>['appearance']>
type InputSize = NonNullable<VariantProps<typeof inputVariants>['size']>

export interface InputProps
  extends
    BasePrimitiveProps,
    Pick<InteractiveStateProps, 'disabled' | 'invalid' | 'loading'>,
    NativeInputProps {
  /** `bare` drops border, background, padding and focus paint; the host row owns them. */
  appearance?: InputAppearance
  leadingAdornment?: React.ReactNode
  size?: InputSize
  /** `code`: monospace for JSON, keys and commands, without spell check and auto correction. */
  typography?: 'default' | 'code'
  trailingAdornment?: React.ReactNode
  /**
   * Interactive suffix (show password, clear), kept out of the decorative aria-hidden adornment. It stays in its place
   * in every state; while the field is invalid or loading the state glyph stands before it.
   */
  trailingAction?: React.ReactElement
}

const CODE_INPUT = { autoCapitalize: 'off', autoComplete: 'off', autoCorrect: 'off', spellCheck: false } as const

function warnPlaceholderWithoutLabel(props: InputProps): void {
  if (
    process.env.NODE_ENV !== 'production' &&
    props.placeholder &&
    !props['aria-label'] &&
    !props['aria-labelledby'] &&
    !props.id
  ) {
    console.warn(
      '[Input] Placeholder text is not a label; provide an accessible label association.'
    )
  }
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    appearance,
    'aria-invalid': ariaInvalid,
    className,
    disabled = false,
    invalid = false,
    leadingAdornment,
    loading = false,
    size,
    typography = 'default',
    trailingAdornment,
    trailingAction,
    ...props
  },
  ref
) {
  warnPlaceholderWithoutLabel({
    ...props,
    appearance,
    'aria-invalid': ariaInvalid,
    className,
    disabled,
    invalid,
    leadingAdornment,
    loading,
    size,
    trailingAdornment,
  })
  const resolvedAriaInvalid = invalid ? true : ariaInvalid
  const isInvalid =
    resolvedAriaInvalid !== undefined &&
    resolvedAriaInvalid !== false &&
    resolvedAriaInvalid !== 'false'
  const isDisabled = disabled || loading
  const visualState = loading ? 'loading' : disabled ? 'disabled' : isInvalid ? 'invalid' : 'idle'
  const hasTrailing = Boolean(trailingAction || trailingAdornment || isInvalid || loading)

  return (
    <span className={styles.root} data-loading={loading || undefined}>
      {leadingAdornment ? (
        <span className={cn(styles.adornment, styles.leading)} aria-hidden="true">
          {leadingAdornment}
        </span>
      ) : null}
      <input
        {...(typography === 'code' ? CODE_INPUT : null)}
        {...props}
        aria-busy={loading || undefined}
        aria-invalid={resolvedAriaInvalid}
        className={cn(
          inputVariants({ size, appearance }),
          leadingAdornment && styles.withLeading,
          hasTrailing && styles.withTrailing,
          trailingAction && styles.withAction,
          trailingAction && (loading || isInvalid) && styles.withActionStatus,
          typography === 'code' && styles.code,
          className
        )}
        data-invalid={isInvalid || undefined}
        data-state={visualState}
        disabled={isDisabled}
        ref={ref}
      />
      {loading ? (
        <span
          className={cn(styles.adornment, styles.trailing, styles.spinner, trailingAction && styles.beforeAction)}
          data-state-indicator="loading"
          data-state-shape="loading:spinner"
        >
          <SaraIcon name="status.running" size="sm" decorative />
        </span>
      ) : isInvalid ? (
        <span
          className={cn(
            styles.adornment,
            styles.trailing,
            styles.invalidIndicator,
            trailingAction && styles.beforeAction
          )}
          data-state-indicator="invalid"
          data-state-shape="invalid:icon"
        >
          <SaraIcon name="status.danger" size="sm" decorative />
        </span>
      ) : trailingAdornment && !trailingAction ? (
        <span className={cn(styles.adornment, styles.trailing, styles.trailingUnit)} aria-hidden="true">
          {trailingAdornment}
        </span>
      ) : null}
      {trailingAction ? <span className={styles.action}>{trailingAction}</span> : null}
    </span>
  )
})

export { inputVariants }
