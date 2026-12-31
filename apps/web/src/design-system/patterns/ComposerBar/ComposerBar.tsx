'use client'

import * as React from 'react'

import { cn } from '../../utilities/cn'
import { Button } from '../../primitives/Button'
import type { BasePrimitiveProps } from '../../primitives/_contract'

import styles from './ComposerBar.module.css'

export interface ComposerBarProps extends BasePrimitiveProps {
  placeholder: string
  sendLabel: string
  /** Leading hint control, e.g. the command-palette key. */
  leading?: React.ReactNode
  /** `false`, also as a promise, means not taken over: the text stays in the field. */
  onSubmit?: (text: string) => void | boolean | Promise<boolean>
}

/** Single-line-to-multi-line message field with a send button. */
export function ComposerBar({ placeholder, sendLabel, leading, onSubmit, className, 'data-testid': testId }: ComposerBarProps) {
  const [text, setText] = React.useState('')
  const sending = React.useRef(false)
  const submit = () => {
    const value = text.trim()
    if (!value || sending.current) return
    // Nothing typed is lost: what was written meanwhile stays, too.
    const clear = (taken: void | boolean) => {
      if (taken !== false) setText(current => current.trim() === value ? '' : current)
    }
    const result = onSubmit?.(value)
    if (!(result instanceof Promise)) return clear(result)
    sending.current = true
    void result.then(clear).finally(() => { sending.current = false })
  }
  return (
    <div data-testid={testId} className={cn(styles.root, className)}>
      {leading ? <span className={styles.leading}>{leading}</span> : null}
      <textarea
        className={styles.field}
        rows={1}
        value={text}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            submit()
          }
        }}
      />
      <Button iconOnly icon="action.send" aria-label={sendLabel} variant="secondary" size="sm" onClick={submit} />
    </div>
  )
}
