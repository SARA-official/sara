import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps, PrimitiveSize, PrimitiveVariant } from '../_contract'

import styles from './Card.module.css'

const cardVariants = cva(styles.root, {
  variants: {
    variant: {
      primary: styles.primary,
      secondary: styles.secondary,
      ghost: styles.ghost,
      danger: styles.danger,
    } satisfies Record<PrimitiveVariant, string>,
    size: {
      xs: styles.xs,
      sm: styles.sm,
      md: styles.md,
      lg: styles.lg,
    } satisfies Record<PrimitiveSize, string>,
    interactive: { true: styles.interactive, false: '' },
    disabled: { true: styles.disabled, false: '' },
  },
  defaultVariants: {
    variant: 'secondary',
    size: 'md',
    interactive: false,
    disabled: false,
  },
})

interface CardStateProps {
  /** No padding: rows run edge to edge and are clipped at the radius. */
  flush?: boolean
  /** The open or picked card of a list: selection fill and border. An interactive card gets `aria-pressed`. */
  selected?: boolean
}

type CardBaseProps = BasePrimitiveProps & CardStateProps &
  Omit<React.HTMLAttributes<HTMLDivElement>, 'onClick'> &
  Omit<VariantProps<typeof cardVariants>, 'interactive'>

type InteractiveCardProps = {
  interactive: true
  disabled?: boolean
  onActivate: (
    event: React.MouseEvent<HTMLDivElement> | React.KeyboardEvent<HTMLDivElement>
  ) => void
}

type StaticCardProps = {
  interactive?: false
  disabled?: never
  onActivate?: never
}

export type CardProps = CardBaseProps & (InteractiveCardProps | StaticCardProps)

export const Card = React.forwardRef<HTMLDivElement, CardProps>(
  (
    {
      variant = 'secondary',
      size = 'md',
      interactive = false,
      disabled = false,
      flush = false,
      selected,
      onActivate,
      onKeyDown,
      className,
      ...props
    },
    ref
  ) => {
    const isInteractive = Boolean(interactive)
    const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
      onKeyDown?.(event)
      if (event.defaultPrevented || !onActivate || disabled) return
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        event.currentTarget.click()
      }
    }

    return (
      <div
        {...props}
        ref={ref}
        role={isInteractive ? 'button' : props.role}
        tabIndex={isInteractive ? (props.tabIndex ?? 0) : props.tabIndex}
        aria-disabled={isInteractive && disabled ? true : undefined}
        aria-pressed={props['aria-pressed'] ?? (isInteractive ? selected : undefined)}
        data-flush={flush || undefined}
        data-selected={selected || undefined}
        data-state-shape={isInteractive && disabled ? 'disabled:slash' : undefined}
        onClick={isInteractive && !disabled ? onActivate : undefined}
        onKeyDown={isInteractive ? handleKeyDown : onKeyDown}
        className={cn(cardVariants({ variant, size, interactive, disabled }), className)}
      />
    )
  }
)
Card.displayName = 'Card'

export { cardVariants }
