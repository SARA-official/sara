'use client'

import * as RadioGroupPrimitive from '@radix-ui/react-radio-group'
import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps, InteractiveStateProps } from '../_contract'
import styles from './RadioGroup.module.css'

type RadixRadioGroupProps = React.ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Root>
type RadixRadioGroupItemProps = React.ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Item>

interface RadioGroupState {
  invalid: boolean
  loading: boolean
}

const RadioGroupStateContext = React.createContext<RadioGroupState>({
  invalid: false,
  loading: false,
})

export interface RadioGroupProps
  extends
    BasePrimitiveProps,
    Omit<RadixRadioGroupProps, 'className' | 'disabled' | 'loop'>,
    Pick<InteractiveStateProps, 'disabled' | 'loading' | 'invalid'> {}

export interface RadioGroupItemProps
  extends BasePrimitiveProps, Omit<RadixRadioGroupItemProps, 'children' | 'className'> {
  /**
   * The layout sees only the painted control: it stands on the text edge and its row does not grow by the 44 px hit
   * area, which stays and reaches over the neighbours' empty space. Default keeps the 44 px box in the layout.
   */
  flush?: boolean
}

export const RadioGroup = React.forwardRef<
  React.ElementRef<typeof RadioGroupPrimitive.Root>,
  RadioGroupProps
>(
  (
    {
      className,
      children,
      disabled = false,
      loading = false,
      invalid = false,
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
      <RadioGroupStateContext.Provider value={{ invalid, loading }}>
        <RadioGroupPrimitive.Root
          {...props}
          ref={ref}
          loop
          disabled={disabled || loading}
          aria-busy={loading || undefined}
          aria-invalid={invalid || undefined}
          data-invalid={invalid || undefined}
          data-loading={loading || undefined}
          data-visual-state={visualState}
          data-testid={dataTestId}
          className={cn(styles.root, className)}
        >
          {children}
          {loading ? (
            <span className={styles.groupStateIcon} data-state-shape="loading:spinner">
              <SaraIcon name="status.running" size="sm" decorative />
            </span>
          ) : invalid ? (
            <span className={styles.groupStateIcon} data-state-shape="invalid:icon">
              <SaraIcon name="status.danger" size="sm" decorative />
            </span>
          ) : null}
        </RadioGroupPrimitive.Root>
      </RadioGroupStateContext.Provider>
    )
  }
)

RadioGroup.displayName = 'RadioGroup'

export const RadioGroupItem = React.forwardRef<
  React.ElementRef<typeof RadioGroupPrimitive.Item>,
  RadioGroupItemProps
>(({ className, flush = false, 'data-testid': dataTestId, ...props }, ref) => {
  const { invalid, loading } = React.useContext(RadioGroupStateContext)

  return (
    <RadioGroupPrimitive.Item
      {...props}
      ref={ref}
      data-flush={flush || undefined}
      aria-invalid={invalid || undefined}
      data-invalid={invalid || undefined}
      data-loading={loading || undefined}
      data-testid={dataTestId}
      className={cn(styles.item, className)}
    >
      <RadioGroupPrimitive.Indicator className={styles.indicator}>
        <span className={styles.dot} aria-hidden="true" data-state-shape="checked:dot" />
      </RadioGroupPrimitive.Indicator>
    </RadioGroupPrimitive.Item>
  )
})

RadioGroupItem.displayName = 'RadioGroupItem'
