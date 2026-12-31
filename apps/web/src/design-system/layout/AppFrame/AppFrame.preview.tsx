import { AppFrame, type AppFrameNavigationMode } from './AppFrame'
import styles from './AppFrame.module.css'

export interface AppFramePreviewProps {
  navigationLabel: string
  mainLabel: string
  skipLinkLabel: string
  navigationCopy: string
  commandBarCopy: string
  mobileBarCopy: string
  mobileNavigationCopy: string
  contentCopy: string
  routeAnnouncement: string
  navigationMode?: AppFrameNavigationMode
}

export function AppFramePreview({
  navigationLabel,
  mainLabel,
  skipLinkLabel,
  navigationCopy,
  commandBarCopy,
  mobileBarCopy,
  mobileNavigationCopy,
  contentCopy,
  routeAnnouncement,
  navigationMode = 'auto',
}: AppFramePreviewProps) {
  return (
    <div className={styles.previewFrame}>
      <AppFrame
        navigationKey="preview"
        routeAnnouncement={routeAnnouncement}
        navigationMode={navigationMode}
        navigationLabel={navigationLabel}
        mainLabel={mainLabel}
        skipLinkLabel={skipLinkLabel}
        navigation={<div className={styles.previewSlot}>{navigationCopy}</div>}
        commandBar={<div className={styles.previewSlot}>{commandBarCopy}</div>}
        mobileBar={<div className={styles.previewSlot}>{mobileBarCopy}</div>}
        mobileNavigation={<div className={styles.previewSlot}>{mobileNavigationCopy}</div>}
      >
        <div className={styles.previewSlot}>{contentCopy}</div>
      </AppFrame>
    </div>
  )
}
