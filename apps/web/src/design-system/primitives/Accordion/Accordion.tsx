'use client'

import * as AccordionPrimitive from '@radix-ui/react-accordion'
import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'
import styles from './Accordion.module.css'

type RadixAccordionProps = React.ComponentPropsWithoutRef<typeof AccordionPrimitive.Root>

/**
 * `line` (default): rows between hairlines. `card`: every item is one white card on the page (settings groups).
 * `plain`: no lines, no fill and no inset, for folds inside a card or a drawer.
 */
export type AccordionVariant = 'line' | 'card' | 'plain'

export type AccordionProps = RadixAccordionProps & BasePrimitiveProps & { variant?: AccordionVariant }

export const Accordion = React.forwardRef<
  React.ElementRef<typeof AccordionPrimitive.Root>,
  AccordionProps
>(({ className, 'data-testid': dataTestId, variant = 'line', ...props }, ref) => (
  <AccordionPrimitive.Root
    {...props}
    ref={ref}
    data-testid={dataTestId}
    data-variant={variant === 'line' ? undefined : variant}
    className={cn(styles.root, className)}
  />
))
Accordion.displayName = 'Accordion'

export interface AccordionItemProps
  extends
    BasePrimitiveProps,
    Omit<React.ComponentPropsWithoutRef<typeof AccordionPrimitive.Item>, 'className'> {}

export const AccordionItem = React.forwardRef<
  React.ElementRef<typeof AccordionPrimitive.Item>,
  AccordionItemProps
>(({ className, 'data-testid': dataTestId, ...props }, ref) => (
  <AccordionPrimitive.Item
    {...props}
    ref={ref}
    data-testid={dataTestId}
    className={cn(styles.item, className)}
  />
))
AccordionItem.displayName = 'AccordionItem'

export interface AccordionTriggerProps
  extends
    BasePrimitiveProps,
    Omit<React.ComponentPropsWithoutRef<typeof AccordionPrimitive.Trigger>, 'className'> {
  /** One quiet line under the title. */
  description?: React.ReactNode
  /** Badge or count at the end, before the chevron. Not interactive: it sits inside the trigger button. */
  aside?: React.ReactNode
}

export const AccordionTrigger = React.forwardRef<
  React.ElementRef<typeof AccordionPrimitive.Trigger>,
  AccordionTriggerProps
>(({ aside, className, children, 'data-testid': dataTestId, description, ...props }, ref) => (
  <AccordionPrimitive.Header className={styles.header}>
    <AccordionPrimitive.Trigger
      {...props}
      ref={ref}
      data-testid={dataTestId}
      data-described={description ? true : undefined}
      className={cn(styles.trigger, className)}
    >
      <span className={styles.triggerLabel}>{children}</span>
      {description ? <span className={styles.triggerDescription}>{description}</span> : null}
      {aside ? <span className={styles.triggerAside}>{aside}</span> : null}
      <span className={styles.triggerIcon} aria-hidden="true" data-state-shape="expanded:chevron">
        <SaraIcon name="action.expand" size="sm" decorative />
      </span>
    </AccordionPrimitive.Trigger>
  </AccordionPrimitive.Header>
))
AccordionTrigger.displayName = 'AccordionTrigger'

export interface AccordionContentProps
  extends
    BasePrimitiveProps,
    Omit<React.ComponentPropsWithoutRef<typeof AccordionPrimitive.Content>, 'className'> {
  contentClassName?: string
  /** Content edge to edge, no padding: rows, a table or a list with its own insets. */
  flush?: boolean
  /** The content of a closed item stays in the document (only not shown) instead of being taken out. */
  keepMounted?: boolean
}

export const AccordionContent = React.forwardRef<
  React.ElementRef<typeof AccordionPrimitive.Content>,
  AccordionContentProps
>(({ className, contentClassName, flush = false, keepMounted = false, children, 'data-testid': dataTestId, ...props }, ref) => (
  <AccordionPrimitive.Content
    {...(keepMounted ? { forceMount: true as const } : null)}
    {...props}
    data-keep-mounted={keepMounted || undefined}
    ref={ref}
    data-testid={dataTestId}
    className={cn(styles.content, className)}
  >
    <div className={cn(styles.contentInner, contentClassName)} data-flush={flush || undefined}>{children}</div>
  </AccordionPrimitive.Content>
))
AccordionContent.displayName = 'AccordionContent'
