import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useNoteMobileEditorInteractions } from '../hooks/useNoteMobileEditorInteractions'

describe('useNoteMobileEditorInteractions', () => {
  it('captures and restores text selection around mobile preview', () => {
    const editor = document.createElement('textarea')
    editor.value = 'preview this selection'
    document.body.appendChild(editor)
    editor.focus()
    editor.setSelectionRange(8, 20)
    const editorRef = { current: editor }
    const visualEditorRef = { current: null }
    const setPreviewOpen = vi.fn()
    const setMoreOpen = vi.fn()
    const setHeaderVisible = vi.fn()
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0)
      return 0
    })

    const { result } = renderHook(() =>
      useNoteMobileEditorInteractions({
        isMobileViewport: true,
        editorMode: 'text',
        editorRef,
        visualEditorRef,
        getSelectionTarget: () => ({ hasSelection: true }),
        setMobilePreviewOpen: setPreviewOpen,
        setMobileVisualMoreOpen: setMoreOpen,
        setMobileHeaderVisible: setHeaderVisible,
      })
    )

    act(() => result.current.openMobilePreview())
    expect(setPreviewOpen).toHaveBeenCalledWith(true)
    editor.setSelectionRange(0, 0)
    act(() => result.current.closeMobilePreview())
    expect(setPreviewOpen).toHaveBeenLastCalledWith(false)
    expect(editor.selectionStart).toBe(8)
    expect(editor.selectionEnd).toBe(20)
    frame.mockRestore()
    editor.remove()
  })

  it('locks mobile gestures while an editor selection is active', () => {
    const editor = document.createElement('textarea')
    editor.value = 'selected text'
    editor.setSelectionRange(0, 8)
    const { result } = renderHook(() =>
      useNoteMobileEditorInteractions({
        isMobileViewport: true,
        editorMode: 'text',
        editorRef: { current: editor },
        visualEditorRef: { current: null },
        getSelectionTarget: () => ({ hasSelection: false }),
        setMobilePreviewOpen: vi.fn(),
        setMobileVisualMoreOpen: vi.fn(),
        setMobileHeaderVisible: vi.fn(),
      })
    )

    expect(result.current.hasActiveEditorSelection()).toBe(true)
  })
})
