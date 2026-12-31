'use client'

import * as CheckboxPrimitive from '@radix-ui/react-checkbox'
import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps, InteractiveStateProps } from '../_contract'
import styles from './Checkbox.module.css'

type RadixCheckboxProps = React.ComponentPropsWithoutRef<typeof CheckboxPrimitive.Root>

interface CheckboxBaseProps
  extends
    BasePrimitiveProps,
    Omit<RadixCheckboxProps, 'children' | 'className' | 'disabled'>,
    Pick<InteractiveStateProps, 'disabled' | 'loading' | 'invalid'> {
  /**
   * `sm` (2026-12-03, Boards v7): the 15 px box of a dense option row (1.5 px border, 10 px tick). On a fine
   * pointer the control is only the box, so a row with 6 px padding is about 27 px tall; on a coarse pointer
   * it keeps the 44 px target around the small box. Default `md` is unchanged.
   */
  size?: CheckboxSize
  /**
   * The layout sees only the painted control: it stands on the text edge and its row does not grow by the 44 px hit
   * area, which stays and reaches over the neighbours' empty space. Default keeps the 44 px box in the layout.
   */
  flush?: boolean
  /**
   * Enter toggles too, for a mark that acts on its own: a filter value, the selection of a row. Default: only `round`.
   * Inside a `<form>` it never applies, there Enter belongs to the form.
   */
  enterToggles?: boolean
}

export type CheckboxSize = 'md' | 'sm'

/** A round mark says "done" and must say of what: its name comes from one of these. */
type RoundCheckboxName =
  | { 'aria-label': string }
  | { 'aria-labelledby': string }
  | { /** Target of a visible `<label htmlFor>`. */ id: string }

/**
 * `square` (default) selects or switches an option. `round` is the mark for "done" on a task or a step: a ring that
 * fills with the accent and shows the tick, 16 px as `sm`, 18 px as `md`. It answers Space and Enter.
 */
export type CheckboxProps = CheckboxBaseProps & ({ shape?: 'square' } | ({ shape: 'round' } & RoundCheckboxName))

export const Checkbox = React.forwardRef<
  React.ElementRef<typeof CheckboxPrimitive.Root>,
  CheckboxProps
>(
  (
    {
      className,
      disabled = false,
      loading = false,
      invalid = false,
      size = 'md',
      flush = false,
      shape = 'square',
      enterToggles = shape === 'round',
      onKeyDown,
      'data-testid': dataTestId,
      ...props
    },
    ref
  ) => {
    const nonInteractive = disabled || loading
    const visualState = loading
      ? 'loading'
      : disabled
        ? 'disabled'
        : invalid
          ? 'invalid'
          : 'default'

    return (
      <CheckboxPrimitive.Root
        {...props}
        ref={ref}
        onKeyDown={(event) => {
          onKeyDown?.(event)
          if (!enterToggles || event.defaultPrevented || event.key !== 'Enter' || event.repeat) return
          if (event.currentTarget.form) return
          event.preventDefault()
          event.currentTarget.click()
        }}
        disabled={nonInteractive}
        aria-busy={loading || undefined}
        aria-invalid={invalid || undefined}
        data-invalid={invalid || undefined}
        data-loading={loading || undefined}
        data-visual-state={visualState}
        data-size={size === 'sm' ? 'sm' : undefined}
        data-flush={flush || undefined}
        data-shape={shape === 'round' ? 'round' : undefined}
        data-testid={dataTestId}
        className={cn(styles.root, className)}
      >
        {loading ? (
          <span className={styles.loadingIcon} data-state-shape="loading:spinner">
            <SaraIcon name="status.running" size="sm" decorative />
          </span>
        ) : (
          <CheckboxPrimitive.Indicator forceMount className={styles.indicator}>
            <span className={styles.checkedIcon} data-state-shape="checked:check">
              <SaraIcon name="action.approve" size="sm" decorative />
            </span>
            <span
              className={styles.indeterminateMark}
              aria-hidden="true"
              data-state-shape="indeterminate:line"
            />
          </CheckboxPrimitive.Indicator>
        )}
        {invalid && !loading ? (
          <span className={styles.invalidIcon} data-state-shape="invalid:icon">
            <SaraIcon name="status.danger" size="xs" decorative />
          </span>
        ) : null}
      </CheckboxPrimitive.Root>
    )
  }
)

Checkbox.displayName = 'Checkbox'
