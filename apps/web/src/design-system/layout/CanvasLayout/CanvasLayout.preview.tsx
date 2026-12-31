import { CanvasLayout } from './CanvasLayout'
import styles from './CanvasLayout.module.css'

export interface CanvasLayoutPreviewCopy {
  canvasLabel: string
  inspectorLabel: string
  canvasHeading: string
  inspectorHeading: string
  inspectorBody: string
}

export interface CanvasLayoutPreviewProps {
  copy: CanvasLayoutPreviewCopy
}

export function CanvasLayoutPreview({ copy }: CanvasLayoutPreviewProps) {
  return (
    <div className={styles.previewFrame}>
      <CanvasLayout
        canvas={<div className={styles.previewCanvas}>{copy.canvasHeading}</div>}
        inspector={
          <div className={styles.previewInspector}>
            <h2>{copy.inspectorHeading}</h2>
            <p>{copy.inspectorBody}</p>
          </div>
        }
        canvasLabel={copy.canvasLabel}
        inspectorLabel={copy.inspectorLabel}
      />
    </div>
  )
}
