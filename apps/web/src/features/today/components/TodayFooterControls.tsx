'use client'

import { useTranslations } from 'next-intl'

import { Avatar } from '@/design-system'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'

import styles from './TodayFooterControls.module.css'

export type TodayPane = 'brief' | 'hand'

export interface TodayFooterControlsProps {
  pane: TodayPane
  onPaneChange: (pane: TodayPane) => void
  /** Open decisions; shown as a count next to "Brief". */
  callCount: number
  /** Toggles the always-on SARA companion. */
  saraOpen: boolean
  onChat: () => void
  /** The footer draws SARA itself (liquid footer): only the switch is wanted. */
  switchOnly?: boolean
}

/**
 * What Today puts into the app's phone footer (`AppFooter`): SARA (chat) and the two-way switch
 * between the brief and "At hand". The bar, the menu button and the menu drawer are not Today's;
 * they are the canonical footer. These two controls are the bar's route-specific children.
 */
export function TodayFooterControls({ pane, onPaneChange, callCount, onChat, saraOpen, switchOnly = false }: TodayFooterControlsProps) {
  const t = useTranslations('today')
  return (
    <>
      {switchOnly ? null : (
        <button type="button" className={styles.side} onClick={onChat} aria-haspopup="dialog" aria-expanded={saraOpen} aria-label={t('footer.chat')}>
          <span className={styles.avatar}>
            <Avatar name="SARA" src={SARA_PORTRAIT_SRC ?? undefined} size="sm" decorative />
            <span className={styles.live} aria-hidden="true" />
          </span>
        </button>
      )}

      <div className={styles.switch} role="tablist" aria-label={t('footer.switch')} data-pane={pane} data-today-switch="">
        <span className={styles.thumb} aria-hidden="true" />
        <button
          type="button"
          role="tab"
          aria-selected={pane === 'brief'}
          className={styles.tab}
          onClick={() => onPaneChange('brief')}
        >
          {t('footer.brief')}
          {callCount > 0 ? <span className={styles.count}>{callCount}</span> : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={pane === 'hand'}
          className={styles.tab}
          onClick={() => onPaneChange('hand')}
        >
          {t('atHand.title')}
        </button>
      </div>
    </>
  )
}
