import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'

import styles from './Separator.module.css'

export interface SeparatorProps extends BasePrimitiveProps, React.HTMLAttributes<HTMLElement> {
  orientation?: 'horizontal' | 'vertical'
  decorative?: boolean
}

export const Separator = React.forwardRef<HTMLElement, SeparatorProps>(
  ({ decorative = true, orientation = 'horizontal', className, ...props }, ref) => {
    const sharedProps = {
      ...props,
      role: decorative ? ('none' as const) : ('separator' as const),
      'data-orientation': orientation,
      className: cn(styles.root, className),
    }

    if (orientation === 'horizontal') {
      return <hr {...sharedProps} ref={ref as React.Ref<HTMLHRElement>} />
    }

    return (
      <div {...sharedProps} ref={ref as React.Ref<HTMLDivElement>} aria-orientation="vertical" />
    )
  }
)
Separator.displayName = 'Separator'
