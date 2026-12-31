'use client'

import Link from 'next/link'
import { useContext } from 'react'
import { useTranslations } from 'next-intl'
import { SettingsWorkspaceContext } from '@/components/settings/SettingsLayout'

import {
  EffectiveUploadLimitsCard,
  UploadQuotaUsageCard,
} from '@/components/settings/upload-limits'
import { GuestSettings } from '@/components/settings/GuestSettings'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import { SettingsPageFrame } from '@/components/settings/shared/SettingsPageFrame'
import { TodayPreparationSettings } from '@/components/settings/TodayPreparationSettings'
import { OwnIdentitySection } from '@/components/settings/workspace-identity/OwnIdentitySection'
import { AIUsageAccountingPanel } from '@/components/usage'
import { Card, SaraIcon } from '@/design-system'

import styles from './page.module.css'

export default function WorkspaceSettingsPage() {
  const t = useTranslations('settings.workspacePage')
  const { isWorkspaceAdmin, roleLabel } = useContext(SettingsWorkspaceContext)

  const policyLinks = [
    {
      href: '/settings/modules',
      title: t('links.modules.title'),
      description: t('links.modules.description'),
      icon: 'entity.package',
    },
    {
      href: '/settings/integrations',
      title: t('links.integrations.title'),
      description: t('links.integrations.description'),
      icon: 'entity.integration',
    },
  ] as const

  return (
    <SettingsPageFrame title={t('title')} description={t('description')}>
      <OwnIdentitySection />

      {isWorkspaceAdmin ? (
        <>
          <GuestSettings />
          <TodayPreparationSettings />
        </>
      ) : null}

      <section className={styles.usage} aria-label={t('usageAriaLabel')}>
        <EffectiveUploadLimitsCard />
        <UploadQuotaUsageCard />
      </section>

      {isWorkspaceAdmin ? <AIUsageAccountingPanel scope="tenant" /> : null}

      <SettingsGroup padded title={t('policyOwnersTitle')}>
        <div className={styles.links}>
          {roleLabel ? (
            <Card className={styles.linkCard}>
              <span className={styles.linkIcon}>
                <SaraIcon name="navigation.approvals" size="md" decorative />
              </span>
              <h3 className={styles.linkTitle}>{t('links.roles.title')}</h3>
              <p className={styles.linkText}>{roleLabel}</p>
            </Card>
          ) : null}
          {policyLinks.filter((item) => item.href !== '/settings/modules' || isWorkspaceAdmin).map((item) => (
            <Link key={item.href} href={item.href} className={styles.link}>
              <Card className={styles.linkCard}>
                <span className={styles.linkIcon}>
                  <SaraIcon name={item.icon} size="md" decorative />
                </span>
                <h3 className={styles.linkTitle}>{item.title}</h3>
                <p className={styles.linkText}>{item.description}</p>
              </Card>
            </Link>
          ))}
        </div>
      </SettingsGroup>
    </SettingsPageFrame>
  )
}
