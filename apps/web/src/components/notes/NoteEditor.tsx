'use client'

import type { ReactNode, TouchEventHandler } from 'react'

type NoteEditorProps = {
  onTouchStart: TouchEventHandler<HTMLElement>
  onTouchEnd: TouchEventHandler<HTMLElement>
  children: ReactNode
}

export function NoteEditor({ onTouchStart, onTouchEnd, children }: NoteEditorProps) {
  return (
    <section className="nc-editor" onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
      {children}
    </section>
  )
}
