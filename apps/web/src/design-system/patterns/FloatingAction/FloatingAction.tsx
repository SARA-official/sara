import * as React from 'react'

import type { IconName } from '../../icons'
import { Button } from '../../primitives/Button'
import type { BasePrimitiveProps } from '../../primitives/_contract'
import { cn } from '../../utilities/cn'

import styles from './FloatingAction.module.css'

export interface FloatingActionProps
  extends BasePrimitiveProps, Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className' | 'color'> {
  icon: IconName
  label: string
}

/** The one round main action above a phone list. Fixed over the phone footer; the list keeps its own bottom space. */
export const FloatingAction = React.forwardRef<HTMLButtonElement, FloatingActionProps>(function FloatingAction(
  { icon, label, className, ...props },
  ref
) {
  return (
    <span className={cn(styles.root, className)}>
      <Button {...props} ref={ref} iconOnly icon={icon} aria-label={label} size="floating" shape="pill" variant="primary" />
    </span>
  )
})
