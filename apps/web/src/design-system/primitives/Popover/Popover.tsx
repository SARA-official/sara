'use client'

import * as PopoverPrimitive from '@radix-ui/react-popover'
import * as React from 'react'

import { cn } from '../../utilities/cn'
import { useNarrowViewport } from '../../utilities/useNarrowViewport'
import type { BasePrimitiveProps } from '../_contract'

import './Popover.css'
import a11yStyles from './Popover.a11y.module.css'

export function Popover(props: React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Root>) {
  return <PopoverPrimitive.Root modal {...props} />
}

export const PopoverAnchor = PopoverPrimitive.Anchor
export const PopoverClose = PopoverPrimitive.Close

export interface PopoverTriggerProps extends React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Trigger> {
  /**
   * The trigger owns no frame, size or padding. Wrapping a Button (`asChild`) gives it the Button's whole look
   * (variant, size, tone, border). A plain, unwrapped `framed` trigger only keeps the 44 px accessibility floor;
   * `bare` adds nothing at all.
   */
  appearance?: 'framed' | 'bare'
}

export const PopoverTrigger = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Trigger>,
  PopoverTriggerProps
>(({ appearance = 'framed', asChild, className, ...props }, ref) => (
  <PopoverPrimitive.Trigger
    {...props}
    asChild={asChild}
    ref={ref}
    data-trigger-appearance={appearance === 'bare' ? 'bare' : undefined}
    className={cn('sara-popover__trigger', appearance === 'bare' || asChild ? undefined : a11yStyles.trigger, className)}
  />
))
PopoverTrigger.displayName = 'PopoverTrigger'

export interface PopoverContentProps
  extends React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>, BasePrimitiveProps {
  portalled?: boolean
  /** No inner padding: the content (a Command list, for example) draws its own insets edge to edge. */
  flush?: boolean
  /**
   * Panel width (2026-12-03, Boards v7). `peek` (default) is the 412 px reading panel. The dense desktop menus
   * of the v7 design use a named step: `2xs` 220, `xs` 240, `sm` 250, `md` 270, `lg` 290, `xl` 320,
   * `2xl` 400 px. Every step is still capped at the viewport minus 16 px per side.
   */
  width?: PopoverWidth
  /** `compact` (2026-12-03): 6 px inner padding, the inset of the v7 menu popovers. Default keeps 16 px. */
  inset?: 'default' | 'compact'
}

export type PopoverWidth = 'peek' | '2xs' | 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl'

export const PopoverContent = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  PopoverContentProps
>(({ portalled = true, flush = false, width = 'peek', inset = 'default', className, align = 'center', collisionPadding, ...props }, ref) => {
  const narrow = useNarrowViewport()
  const [node, setNode] = React.useState<React.ElementRef<typeof PopoverPrimitive.Content> | null>(null)
  const setContentRef = React.useCallback((content: React.ElementRef<typeof PopoverPrimitive.Content> | null) => {
    setNode(content)
    if (typeof ref === 'function') ref(content)
    else if (ref) ref.current = content
  }, [ref])

  React.useEffect(() => {
    if (!node) return
    // Modal Radix blocks body pointer events. WebKit needs a click listener on the HTML gutter
    // to emit the native click that completes Radix's deferred touch outside-interaction.
    // Leave cancellation, controlled state, Escape and focus restoration with Radix.
    const root = node.ownerDocument.documentElement
    const allowOutsideClick = () => undefined
    root.addEventListener('click', allowOutsideClick)
    return () => root.removeEventListener('click', allowOutsideClick)
  }, [node])

  const content = (
    <PopoverPrimitive.Content
      {...props}
      ref={setContentRef}
      align={align}
      // Never flush to the window edge: the same 16 px gutter as the width cap on a phone, 8 px on a wide screen.
      collisionPadding={collisionPadding ?? (narrow ? 16 : 8)}
      data-flush={flush || undefined}
      data-width={width === 'peek' ? undefined : width}
      data-inset={inset === 'compact' ? 'compact' : undefined}
      className={cn('sara-popover__content', className)}
    />
  )

  return portalled ? <PopoverPrimitive.Portal>{content}</PopoverPrimitive.Portal> : content
})
PopoverContent.displayName = 'PopoverContent'

export const PopoverArrow = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Arrow>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Arrow>
>(({ className, ...props }, ref) => (
  <PopoverPrimitive.Arrow {...props} ref={ref} className={cn('sara-popover__arrow', className)} />
))
PopoverArrow.displayName = 'PopoverArrow'
