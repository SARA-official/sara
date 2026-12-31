import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useNoteAiActions } from '../hooks/useNoteAiActions'

const notesApiMock = vi.hoisted(() => ({
  runAiAction: vi.fn(),
}))

vi.mock('@/lib/api/notes', () => ({ notesApi: notesApiMock }))

describe('useNoteAiActions', () => {
  beforeEach(() => notesApiMock.runAiAction.mockReset())

  it('delegates the action to the Notes API and trims optional instructions', async () => {
    notesApiMock.runAiAction.mockResolvedValue({ output_markdown: '# Result' })
    const onError = vi.fn()
    const { result } = renderHook(() => useNoteAiActions({ onError }))

    let output: string | null = null
    await act(async () => {
      output = await result.current.runAction('note-id', 'structure', 'Draft', '  Focus  ')
    })

    expect(output).toBe('# Result')
    expect(notesApiMock.runAiAction).toHaveBeenCalledWith('note-id', {
      action: 'structure',
      input_markdown: 'Draft',
      instruction: 'Focus',
    })
    expect(result.current.aiBusy).toBe(false)
    expect(onError).not.toHaveBeenCalled()
  })

  it('keeps the busy state active until the backend preview resolves', async () => {
    let resolve!: (value: { output_markdown: string }) => void
    notesApiMock.runAiAction.mockReturnValue(
      new Promise<{ output_markdown: string }>((promiseResolve) => {
        resolve = promiseResolve
      })
    )
    const { result } = renderHook(() => useNoteAiActions({ onError: vi.fn() }))
    let action!: Promise<string | null>

    await act(async () => {
      action = result.current.runAction('note-id', 'rewrite', 'Draft')
      await Promise.resolve()
    })
    expect(result.current.aiBusy).toBe(true)

    await act(async () => {
      resolve({ output_markdown: 'Preview' })
      await action
    })
    expect(result.current.aiBusy).toBe(false)
  })
})
