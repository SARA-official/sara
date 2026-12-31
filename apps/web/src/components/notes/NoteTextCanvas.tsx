import { useLayoutEffect, type KeyboardEventHandler, type RefObject } from 'react'

import { Textarea } from '@/design-system'
import { useTranslations } from 'next-intl'

type NoteTextCanvasProps = {
  editorRef: RefObject<HTMLTextAreaElement | null>
  markdown: string
  isMobileViewport: boolean
  mobileEditorBottomPadding: string
  onChange: (value: string) => void
  onKeyDown: KeyboardEventHandler<HTMLTextAreaElement>
  onFocus: () => void
  onBlur: () => void
  onSelect: () => void
}

export function NoteTextCanvas({
  editorRef,
  markdown,
  isMobileViewport,
  mobileEditorBottomPadding,
  onChange,
  onKeyDown,
  onFocus,
  onBlur,
  onSelect,
}: NoteTextCanvasProps) {
  const t = useTranslations('navigation.notes.editor')
  // On the phone the textarea never scrolls itself: it grows to its content and the surrounding
  // scroller (title row plus text) scrolls, so no layout height changes while scrolling.
  useLayoutEffect(() => {
    const el = editorRef.current
    if (!el || !isMobileViewport) return
    const fit = () => {
      el.style.height = 'auto'
      el.style.height = `${el.scrollHeight}px`
    }
    fit()
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [editorRef, isMobileViewport, markdown, mobileEditorBottomPadding])
  // The frame owns the type. The insets belong to the field itself, so that a selection can start in the
  // margin beside the text and a click below the last line still sets the caret.
  return (
    <div className="nc-markdown-canvas" data-phone={isMobileViewport || undefined}>
      <Textarea
        ref={editorRef}
        appearance="bare"
        className="nc-markdown-field"
        style={{
          padding: isMobileViewport
            ? `var(--sara-space-4) var(--sara-space-4) ${mobileEditorBottomPadding}`
            : 'calc(var(--sara-space-3) * var(--sara-density-factor)) calc(var(--sara-space-3) * var(--sara-density-factor)) calc(var(--sara-space-12) * var(--sara-density-factor))',
        }}
        value={markdown}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onBlur={onBlur}
        onSelect={onSelect}
        placeholder={t('startWriting')}
        aria-label={t('startWriting')}
      />
    </div>
  )
}
