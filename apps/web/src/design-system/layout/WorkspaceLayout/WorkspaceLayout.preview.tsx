import { WorkspaceLayout } from './WorkspaceLayout'
import styles from './WorkspaceLayout.module.css'

export interface WorkspaceLayoutPreviewProps {
  scrollRegionLabel: string
  headerCopy: string
  titleCopy: string
  bodyCopy: string
  bottomBarCopy: string
}

export function WorkspaceLayoutPreview({
  scrollRegionLabel,
  headerCopy,
  titleCopy,
  bodyCopy,
  bottomBarCopy,
}: WorkspaceLayoutPreviewProps) {
  return (
    <div className={styles.previewFrame}>
      <WorkspaceLayout
        scrollRegionLabel={scrollRegionLabel}
        header={<div className={styles.previewSlot}>{headerCopy}</div>}
        bottomBar={<div className={styles.previewSlot}>{bottomBarCopy}</div>}
      >
        <div className={styles.previewContent}>
          <h2>{titleCopy}</h2>
          <p>{bodyCopy}</p>
          <button type="button">{bottomBarCopy}</button>
        </div>
      </WorkspaceLayout>
    </div>
  )
}
