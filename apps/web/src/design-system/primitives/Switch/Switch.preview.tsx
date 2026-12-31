import { Switch } from './Switch'
import styles from './Switch.module.css'

export interface SwitchPreviewProps {
  offLabel: string
  onLabel: string
  invalidLabel: string
  disabledLabel: string
  loadingLabel: string
}

export function SwitchPreview({
  offLabel,
  onLabel,
  invalidLabel,
  disabledLabel,
  loadingLabel,
}: SwitchPreviewProps) {
  return (
    <div className={styles.previewGrid}>
      <label className={styles.previewRow}>
        <Switch />
        <span className={styles.previewLabel}>{offLabel}</span>
      </label>
      <label className={styles.previewRow}>
        <Switch defaultChecked />
        <span className={styles.previewLabel}>{onLabel}</span>
      </label>
      <label className={styles.previewRow}>
        <Switch invalid />
        <span className={styles.previewLabel}>{invalidLabel}</span>
      </label>
      <label className={styles.previewRow}>
        <Switch disabled />
        <span className={styles.previewLabel}>{disabledLabel}</span>
      </label>
      <label className={styles.previewRow}>
        <Switch loading />
        <span className={styles.previewLabel}>{loadingLabel}</span>
      </label>
    </div>
  )
}
