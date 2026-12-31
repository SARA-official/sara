'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import type { UiLocale } from '@sara/contracts/src/locale'

import { Button, Card, ListRow } from '@/design-system'
import { formatDisplayDate } from '@/i18n/formats'

import { BriefItem, type BriefItemProps } from './BriefItem'
import styles from './DoneRow.module.css'

/** A finished item: one quiet row; opens into the full card, which can be folded back. */
export function DoneRow({ item, onAct, onReference, deferAvailable, actionSize, feedbackAvailable }: Pick<BriefItemProps, 'item' | 'onAct' | 'onReference' | 'deferAvailable' | 'actionSize' | 'feedbackAvailable'>) {
  const t = useTranslations('today')
  const locale = useLocale()
  const [open, setOpen] = useState(false)
  if (open) {
    return (
      <div className={styles.open}>
        <BriefItem item={item} onCollapse={() => setOpen(false)} onAct={onAct} onReference={onReference} deferAvailable={deferAvailable} actionSize={actionSize} feedbackAvailable={feedbackAvailable} />
        <span className={styles.collapseDesktop}>
          <Button size="xs" variant="ghost" leadingIcon="navigation.chevronUp" onClick={() => setOpen(false)}>
            {t('done.collapse')}
          </Button>
        </span>
      </div>
    )
  }
  return (
    <Card flush>
      <ListRow divider="none" expanded={false} tooltip={t('done.expand')} onClick={() => setOpen(true)}>
        <span className={styles.row}>
          <span className={styles.text}>
            <span className={styles.title}>{item.title}</span>
            {item.kicker ? <span className={styles.sub}>{item.kicker}</span> : null}
          </span>
          {item.card_date_at ? <time className={styles.when} dateTime={item.card_date_at}>
            {formatDisplayDate(locale as UiLocale, item.card_date_at, 'long', 'Europe/Vienna')}
          </time> : null}
        </span>
      </ListRow>
    </Card>
  )
}
