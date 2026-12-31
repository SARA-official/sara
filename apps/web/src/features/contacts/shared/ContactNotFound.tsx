'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button, EmptyState } from '@/design-system'
import styles from './not-found.module.css'

/**
 * The one "this contact is not here" state, for the route's not-found boundary and for a detail
 * read Core answered with 404. Core answers 404 alike for an ID that never existed, a contact
 * deleted permanently and one outside this workspace, so the sentence names all three.
 */
export function ContactNotFound({ returnHref = '/contacts' }: { returnHref?: string }) {
  const t = useTranslations('crm.contactsV2.notFound')
  return (
    <section className={styles.notFound} aria-label={t('title')}>
      <EmptyState
        state="empty"
        presentation="first-use"
        icon="entity.contact"
        title={t('title')}
        description={t('body')}
        action={
          <Button asChild variant="neutral" size="sm" leadingIcon="navigation.back">
            <Link href={returnHref}>{t('back')}</Link>
          </Button>
        }
      />
    </section>
  )
}
