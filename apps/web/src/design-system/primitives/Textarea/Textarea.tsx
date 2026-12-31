'use client'

import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '../../utilities'
import type { BasePrimitiveProps, InteractiveStateProps } from '../_contract'
import styles from './Textarea.module.css'

const textareaVariants = cva(styles.textarea, {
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

type NativeTextareaProps = Omit<
  React.TextareaHTMLAttributes<HTMLTextAreaElement>,
  'className' | 'disabled'
>

type TextareaAppearance = NonNullable<VariantProps<typeof textareaVariants>['appearance']>
type TextareaSize = NonNullable<VariantProps<typeof textareaVariants>['size']>

export interface TextareaProps
  extends
    BasePrimitiveProps,
    Pick<InteractiveStateProps, 'disabled' | 'invalid'>,
    NativeTextareaProps {
  /** `bare` drops border, background, padding and focus paint; the host owns them. */
  appearance?: TextareaAppearance
  size?: TextareaSize
  /** `code`: monospace for JSON, keys and commands, without spell check and auto correction. */
  typography?: 'default' | 'code'
  /** Decorative icon at the start of a framed field. Rendered aria-hidden; never interactive. */
  leadingIcon?: React.ReactNode
  /**
   * Interactive control at the end of a framed field (for example a send Button). Sits outside the
   * textarea, is not aria-hidden, and stays aligned to the last line while the field grows.
   */
  trailingAction?: React.ReactNode
  /** Caps the field's block size at this many lines; beyond it the text scrolls. */
  maxRows?: number
  /** The field follows its text: no resize grip and no inner scroll (unless `maxRows` caps it). `rows` is the minimum. */
  autoGrow?: boolean
  /** Center the first line in a framed field while preserving room to grow. */
  centeredFrame?: boolean
}

const CODE_INPUT = { autoCapitalize: 'off', autoComplete: 'off', autoCorrect: 'off', spellCheck: false } as const

function warnPlaceholderWithoutLabel(props: TextareaProps): void {
  if (
    process.env.NODE_ENV !== 'production' &&
    props.placeholder &&
    !props['aria-label'] &&
    !props['aria-labelledby'] &&
    !props.id
  ) {
    console.warn(
      '[Textarea] Placeholder text is not a label; provide an accessible label association.'
    )
  }
}

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  {
    appearance,
    'aria-invalid': ariaInvalid,
    className,
    disabled = false,
    invalid = false,
    size,
    typography = 'default',
    leadingIcon,
    trailingAction,
    maxRows,
    autoGrow = false,
    centeredFrame = false,
    style,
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
    size,
  })
  const localRef = React.useRef<HTMLTextAreaElement | null>(null)
  const setRef = React.useCallback(
    (node: HTMLTextAreaElement | null) => {
      localRef.current = node
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref]
  )

  // Browsers with `field-sizing: content` size the field in CSS; the others get the height of the text here.
  React.useLayoutEffect(() => {
    const node = localRef.current
    if (!autoGrow || !node || globalThis.CSS?.supports?.('field-sizing', 'content')) return
    let width = -1
    const fit = () => {
      node.style.blockSize = 'auto'
      node.style.blockSize = `${node.scrollHeight + node.offsetHeight - node.clientHeight}px`
    }
    fit()
    node.addEventListener('input', fit)
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (node.clientWidth === width) return
            width = node.clientWidth
            fit()
          })
        : null
    observer?.observe(node)
    return () => {
      node.removeEventListener('input', fit)
      observer?.disconnect()
      node.style.blockSize = ''
    }
  }, [autoGrow, props.value])

  const resolvedAriaInvalid = invalid ? true : ariaInvalid
  const isInvalid =
    resolvedAriaInvalid !== undefined &&
    resolvedAriaInvalid !== false &&
    resolvedAriaInvalid !== 'false'

  const framed = leadingIcon != null || trailingAction != null
  const textareaStyle =
    maxRows === undefined && !autoGrow
      ? style
      : ({
          ...style,
          ...(maxRows === undefined ? null : { '--textarea-max-rows': maxRows }),
          ...(autoGrow ? { '--textarea-rows': props.rows ?? 2 } : null),
        } as React.CSSProperties)

  const control = (
    <textarea
      {...(typography === 'code' ? CODE_INPUT : null)}
      {...props}
      aria-invalid={resolvedAriaInvalid}
      className={cn(
        textareaVariants({ size, appearance: framed ? 'bare' : appearance }),
        maxRows !== undefined && styles.capped,
        autoGrow && styles.autoGrow,
        typography === 'code' && styles.code,
        framed && styles.framedControl,
        className
      )}
      data-invalid={isInvalid || undefined}
      data-centered-frame={centeredFrame || undefined}
      data-state-indicator={isInvalid ? 'invalid' : undefined}
      data-state-shape={isInvalid ? 'invalid:double-border' : undefined}
      disabled={disabled}
      ref={setRef}
      style={textareaStyle}
    />
  )

  if (!framed) return control

  return (
    <div
      className={styles.frame}
      data-disabled={disabled || undefined}
      data-invalid={isInvalid || undefined}
    >
      {leadingIcon != null ? (
        <span aria-hidden="true" className={styles.leading}>
          {leadingIcon}
        </span>
      ) : null}
      {control}
      {trailingAction != null ? <span className={styles.trailing}>{trailingAction}</span> : null}
    </div>
  )
})

export { textareaVariants }
