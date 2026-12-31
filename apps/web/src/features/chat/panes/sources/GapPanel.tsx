'use client'

/**
 * The amber gap panel.
 *
 * A gap is named, never smoothed: the panel says what is missing, what is needed to close it, and
 * offers exactly one action. It is shared by the sources rail (partial coverage) and the dossier
 * card so both surfaces disclose a gap in the same words and the same colour.
 *
 * `missing`, `needed` and `detail` are backend content and are rendered verbatim (6C.4). Only the
 * panel's own chrome is translated. The explicitly identified legacy machine coverage notices
 * are rendered in German; quotations and other backend content keep their original language.
 */

import { useId } from 'react'
import { useTranslations } from 'next-intl'

import { Button, SaraIcon, cn } from '@/design-system'

import { researchCoverageText } from '../../data/dossier-coverage-text'

import styles from './GapPanel.module.css'

export interface GapPanelItem {
  id: string
  /** What is missing. Verbatim, never translated. */
  missing: string
  /** Why it is missing, or what came back instead. Verbatim, or null. */
  detail?: string | null
  /** What is needed from the reader to close it. Verbatim, or null. */
  needed?: string | null
}

export interface GapPanelProps {
  items: readonly GapPanelItem[]
  /**
   * The one action offered beside the gaps — the canon's "Try that step again". Null when the
   * backend has not said the step can be retried; a retry is never offered on a client guess.
   */
  onRetry: (() => void) | null
  /** A backend sentence about the gap as a whole, shown under the title. Verbatim. */
  note?: string | null
  className?: string
}

export function GapPanel({ items, onRetry, note = null, className }: GapPanelProps) {
  const t = useTranslations('chat')
  const titleId = useId()

  return (
    <section
      aria-labelledby={titleId}
      className={cn(styles.panel, className)}
      data-sara-chat-gap-panel=""
      data-gap-count={items.length}
    >
      <p className={styles.title} id={titleId}>
        <SaraIcon name="status.warning" size="sm" decorative />
        <span>{t('gaps.title', { count: items.length })}</span>
      </p>

      {note ? <p className={styles.detail}>{researchCoverageText(note)}</p> : null}

      {items.length > 0 ? (
        <ul className={styles.items}>
          {items.map((item) => (
            <li className={styles.item} key={item.id}>
              <span className={styles.missing}>{researchCoverageText(item.missing)}</span>
              {item.detail ? <span className={styles.itemDetail}>{researchCoverageText(item.detail)}</span> : null}
              {item.needed ? (
                <span className={styles.needed}>
                  <span className={styles.neededLabel}>{t('gaps.needed')}</span> {researchCoverageText(item.needed)}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {onRetry ? (
        <div className={styles.action}>
          <Button onClick={onRetry} size="md" variant="secondary">
            {t('gaps.retry')}
          </Button>
        </div>
      ) : null}
    </section>
  )
}
