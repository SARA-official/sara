import { useCallback, type RefObject } from 'react'

import { toggleMarkdownSelectionStyle } from '../lib/editor/formatting'
import { resolveMarkdownSelection, transformSelectedMarkdownLines } from '../lib/editor/selection'
import type { EditorMode } from './useNoteVisualEditor'

export function useNoteEditorSelectionFormatting({
  editorMode,
  editorRef,
  visualEditorRef,
  markdownRef,
  updateMarkdownValue,
}: {
  editorMode: EditorMode
  editorRef: RefObject<HTMLTextAreaElement | null>
  visualEditorRef: RefObject<HTMLDivElement | null>
  markdownRef: { current: string }
  updateMarkdownValue: (value: string, options?: { coalesce?: boolean }) => void
}) {
  const getSelectionRangeInMarkdown = useCallback(() => {
    return resolveMarkdownSelection({
      mode: editorMode,
      markdown: markdownRef.current,
      textSelection: editorRef.current
        ? {
            start: editorRef.current.selectionStart ?? 0,
            end: editorRef.current.selectionEnd ?? 0,
          }
        : null,
      visualRoot: visualEditorRef.current,
    })
  }, [editorMode, editorRef, markdownRef, visualEditorRef])

  const transformSelectedLines = useCallback(
    (transform: (line: string) => string) => {
      const next = transformSelectedMarkdownLines(
        markdownRef.current,
        getSelectionRangeInMarkdown(),
        transform
      )
      updateMarkdownValue(next, { coalesce: false })
    },
    [getSelectionRangeInMarkdown, markdownRef, updateMarkdownValue]
  )

  const toggleSelectionStyle = useCallback(
    (prefix: string, suffix: string) => {
      const editor = editorRef.current
      if (!editor) return
      const result = toggleMarkdownSelectionStyle(
        markdownRef.current,
        editor.selectionStart,
        editor.selectionEnd,
        prefix,
        suffix
      )
      updateMarkdownValue(result.value, { coalesce: false })
      requestAnimationFrame(() => {
        editor.focus()
        editor.setSelectionRange(result.selectionStart, result.selectionEnd)
      })
    },
    [editorRef, markdownRef, updateMarkdownValue]
  )

  return { getSelectionRangeInMarkdown, transformSelectedLines, toggleSelectionStyle }
}
