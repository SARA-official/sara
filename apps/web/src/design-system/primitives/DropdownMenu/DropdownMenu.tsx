'use client'

import * as DropdownPrimitive from '@radix-ui/react-dropdown-menu'
import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import type { IconName } from '../../icons/icon-types'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps, PrimitiveVariant } from '../_contract'

import './DropdownMenu.css'
import a11yStyles from './DropdownMenu.a11y.module.css'

export const DropdownMenu = DropdownPrimitive.Root
export const DropdownMenuGroup = DropdownPrimitive.Group
export const DropdownMenuPortal = DropdownPrimitive.Portal

interface DropdownMenuSubContextValue {
  close: () => void
  triggerRef: React.MutableRefObject<React.ElementRef<typeof DropdownPrimitive.SubTrigger> | null>
}

const DropdownMenuSubContext = React.createContext<DropdownMenuSubContextValue | null>(null)

export function DropdownMenuSub({
  open,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentPropsWithoutRef<typeof DropdownPrimitive.Sub>) {
  const [internalOpen, setInternalOpen] = React.useState(defaultOpen)
  const triggerRef = React.useRef<React.ElementRef<typeof DropdownPrimitive.SubTrigger>>(null)
  const resolvedOpen = open ?? internalOpen
  const setOpen = React.useCallback(
    (nextOpen: boolean) => {
      if (open === undefined) setInternalOpen(nextOpen)
      onOpenChange?.(nextOpen)
    },
    [onOpenChange, open]
  )
  const context = React.useMemo<DropdownMenuSubContextValue>(
    () => ({ close: () => setOpen(false), triggerRef }),
    [setOpen]
  )

  return (
    <DropdownMenuSubContext.Provider value={context}>
      <DropdownPrimitive.Sub {...props} open={resolvedOpen} onOpenChange={setOpen} />
    </DropdownMenuSubContext.Provider>
  )
}

/**
 * How the trigger draws itself.
 *
 * `default` is the outlined control the primitive has always been. `ghost` is for a trigger that
 * lives inside a list rather than beside one — a section heading that opens a scope menu, a row's
 * own action — where an outline would draw a box around something that is not a box. It is a real
 * prop rather than a caller stylesheet because the trigger's border is painted by this primitive's
 * own global rule: a CSS module class of equal specificity that arrives earlier in the cascade
 * loses to it silently, which is exactly how the drawer ended up full of frames.
 */
export type DropdownMenuTriggerVariant = 'default' | 'ghost'

export const DropdownMenuTrigger = React.forwardRef<
  React.ElementRef<typeof DropdownPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof DropdownPrimitive.Trigger> & {
    variant?: DropdownMenuTriggerVariant
    /** A trigger wrapping a Button (`asChild`) takes the Button's whole look and size; `bare` also drops the 44 px floor of a plain trigger. */
    appearance?: 'framed' | 'bare'
  }
>(({ asChild, className, variant = 'default', appearance = 'framed', ...props }, ref) => (
  <DropdownPrimitive.Trigger
    {...props}
    asChild={asChild}
    ref={ref}
    data-trigger-appearance={appearance === 'bare' ? 'bare' : undefined}
    className={cn(
      'sara-dropdown-menu__trigger',
      variant === 'ghost' && 'sara-dropdown-menu__trigger--ghost',
      appearance === 'bare' || asChild ? undefined : a11yStyles.trigger,
      className
    )}
  />
))
DropdownMenuTrigger.displayName = 'DropdownMenuTrigger'

const itemVariants = cva('sara-dropdown-menu__item', {
  variants: {
    variant: {
      primary: 'sara-dropdown-menu__item--primary',
      secondary: 'sara-dropdown-menu__item--secondary',
      ghost: 'sara-dropdown-menu__item--ghost',
      danger: 'sara-dropdown-menu__item--danger',
    } satisfies Record<PrimitiveVariant, string>,
  },
  defaultVariants: {
    variant: 'primary',
  },
})

/**
 * Row density of a menu (2026-12-03, Boards v7). `compact` draws the dense desktop rows of the v7 design:
 * 7/9 px padding, 9 px gap, 8 px radius, 12.5 px regular text, 14 px icons, about 30 px tall, a quiet hover
 * fill and a 6 px panel inset. On a coarse pointer every row keeps the 44 px touch target.
 */
export type DropdownMenuDensity = 'default' | 'compact'

/** Named panel width, the same steps as `PopoverContent` (`2xs` 220 to `2xl` 400 px). Default follows the rows. */
export type DropdownMenuWidth = 'auto' | '2xs' | 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl'

export interface DropdownMenuContentProps
  extends React.ComponentPropsWithoutRef<typeof DropdownPrimitive.Content>, BasePrimitiveProps {
  density?: DropdownMenuDensity
  width?: DropdownMenuWidth
}

export const DropdownMenuContent = React.forwardRef<
  React.ElementRef<typeof DropdownPrimitive.Content>,
  DropdownMenuContentProps
>(({ className, density = 'default', width = 'auto', onInteractOutside, ...props }, ref) => {
  const contentRef = React.useRef<React.ElementRef<typeof DropdownPrimitive.Content>>(null)
  const setContentRef = React.useCallback(
    (node: React.ElementRef<typeof DropdownPrimitive.Content> | null) => {
      contentRef.current = node
      if (typeof ref === 'function') return ref(node)
      if (ref) ref.current = node
    },
    [ref]
  )

  return (
    <DropdownPrimitive.Portal>
      <DropdownPrimitive.Content
        {...props}
        ref={setContentRef}
        data-row-density={density === 'compact' ? 'compact' : undefined}
        data-width={width === 'auto' ? undefined : width}
        className={cn('sara-dropdown-menu__content', className)}
        onInteractOutside={(event) => {
          onInteractOutside?.(event)
          // Radix defers touch outside-dismiss until click. The opening tap's click still
          // targets this menu's trigger, which must not dismiss the menu it just opened.
          const target = event.detail.originalEvent.target
          const trigger =
            target instanceof Element ? target.closest('[aria-haspopup="menu"]') : null
          const contentId = contentRef.current?.id
          if (contentId && trigger?.getAttribute('aria-controls') === contentId) {
            event.preventDefault()
          }
        }}
      />
    </DropdownPrimitive.Portal>
  )
})
DropdownMenuContent.displayName = 'DropdownMenuContent'

export interface DropdownMenuItemProps
  extends
    React.ComponentPropsWithoutRef<typeof DropdownPrimitive.Item>,
    BasePrimitiveProps,
    VariantProps<typeof itemVariants> {
  icon?: IconName
  description?: string
}

export const DropdownMenuItem = React.forwardRef<
  React.ElementRef<typeof DropdownPrimitive.Item>,
  DropdownMenuItemProps
>(({
  className,
  variant = 'primary',
  icon,
  description,
  children,
  'aria-describedby': ariaDescribedBy,
  'aria-labelledby': ariaLabelledBy,
  textValue,
  ...props
}, ref) => {
  const leadingIcon = icon ?? (variant === 'danger' ? 'action.delete' : undefined)
  const id = React.useId()
  const labelId = `${id}-label`
  const descriptionId = `${id}-description`

  return (
    <DropdownPrimitive.Item
      {...props}
      ref={ref}
      className={cn(itemVariants({ variant }), a11yStyles.item, className)}
      aria-labelledby={ariaLabelledBy ?? (description && !props['aria-label'] ? labelId : undefined)}
      aria-describedby={
        description ? [ariaDescribedBy, descriptionId].filter(Boolean).join(' ') : ariaDescribedBy
      }
      textValue={textValue ?? (description && typeof children === 'string' ? children : undefined)}
    >
      {leadingIcon ? (
        <span
          className="sara-dropdown-menu__item-icon"
          data-state-icon={variant === 'danger' ? 'danger:leading-icon' : undefined}
        >
          <SaraIcon name={leadingIcon} size="md" decorative />
        </span>
      ) : null}
      <span className="sara-dropdown-menu__item-label">
        {description ? (
          <>
            <span id={labelId}>{children}</span>
            <span id={descriptionId} data-menu-description="">
              {description}
            </span>
          </>
        ) : children}
      </span>
    </DropdownPrimitive.Item>
  )
})
DropdownMenuItem.displayName = 'DropdownMenuItem'

export const DropdownMenuLabel = React.forwardRef<
  React.ElementRef<typeof DropdownPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof DropdownPrimitive.Label>
>(({ className, ...props }, ref) => (
  <DropdownPrimitive.Label
    {...props}
    ref={ref}
    className={cn('sara-dropdown-menu__label', className)}
  />
))
DropdownMenuLabel.displayName = 'DropdownMenuLabel'

export const DropdownMenuSeparator = React.forwardRef<
  React.ElementRef<typeof DropdownPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof DropdownPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <DropdownPrimitive.Separator
    {...props}
    ref={ref}
    className={cn('sara-dropdown-menu__separator', className)}
  />
))
DropdownMenuSeparator.displayName = 'DropdownMenuSeparator'

export const DropdownMenuSubTrigger = React.forwardRef<
  React.ElementRef<typeof DropdownPrimitive.SubTrigger>,
  React.ComponentPropsWithoutRef<typeof DropdownPrimitive.SubTrigger> & {
    /** Same leading icon column as `DropdownMenuItem`. */
    icon?: IconName
  }
>(({ className, children, icon, ...props }, ref) => {
  const context = React.useContext(DropdownMenuSubContext)
  const composedRef = React.useCallback(
    (node: React.ElementRef<typeof DropdownPrimitive.SubTrigger> | null) => {
      if (context) context.triggerRef.current = node
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [context, ref]
  )

  return (
    <DropdownPrimitive.SubTrigger
      {...props}
      ref={composedRef}
      className={cn(
        'sara-dropdown-menu__item sara-dropdown-menu__sub-trigger',
        a11yStyles.item,
        className
      )}
    >
      {icon ? (
        <span className="sara-dropdown-menu__item-icon">
          <SaraIcon name={icon} size="md" decorative />
        </span>
      ) : null}
      <span className="sara-dropdown-menu__item-label">{children}</span>
      <SaraIcon name="action.collapse" size="sm" decorative />
    </DropdownPrimitive.SubTrigger>
  )
})
DropdownMenuSubTrigger.displayName = 'DropdownMenuSubTrigger'

export interface DropdownMenuSubContentProps
  extends React.ComponentPropsWithoutRef<typeof DropdownPrimitive.SubContent> {
  /** Same as `DropdownMenuContent`'s `density`; a submenu does not inherit it (it is portalled). */
  density?: DropdownMenuDensity
  width?: DropdownMenuWidth
}

export const DropdownMenuSubContent = React.forwardRef<
  React.ElementRef<typeof DropdownPrimitive.SubContent>,
  DropdownMenuSubContentProps
>(({ className, density = 'default', width = 'auto', onEscapeKeyDown, ...props }, ref) => {
  const context = React.useContext(DropdownMenuSubContext)

  return (
    <DropdownPrimitive.Portal>
      <DropdownPrimitive.SubContent
        {...props}
        ref={ref}
        data-row-density={density === 'compact' ? 'compact' : undefined}
        data-width={width === 'auto' ? undefined : width}
        className={cn('sara-dropdown-menu__content', className)}
        onEscapeKeyDown={(event) => {
          onEscapeKeyDown?.(event)
          if (event.defaultPrevented || !context) return
          event.preventDefault()
          context.close()
          queueMicrotask(() => context.triggerRef.current?.focus())
        }}
      />
    </DropdownPrimitive.Portal>
  )
})
DropdownMenuSubContent.displayName = 'DropdownMenuSubContent'
