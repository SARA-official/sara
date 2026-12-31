import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useNoteVersions } from '../hooks/useNoteVersions'
import type { NoteDetail, NoteVersion } from '@/lib/api/notes'

const notesApiMock = vi.hoisted(() => ({
  listNoteVersions: vi.fn(),
  getContent: vi.fn(),
  createCheckpoint: vi.fn(),
  restoreVersion: vi.fn(),
}))

vi.mock('@/lib/api/notes', () => ({ notesApi: notesApiMock }))

const version = (number: number) => ({ version_number: number }) as NoteVersion

describe('useNoteVersions', () => {
  beforeEach(() => {
    notesApiMock.listNoteVersions.mockReset()
    notesApiMock.getContent.mockReset()
    notesApiMock.createCheckpoint.mockReset()
    notesApiMock.restoreVersion.mockReset()
  })

  it('loads the next page using the current offset and appends it', async () => {
    notesApiMock.listNoteVersions.mockResolvedValue({
      versions: [version(2), version(3)],
      total: 3,
    })
    let current = {
      versions: [version(1)],
      version_total: 3,
    } as NoteDetail

    const { result } = renderHook(() =>
      useNoteVersions({
        selectedNoteId: 'note-id',
        selectedNote: current,
        onNoteUpdated: (updater) => {
          current = updater(current)
        },
        onError: vi.fn(),
      })
    )

    await act(async () => {
      await result.current.loadMoreVersions()
    })

    expect(notesApiMock.listNoteVersions).toHaveBeenCalledWith('note-id', 1, 100)
    expect(current.versions.map((item) => item.version_number)).toEqual([1, 2, 3])
    expect(current.version_total).toBe(3)
  })

  it('does not request another page when all versions are loaded', async () => {
    const selectedNote = { versions: [version(1)], version_total: 1 } as NoteDetail
    const { result } = renderHook(() =>
      useNoteVersions({
        selectedNoteId: 'note-id',
        selectedNote,
        onNoteUpdated: vi.fn(),
        onError: vi.fn(),
      })
    )

    await act(async () => {
      await result.current.loadMoreVersions()
    })

    expect(notesApiMock.listNoteVersions).not.toHaveBeenCalled()
  })

  it('loads a version preview and ignores a stale preview response', async () => {
    let resolveFirst!: (value: { markdown: string }) => void
    notesApiMock.getContent
      .mockReturnValueOnce(
        new Promise<{ markdown: string }>((resolve) => {
          resolveFirst = resolve
        })
      )
      .mockResolvedValueOnce({ markdown: 'Second' })
    const { result } = renderHook(() =>
      useNoteVersions({
        selectedNoteId: 'note-id',
        selectedNote: null,
        onNoteUpdated: vi.fn(),
        onError: vi.fn(),
      })
    )

    await act(async () => {
      const first = result.current.openVersionPreview({ version_number: 1 })
      await result.current.openVersionPreview({ version_number: 2 })
      resolveFirst({ markdown: 'First' })
      await first
    })

    expect(result.current.previewMarkdown).toBe('Second')
    expect(result.current.previewVersion).toMatchObject({ versionNumber: 2 })
    expect(result.current.previewLoading).toBe(false)
  })

  it('restores a version through the API and reports the updated note', async () => {
    const updated = { id: 'updated-note' } as NoteDetail
    notesApiMock.restoreVersion.mockResolvedValue(updated)
    const onNoteUpdated = vi.fn()
    const onUpdated = vi.fn()
    const onRestored = vi.fn()
    const { result } = renderHook(() =>
      useNoteVersions({
        selectedNoteId: 'note-id',
        selectedNote: null,
        onNoteUpdated,
        onUpdated,
        onRestored,
        onError: vi.fn(),
      })
    )

    await act(async () => {
      await result.current.restoreVersion(4)
    })

    expect(notesApiMock.restoreVersion).toHaveBeenCalledWith('note-id', 4)
    expect(onNoteUpdated).toHaveBeenCalledOnce()
    expect(onUpdated).toHaveBeenCalledWith(updated)
    expect(onRestored).toHaveBeenCalledWith(4)
  })
})
