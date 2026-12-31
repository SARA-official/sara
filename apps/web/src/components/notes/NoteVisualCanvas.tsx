import type { KeyboardEventHandler, RefObject } from 'react'

type NoteVisualCanvasProps = {
  visualEditorRef: RefObject<HTMLDivElement | null>
  isMobileViewport: boolean
  mobileEditorBottomPadding: string
  onInput: () => void
  onClick: (event: React.MouseEvent<HTMLDivElement>) => void
  onKeyDown: KeyboardEventHandler<HTMLDivElement>
  onFocus: () => void
  onBlur: () => void
}

export function NoteVisualCanvas({
  visualEditorRef,
  isMobileViewport,
  mobileEditorBottomPadding,
  onInput,
  onClick,
  onKeyDown,
  onFocus,
  onBlur,
}: NoteVisualCanvasProps) {
  return (
    <div
      ref={visualEditorRef}
      contentEditable
      suppressContentEditableWarning
      onInput={onInput}
      onClick={onClick}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onBlur={onBlur}
      className="nc-visual-canvas"
      data-phone={isMobileViewport || undefined}
      style={isMobileViewport ? { paddingBottom: mobileEditorBottomPadding } : undefined}
    />
  )
}
