'use client'

import * as DialogPrimitive from '@radix-ui/react-dialog'
import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import { focusWithoutSelection } from '../../utilities/focusWithoutSelection'
import type { BasePrimitiveProps, PrimitiveSize } from '../_contract'

import './Sheet.css'
import a11yStyles from './Sheet.a11y.module.css'

export type SheetSide = 'top' | 'right' | 'bottom' | 'left'

const sheetVariants = cva('sara-sheet__content', {
  variants: {
    side: {
      top: 'sara-sheet__content--top',
      right: 'sara-sheet__content--right',
      bottom: 'sara-sheet__content--bottom',
      left: 'sara-sheet__content--left',
    },
    size: {
      xs: 'sara-sheet__content--xs',
      sm: 'sara-sheet__content--sm',
      md: 'sara-sheet__content--md',
      lg: 'sara-sheet__content--lg',
      /** 672 px, only for the hosted mail reader: its lines break as in the reading pane. */
      reader: 'sara-sheet__content--reader',
    } satisfies Record<PrimitiveSize | 'reader', string>,
  },
  defaultVariants: {
    side: 'right',
    size: 'sm',
  },
})

export interface SheetContentProps
  extends
    Omit<React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>, 'title'>,
    BasePrimitiveProps,
    VariantProps<typeof sheetVariants> {
  title: React.ReactNode
  description?: React.ReactNode
  closeLabel: string
  overlayClassName?: string
  /** Header band colour: 'default' or 'panel' (the app navigation colour, `--sara-color-bg-panel`). */
  headerTone?: 'default' | 'panel'
  /**
   * Title, description and close control are there for assistive technology and the keyboard only (the control shows
   * when it takes focus). For content that brings its own heading and its own way out.
   */
  visuallyHiddenHeader?: boolean
  /** No body padding: the content draws its own insets edge to edge. */
  flush?: boolean
}

export const DesktopSheet = DialogPrimitive.Root

export const DesktopSheetContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  SheetContentProps
>(
  (
    {
      title,
      description,
      closeLabel,
      side = 'right',
      size = 'sm',
      overlayClassName,
      headerTone = 'default',
      visuallyHiddenHeader = false,
      flush = false,
      className,
      children,
      onOpenAutoFocus,
      ...props
    },
    ref
  ) => (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className={cn('sara-sheet__overlay', overlayClassName)} />
      <DialogPrimitive.Content
        {...props}
        {...(description ? {} : { 'aria-describedby': undefined })}
        ref={ref}
        onOpenAutoFocus={(event) => {
          onOpenAutoFocus?.(event)
          focusWithoutSelection(event)
        }}
        data-side={side}
        data-size={size}
        data-flush={flush || undefined}
        data-header={visuallyHiddenHeader ? 'hidden' : undefined}
        className={cn(
          sheetVariants({ side, size }),
          side === 'bottom' && 'safe-area-inset-bottom',
          className
        )}
      >
        <header className={cn('sara-sheet__header', visuallyHiddenHeader && 'sr-only')} data-tone={headerTone === 'panel' ? 'panel' : undefined}>
          <DialogPrimitive.Title className="sara-sheet__title">{title}</DialogPrimitive.Title>
          {description ? (
            <DialogPrimitive.Description className="sara-sheet__description">
              {description}
            </DialogPrimitive.Description>
          ) : null}
        </header>
        <div className="sara-sheet__body">{children}</div>
        <DialogPrimitive.Close
          className={cn('sara-sheet__close', a11yStyles.close)}
          aria-label={closeLabel}
        >
          <SaraIcon name="action.close" size="md" decorative />
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  )
)
DesktopSheetContent.displayName = 'DesktopSheetContent'
