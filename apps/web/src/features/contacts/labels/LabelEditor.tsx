'use client'

import { useEffect, useState, type ReactNode } from 'react'
import {
  Button,
  ColorSwatch,
  Field,
  Input,
  RadioGroup,
  RadioGroupItem,
  StateNotice,
} from '@/design-system'
import styles from './labels.module.css'
import type { ContactLabel, LabelColor } from './types'

const COLORS: readonly LabelColor[] = [
  'slate',
  'blue',
  'cyan',
  'green',
  'amber',
  'orange',
  'red',
  'purple',
  'pink',
]

interface Props {
  label?: ContactLabel
  submitLabel: string
  nameLabel: string
  colorLabel: string
  errorLabel: string
  cancelLabel?: string
  /** The colour's name in the reader's language; the key is never shown on its own. */
  colorName?: (color: LabelColor) => string
  /** A precise sentence for Core's refusal (name taken, changed elsewhere, …). */
  describeError?: (error: unknown) => string
  /** A next step offered under the refusal, e.g. taking the label that already has this name. */
  errorAction?: (error: unknown, input: { name: string; color: LabelColor }) => ReactNode
  onSubmit: (input: { name: string; color: LabelColor }) => Promise<void>
  onCancel?: () => void
  disabled?: boolean
}

export function LabelEditor({
  label,
  submitLabel,
  nameLabel,
  colorLabel,
  errorLabel,
  cancelLabel,
  colorName = (color) => color,
  describeError,
  errorAction,
  onSubmit,
  onCancel,
  disabled = false,
}: Props) {
  const [name, setName] = useState(label?.name ?? '')
  const [color, setColor] = useState<LabelColor>(label?.color ?? 'slate')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorExtra, setErrorExtra] = useState<ReactNode>(null)

  useEffect(() => {
    setName(label?.name ?? '')
    setColor(label?.color ?? 'slate')
  }, [label])

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) return
    setPending(true)
    setError(null)
    setErrorExtra(null)
    try {
      await onSubmit({ name: trimmed, color })
    } catch (cause) {
      setError(describeError ? describeError(cause) : errorLabel)
      setErrorExtra(errorAction ? errorAction(cause, { name: trimmed, color }) : null)
    } finally {
      setPending(false)
    }
  }

  return (
    <form onSubmit={submit} aria-busy={pending} className={styles.editor}>
      <Field label={nameLabel}>
        <Input
          size="sm"
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={disabled || pending}
        />
      </Field>
      <fieldset disabled={disabled || pending} className={styles.colors}>
        <legend>{colorLabel}</legend>
        <RadioGroup
          className={styles.colorGrid}
          aria-label={colorLabel}
          value={color}
          onValueChange={(next) => setColor(next as LabelColor)}
        >
          {COLORS.map((option) => (
            <label key={option}>
              <RadioGroupItem flush value={option} />
              <ColorSwatch color={option} />
              {colorName(option)}
            </label>
          ))}
        </RadioGroup>
      </fieldset>
      {error ? <StateNotice kind="error" message={error} /> : null}
      {error ? errorExtra : null}
      <div className={styles.actions}>
        <Button type="submit" size="sm" disabled={disabled || pending || !name.trim()}>
          {submitLabel}
        </Button>
        {onCancel && cancelLabel ? (
          <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={pending}>
            {cancelLabel}
          </Button>
        ) : null}
      </div>
    </form>
  )
}
