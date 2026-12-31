import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { checkAssetDuplicates, uploadChatFile } = vi.hoisted(() => ({
  checkAssetDuplicates: vi.fn(),
  uploadChatFile: vi.fn(),
}))

vi.mock('@/lib/api/assets', () => ({ checkAssetDuplicates }))
vi.mock('@/lib/chat-upload', () => ({
  cancelChatUpload: vi.fn(),
  chatUploadRejectionFromError: () => ({ messageKey: 'chat.uploads.rejected.server' }),
  isChatAudioFile: () => false,
  uploadChatFile,
  validateChatUploadFile: () => null,
}))

import { useChatUploads } from './use-chat-uploads'

const MATCHES = [
  {
    asset_id: 'existing-newest',
    name: 'recording.m4a',
    uploaded_at: '2026-10-09T10:00:00.000Z',
    mime: 'audio/mp4',
    size_bytes: 120,
    confidence: 'probable' as const,
  },
  {
    asset_id: 'existing-older',
    name: 'recording.m4a',
    uploaded_at: '2026-10-08T10:00:00.000Z',
    mime: 'audio/mp4',
    size_bytes: 120,
    confidence: 'probable' as const,
  },
]

const ATTACHMENT = {
  upload_draft_id: 'draft-new',
  asset_id: 'uploaded-new',
  asset_version_id: 'version-new',
  filename: 'recording.m4a',
  mime: 'audio/mp4',
  size_bytes: 120,
  uploaded_at: '2026-10-10T10:00:00.000Z',
  readiness: 'ready' as const,
  duplicate_check_status: 'checked' as const,
}

function mount(onExistingAsset = vi.fn(), onDiscardUploadedAsset = vi.fn()) {
  const result = renderHook(() =>
    useChatUploads({
      threadId: 'thread-1',
      tenantScopeId: 'tenant-1',
      actorUserId: 'user-1',
      limits: { maxAudioUploadMb: 64 },
      ensureThread: vi.fn(async () => 'thread-1'),
      onExistingAsset,
      onDiscardUploadedAsset,
    })
  )
  return { ...result, onExistingAsset, onDiscardUploadedAsset }
}

beforeEach(() => {
  vi.clearAllMocks()
  checkAssetDuplicates.mockResolvedValue({
    status: 'checked',
    matches: MATCHES,
    matches_count: 2,
    candidate_fingerprint: 'full_sha256:candidate',
  })
  uploadChatFile.mockResolvedValue(ATTACHMENT)
})

describe('useChatUploads duplicate choices', () => {
  it('keeps every candidate, uploads only after “upload anyway”, and links an existing choice without upload', async () => {
    const first = mount()
    const file = new File(['recording'], 'recording.m4a', { type: 'audio/mp4' })
    act(() => first.result.current.addFiles([file]))
    await waitFor(() => expect(first.result.current.items[0]?.status).toBe('needs-choice'))
    expect(first.result.current.items[0]?.duplicateMatches).toHaveLength(2)
    expect(first.result.current.items[0]?.duplicateMatchCount).toBe(2)
    expect(first.result.current.readyAttachments).toEqual([])
    expect(uploadChatFile).not.toHaveBeenCalled()

    const itemId = first.result.current.items[0]!.id
    act(() => first.result.current.uploadDuplicateAnyway(itemId))
    await waitFor(() => expect(uploadChatFile).toHaveBeenCalledTimes(1))
    first.unmount()

    uploadChatFile.mockClear()
    const onExistingAsset = vi.fn()
    const second = mount(onExistingAsset)
    act(() => second.result.current.addFiles([file]))
    await waitFor(() => expect(second.result.current.items[0]?.status).toBe('needs-choice'))
    const secondItemId = second.result.current.items[0]!.id
    let selected: ReturnType<typeof second.result.current.useExisting>
    act(() => {
      selected = second.result.current.useExisting(secondItemId)
    })
    expect(selected!.asset_id).toBe('existing-newest')
    expect(onExistingAsset).not.toHaveBeenCalled()
    expect(uploadChatFile).not.toHaveBeenCalled()
  })

  it('asks about a server-confirmed duplicate after upload and targets only that new copy for discard', async () => {
    checkAssetDuplicates.mockResolvedValue({ status: 'checked', matches: [], matches_count: 0 })
    uploadChatFile.mockResolvedValue({
      ...ATTACHMENT,
      duplicate_of: {
        asset_id: 'existing-exact',
        name: 'recording.m4a',
        uploaded_at: '2026-10-09T10:00:00.000Z',
      },
    })
    const onExistingAsset = vi.fn()
    const onDiscardUploadedAsset = vi.fn()
    const { result } = mount(onExistingAsset, onDiscardUploadedAsset)
    act(() => result.current.addFiles([new File(['recording'], 'recording.m4a')]))
    await waitFor(() => expect(result.current.items[0]?.duplicateState).toBe('post-upload'))
    const itemId = result.current.items[0]!.id
    act(() => result.current.useExisting(itemId))
    expect(onExistingAsset).not.toHaveBeenCalled()
    expect(onDiscardUploadedAsset).toHaveBeenCalledWith('uploaded-new', 'recording.m4a')
    expect(uploadChatFile).toHaveBeenCalledTimes(1)
  })

  it('never asks a second time after “upload anyway”, whatever the upload reports', async () => {
    uploadChatFile.mockResolvedValue({
      ...ATTACHMENT,
      duplicate_of: {
        asset_id: 'existing-newest',
        name: 'recording.m4a',
        uploaded_at: '2026-10-09T10:00:00.000Z',
      },
    })
    const { result } = mount()
    const file = new File(['recording'], 'recording.m4a', { type: 'audio/mp4' })
    act(() => result.current.addFiles([file]))
    await waitFor(() => expect(result.current.items[0]?.status).toBe('needs-choice'))
    act(() => result.current.uploadDuplicateAnyway(result.current.items[0]!.id))
    await waitFor(() => expect(result.current.items[0]?.status).toBe('ready'))
    /* The same file picked again in this draft follows the choice already made. */
    act(() => result.current.addFiles([file]))
    await waitFor(() => expect(uploadChatFile).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.items[1]?.status).toBe('ready'))
  })

  it('keeps upload available and records an unavailable precheck without implying there are no matches', async () => {
    checkAssetDuplicates.mockResolvedValue({ status: 'unavailable', matches: [], matches_count: 0 })
    const { result } = mount()
    act(() => result.current.addFiles([new File(['recording'], 'recording.m4a')]))
    await waitFor(() => expect(uploadChatFile).toHaveBeenCalledTimes(1))
    expect(result.current.items[0]?.duplicateCheckUnavailable).toBe(true)
  })

  it('does not apply a remembered asset choice when the actor changes or the match disappears', async () => {
    const onExistingAsset = vi.fn()
    const file = new File(['recording'], 'recording.m4a', { type: 'audio/mp4' })
    const { result, rerender } = renderHook(
      ({ actorUserId }: { actorUserId: string }) =>
        useChatUploads({
          threadId: 'thread-1',
          tenantScopeId: 'tenant-1',
          actorUserId,
          limits: { maxAudioUploadMb: 64 },
          ensureThread: vi.fn(async () => 'thread-1'),
          onExistingAsset,
        }),
      { initialProps: { actorUserId: 'user-1' } }
    )
    checkAssetDuplicates.mockResolvedValueOnce({
      status: 'checked',
      matches: MATCHES,
      matches_count: MATCHES.length,
      candidate_fingerprint: 'full_sha256:candidate',
    })
    act(() => result.current.addFiles([file]))
    await waitFor(() => expect(result.current.items[0]?.status).toBe('needs-choice'))
    const firstId = result.current.items[0]!.id
    act(() => result.current.useExisting(firstId))

    rerender({ actorUserId: 'user-2' })
    checkAssetDuplicates.mockResolvedValueOnce({
      status: 'checked',
      matches: MATCHES,
      matches_count: MATCHES.length,
      candidate_fingerprint: 'full_sha256:candidate',
    })
    act(() => result.current.addFiles([file]))
    await waitFor(() => expect(result.current.items[0]?.status).toBe('needs-choice'))
    expect(onExistingAsset).not.toHaveBeenCalled()
    expect(uploadChatFile).not.toHaveBeenCalled()
    act(() => result.current.useExisting(result.current.items[0]!.id))

    checkAssetDuplicates.mockResolvedValueOnce({ status: 'checked', matches: [], matches_count: 0 })
    act(() => result.current.addFiles([file]))
    await waitFor(() => expect(uploadChatFile).toHaveBeenCalledTimes(1))
  })

  it('does not upload invisibly when the chip is removed while duplicate checking is pending', async () => {
    let resolveCheck!: (result: unknown) => void
    checkAssetDuplicates.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCheck = resolve
      })
    )
    const { result } = mount()
    act(() => result.current.addFiles([new File(['recording'], 'recording.m4a')]))
    const itemId = result.current.items[0]!.id
    act(() => result.current.remove(itemId))
    await act(async () => {
      resolveCheck({ status: 'checked', matches: [], matches_count: 0 })
      await Promise.resolve()
    })
    expect(result.current.items).toEqual([])
    expect(uploadChatFile).not.toHaveBeenCalled()
  })
})

describe('message upload batch limits', () => {
  it('keeps 52 dropped files in one thread across delayed duplicate checks and retains the deferred files for retry', async () => {
    const checks: Array<(value: unknown) => void> = []
    checkAssetDuplicates.mockImplementation(() => new Promise((resolve) => checks.push(resolve)))
    uploadChatFile.mockImplementation(async ({ file }: { file: File }) => ({
      ...ATTACHMENT,
      upload_draft_id: file.name,
      filename: file.name,
    }))
    const ensureThread = vi.fn(async () => 'created-thread')
    const { result, rerender } = renderHook(
      ({ threadId }) =>
        useChatUploads({
          threadId,
          tenantScopeId: 'tenant-1',
          actorUserId: 'user-1',
          limits: { maxAudioUploadMb: 64 },
          ensureThread,
        }),
      { initialProps: { threadId: '' } }
    )
    act(() =>
      result.current.addFiles(
        Array.from(
          { length: 52 },
          (_, index) => new File(['tiny'], `${index}.txt`, { type: 'text/plain' })
        )
      )
    )
    expect(result.current.items).toHaveLength(52)
    expect(checks).toHaveLength(50)
    const noDuplicates = { status: 'checked', matches: [], matches_count: 0 }
    await act(async () => {
      checks[0]?.(noDuplicates)
    })
    await waitFor(() => expect(ensureThread).toHaveBeenCalledTimes(1))
    // The route has not adopted the new thread yet. A second pick still shares its capacity.
    act(() => result.current.addFiles([new File(['tiny'], 'later.txt', { type: 'text/plain' })]))
    expect(checks).toHaveLength(50)
    const later = result.current.items.find((item) => item.name === 'later.txt')!
    expect(later.rejection?.messageKey).toBe('chat.uploads.rejected.deferred')
    act(() => result.current.remove(later.id))
    await act(async () => {
      for (const resolve of checks.slice(1)) resolve(noDuplicates)
    })
    rerender({ threadId: 'created-thread' })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(50))
    expect(ensureThread).toHaveBeenCalledTimes(1)
    const deferred = result.current.items.filter(
      (item) => item.rejection?.messageKey === 'chat.uploads.rejected.deferred'
    )
    expect(deferred.map((item) => item.name)).toEqual(['50.txt', '51.txt'])
    act(() => result.current.markAttached(result.current.readyAttachments))
    expect(result.current.items).toHaveLength(2)
    act(() => {
      for (const item of deferred) result.current.retry(item.id)
    })
    await act(async () => {
      for (const resolve of checks.slice(50)) resolve(noDuplicates)
    })
    await waitFor(() => expect(result.current.readyAttachments).toHaveLength(2))
    expect(ensureThread).toHaveBeenCalledTimes(1)
  })
})
