'use client'

import * as React from 'react'

import { Textarea } from '../../primitives/Textarea'

import { InputDock, useInputDock } from '.'
import styles from './InputDock.preview.module.css'

export interface InputDockPreviewCopy {
  name: string
  caption: string
  show: string
  hide: string
  field: string
  line: string
}

/** A page of its own that rests at its end. Below 768 px: scroll up, and the field goes into its handle. */
export function InputDockPreview({ copy }: { copy: InputDockPreviewCopy }) {
  const dock = useInputDock('end')
  const [text, setText] = React.useState('')
  const page = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    if (!page.current) return
    page.current.scrollTop = page.current.scrollHeight
    dock.read(page.current, 'view')
  }, [dock])
  return (
    <figure className={styles.figure}>
      <figcaption className={styles.caption}>{copy.caption}</figcaption>
      <div
        ref={page}
        className={styles.page}
        role="region"
        aria-label={copy.name}
        tabIndex={0}
        onScroll={(event) => dock.read(event.currentTarget)}
      >
        <div className={styles.lines}>
          {Array.from({ length: 24 }, (_, index) => (
            <p key={index}>{copy.line}</p>
          ))}
        </div>
        <InputDock dock={dock} holds={text !== ''} labels={{ show: copy.show, hide: copy.hide }}>
          <div className={styles.box} data-input-dock-box="">
            <Textarea
              rows={1}
              appearance="bare"
              aria-label={copy.field}
              placeholder={copy.field}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </div>
        </InputDock>
      </div>
    </figure>
  )
}
