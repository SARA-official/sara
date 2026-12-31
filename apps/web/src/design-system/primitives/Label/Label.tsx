'use client'

import * as React from 'react'
import * as LabelPrimitive from '@radix-ui/react-label'

import { cn } from '../../utilities'

import styles from './Label.module.css'

type RequirementProps =
  | {
      required?: false
      requiredIndicator?: never
      requiredText?: never
    }
  | {
      required: true
      requiredIndicator?: React.ReactNode
      requiredText: string
    }

type RadixLabelProps = React.ComponentPropsWithoutRef<typeof LabelPrimitive.Root>

export type LabelProps = Omit<RadixLabelProps, 'children'> &
  RequirementProps & {
    children?: React.ReactNode
  }

export const Label = React.forwardRef<React.ElementRef<typeof LabelPrimitive.Root>, LabelProps>(
  ({ children, className, required = false, requiredIndicator, requiredText, ...props }, ref) => (
    <LabelPrimitive.Root
      {...props}
      ref={ref}
      className={cn(styles.root, className)}
      data-required={required || undefined}
    >
      {children}
      {required ? (
        <>
          <span className={styles.requiredIndicator} aria-hidden="true">
            {requiredIndicator ?? '*'}
          </span>
          <span className="sr-only">{requiredText}</span>
        </>
      ) : null}
    </LabelPrimitive.Root>
  )
)

Label.displayName = 'Label'
