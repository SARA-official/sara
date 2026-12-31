import Link from 'next/link'
import type { ReactNode } from 'react'

import { Button, PageHeader, TabNav } from '@/design-system'

import styles from './dashboard.module.css'

interface DashboardFrameProps {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  /** Where the page belongs, one quiet line above the title. */
  trail?: ReactNode
  /** Back link above the title of a detail page. */
  backHref?: string
  /** Section links under the title. */
  navigation?: ReactNode
  width?: 'wide' | 'detail'
  children: ReactNode
}

/** One frame for the operations dashboards: the canonical title, one page inset, one gap between blocks. */
export function DashboardFrame({
  title,
  description,
  actions,
  trail,
  backHref,
  navigation,
  width = 'wide',
  children,
}: DashboardFrameProps) {
  return (
    <div className={styles.page} data-width={width}>
      <div className={styles.heading}>
        {backHref ? (
          <div>
            <Button
              asChild
              variant="ghost"
              appearance="link"
              tone="accent"
              flush
              size="sm"
              leadingIcon="navigation.back"
            >
              <Link href={backHref}>Back</Link>
            </Button>
          </div>
        ) : null}
        {trail ? <p className={styles.meta}>{trail}</p> : null}
        <PageHeader title={title} description={description} actions={actions} />
        {navigation}
      </div>
      {children}
    </div>
  )
}

export function DashboardNavigation({
  label,
  items,
  activeHref,
}: {
  label: string
  items: ReadonlyArray<{ href: string; label: string }>
  activeHref: string
}) {
  return (
    <TabNav
      label={label}
      as={Link}
      items={items.map((item) => ({ ...item, current: item.href === activeHref }))}
    />
  )
}
