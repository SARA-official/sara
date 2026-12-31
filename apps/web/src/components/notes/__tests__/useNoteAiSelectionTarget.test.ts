import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useNoteAiSelectionTarget } from '../hooks/useNoteAiSelectionTarget'

describe('useNoteAiSelectionTarget', () => {
  it('returns the selected Markdown range in text mode', () => {
    const editor = document.createElement('textarea')
    editor.value = 'first selected text'
    editor.selectionStart = 6
    editor.selectionEnd = 14

    const { result } = renderHook(() =>
      useNoteAiSelectionTarget({
        editorMode: 'text',
        markdown: editor.value,
        editorRef: { current: editor },
        visualEditorRef: { current: null },
      })
    )

    expect(result.current()).toEqual({
      hasSelection: true,
      start: 6,
      end: 14,
      selectedText: 'selected',
    })
  })
})
