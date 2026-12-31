import { Skeleton } from '@/design-system'
import { useTranslations } from 'next-intl'

import styles from './BoardLoadingSkeleton.module.css'

const LANE_CARDS: readonly (readonly boolean[])[] = [
  [false, true, false],
  [true, false],
  [false, false, true],
  [true, false],
  [false, true],
]

/**
 * Toolbar-shaped placeholder. In flow it is the toolbar slot's content; with `overlay` it covers
 * the hidden real toolbar in the same box, so nothing changes height when the toolbar appears.
 */
export function BoardToolbarSkeleton({ overlay = false }: { overlay?: boolean }) {
  return (
    <div className={overlay ? `${styles.toolbar} ${styles.overlay}` : styles.toolbar} aria-hidden="true" data-sara-board-toolbar-skeleton>
      <span className={`${styles.block} ${styles.toolbarBoard}`}><Skeleton size="xs" /></span>
      <span className={styles.toolbarSpacer} />
      <span className={`${styles.block} ${styles.toolbarIcon}`}><Skeleton size="xs" /></span>
      <span className={`${styles.block} ${styles.toolbarControl}`}><Skeleton size="xs" /></span>
      <span className={`${styles.block} ${styles.toolbarControl}`}><Skeleton size="xs" /></span>
    </div>
  )
}

/** Lane headers and card-shaped blocks at the real lane geometry. Clipped, never scrolls. */
export function BoardColumnsSkeleton() {
  const t = useTranslations('tasks')
  return (
    <div className={styles.lanes} role="group" aria-busy="true" aria-label={t('screen.scrollRegion')} data-sara-board-columns-skeleton>
      {LANE_CARDS.map((cards, lane) => (
        <div key={lane} className={styles.lane}>
          <div className={styles.laneHeader}>
            <span className={`${styles.block} ${styles.laneLabel}`}><Skeleton size="xs" /></span>
          </div>
          <div className={styles.laneBody}>
            {cards.map((short, card) => (
              <span key={card} className={`${styles.block} ${short ? styles.cardShort : styles.card}`}><Skeleton size="xs" /></span>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

/** The list view while it loads: the head line, then rows at the compact table's row height. */
export function TaskRowsSkeleton({ rows = 10 }: { rows?: number }) {
  const t = useTranslations('tasks')
  return (
    <div role="group" aria-busy="true" aria-label={t('screen.scrollRegion')} data-sara-task-rows-skeleton>
      <div className={styles.rowsHead}>
        <span className={`${styles.block} ${styles.rowHeadLabel}`}><Skeleton size="xs" /></span>
        <span className={`${styles.block} ${styles.rowCell}`}><Skeleton size="xs" /></span>
        <span className={`${styles.block} ${styles.rowCell}`}><Skeleton size="xs" /></span>
      </div>
      <div className={styles.rows}>
        {Array.from({ length: rows }, (_, row) => (
          <div className={styles.row} key={row}>
            <span className={`${styles.block} ${styles.rowMark}`}><Skeleton size="xs" /></span>
            <span className={`${styles.block} ${styles.rowTitle}`}><Skeleton size="xs" /></span>
            <span className={`${styles.block} ${styles.rowCell}`}><Skeleton size="xs" /></span>
            <span className={`${styles.block} ${styles.rowCell}`}><Skeleton size="xs" /></span>
          </div>
        ))}
      </div>
    </div>
  )
}
