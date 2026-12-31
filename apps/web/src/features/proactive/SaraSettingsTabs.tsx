'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { cn } from '@/design-system'
import styles from './ProactiveScreen.module.css'

export function SaraSettingsTabs({ active }: { active: 'chat' | 'companion' | 'proactive' }) {
  const t = useTranslations('settings.proactive')
  return (
    <nav aria-label={t('tabsLabel')} className={styles.tabs}>
      {(['chat', 'companion', 'proactive'] as const).map((tab) => (
        <Link
          key={tab}
          href={tab === 'chat' ? '/settings/sara' : `/settings/sara/${tab}`}
          aria-current={active === tab ? 'page' : undefined}
          className={cn(styles.tab, active === tab && styles.activeTab)}
        >
          {t(tab)}
        </Link>
      ))}
    </nav>
  )
}
