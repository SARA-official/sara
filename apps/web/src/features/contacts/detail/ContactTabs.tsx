'use client'

import { useTranslations } from 'next-intl'
import { SaraIcon, TabsList, TabsTrigger, type IconName } from '@/design-system'
import type { ContactTabKey } from '../model/ui-types'
import { CONTACT_TABS } from '../model/url-state'
import { CountValue, type DetailCount } from './DetailBlocks'
import styles from './detail.module.css'

const TAB_ICONS: Record<ContactTabKey, IconName> = {
  overview: 'navigation.start',
  dossier: 'navigation.knowledge',
  communication: 'navigation.email',
  relationships: 'navigation.contacts',
  data: 'entity.file',
}

interface Props {
  labelledBy?: string
  /**
   * Optional hints beside a tab label. A tab without a known, non-zero count shows none: an
   * absent number claims nothing, a guessed 0 would.
   */
  counts?: Partial<Record<ContactTabKey, DetailCount | null>>
}

/** One horizontal, keyboard-navigable tablist shared by every contact detail surface. */
export function ContactTabs({ labelledBy, counts }: Props) {
  const t = useTranslations('crm.contactsV2')
  return (
    <TabsList className={styles.tabs} aria-label={labelledBy ?? t('detailTabs')}>
      {CONTACT_TABS.map((key: ContactTabKey) => {
        const count = counts?.[key]
        const shown = count && count.relation !== 'unknown' && count.value > 0 ? count : null
        return (
          <TabsTrigger key={key} value={key}>
            <span className={styles.tabLabel}>
              <SaraIcon name={TAB_ICONS[key]} size="sm" decorative />
              {t(`tabs.${key}`)}
              {shown ? (
                <span className={styles.tabCount}>
                  <CountValue count={shown} />
                </span>
              ) : null}
            </span>
          </TabsTrigger>
        )
      })}
    </TabsList>
  )
}
