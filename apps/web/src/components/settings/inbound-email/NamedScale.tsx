'use client'

/**
 * A named scale (spec §6, §6.1): a small set of labelled positions, each with one sentence of
 * consequence, rendered as the canonical `SegmentedControl`.
 *
 * The control keeps its radio group semantics: this changes a setting with exactly one choice, it
 * does not switch a view, and a slider would imply a continuum that §6.1 rules out. Each position
 * points at its own sentence with `aria-describedby`, so the selected position is announced
 * together with what it means (§8 accessibility). Selection is never carried by colour alone: the
 * sentence of the selected position is marked with a check mark and announced as the selected one.
 */

import { useTranslations } from 'next-intl'

import { SaraIcon, SegmentedControl } from '@/design-system'

import styles from './inbound-email.module.css'
import { SETTINGS_INBOUND_EMAIL_NAMESPACE } from './messages'

export interface NamedScaleOption {
  id: string
  label: string
  /** One sentence of consequence, in plain language. Required — a position without one is a gap. */
  description: string
}

export interface NamedScaleProps {
  /** Unique within the page; used to build the label and description element ids. */
  id: string
  /** The question this scale answers. */
  label: string
  /** Optional second line under the question. */
  description?: string
  options: ReadonlyArray<NamedScaleOption>
  /** The currently selected option id. May be a custom pseudo-position. */
  value: string
  onValueChange: (id: string) => void
  disabled?: boolean
}

export function NamedScale({
  id,
  label,
  description,
  options,
  value,
  onValueChange,
  disabled = false,
}: NamedScaleProps) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  const labelId = `${id}-label`
  /** The sentence element a position points at with `aria-describedby`. */
  const descriptionId = (optionId: string) => `${id}-consequence-${optionId}`

  return (
    <div className={styles.stack}>
      <div className={styles.stackTight}>
        <p id={labelId} className={styles.strong}>
          {label}
        </p>
        {description ? <p className={styles.secondary}>{description}</p> : null}
      </div>

      <SegmentedControl
        labelledBy={labelId}
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        fullWidth
        narrow="wrap"
        options={options.map((option) => ({
          value: option.id,
          label: option.label,
          describedBy: descriptionId(option.id),
        }))}
      />

      <ul className={styles.list}>
        {options.map((option) => {
          const selected = option.id === value
          return (
            <li
              key={option.id}
              className={styles.consequence}
              data-selected={selected ? 'true' : undefined}
            >
              <span aria-hidden="true" className={styles.consequenceMark}>
                {selected ? <SaraIcon name="action.approve" size="sm" decorative /> : null}
              </span>
              <span>
                {selected ? <span className="sr-only">{t('rules.selected')}</span> : null}
                <span className={styles.consequenceName}>{option.label}</span>{' '}
                <span id={descriptionId(option.id)}>{option.description}</span>
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
