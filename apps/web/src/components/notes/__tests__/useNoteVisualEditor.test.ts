import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { useNoteVisualEditor } from '../hooks/useNoteVisualEditor'

describe('useNoteVisualEditor', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('defaults mobile editors to visual mode and persists a later change', () => {
    const { result } = renderHook(() =>
      useNoteVisualEditor({ storageKey: 'notes.editor-mode.test', isMobileViewport: true })
    )

    expect(result.current.editorMode).toBe('visual')

    act(() => result.current.setEditorMode('text'))

    expect(result.current.editorMode).toBe('text')
    expect(localStorage.getItem('notes.editor-mode.test')).toBe('text')
  })

  it('restores a stored mode instead of applying the mobile default', () => {
    localStorage.setItem('notes.editor-mode.test', 'text')

    const { result } = renderHook(() =>
      useNoteVisualEditor({ storageKey: 'notes.editor-mode.test', isMobileViewport: true })
    )

    expect(result.current.editorMode).toBe('text')
  })
})
