'use client'

import { SaraIcon } from '../../icons/SaraIcon'

import { PhoneFooter, type PhoneFooterLabels } from './PhoneFooter'
import styles from './PhoneFooter.preview.module.css'

export interface PhoneFooterPreviewCopy {
  caption: string
  sara: string
  search: string
  create: string
  list: string
  labels: PhoneFooterLabels
}

/** The pill layout at phone width: cell 1 and 5 global, cells 2 to 4 in one pill (the create cell carries the disc). */
export function PhoneFooterPreview({ copy }: { copy: PhoneFooterPreviewCopy }) {
  return (
    <figure className={styles.figure}>
      <figcaption className={styles.caption}>{copy.caption}</figcaption>
      <div className={styles.stage}>
        <PhoneFooter
          pill
          surface="surface"
          items={[]}
          labels={copy.labels}
          lead={
            <button type="button" className={styles.global} aria-label={copy.sara}>
              S
            </button>
          }
        >
          <button type="button" className={styles.cell} aria-label={copy.search}>
            <SaraIcon name="action.search" size="toolbar" decorative />
          </button>
          <button type="button" className={styles.cell} aria-label={copy.create}>
            <span className={styles.disc}>
              <SaraIcon name="action.create" size="toolbar" decorative />
            </span>
          </button>
          <button type="button" className={styles.cell} aria-label={copy.list}>
            <SaraIcon name="navigation.list" size="toolbar" decorative />
          </button>
        </PhoneFooter>
      </div>
    </figure>
  )
}
