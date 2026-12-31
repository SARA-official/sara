import type { ReactNode } from 'react'

import { PageHeader, cn } from '@/design-system'

import styles from './SectionHeader.module.css'

interface SectionHeaderProps {
  title: string
  description: string
  /** Content under the header (filters, metrics). Plain buttons belong into `actions`. */
  children?: ReactNode
  /** Page level buttons, at the right edge on desktop and below the title on the phone. */
  actions?: ReactNode
  className?: string
  /** The title of the page itself (h1). Without it the title is a section heading (h2). */
  desktopPageTitle?: boolean
}

/** Title block of the settings and operations pages: a thin wrapper on the canonical PageHeader. */
export function SectionHeader({
  title,
  description,
  children,
  actions,
  className,
  desktopPageTitle = false,
}: SectionHeaderProps) {
  return (
    <div className={cn(styles.root, className)}>
      <PageHeader
        as={desktopPageTitle ? 'h1' : 'h2'}
        title={title}
        description={description}
        actions={actions}
      />
      {children}
    </div>
  )
}
