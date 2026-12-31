import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'

import styles from './EditableValue.module.css'

export interface EditableValueProps
  extends BasePrimitiveProps, Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'className'> {
  /** The value is being saved: quieter, no second click. It keeps the keyboard focus, so the place in the table stays. */
  busy?: boolean
}

/**
 * The value of a table cell or a detail field that opens its editor on click. It takes the type of its surroundings
 * and any content (text, badge, person, several options). An empty value needs a visible word or dash as content.
 */
export const EditableValue = React.forwardRef<HTMLButtonElement, EditableValueProps>(function EditableValue(
  { busy = false, className, onClick, type, ...props },
  ref
) {
  return (
    <button
      {...props}
      ref={ref}
      type={type ?? 'button'}
      aria-busy={busy || undefined}
      data-busy={busy || undefined}
      aria-disabled={busy || props['aria-disabled']}
      onClick={(event) => {
        if (busy) {
          event.preventDefault()
          event.stopPropagation()
          return
        }
        onClick?.(event)
      }}
      className={cn(styles.root, className)}
    />
  )
})
