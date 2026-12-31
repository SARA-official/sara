'use client'

import { useTranslations } from 'next-intl'

import { Avatar, Button, Card, SaraIcon } from '@/design-system'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'

import type { TodayBriefItem, TodayBriefPage } from '../contract/brief'

import styles from './EveningView.module.css'
import list from './ListCard.module.css'

/** The closed day: what got done, what carries over, what is on tomorrow. */
export function EveningView({
  name,
  evening,
  carried,
  onReopen,
}: {
  name: string
  evening: TodayBriefPage['evening']
  carried: TodayBriefItem[]
  onReopen: () => void
}) {
  const t = useTranslations('today')
  return (
    <div className={styles.root} data-today-section="evening">
      <header className={styles.head}>
        <Avatar name="SARA" src={SARA_PORTRAIT_SRC ?? undefined} size="lg" decorative />
        <div className={styles.headText}>
          <h1 className={styles.title}>{name ? t('evening.title', { name }) : t('evening.titleUnnamed')}</h1>
          {evening.summary ? <p className={styles.summary}>{evening.summary}</p> : null}
        </div>
      </header>

      {/* A card is drawn only with something in it: a heading over nothing would read as "nothing done". */}
      {evening.groups.length > 0 ? <Card role="region" aria-label={t('evening.doneToday')}>
        <div className={styles.block}>
        <h2 className={styles.eyebrow}>{t('evening.doneToday')}</h2>
        {evening.groups.map((group) => (
          <div key={group.label} className={styles.group}>
            <h3 className={styles.groupLabel}>{group.label}</h3>
            {group.rows.map((row) => (
              <div key={row.text} className={styles.doneRow}>
                <span className={list.lead}>
                  <SaraIcon name="status.success" size="sm" decorative />
                </span>
                <span className={list.body}>
                  <span className={list.text}>{row.text}</span>
                </span>
                {row.meta ? <span className={list.when}>{row.meta}</span> : null}
              </div>
            ))}
          </div>
        ))}
        </div>
      </Card> : null}

      {carried.length > 0 || evening.tomorrow.length > 0 ? <Card role="region" aria-label={t('evening.tomorrow')}>
        <div className={styles.block}>
        {carried.length > 0 ? (
          <>
            <h2 className={styles.eyebrow}>{t('evening.carriedOver')}</h2>
            <div className={styles.carried}>
              {carried.map((item) => (
                <div key={item.id}>
                  <div className={styles.carriedTitle}>{item.title}</div>
                  {item.carry ? <div className={styles.carriedWhy}>{item.carry}</div> : null}
                </div>
              ))}
            </div>
            {evening.tomorrow.length > 0 ? <hr className={styles.rule} /> : null}
          </>
        ) : null}
        {evening.tomorrow.length > 0 ? <h2 className={styles.eyebrow}>{t('evening.tomorrow')}</h2> : null}
        {evening.tomorrow.map((line) => (
          <p key={line} className={styles.tomorrow}>
            {line}
          </p>
        ))}
        </div>
      </Card> : null}

      <div>
        <Button size="sm" variant="neutral" leadingIcon="action.retry" onClick={onReopen}>
          {t('evening.reopen')}
        </Button>
      </div>
    </div>
  )
}
