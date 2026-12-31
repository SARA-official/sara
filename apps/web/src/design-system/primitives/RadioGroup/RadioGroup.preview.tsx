import * as React from 'react'

import { RadioGroup, RadioGroupItem } from './RadioGroup'
import styles from './RadioGroup.module.css'

export interface RadioGroupPreviewOption {
  value: string
  label: string
}

export interface RadioGroupPreviewProps {
  legend: string
  invalidLegend: string
  disabledLegend: string
  loadingLegend: string
  options: readonly RadioGroupPreviewOption[]
}

export function RadioGroupPreview({
  legend,
  invalidLegend,
  disabledLegend,
  loadingLegend,
  options,
}: RadioGroupPreviewProps) {
  const id = React.useId()
  const renderOptions = () =>
    options.map((option) => (
      <label key={option.value} className={styles.previewRow}>
        <RadioGroupItem value={option.value} />
        <span className={styles.previewLabel}>{option.label}</span>
      </label>
    ))

  return (
    <div className={styles.previewGrid}>
      <fieldset className={styles.previewFieldset}>
        <legend id={`${id}-default`} className={styles.previewLegend}>
          {legend}
        </legend>
        <RadioGroup aria-labelledby={`${id}-default`} defaultValue={options[0]?.value}>
          {renderOptions()}
        </RadioGroup>
      </fieldset>
      <fieldset className={styles.previewFieldset}>
        <legend id={`${id}-invalid`} className={styles.previewLegend}>
          {invalidLegend}
        </legend>
        <RadioGroup aria-labelledby={`${id}-invalid`} defaultValue={options[0]?.value} invalid>
          {renderOptions()}
        </RadioGroup>
      </fieldset>
      <fieldset className={styles.previewFieldset}>
        <legend id={`${id}-disabled`} className={styles.previewLegend}>
          {disabledLegend}
        </legend>
        <RadioGroup aria-labelledby={`${id}-disabled`} defaultValue={options[0]?.value} disabled>
          {renderOptions()}
        </RadioGroup>
      </fieldset>
      <fieldset className={styles.previewFieldset}>
        <legend id={`${id}-loading`} className={styles.previewLegend}>
          {loadingLegend}
        </legend>
        <RadioGroup aria-labelledby={`${id}-loading`} defaultValue={options[0]?.value} loading>
          {renderOptions()}
        </RadioGroup>
      </fieldset>
    </div>
  )
}
