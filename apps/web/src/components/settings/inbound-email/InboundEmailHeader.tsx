'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'

import { TabNav } from '@/design-system'

import { SettingsPageFrame } from '../shared/SettingsPageFrame'
import styles from './inbound-email.module.css'
import { SETTINGS_INBOUND_EMAIL_NAMESPACE } from './messages'

const TABS = [
  { href: '/settings/inbound-email', key: 'nav.overview' },
  { href: '/settings/inbound-email/rules', key: 'nav.rules' },
  { href: '/settings/inbound-email/expert', key: 'nav.expert' },
] as const

/**
 * Shared frame of the inbound email settings routes: title, who the rules apply to, and the links
 * between Overview, Rules and Expert settings. Kept in one place so these routes and the
 * explanation view cannot drift apart in wording, structure or width.
 */
export function InboundEmailHeader({
  active,
  children,
}: {
  active: 'overview' | 'rules' | 'expert'
  children?: ReactNode
}) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  const activeHref =
    active === 'rules'
      ? '/settings/inbound-email/rules'
      : active === 'expert'
        ? '/settings/inbound-email/expert'
        : '/settings/inbound-email'

  return (
    <SettingsPageFrame
      title={t('title')}
      description={
        <>
          <span className={styles.frameLine}>{t('subtitle')}</span>
          <span className={styles.frameLine}>{t('ownership')}</span>
        </>
      }
    >
      <TabNav
        label={t('title')}
        as={Link}
        items={TABS.map((tab) => ({
          href: tab.href,
          label: t(tab.key),
          current: tab.href === activeHref,
        }))}
      />
      {children}
    </SettingsPageFrame>
  )
}
