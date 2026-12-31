'use client'

import { useTranslations } from 'next-intl'
import * as React from 'react'

import { DrawerHeader, MobileDrawer } from '@/design-system'

import styles from './EmailsPhoneDetailSheet.module.css'

export interface EmailsPhoneDetailSheetProps {
  onClose: () => void
  /** The reading pane (DetailPane). Its own aside is the one scroll container. */
  children: React.ReactNode
}

export function EmailsPhoneDetailSheet({ onClose, children }: EmailsPhoneDetailSheetProps) {
  const t = useTranslations('email.readingV2')
  const title = t('drawerLabel')
  return (
    <MobileDrawer
      open
      title={title}
      edgeToEdge
      resizeLabel={t('resizeDrawer')}
      onOpenChange={(open) => { if (!open) onClose() }}
      header={<DrawerHeader title={title} closeLabel={t('closeReader')} onClose={onClose} />}
    >
      <div className={styles.body}>{children}</div>
    </MobileDrawer>
  )
}
