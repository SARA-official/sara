'use client'

import * as DialogPrimitive from '@radix-ui/react-dialog'
import * as React from 'react'

import { useKeyboardOpen } from '@/lib/hooks/useKeyboardOpen'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import { focusWithoutSelection } from '../../utilities/focusWithoutSelection'
import type { BasePrimitiveProps } from '../_contract'

import './Dialog.css'
import a11yStyles from './Dialog.a11y.module.css'

export const Dialog = DialogPrimitive.Root
export const DialogClose = DialogPrimitive.Close

export const DialogTrigger = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Trigger>
>(({ asChild, className, ...props }, ref) => (
  // A trigger that wraps a Button (asChild) takes its whole look and size from that Button.
  <DialogPrimitive.Trigger
    {...props}
    asChild={asChild}
    ref={ref}
    className={cn(!asChild && 'sara-dialog__trigger', !asChild && a11yStyles.trigger, className)}
  />
))
DialogTrigger.displayName = 'DialogTrigger'

export const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay {...props} ref={ref} className={cn('sara-dialog__overlay', className)} />
))
DialogOverlay.displayName = 'DialogOverlay'

export interface DialogContentProps
  extends
    Omit<React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>, 'title'>,
    BasePrimitiveProps {
  title: React.ReactNode
  description?: React.ReactNode
  closeLabel: string
  /**
   * `wide` uses the 720 px measure and fills the viewport on phones. `full` is the work surface (a file preview, an
   * editor): up to 1152 px wide and always the full available height, the body gets what the header leaves.
   */
  width?: 'wide' | 'full'
  /** No body padding: the content (a preview, a list, a split view) draws its own insets edge to edge. */
  flush?: boolean
  overlayClassName?: string
  /**
   * Renders the header block — title and description — for assistive technology only.
   *
   * A surface that already names itself (a command palette, whose search field and rows *are* the
   * heading) would otherwise print the name twice. The title and the description stay in the DOM
   * either way: Radix requires both to label and describe the dialog, so this hides them, it never
   * removes them. Defaults to `false`, so every existing dialog renders exactly as before.
   */
  visuallyHiddenHeader?: boolean
}

export const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  DialogContentProps
>(
  (
    {
      title,
      description,
      closeLabel,
      width,
      flush = false,
      overlayClassName,
      visuallyHiddenHeader = false,
      className,
      children,
      onOpenAutoFocus,
      ...props
    },
    ref
  ) => {
    // On-screen keyboards can shrink the visible viewport in a way the dialog's `100dvh`/
    // `margin: auto` centering does not track (see Dialog.css). `useKeyboardOpen` is this
    // codebase's single keyboard-open signal, already used by `MobileLayoutProvider` and
    // `MobileFooterNavWrapper` with these same thresholds — reused here rather than adding a
    // second detector. `Dialog` is a low-level primitive that may render outside the app's
    // `MobileLayoutProvider` tree, so the hook is called directly instead of reading context.
    const keyboardOpen = useKeyboardOpen({ thresholdPx: 150, focusedThresholdPx: 50 })

    return (
      <DialogPrimitive.Portal>
        <DialogOverlay className={overlayClassName} />
        <DialogPrimitive.Content
          {...props}
          {...(description ? {} : { 'aria-describedby': undefined })}
          ref={ref}
          onOpenAutoFocus={(event) => {
            onOpenAutoFocus?.(event)
            focusWithoutSelection(event)
          }}
          className={cn('sara-dialog__content', className)}
          data-width={width}
          data-flush={flush || undefined}
          data-keyboard-open={keyboardOpen || undefined}
        >
          <header
            className={cn(
              'sara-dialog__header',
              visuallyHiddenHeader && 'sara-dialog__header--hidden'
            )}
          >
            <DialogPrimitive.Title className="sara-dialog__title">{title}</DialogPrimitive.Title>
            {description ? (
              <DialogPrimitive.Description className="sara-dialog__description">
                {description}
              </DialogPrimitive.Description>
            ) : null}
          </header>
          <div className="sara-dialog__body">{children}</div>
          <DialogPrimitive.Close
            className={cn('sara-dialog__close', a11yStyles.close)}
            aria-label={closeLabel}
          >
            <SaraIcon name="action.close" size="md" decorative />
          </DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    )
  }
)
DialogContent.displayName = 'DialogContent'

export interface DialogSurfaceProps {
  title: string
  onClose: () => void
  className?: string
  children: React.ReactNode
}

/**
 * A dialog without a frame, for a design-system pattern that draws the whole screen itself (`ImageViewer`): portal,
 * modality, Esc, and the focus kept inside and given back to where it was. Open while it is mounted. Not exported
 * from the design system's index: product code uses `DialogContent`.
 */
export function DialogSurface({ title, onClose, className, children }: DialogSurfaceProps) {
  const opener = React.useRef<HTMLElement | null>(null)
  return (
    <DialogPrimitive.Root open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          className={className}
          aria-describedby={undefined}
          onOpenAutoFocus={() => {
            opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (opener.current?.isConnected) opener.current.focus({ preventScroll: true })
          }}
        >
          <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

export interface DialogFooterProps
  extends React.HTMLAttributes<HTMLDivElement>, BasePrimitiveProps {}

export const DialogFooter = React.forwardRef<HTMLDivElement, DialogFooterProps>(
  ({ className, ...props }, ref) => (
    <div {...props} ref={ref} className={cn('sara-dialog__footer', className)} />
  )
)
DialogFooter.displayName = 'DialogFooter'
