import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useNoteLinks } from '../hooks/useNoteLinks'
import type { LinkableEntity, NoteDetail } from '@/lib/api/notes'

const notesApiMock = vi.hoisted(() => ({
  searchEntities: vi.fn(),
  addLinks: vi.fn(),
  removeLink: vi.fn(),
}))

vi.mock('@/lib/api/notes', () => ({ notesApi: notesApiMock }))

const entity = (label: string): LinkableEntity => ({
  entity_type: 'contact',
  entity_id: label.toLowerCase(),
  label,
  secondary: null,
})

describe('useNoteLinks', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    notesApiMock.searchEntities.mockReset()
    notesApiMock.addLinks.mockReset()
    notesApiMock.removeLink.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('debounces entity search and stores results in the bounded cache', async () => {
    notesApiMock.searchEntities.mockResolvedValue({ items: [entity('Alice')] })
    const { result } = renderHook(() => useNoteLinks({ selectedNoteId: 'note-id' }))

    act(() => {
      result.current.setLinkDraft((previous) => ({ ...previous, search_text: ' ali ' }))
    })
    act(() => vi.advanceTimersByTime(179))
    expect(notesApiMock.searchEntities).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(1)
      await Promise.resolve()
    })

    expect(notesApiMock.searchEntities).toHaveBeenCalledWith({
      q: 'ali',
      entity_type: 'contact',
      limit: 8,
    })
    expect(result.current.linkResults).toEqual([entity('Alice')])
    expect(result.current.linkCache['contact:alice']).toMatchObject({ label: 'Alice' })
  })

  it('ignores results from a cancelled search after the query changes', async () => {
    let resolveFirst!: (value: { items: LinkableEntity[] }) => void
    const first = new Promise<{ items: LinkableEntity[] }>((resolve) => {
      resolveFirst = resolve
    })
    notesApiMock.searchEntities
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce({ items: [entity('Bob')] })
    const { result } = renderHook(() => useNoteLinks({ selectedNoteId: 'note-id' }))

    act(() => {
      result.current.setLinkDraft((previous) => ({ ...previous, search_text: 'a' }))
    })
    act(() => vi.advanceTimersByTime(180))
    act(() => {
      result.current.setLinkDraft((previous) => ({ ...previous, search_text: 'b' }))
    })
    act(() => vi.advanceTimersByTime(180))
    await act(async () => Promise.resolve())
    expect(result.current.linkResults).toEqual([entity('Bob')])

    await act(async () => {
      resolveFirst({ items: [entity('Alice')] })
      await Promise.resolve()
    })
    expect(result.current.linkResults).toEqual([entity('Bob')])
  })

  it('delegates link mutations and reports the updated note', async () => {
    const updated = { id: 'note-id', links: [] } as unknown as NoteDetail
    notesApiMock.addLinks.mockResolvedValue(updated)
    notesApiMock.removeLink.mockResolvedValue(updated)
    const onUpdated = vi.fn()
    const { result } = renderHook(() =>
      useNoteLinks({
        selectedNoteId: 'note-id',
        onUpdated,
        selectedNote: { id: 'note-id', links: [] } as unknown as NoteDetail,
      })
    )

    act(() => {
      result.current.setLinkDraft((previous) => ({ ...previous, entity_id: 'entity-id' }))
    })
    await act(async () => result.current.addLink())
    expect(notesApiMock.addLinks).toHaveBeenCalledWith('note-id', [
      { entity_type: 'contact', entity_id: 'entity-id', link_type: 'related' },
    ])
    expect(onUpdated).toHaveBeenCalledWith(updated)

    await act(async () => result.current.removeLink('link-id'))
    expect(notesApiMock.removeLink).toHaveBeenCalledWith('note-id', 'link-id')
    expect(onUpdated).toHaveBeenCalledTimes(2)
  })
})
