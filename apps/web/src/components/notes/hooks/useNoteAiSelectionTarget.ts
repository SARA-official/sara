import { useCallback, type RefObject } from 'react'
import type { AiSelectionTarget } from './useNoteAiActions'

type UseNoteAiSelectionTargetOptions = {
  editorMode: 'text' | 'visual'
  markdown: string
  editorRef: RefObject<HTMLTextAreaElement | null>
  visualEditorRef: RefObject<HTMLDivElement | null>
}

export function useNoteAiSelectionTarget({
  editorMode,
  markdown,
  editorRef,
  visualEditorRef,
}: UseNoteAiSelectionTargetOptions) {
  return useCallback((): AiSelectionTarget => {
    if (editorMode === 'text' && editorRef.current) {
      const start = editorRef.current.selectionStart ?? 0
      const end = editorRef.current.selectionEnd ?? 0
      if (end > start) {
        return {
          hasSelection: true,
          start,
          end,
          selectedText: markdown.slice(start, end),
        }
      }
    }

    if (editorMode === 'visual' && visualEditorRef.current) {
      const selection = window.getSelection()
      if (selection && selection.rangeCount > 0) {
        const text = selection.toString().trim()
        const anchor = selection.anchorNode
        if (text && anchor && visualEditorRef.current.contains(anchor)) {
          const start = markdown.indexOf(text)
          if (start >= 0) {
            return {
              hasSelection: true,
              start,
              end: start + text.length,
              selectedText: text,
            }
          }
          return {
            hasSelection: true,
            start: null,
            end: null,
            selectedText: text,
          }
        }
      }
    }

    return {
      hasSelection: false,
      start: null,
      end: null,
      selectedText: markdown,
    }
  }, [editorMode, editorRef, markdown, visualEditorRef])
}
