'use client'

import * as AlertPrimitive from '@radix-ui/react-alert-dialog'
import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'

import './AlertDialog.css'
import a11yStyles from './AlertDialog.a11y.module.css'

type AlertDialogProps = React.ComponentPropsWithoutRef<typeof AlertPrimitive.Root>

const AlertDialogDismissContext = React.createContext<(() => void) | null>(null)

/**
 * Radix intentionally makes AlertDialog non-dismissible from outside. SARA's canonical behavior is
 * different: an outside tap is cancellation, never confirmation, exactly like Escape and the cancel
 * button. Owning the open state here gives the overlay that cancel path while preserving controlled
 * and uncontrolled consumers.
 */
export function AlertDialog({ open, defaultOpen, onOpenChange, ...props }: AlertDialogProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen ?? false)
  const isControlled = open !== undefined
  const resolvedOpen = isControlled ? open : uncontrolledOpen

  const handleOpenChange = React.useCallback(
    (next: boolean) => {
      if (!isControlled) setUncontrolledOpen(next)
      onOpenChange?.(next)
    },
    [isControlled, onOpenChange]
  )

  const dismiss = React.useCallback(() => handleOpenChange(false), [handleOpenChange])

  return (
    <AlertDialogDismissContext.Provider value={dismiss}>
      <AlertPrimitive.Root {...props} open={resolvedOpen} onOpenChange={handleOpenChange} />
    </AlertDialogDismissContext.Provider>
  )
}

export const AlertDialogTrigger = React.forwardRef<
  React.ElementRef<typeof AlertPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof AlertPrimitive.Trigger>
>(({ asChild, className, ...props }, ref) => (
  // A trigger that wraps a Button (asChild) takes its whole look and size from that Button.
  <AlertPrimitive.Trigger
    {...props}
    asChild={asChild}
    ref={ref}
    className={cn(!asChild && 'sara-alert-dialog__trigger', !asChild && a11yStyles.trigger, className)}
  />
))
AlertDialogTrigger.displayName = 'AlertDialogTrigger'

/** A destructive step says what happens, to what, and what follows. A plain confirmation may use one `description`. */
type AlertDialogCopy =
  | { verb: React.ReactNode; target: React.ReactNode; consequence: React.ReactNode; description?: never }
  | { description: React.ReactNode; verb?: never; target?: never; consequence?: never }

interface AlertDialogContentBaseProps
  extends
    Omit<
      React.ComponentPropsWithoutRef<typeof AlertPrimitive.Content>,
      'title' | 'onEscapeKeyDown'
    >,
    BasePrimitiveProps {
  title: React.ReactNode
  cancelLabel: React.ReactNode
  confirmLabel: React.ReactNode
  onConfirm: React.MouseEventHandler<HTMLButtonElement>
  confirmDisabled?: boolean
  /** The confirmed action runs: spinner in the confirm button, both buttons blocked. */
  confirmLoading?: boolean
  /** `primary` for a confirmation that destroys nothing (apply, reassign). Default `danger`. */
  confirmTone?: 'danger' | 'primary'
  overlayClassName?: string
}

export type AlertDialogContentProps = AlertDialogContentBaseProps & AlertDialogCopy

export const AlertDialogContent = React.forwardRef<
  React.ElementRef<typeof AlertPrimitive.Content>,
  AlertDialogContentProps
>(
  (
    {
      title,
      verb,
      target,
      consequence,
      description,
      cancelLabel,
      confirmLabel,
      onConfirm,
      confirmDisabled = false,
      confirmLoading = false,
      confirmTone = 'danger',
      overlayClassName,
      className,
      children,
      onOpenAutoFocus,
      onCloseAutoFocus,
      ...props
    },
    ref
  ) => {
    const dismiss = React.useContext(AlertDialogDismissContext)
    const opener = React.useRef<HTMLElement | null>(null)

    return (
      <AlertPrimitive.Portal>
        <AlertPrimitive.Overlay
          className={cn('sara-alert-dialog__overlay', overlayClassName)}
          // Blocked like both buttons while the confirmed action runs.
          onClick={confirmLoading ? undefined : (dismiss ?? undefined)}
        />
        <AlertPrimitive.Content
          {...props}
          ref={ref}
          data-tone={confirmTone === 'primary' ? 'primary' : undefined}
          className={cn('sara-alert-dialog__content', className)}
          // Escape cancels and never confirms; while the confirmed action runs there is nothing left to cancel.
          onEscapeKeyDown={(event) => {
            if (confirmLoading) event.preventDefault()
          }}
          onOpenAutoFocus={(event) => {
            onOpenAutoFocus?.(event)
            opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
          }}
          onCloseAutoFocus={(event) => {
            onCloseAutoFocus?.(event)
            // Radix returns focus to an AlertDialogTrigger only. A dialog opened through `open` goes back to the
            // element that had the focus, unless the caller already placed it somewhere.
            const target = opener.current
            opener.current = null
            if (event.defaultPrevented || !target?.isConnected || target === document.body) return
            if (document.activeElement && document.activeElement !== document.body) return
            event.preventDefault()
            target.focus()
          }}
        >
          <AlertPrimitive.Title className="sara-alert-dialog__title">{title}</AlertPrimitive.Title>
          <AlertPrimitive.Description asChild>
            <div className="sara-alert-dialog__description">
              {description !== undefined ? (
                <div data-slot="description">{description}</div>
              ) : (
                <>
                  <p data-slot="verb">{verb}</p>
                  <p data-slot="target">{target}</p>
                  <p data-slot="consequence">{consequence}</p>
                </>
              )}
            </div>
          </AlertPrimitive.Description>
          {children}
          <footer className="sara-alert-dialog__footer">
            <AlertPrimitive.Cancel
              disabled={confirmLoading}
              className={cn(
                'sara-alert-dialog__button sara-alert-dialog__button--cancel',
                a11yStyles.button
              )}
            >
              {cancelLabel}
            </AlertPrimitive.Cancel>
            <AlertPrimitive.Action
              className={cn(
                'sara-alert-dialog__button',
                confirmTone === 'primary'
                  ? 'sara-alert-dialog__button--primary'
                  : 'sara-alert-dialog__button--danger',
                a11yStyles.button
              )}
              data-state-shape={confirmTone === 'primary' ? undefined : 'danger:underline'}
              aria-busy={confirmLoading || undefined}
              disabled={confirmDisabled || confirmLoading}
              onClick={onConfirm}
            >
              {confirmLoading ? (
                <span className="sara-alert-dialog__spinner" data-state-shape="loading:spinner">
                  <SaraIcon name="status.running" size="sm" decorative />
                </span>
              ) : null}
              {confirmLabel}
            </AlertPrimitive.Action>
          </footer>
        </AlertPrimitive.Content>
      </AlertPrimitive.Portal>
    )
  }
)
AlertDialogContent.displayName = 'AlertDialogContent'
