import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useNoteDraft } from '../hooks/useNoteDraft'

describe('useNoteDraft', () => {
  it('keeps resetDraft stable across draft updates', () => {
    const { result, rerender } = renderHook(() => useNoteDraft())
    const initialResetDraft = result.current.resetDraft

    act(() => result.current.setMarkdown('draft'))
    rerender()

    expect(result.current.resetDraft).toBe(initialResetDraft)
  })
})
