'use client'

import * as ToastPrimitives from '@radix-ui/react-toast'
import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import type { ToastKind, ToastVariant } from './toast-store'

import './Toast.css'

/**
 * Canonical toast parts (the live toast, moved here unchanged from components/ui/toast.tsx).
 * Look and motion live in Toast.css; variants only set data attributes.
 */
export const ToastProvider = ToastPrimitives.Provider

export const ToastViewport = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Viewport>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Viewport> & { kind?: ToastKind }
>(({ className, kind = 'action', style, ...props }, ref) => (
  <ToastPrimitives.Viewport
    ref={ref}
    className={cn('sara-toast__viewport', `sara-toast__viewport--${kind}`, className)}
    // Inline as well as in Toast.css: if the stylesheet is not loaded the region must still never
    // take space in the page flow.
    style={{ position: 'fixed', pointerEvents: 'none', contain: 'layout style', ...style }}
    data-toast-kind={kind}
    {...props}
  />
))
ToastViewport.displayName = ToastPrimitives.Viewport.displayName

// One canonical toast: the tab on the header bar. Every variant shares the inverse surface; the
// status lives only in the icon colour (Toast.css, `data-variant`).
const toastVariants = cva(
  'group pointer-events-auto relative data-[swipe=cancel]:translate-x-0 data-[swipe=end]:translate-x-[var(--radix-toast-swipe-end-x)] data-[swipe=move]:translate-x-[var(--radix-toast-swipe-move-x)] data-[swipe=move]:transition-none',
  {
    variants: {
      variant: {
        default: '',
        success: '',
        info: '',
        warning: '',
        destructive: '',
        confirmation: '',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  }
)

export const Toast = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Root> &
    VariantProps<typeof toastVariants> & { kind?: ToastKind }
>(({ className, kind = 'notice', variant, ...props }, ref) => {
  return (
    <ToastPrimitives.Root
      ref={ref}
      className={cn('sara-toast-root backdrop-blur-0', toastVariants({ variant }), className)}
      data-kind={kind}
      data-variant={variant ?? 'default'}
      {...props}
    />
  )
})
Toast.displayName = ToastPrimitives.Root.displayName

export const ToastAction = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Action>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Action>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Action
    ref={ref}
    className={cn('sara-toast__action-button', className)}
    {...props}
  />
))
ToastAction.displayName = ToastPrimitives.Action.displayName

export const ToastClose = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Close>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Close>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Close
    ref={ref}
    className={cn('sara-toast__close-button', className)}
    toast-close=""
    aria-label="Dismiss notification"
    title="Dismiss notification"
    {...props}
  >
    <SaraIcon name="action.close" size="md" decorative />
  </ToastPrimitives.Close>
))
ToastClose.displayName = ToastPrimitives.Close.displayName

export const ToastTitle = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Title>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Title>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Title ref={ref} className={cn('sara-toast__title-text', className)} {...props} />
))
ToastTitle.displayName = ToastPrimitives.Title.displayName

export const ToastDescription = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Description>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Description>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Description
    ref={ref}
    className={cn('sara-toast__description-text', className)}
    {...props}
  />
))
ToastDescription.displayName = ToastPrimitives.Description.displayName

export type ToastProps = React.ComponentPropsWithoutRef<typeof Toast>
export type ToastActionElement = React.ReactElement<typeof ToastAction>
export type { ToastVariant }
