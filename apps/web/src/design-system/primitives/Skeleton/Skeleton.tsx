import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps, PrimitiveSize, PrimitiveVariant } from '../_contract'

import styles from './Skeleton.module.css'

const skeletonVariants = cva(styles.root, {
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
  },
  defaultVariants: { variant: 'secondary', size: 'md' },
})

export interface SkeletonProps
  extends
    BasePrimitiveProps,
    Omit<React.HTMLAttributes<HTMLSpanElement>, 'children'>,
    VariantProps<typeof skeletonVariants> {}

export const Skeleton = React.forwardRef<HTMLSpanElement, SkeletonProps>(
  ({ variant = 'secondary', size = 'md', className, ...props }, ref) => (
    <span
      {...props}
      ref={ref}
      aria-hidden="true"
      className={cn(skeletonVariants({ variant, size }), className)}
    />
  )
)
Skeleton.displayName = 'Skeleton'

export { skeletonVariants }
