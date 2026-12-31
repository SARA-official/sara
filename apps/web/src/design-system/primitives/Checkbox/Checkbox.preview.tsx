import { Checkbox } from './Checkbox'
import styles from './Checkbox.module.css'

export interface CheckboxPreviewProps {
  uncheckedLabel: string
  checkedLabel: string
  indeterminateLabel: string
  invalidLabel: string
  disabledLabel: string
  loadingLabel: string
}

export function CheckboxPreview({
  uncheckedLabel,
  checkedLabel,
  indeterminateLabel,
  invalidLabel,
  disabledLabel,
  loadingLabel,
}: CheckboxPreviewProps) {
  const examples = [
    { label: uncheckedLabel, checked: false },
    { label: checkedLabel, checked: true },
    { label: indeterminateLabel, checked: 'indeterminate' as const },
  ]

  return (
    <div className={styles.previewGrid}>
      {examples.map(({ label, checked }) => (
        <label key={label} className={styles.previewRow}>
          <Checkbox defaultChecked={checked} />
          <span className={styles.previewLabel}>{label}</span>
        </label>
      ))}
      <label className={styles.previewRow}>
        <Checkbox invalid />
        <span className={styles.previewLabel}>{invalidLabel}</span>
      </label>
      <label className={styles.previewRow}>
        <Checkbox disabled />
        <span className={styles.previewLabel}>{disabledLabel}</span>
      </label>
      <label className={styles.previewRow}>
        <Checkbox loading />
        <span className={styles.previewLabel}>{loadingLabel}</span>
      </label>
      {examples.map(({ label, checked }) => (
        <label key={`sm-${label}`} className={styles.previewRow} data-preview="checkbox-sm">
          <Checkbox size="sm" defaultChecked={checked} />
          <span className={styles.previewLabel}>{label}</span>
        </label>
      ))}
      {examples.slice(0, 2).map(({ label, checked }) => (
        <div key={`round-${label}`} className={styles.previewRow} data-preview="checkbox-round">
          <Checkbox shape="round" size="sm" flush aria-label={label} defaultChecked={checked} />
          <Checkbox shape="round" flush aria-label={label} defaultChecked={checked} />
          <span className={styles.previewLabel}>{label}</span>
        </div>
      ))}
    </div>
  )
}
