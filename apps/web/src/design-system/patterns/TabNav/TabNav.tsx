import * as React from 'react'

import type { BasePrimitiveProps } from '../../primitives/_contract'
import { SaraIcon, type IconName } from '../../icons'
import { cn } from '../../utilities/cn'

import styles from './TabNav.module.css'

export interface TabNavItem {
  href: string
  label: React.ReactNode
  current?: boolean
  icon?: IconName
  /** Count or small badge after the label. */
  aside?: React.ReactNode
}

export interface TabNavProps extends BasePrimitiveProps {
  /** Accessible name of the navigation. */
  label: string
  items: readonly TabNavItem[]
  /** Link component, for example Next's `Link`. Default `a`. */
  as?: React.ElementType
}

/** A row of route tabs: links with the look of `Tabs variant="line"`. Views inside one page are `Tabs`. */
export function TabNav({ label, items, as: LinkComponent = 'a', className, 'data-testid': testId }: TabNavProps) {
  return (
    <nav aria-label={label} data-testid={testId} className={cn(styles.root, className)}>
      {items.map((item) => (
        <LinkComponent
          key={item.href}
          href={item.href}
          aria-current={item.current ? 'page' : undefined}
          className={styles.link}
        >
          {item.icon ? <SaraIcon name={item.icon} size="sm" decorative /> : null}
          {item.label}
          {item.aside !== undefined && item.aside !== null ? <span className={styles.aside}>{item.aside}</span> : null}
        </LinkComponent>
      ))}
    </nav>
  )
}
