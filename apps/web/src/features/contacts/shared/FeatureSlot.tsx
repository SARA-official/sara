'use client'

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import type { ContactSlotUiState } from '../model/ui-types'
import styles from './contacts.module.css'

interface Props {
  title: string
  featureId: string
  wave: string
  state?: ContactSlotUiState
  children?: ReactNode
}

export function FeatureSlot({ title, featureId, wave, state, children }: Props) {
  const t = useTranslations('crm.contactsV2')
  return (
    <section className={styles.slot} aria-label={title} data-feature-id={featureId}>
      <div className={styles.slotHeading}>
        <h2>{title}</h2>
        <span className={styles.status}>
          {t(`availability.${state?.availability ?? 'planned'}`)}
        </span>
      </div>
      {state?.availability === 'forbidden' ? (
        <p className={styles.muted}>{t('forbidden')}</p>
      ) : !state || state.binding === 'unbound' ? (
        <p className={styles.muted}>{t('notConnected', { wave })}</p>
      ) : (
        <>
          <p className={styles.muted}>
            {t(`quality.${state.quality}`)} ·{' '}
            {state.freshness ? t(`freshness.${state.freshness}`) : t('freshness.unassessed')}
          </p>
          {state.request === 'error' ? <p role="alert">{t('refreshError')}</p> : null}
          {state.result === 'empty' &&
          state.quality === 'complete' &&
          state.request === 'success' ? (
            <p>{t('verifiedEmpty')}</p>
          ) : (
            children
          )}
        </>
      )}
    </section>
  )
}
