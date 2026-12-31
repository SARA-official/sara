'use client'

import * as ScrollAreaPrimitive from '@radix-ui/react-scroll-area'
import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'
import styles from './ScrollArea.module.css'

type RadixRootProps = React.ComponentPropsWithoutRef<typeof ScrollAreaPrimitive.Root>
type RadixViewportProps = React.ComponentPropsWithoutRef<typeof ScrollAreaPrimitive.Viewport>
type RadixScrollbarProps = React.ComponentPropsWithoutRef<typeof ScrollAreaPrimitive.Scrollbar>

export type ScrollAreaOrientation = 'vertical' | 'horizontal' | 'both'

export interface ScrollAreaProps extends BasePrimitiveProps, Omit<RadixRootProps, 'className'> {
  orientation?: ScrollAreaOrientation
  viewportClassName?: string
  viewportProps?: Omit<RadixViewportProps, 'children' | 'className'>
  viewportRef?: React.Ref<React.ElementRef<typeof ScrollAreaPrimitive.Viewport>>
  scrollbarClassName?: string
  /**
   * Overlay scrollbar that is painted only while the content is being scrolled (or the pointer is on
   * the bar) and fades out afterwards. It has no track and takes no layout width.
   */
  quiet?: boolean
}

export interface ScrollAreaScrollbarProps
  extends BasePrimitiveProps, Omit<RadixScrollbarProps, 'className'> {}

export const ScrollAreaScrollbar = React.forwardRef<
  React.ElementRef<typeof ScrollAreaPrimitive.Scrollbar>,
  ScrollAreaScrollbarProps
>(({ className, orientation = 'vertical', 'data-testid': dataTestId, ...props }, ref) => (
  <ScrollAreaPrimitive.Scrollbar
    {...props}
    ref={ref}
    orientation={orientation}
    data-testid={dataTestId}
    className={cn(styles.scrollbar, styles[orientation], className)}
  >
    <ScrollAreaPrimitive.Thumb className={styles.thumb} />
  </ScrollAreaPrimitive.Scrollbar>
))
ScrollAreaScrollbar.displayName = 'ScrollAreaScrollbar'

export const ScrollArea = React.forwardRef<
  React.ElementRef<typeof ScrollAreaPrimitive.Root>,
  ScrollAreaProps
>(
  (
    {
      className,
      children,
      orientation = 'vertical',
      viewportClassName,
      viewportProps,
      viewportRef,
      scrollbarClassName,
      quiet = false,
      'data-testid': dataTestId,
      ...props
    },
    ref
  ) => {
    const resolvedScrollbarClassName = cn(quiet && styles.quiet, scrollbarClassName)
    const { tabIndex = 0, ...resolvedViewportProps } = viewportProps ?? {}
    const [canMeasureScrollbar, setCanMeasureScrollbar] = React.useState<boolean | null>(null)

    React.useEffect(() => {
      setCanMeasureScrollbar(typeof ResizeObserver === 'function')
    }, [])

    return (
      <ScrollAreaPrimitive.Root
        {...(quiet ? { type: 'scroll' as const, scrollHideDelay: 800 } : null)}
        {...props}
        ref={ref}
        data-orientation={orientation}
        data-testid={dataTestId}
        className={cn(styles.root, className)}
      >
        <ScrollAreaPrimitive.Viewport
          {...resolvedViewportProps}
          ref={viewportRef}
          tabIndex={tabIndex}
          style={
            canMeasureScrollbar === false
              ? {
                  ...resolvedViewportProps.style,
                  overflowX:
                    orientation === 'horizontal' || orientation === 'both' ? 'auto' : 'hidden',
                  overflowY:
                    orientation === 'vertical' || orientation === 'both' ? 'auto' : 'hidden',
                }
              : resolvedViewportProps.style
          }
          className={cn(
            styles.viewport,
            canMeasureScrollbar === false && styles.nativeFallback,
            quiet && orientation === 'vertical' && styles.fitWidth,
            viewportClassName
          )}
        >
          {children}
        </ScrollAreaPrimitive.Viewport>
        {canMeasureScrollbar && (orientation === 'vertical' || orientation === 'both') ? (
          <ScrollAreaScrollbar orientation="vertical" className={resolvedScrollbarClassName} />
        ) : null}
        {canMeasureScrollbar && (orientation === 'horizontal' || orientation === 'both') ? (
          <ScrollAreaScrollbar orientation="horizontal" className={resolvedScrollbarClassName} />
        ) : null}
        {canMeasureScrollbar && orientation === 'both' ? (
          <ScrollAreaPrimitive.Corner className={styles.corner} />
        ) : null}
      </ScrollAreaPrimitive.Root>
    )
  }
)
ScrollArea.displayName = 'ScrollArea'
