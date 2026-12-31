import { DocumentLayout } from './DocumentLayout'
import styles from './DocumentLayout.module.css'

export interface DocumentLayoutPreviewProps {
  scrollRegionLabel: string
  headerCopy: string
  titleCopy: string
  bodyCopy: string
  bottomBarCopy: string
}

export function DocumentLayoutPreview({
  scrollRegionLabel,
  headerCopy,
  titleCopy,
  bodyCopy,
  bottomBarCopy,
}: DocumentLayoutPreviewProps) {
  return (
    <div className={styles.previewFrame}>
      <DocumentLayout
        scrollRegionLabel={scrollRegionLabel}
        stickyHeader={<div className={styles.previewSlot}>{headerCopy}</div>}
        bottomBar={<div className={styles.previewSlot}>{bottomBarCopy}</div>}
      >
        <div className={styles.previewContent}>
          <h2>{titleCopy}</h2>
          <p>{bodyCopy}</p>
          <button type="button">{bottomBarCopy}</button>
        </div>
      </DocumentLayout>
    </div>
  )
}
