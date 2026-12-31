'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'

import { Button, EmptyState } from '@/design-system'
import type { IconName } from '@/design-system'

import styles from './route-state.module.css'

export interface RouteNotFoundProps {
  /** The texts below `common.routeState`. */
  copy: 'notFound' | 'companyNotFound' | 'employeeNotFound' | 'projectNotFound' | 'helpNotFound'
  icon: IconName
  /** Where the one link leads: the list the record would be in. */
  backHref: string
}

/** What a `not-found.tsx` draws, the same form as `ContactNotFound`. The sentence names every reason, because Core answers 404 to all of them alike. */
export function RouteNotFound({ copy, icon, backHref }: RouteNotFoundProps) {
  const t = useTranslations('common.routeState')
  return (
    <section className={styles.notFound} aria-label={t(`${copy}.title`)}>
      <EmptyState
        state="empty"
        presentation="first-use"
        icon={icon}
        title={t(`${copy}.title`)}
        description={t(`${copy}.body`)}
        action={
          <Button asChild variant="neutral" size="sm" leadingIcon="navigation.back">
            <Link href={backHref}>{t(`${copy}.back`)}</Link>
          </Button>
        }
      />
    </section>
  )
}
