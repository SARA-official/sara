'use client'

import { Combobox } from '@/design-system'
import styles from './ProactiveScreen.module.css'

export interface ModelSettingOption {
  value: string
  label: string
  description?: string
  /** Label and model id, so typing the id finds the model. */
  searchText?: string
}

interface Props {
  label: string
  value: string
  options: ModelSettingOption[]
  disabled: boolean
  searchLabel: string
  searchPlaceholder: string
  emptyMessage: string
  onValueChange: (value: string) => void
}

/** The model row of the SARA settings pages: shared by Proactive and Companion so both look identical. */
export function ModelSettingRow({
  label,
  value,
  options,
  disabled,
  searchLabel,
  searchPlaceholder,
  emptyMessage,
  onValueChange,
}: Props) {
  return (
    <section className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      <Combobox
        label={label}
        className={styles.fieldControl}
        popoverClassName={styles.modelChoices}
        searchLabel={searchLabel}
        value={value}
        disabled={disabled}
        options={options}
        onValueChange={(next) => { if (next !== null && !Array.isArray(next)) onValueChange(next) }}
        placeholder={label}
        searchPlaceholder={searchPlaceholder}
        emptyMessage={emptyMessage}
      />
    </section>
  )
}
