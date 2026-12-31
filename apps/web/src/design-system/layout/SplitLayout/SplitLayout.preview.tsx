import { SplitLayout } from './SplitLayout'
import styles from './SplitLayout.module.css'

export interface SplitLayoutPreviewCopy {
  primaryLabel: string
  secondaryLabel: string
  closeSecondaryLabel: string
  primaryHeading: string
  primaryBody: string
  secondaryHeading: string
  secondaryBody: string
}

export interface SplitLayoutPreviewProps {
  copy: SplitLayoutPreviewCopy
  secondaryOpen?: boolean
  onSecondaryClose?: () => void
}

export function SplitLayoutPreview({
  copy,
  secondaryOpen = true,
  onSecondaryClose = () => undefined,
}: SplitLayoutPreviewProps) {
  return (
    <div className={styles.previewFrame}>
      <SplitLayout
        primary={
          <div className={styles.previewContent}>
            <h2>{copy.primaryHeading}</h2>
            <p>{copy.primaryBody}</p>
          </div>
        }
        secondary={
          <div className={styles.previewContent}>
            <h2>{copy.secondaryHeading}</h2>
            <p>{copy.secondaryBody}</p>
          </div>
        }
        primaryLabel={copy.primaryLabel}
        secondaryLabel={copy.secondaryLabel}
        secondaryOpen={secondaryOpen}
        closeSecondaryLabel={copy.closeSecondaryLabel}
        onSecondaryClose={onSecondaryClose}
      />
    </div>
  )
}
