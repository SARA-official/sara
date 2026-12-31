'use client'

import { useEffect, useRef, useState } from 'react'

import { Button } from '@/design-system/primitives/Button'
import { Input } from '@/design-system/primitives/Input'

import styles from './ChatMenu.module.css'

/**
 * The field a name turns into where it stands: the title in the header, a row, a folder. It takes the focus
 * with the whole name selected; Enter saves, Escape restores.
 */
export function RenameField({ value, label, submitLabel, cancelLabel, onSubmit, onCancel }: {
  value: string
  label: string
  submitLabel: string
  cancelLabel: string
  onSubmit: (next: string) => void
  onCancel: () => void
}) {
  const [draft, setDraft] = useState(value)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    field.current?.select()
  }, [])
  return (
    <form
      className={styles.rename}
      onSubmit={(event) => {
        event.preventDefault()
        const next = draft.trim()
        if (next && next !== value) onSubmit(next)
        else onCancel()
      }}
    >
      <Input
        ref={field}
        autoFocus
        size="xs"
        aria-label={label}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          onCancel()
        }}
      />
      <Button type="submit" variant="ghost" size="xs" iconOnly icon="action.approve" aria-label={submitLabel} />
      <Button variant="ghost" size="xs" iconOnly icon="action.close" aria-label={cancelLabel} onClick={onCancel} />
    </form>
  )
}
