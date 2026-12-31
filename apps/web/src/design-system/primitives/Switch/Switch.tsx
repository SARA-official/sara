'use client'

import * as SwitchPrimitive from '@radix-ui/react-switch'
import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps, InteractiveStateProps } from '../_contract'
import styles from './Switch.module.css'

type RadixSwitchProps = React.ComponentPropsWithoutRef<typeof SwitchPrimitive.Root>

export interface SwitchProps
  extends
    BasePrimitiveProps,
    Omit<RadixSwitchProps, 'className' | 'disabled'>,
    Pick<InteractiveStateProps, 'disabled' | 'loading' | 'invalid'> {
  /**
   * The layout sees only the painted control: it stands on the text edge and its row does not grow by the 44 px hit
   * area, which stays and reaches over the neighbours' empty space. Default keeps the 44 px box in the layout.
   */
  flush?: boolean
}

export const Switch = React.forwardRef<React.ElementRef<typeof SwitchPrimitive.Root>, SwitchProps>(
  (
    {
      className,
      children,
      disabled = false,
      loading = false,
      invalid = false,
      flush = false,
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
      <SwitchPrimitive.Root
        {...props}
        ref={ref}
        disabled={disabled || loading}
        aria-busy={loading || undefined}
        aria-invalid={invalid || undefined}
        data-invalid={invalid || undefined}
        data-loading={loading || undefined}
        data-visual-state={visualState}
        data-flush={flush || undefined}
        data-testid={dataTestId}
        className={cn(styles.root, className)}
      >
        {loading ? (
          <span className={styles.loadingIcon} data-state-shape="loading:spinner">
            <SaraIcon name="status.running" size="sm" decorative />
          </span>
        ) : (
          <SwitchPrimitive.Thumb className={styles.thumb}>
            <span className={styles.checkedIcon} data-state-shape="checked:check">
              <SaraIcon name="action.approve" size="xs" decorative />
            </span>
          </SwitchPrimitive.Thumb>
        )}
        {invalid && !loading ? (
          <span className={styles.invalidIcon} data-state-shape="invalid:icon">
            <SaraIcon name="status.danger" size="xs" decorative />
          </span>
        ) : null}
        {children}
      </SwitchPrimitive.Root>
    )
  }
)

Switch.displayName = 'Switch'
