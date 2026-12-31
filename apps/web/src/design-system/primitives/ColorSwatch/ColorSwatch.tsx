import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'

import styles from './ColorSwatch.module.css'

/** The colours a label can have (the keys the backend stores). */
export const LABEL_COLORS = ['slate', 'blue', 'cyan', 'green', 'amber', 'orange', 'red', 'purple', 'pink'] as const
export type LabelColor = (typeof LABEL_COLORS)[number]

export interface ColorSwatchProps extends BasePrimitiveProps {
  /** An unknown key draws `slate`. */
  color: LabelColor | (string & {})
  size?: 'sm' | 'md'
}

/** The colour mark of a label. Always beside its name: it is hidden from assistive technology. */
export const ColorSwatch = React.forwardRef<HTMLSpanElement, ColorSwatchProps>(function ColorSwatch(
  { color, size = 'sm', className, ...props },
  ref
) {
  const known = (LABEL_COLORS as readonly string[]).includes(color) ? color : 'slate'
  return (
    <span {...props} ref={ref} aria-hidden="true" data-color={known} data-size={size} className={cn(styles.root, className)} />
  )
})
