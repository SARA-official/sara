'use client'

import * as TabsPrimitive from '@radix-ui/react-tabs'
import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

import type { IconName } from '../../icons'
import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import { keepInList, revealInList } from '../../utilities/revealInList'
import type { BasePrimitiveProps } from '../_contract'
import styles from './Tabs.module.css'

const tabTriggerVariants = cva(styles.trigger, {
  variants: {
    variant: {
      line: styles.variantLine,
      enclosed: styles.variantEnclosed,
    },
    size: {
      xs: styles.sizeXs,
      sm: styles.sizeSm,
      md: styles.sizeMd,
      lg: styles.sizeLg,
    },
  },
  defaultVariants: {
    variant: 'line',
    size: 'md',
  },
})

type TabsVariant = NonNullable<VariantProps<typeof tabTriggerVariants>['variant']>
type TabsSize = NonNullable<VariantProps<typeof tabTriggerVariants>['size']>
type TabsActivationMode = NonNullable<
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Root>['activationMode']
>

interface TabsContextValue {
  activationMode: TabsActivationMode
  selectedValue: string | undefined
  size: TabsSize
  variant: TabsVariant
}

const TabsContext = React.createContext<TabsContextValue>({
  activationMode: 'automatic',
  selectedValue: undefined,
  size: 'md',
  variant: 'line',
})

type RadixTabsProps = React.ComponentPropsWithoutRef<typeof TabsPrimitive.Root>

export interface TabsProps
  extends BasePrimitiveProps, Omit<RadixTabsProps, 'className' | 'onValueChange'> {
  onValueChange?: (value: string) => void
  size?: TabsSize
  variant?: TabsVariant
}

export const Tabs = React.forwardRef<React.ElementRef<typeof TabsPrimitive.Root>, TabsProps>(
  (
    {
      activationMode = 'automatic',
      className,
      defaultValue,
      onValueChange,
      size = 'md',
      value,
      variant = 'line',
      ...props
    },
    ref
  ) => {
    const [uncontrolledValue, setUncontrolledValue] = React.useState(defaultValue)
    const selectedValue = value ?? uncontrolledValue
    const context = React.useMemo(
      () => ({ activationMode, selectedValue, size, variant }),
      [activationMode, selectedValue, size, variant]
    )

    return (
      <TabsContext.Provider value={context}>
        <TabsPrimitive.Root
          {...props}
          ref={ref}
          activationMode={activationMode}
          defaultValue={value === undefined ? defaultValue : undefined}
          value={value}
          data-size={size}
          data-variant={variant}
          className={cn(styles.root, className)}
          onValueChange={(nextValue) => {
            if (value === undefined) setUncontrolledValue(nextValue)
            onValueChange?.(nextValue)
          }}
        />
      </TabsContext.Provider>
    )
  }
)

Tabs.displayName = 'Tabs'

export interface TabsListProps
  extends
    BasePrimitiveProps,
    Omit<React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>, 'className'> {}

export const TabsList = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.List>,
  TabsListProps
>(({ className, ...props }, ref) => {
  const { variant } = React.useContext(TabsContext)

  return (
    <TabsPrimitive.List
      {...props}
      ref={ref}
      className={cn(
        styles.list,
        variant === 'enclosed' ? styles.listEnclosed : styles.listLine,
        className
      )}
    />
  )
})

TabsList.displayName = 'TabsList'

export interface TabsTriggerProps
  extends
    BasePrimitiveProps,
    Omit<React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>, 'className'> {
  /** Leading glyph, one step before the label. */
  icon?: IconName
}

export const TabsTrigger = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Trigger>,
  TabsTriggerProps
>(({ children, className, icon, onFocus, tabIndex, value, ...props }, forwardedRef) => {
  const { activationMode, selectedValue, size, variant } = React.useContext(TabsContext)
  const localRef = React.useRef<React.ElementRef<typeof TabsPrimitive.Trigger>>(null)
  const setRef = React.useCallback(
    (node: React.ElementRef<typeof TabsPrimitive.Trigger> | null) => {
      localRef.current = node
      if (typeof forwardedRef === 'function') forwardedRef(node)
      else if (forwardedRef) forwardedRef.current = node
    },
    [forwardedRef]
  )

  const revealTrigger = React.useCallback(() => {
    revealInList(localRef.current?.closest<HTMLElement>('[role="tablist"]'), localRef.current)
  }, [])
  const tabIndexProps =
    tabIndex !== undefined
      ? { tabIndex }
      : activationMode === 'automatic' && selectedValue === value
        ? { tabIndex: 0 }
        : {}

  React.useEffect(() => {
    if (selectedValue !== value) return
    return keepInList(localRef.current?.closest<HTMLElement>('[role="tablist"]'), localRef.current)
  }, [selectedValue, value])

  return (
    <TabsPrimitive.Trigger
      {...props}
      {...tabIndexProps}
      ref={setRef}
      value={value}
      className={cn(tabTriggerVariants({ size, variant }), className)}
      onFocus={(event) => {
        revealTrigger()
        onFocus?.(event)
      }}
    >
      {icon ? (
        <span className={styles.triggerIcon}>
          <SaraIcon name={icon} size="sm" decorative />
        </span>
      ) : null}
      <span className={styles.triggerContent}>
        <span className={styles.triggerWidthReservation} aria-hidden="true">
          {children}
        </span>
        <span className={styles.triggerLabel}>{children}</span>
      </span>
    </TabsPrimitive.Trigger>
  )
})

TabsTrigger.displayName = 'TabsTrigger'

export interface TabsContentProps
  extends
    BasePrimitiveProps,
    Omit<React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>, 'className'> {}

export const TabsContent = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Content>,
  TabsContentProps
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content {...props} ref={ref} className={cn(styles.content, className)} />
))

TabsContent.displayName = 'TabsContent'

export { tabTriggerVariants }
