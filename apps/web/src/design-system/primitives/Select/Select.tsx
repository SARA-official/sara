'use client'

import * as SelectPrimitive from '@radix-ui/react-select'
import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps, InteractiveStateProps } from '../_contract'
import styles from './Select.module.css'

const selectTriggerVariants = cva(styles.trigger, {
  variants: {
    size: {
      xs: styles.sizeXs,
      sm: styles.sizeSm,
      md: styles.sizeMd,
      lg: styles.sizeLg,
    },
  },
  defaultVariants: { size: 'md' },
})

type SelectSize = NonNullable<VariantProps<typeof selectTriggerVariants>['size']>

interface SelectStateContextValue {
  invalid: boolean
  loading: boolean
}

const SelectStateContext = React.createContext<SelectStateContextValue>({
  invalid: false,
  loading: false,
})

type RadixSelectProps = React.ComponentPropsWithoutRef<typeof SelectPrimitive.Root>

export interface SelectProps
  extends
    BasePrimitiveProps,
    Omit<RadixSelectProps, 'disabled'>,
    Pick<InteractiveStateProps, 'disabled' | 'invalid' | 'loading'> {}

export const Select = React.forwardRef<HTMLSpanElement, SelectProps>(
  (
    {
      children,
      className,
      disabled = false,
      invalid = false,
      loading = false,
      'data-testid': dataTestId,
      ...props
    },
    ref
  ) => {
    const visualState = loading
      ? 'loading'
      : disabled
        ? 'disabled'
        : invalid
          ? 'invalid'
          : 'default'

    return (
      <span
        ref={ref}
        className={cn(styles.root, className)}
        data-invalid={invalid || undefined}
        data-loading={loading || undefined}
        data-visual-state={visualState}
        data-testid={dataTestId}
      >
        <SelectStateContext.Provider value={{ invalid, loading }}>
          <SelectPrimitive.Root {...props} disabled={disabled || loading}>
            {children}
          </SelectPrimitive.Root>
        </SelectStateContext.Provider>
      </span>
    )
  }
)

Select.displayName = 'Select'

export const SelectGroup = SelectPrimitive.Group
export const SelectValue = SelectPrimitive.Value

export interface SelectTriggerProps
  extends
    BasePrimitiveProps,
    Omit<React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger>, 'className'> {
  size?: SelectSize
  /** Fill the width of the parent (grid or form cell) instead of sizing to the value. Default false. */
  fill?: boolean
}

export const SelectTrigger = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Trigger>,
  SelectTriggerProps
>(({ children, className, size = 'md', fill = false, ...props }, ref) => {
  const { invalid, loading } = React.useContext(SelectStateContext)

  return (
    <SelectPrimitive.Trigger
      {...props}
      ref={ref}
      aria-busy={loading || undefined}
      aria-invalid={invalid || undefined}
      data-invalid={invalid || undefined}
      data-loading={loading || undefined}
      className={cn(selectTriggerVariants({ size }), fill && styles.triggerFill, className)}
    >
      <span className={styles.triggerValue}>{children}</span>
      {loading ? (
        <span className={styles.stateIcon} data-state-shape="loading:spinner">
          <SaraIcon name="status.running" size="sm" decorative />
        </span>
      ) : invalid ? (
        <span className={styles.stateIcon} data-state-shape="invalid:icon">
          <SaraIcon name="status.danger" size="sm" decorative />
        </span>
      ) : (
        <SelectPrimitive.Icon asChild>
          <span className={styles.expandIcon}>
            <SaraIcon name="action.expand" size="sm" decorative />
          </span>
        </SelectPrimitive.Icon>
      )}
    </SelectPrimitive.Trigger>
  )
})

SelectTrigger.displayName = 'SelectTrigger'

export interface SelectContentProps
  extends
    BasePrimitiveProps,
    Omit<React.ComponentPropsWithoutRef<typeof SelectPrimitive.Content>, 'className'> {}

export const SelectContent = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Content>,
  SelectContentProps
>(({ children, className, position = 'popper', ...props }, ref) => (
  <SelectPrimitive.Portal>
    <SelectPrimitive.Content
      {...props}
      ref={ref}
      position={position}
      className={cn(styles.content, position === 'popper' && styles.contentPopper, className)}
    >
      <SelectScrollUpButton />
      <SelectPrimitive.Viewport
        className={cn(styles.viewport, position === 'popper' && styles.viewportPopper)}
      >
        {children}
      </SelectPrimitive.Viewport>
      <SelectScrollDownButton />
    </SelectPrimitive.Content>
  </SelectPrimitive.Portal>
))

SelectContent.displayName = 'SelectContent'

export const SelectLabel = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Label>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Label {...props} ref={ref} className={cn(styles.label, className)} />
))

SelectLabel.displayName = 'SelectLabel'

export interface SelectItemProps extends React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item> {
  /** `compact` is the 32 px row for a pointer device (long lists of one-line entries); touch keeps the 44 px target. */
  density?: 'default' | 'compact'
}

export const SelectItem = React.forwardRef<React.ElementRef<typeof SelectPrimitive.Item>, SelectItemProps>(
  ({ children, className, density = 'default', ...props }, ref) => (
  <SelectPrimitive.Item
    {...props}
    ref={ref}
    data-density={density === 'compact' ? 'compact' : undefined}
    className={cn(styles.item, className)}
  >
    <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
    <SelectPrimitive.ItemIndicator className={styles.itemIndicator}>
      <span data-state-shape="selected:icon">
        <SaraIcon name="action.approve" size="sm" decorative />
      </span>
    </SelectPrimitive.ItemIndicator>
  </SelectPrimitive.Item>
  )
)

SelectItem.displayName = 'SelectItem'

export const SelectSeparator = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Separator {...props} ref={ref} className={cn(styles.separator, className)} />
))

SelectSeparator.displayName = 'SelectSeparator'

export const SelectScrollUpButton = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.ScrollUpButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollUpButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollUpButton
    {...props}
    ref={ref}
    className={cn(styles.scrollButton, styles.scrollButtonUp, className)}
  >
    <SaraIcon name="action.expand" size="sm" decorative />
  </SelectPrimitive.ScrollUpButton>
))

SelectScrollUpButton.displayName = 'SelectScrollUpButton'

export const SelectScrollDownButton = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.ScrollDownButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollDownButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollDownButton
    {...props}
    ref={ref}
    className={cn(styles.scrollButton, className)}
  >
    <SaraIcon name="action.expand" size="sm" decorative />
  </SelectPrimitive.ScrollDownButton>
))

SelectScrollDownButton.displayName = 'SelectScrollDownButton'

export { selectTriggerVariants }
