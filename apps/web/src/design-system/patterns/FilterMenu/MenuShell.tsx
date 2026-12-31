'use client'

import * as React from 'react'

import type { IconName } from '../../icons'
import { Badge } from '../../primitives/Badge'
import { Button } from '../../primitives/Button'
import { Popover, PopoverContent, PopoverTrigger, type PopoverWidth } from '../../primitives/Popover'
import { Sheet, SheetContent } from '../../primitives/Sheet'
import type { BasePrimitiveProps } from '../../primitives/_contract'
import { cn } from '../../utilities/cn'
import { useNarrowViewport } from '../../utilities/useNarrowViewport'

import styles from './FilterMenu.module.css'

/** What `FilterMenu` and `SortMenu` share: the trigger, a popover on a wide screen, a bottom sheet on the phone. */
export interface MenuShellProps extends BasePrimitiveProps {
  /** Text of the trigger, for example "Filter" or the sorted field. */
  label: React.ReactNode
  /** Heading of the sheet and accessible name of the panel. */
  title: string
  /** Accessible name of the trigger when `label` alone does not say enough ("Sort: due date, ascending"). */
  triggerLabel?: string
  /** Hover text of the trigger, when the menu should say what it does ("Filter contacts"). The name stays the label. */
  triggerTitle?: string
  /** Name of the sheet's close control. */
  closeLabel: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
  disabled?: boolean
  /** A request runs; reported on the trigger, never used to hide it. */
  busy?: boolean
  /** On a narrow bar only the icon stays (`Button foldLabel`). */
  foldLabel?: boolean
  /** Replaces the toolbar trigger. The element gets the popover wiring and keeps its look. */
  trigger?: React.ReactElement
  /** `auto` (default): sheet under 768 px. `sheet` without a trigger when the phone footer opens it. */
  presentation?: 'auto' | 'popover' | 'sheet'
  /** False when another control opens the menu through `open`. */
  showTrigger?: boolean
  align?: 'start' | 'center' | 'end'
  width?: PopoverWidth
}

interface InternalMenuShellProps extends MenuShellProps {
  mobileFit?: 'content' | 'points'
  icon: IconName
  activeCount?: number
  /** Stays in view under the scrolling part. */
  footer?: React.ReactNode
  children: React.ReactNode
}

export function MenuShell({
  label,
  mobileFit,
  title,
  triggerLabel,
  triggerTitle,
  closeLabel,
  open: controlledOpen,
  onOpenChange,
  disabled = false,
  busy = false,
  foldLabel = false,
  trigger,
  presentation = 'auto',
  showTrigger = true,
  align = 'end',
  width,
  icon,
  activeCount = 0,
  footer,
  children,
  className,
  'data-testid': testId,
}: InternalMenuShellProps) {
  const narrow = useNarrowViewport()
  const [ownOpen, setOwnOpen] = React.useState(false)
  const triggerRef = React.useRef<HTMLButtonElement>(null)
  const open = controlledOpen ?? ownOpen
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setOwnOpen(next)
    onOpenChange?.(next)
  }
  const asSheet = presentation === 'sheet' || (presentation === 'auto' && narrow)

  const button = trigger ?? (
    <Button
      variant="ghost"
      appearance="toolbar"
      leadingIcon={icon}
      // A set filter stays readable: the count never folds away.
      foldLabel={foldLabel && activeCount === 0}
      disabled={disabled}
      aria-busy={busy || undefined}
      aria-label={triggerLabel}
      title={triggerTitle ?? triggerLabel ?? (typeof label === 'string' ? label : undefined)}
      data-testid={testId}
    >
      {label}
      {activeCount > 0 ? (
        <span className={styles.triggerCount}>
          <Badge aria-hidden={triggerLabel ? true : undefined} icon={false} size="xs" tone="success">
            {activeCount}
          </Badge>
        </span>
      ) : null}
    </Button>
  )

  const panel = (
    <div className={cn(styles.panel, className)} data-presentation={asSheet ? 'sheet' : 'popover'}>
      <div className={styles.scroll}>{children}</div>
      {footer ? <div className={styles.footer}>{footer}</div> : null}
    </div>
  )

  if (asSheet) {
    const element = button as React.ReactElement<{
      onClick?: React.MouseEventHandler<HTMLElement>
      ref?: React.Ref<HTMLButtonElement>
    }>
    return (
      <>
        {showTrigger
          ? React.cloneElement(element, {
              ref: triggerRef,
              'aria-haspopup': 'dialog',
              'aria-expanded': open,
              onClick: (event: React.MouseEvent<HTMLElement>) => {
                element.props.onClick?.(event)
                if (!event.defaultPrevented) setOpen(true)
              },
            } as React.Attributes)
          : null}
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent
            side="bottom"
            mobileFit={mobileFit}
            size="lg"
            title={title}
            closeLabel={closeLabel}
            flush
            onCloseAutoFocus={(event) => {
              if (!triggerRef.current) return
              event.preventDefault()
              triggerRef.current.focus()
            }}
          >
            {panel}
          </SheetContent>
        </Sheet>
      </>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {showTrigger ? <PopoverTrigger asChild>{button}</PopoverTrigger> : null}
      <PopoverContent align={align} aria-label={title} collisionPadding={16} flush sideOffset={6} width={width}>
        {panel}
      </PopoverContent>
    </Popover>
  )
}
