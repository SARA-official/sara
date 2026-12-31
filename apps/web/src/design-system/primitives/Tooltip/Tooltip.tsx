'use client'

import * as TooltipPrimitive from '@radix-ui/react-tooltip'
import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'

import './Tooltip.css'
import a11yStyles from './Tooltip.a11y.module.css'

export const TooltipProvider = TooltipPrimitive.Provider
export const Tooltip = TooltipPrimitive.Root

export interface TooltipTriggerProps extends React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger> {
  /**
   * The trigger owns no frame, size or padding: wrapping a Button (`asChild`) gives it the Button's whole look.
   * A plain, unwrapped `framed` trigger only keeps the 44 px accessibility floor; `bare` adds nothing at all.
   */
  appearance?: 'framed' | 'bare'
}

export const TooltipTrigger = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Trigger>,
  TooltipTriggerProps
>(({ appearance = 'framed', asChild, className, ...props }, ref) => (
  <TooltipPrimitive.Trigger
    {...props}
    asChild={asChild}
    ref={ref}
    data-trigger-appearance={appearance === 'bare' ? 'bare' : undefined}
    className={cn('sara-tooltip__trigger', appearance === 'bare' || asChild ? undefined : a11yStyles.trigger, className)}
  />
))
TooltipTrigger.displayName = 'TooltipTrigger'

export interface TooltipContentProps
  extends React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>, BasePrimitiveProps {}

export const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  TooltipContentProps
>(({ className, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      {...props}
      ref={ref}
      className={cn('sara-tooltip__content', className)}
    />
  </TooltipPrimitive.Portal>
))
TooltipContent.displayName = 'TooltipContent'

export const TooltipArrow = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Arrow>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Arrow>
>(({ className, ...props }, ref) => (
  <TooltipPrimitive.Arrow {...props} ref={ref} className={cn('sara-tooltip__arrow', className)} />
))
TooltipArrow.displayName = 'TooltipArrow'
