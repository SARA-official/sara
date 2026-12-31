'use client'

import { useId } from 'react'

import { Checkbox } from '../../primitives/Checkbox'
import { Textarea } from '../../primitives/Textarea'

import styles from './ProcessPromptSettingsFields.module.css'

interface AdditionalTextField {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
}

export interface ProcessPromptSettingsFieldsProps {
  systemPrompt: string
  systemPromptLabel: string
  systemPromptId?: string
  includeSaraPersona: boolean
  personaLabel: string
  disabled?: boolean
  onSystemPromptChange: (value: string) => void
  onIncludeSaraPersonaChange: (value: boolean) => void
  /** B's existing per-run prompt. C can use this slot once its separate field contract exists. */
  additionalTextField?: AdditionalTextField
}

/** B's existing prompt/persona layout, shared unchanged with the C process editor. */
export function ProcessPromptSettingsFields({
  systemPrompt,
  systemPromptLabel,
  systemPromptId,
  includeSaraPersona,
  personaLabel,
  disabled = false,
  onSystemPromptChange,
  onIncludeSaraPersonaChange,
  additionalTextField,
}: ProcessPromptSettingsFieldsProps) {
  const generatedId = useId()
  const promptId = systemPromptId ?? generatedId
  return (
    <div className={styles.root} data-process-prompt-fields>
      <label className={styles.field} htmlFor={promptId}>
        <span className={styles.label}>{systemPromptLabel}</span>
        <Textarea
          id={promptId}
          value={systemPrompt}
          rows={6}
          disabled={disabled}
          onChange={(event) => onSystemPromptChange(event.target.value)}
        />
      </label>
      <label className={styles.persona}>
        <Checkbox
          flush
          checked={includeSaraPersona}
          disabled={disabled}
          onCheckedChange={(checked) => onIncludeSaraPersonaChange(checked === true)}
        />
        <span>{personaLabel}</span>
      </label>
      {additionalTextField ? (
        <label className={styles.field} htmlFor={additionalTextField.id}>
          <span className={styles.label}>{additionalTextField.label}</span>
          <Textarea
            id={additionalTextField.id}
            value={additionalTextField.value}
            rows={2}
            disabled={disabled}
            onChange={(event) => additionalTextField.onChange(event.target.value)}
          />
        </label>
      ) : null}
    </div>
  )
}
