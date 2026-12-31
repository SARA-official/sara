import Link from 'next/link'
import type { ReactNode } from 'react'

import { Button, PageHeader } from '@/design-system'

import styles from './admin.module.css'

interface AdminPageProps {
  title: ReactNode
  description?: ReactNode
  /** Short area name above the title. */
  eyebrow?: ReactNode
  actions?: ReactNode
  back?: { href: string; label: string }
  /** `wide` for tables, `detail` for one record, `narrow` for a form. */
  width?: 'wide' | 'detail' | 'narrow'
  children: ReactNode
}

/** One frame for every /admin page: the same inset as the shell, the canonical title, one gap between blocks. */
export function AdminPage({
  title,
  description,
  eyebrow,
  actions,
  back,
  width = 'wide',
  children,
}: AdminPageProps) {
  return (
    <main className={styles.page} data-width={width}>
      <div className={styles.heading}>
        {back ? (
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
              <Link href={back.href}>{back.label}</Link>
            </Button>
          </div>
        ) : null}
        {eyebrow ? <p className={styles.eyebrow}>{eyebrow}</p> : null}
        <PageHeader title={title} description={description} actions={actions} />
      </div>
      {children}
    </main>
  )
}
