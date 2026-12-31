'use client'

import * as DialogPrimitive from '@radix-ui/react-dialog'
import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'

import a11yStyles from './Sheet.a11y.module.css'

import { MobileDrawer, type MobileDrawerProps } from '../../patterns/MobileDrawer'
import { useNarrowViewport } from '../../utilities/useNarrowViewport'
import { DesktopSheetContent, type SheetContentProps as DesktopProps } from './DesktopSheet'

export type { SheetSide } from './DesktopSheet'

const SheetState = React.createContext<{
  open: boolean
  change: (open: boolean) => void
  trigger: React.MutableRefObject<HTMLButtonElement | null>
} | null>(null)

// Keep Radix triggers and close buttons on both widths. Only the desktop panel uses
// the Radix dialog layer. On phones the drawer owns focus, Escape and scroll locking.
export function Sheet({ open, defaultOpen, onOpenChange, children, ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) {
  const [uncontrolled, setUncontrolled] = React.useState(defaultOpen ?? false)
  const trigger = React.useRef<HTMLButtonElement | null>(null)
  const visible = open ?? uncontrolled
  const change = (next: boolean) => {
    if (open === undefined) setUncontrolled(next)
    onOpenChange?.(next)
  }
  return (
    <DialogPrimitive.Root {...props} open={visible} onOpenChange={change}>
      <SheetState.Provider value={{ open: visible, change, trigger }}>{children}</SheetState.Provider>
    </DialogPrimitive.Root>
  )
}

export const SheetClose = DialogPrimitive.Close

export const SheetTrigger = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Trigger>
>(({ asChild, className, onClick, ...props }, ref) => {
  const state = React.useContext(SheetState)
  return (
    // A trigger that wraps a Button (asChild) takes its whole look and size from that Button.
    <DialogPrimitive.Trigger
      {...props}
      asChild={asChild}
      ref={ref}
      onClick={(event) => {
        if (state) state.trigger.current = event.currentTarget
        onClick?.(event)
      }}
      className={cn(!asChild && 'sara-sheet__trigger', !asChild && a11yStyles.trigger, className)}
    />
  )
})
SheetTrigger.displayName = 'SheetTrigger'

export interface SheetContentProps extends DesktopProps {
  /** Short phone menus hug the content. Lists and forms have three heights. */
  mobileFit?: MobileDrawerProps['fit']
}

export const SheetContent = React.forwardRef<HTMLDivElement, SheetContentProps>(
  ({ mobileFit, ...props }, ref) => {
    const phone = useNarrowViewport()
    const state = React.useContext(SheetState)
    if (!phone || !state) return <DesktopSheetContent {...props} ref={ref} />
    if (!state.open) return null
    const { id, title, closeLabel, description, flush, children, onOpenAutoFocus, onCloseAutoFocus,
      onEscapeKeyDown, onTouchStart, onTouchEnd } = props
    return (
      <MobileDrawer
        open
        id={id ?? state.trigger.current?.getAttribute('aria-controls') ?? undefined}
        panelRef={ref}
        title={title}
        closeLabel={closeLabel}
        description={description}
        fit={mobileFit}
        flush={flush}
        onOpenChange={state.change}
        getReturnFocusTarget={() => state.trigger.current}
        onOpenAutoFocus={onOpenAutoFocus}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={onEscapeKeyDown}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
      >
        {children}
      </MobileDrawer>
    )
  }
)
SheetContent.displayName = 'SheetContent'

export interface SheetFooterProps
  extends React.HTMLAttributes<HTMLDivElement>, BasePrimitiveProps {}

export const SheetFooter = React.forwardRef<HTMLDivElement, SheetFooterProps>(
  ({ className, ...props }, ref) => (
    <div {...props} ref={ref} className={cn('sara-sheet__footer', className)} />
  )
)
SheetFooter.displayName = 'SheetFooter'
