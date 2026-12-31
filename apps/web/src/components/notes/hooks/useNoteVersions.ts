import { useCallback, useRef, useState } from 'react'
import { notesApi, type NoteDetail, type NoteVersion } from '@/lib/api/notes'

export type NoteVersionPreview = {
  versionNumber: number
  isCheckpoint: boolean
  checkpointLabel: string | null
}

type UseNoteVersionsOptions = {
  selectedNoteId: string | null
  selectedNote: NoteDetail | null
  onNoteUpdated: (updater: (note: NoteDetail) => NoteDetail) => void
  onError: (error: unknown) => void
  onPreviewError?: (error: unknown) => void
  onCheckpointError?: (error: unknown) => void
  onRestoreError?: (error: unknown) => void
  onCheckpointCreated?: () => void
  onPreviewCheckpointCreated?: () => void
  beforeCreateCheckpoint?: () => Promise<void>
  onUpdated?: (note: NoteDetail) => void
  onRestored?: (versionNumber: number) => void | Promise<void>
}

export function useNoteVersions({
  selectedNoteId,
  selectedNote,
  onNoteUpdated,
  onError,
  onPreviewError = onError,
  onCheckpointError = onError,
  onRestoreError = onError,
  onCheckpointCreated,
  onPreviewCheckpointCreated,
  beforeCreateCheckpoint,
  onUpdated,
  onRestored,
}: UseNoteVersionsOptions) {
  const [loadingMoreVersions, setLoadingMoreVersions] = useState(false)
  const [checkpointLabel, setCheckpointLabel] = useState('')
  const [checkpointNote, setCheckpointNote] = useState('')
  const [creatingCheckpoint, setCreatingCheckpoint] = useState(false)
  const [previewVersion, setPreviewVersion] = useState<NoteVersionPreview | null>(null)
  const [previewMarkdown, setPreviewMarkdown] = useState('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const previewRequestRef = useRef(0)

  const loadMoreVersions = useCallback(async () => {
    if (!selectedNoteId || !selectedNote) return
    const loaded = selectedNote.versions.length
    const total = selectedNote.version_total ?? loaded
    if (loaded >= total) return
    setLoadingMoreVersions(true)
    try {
      const page = await notesApi.listNoteVersions(selectedNoteId, loaded, 100)
      onNoteUpdated((prev) => ({
        ...prev,
        versions: [...prev.versions, ...page.versions],
        version_total: page.total,
      }))
    } catch (error) {
      onError(error)
    } finally {
      setLoadingMoreVersions(false)
    }
  }, [onError, onNoteUpdated, selectedNote, selectedNoteId])

  const createCheckpoint = useCallback(async () => {
    if (!selectedNoteId) return
    const label = checkpointLabel.trim() || `Checkpoint ${new Date().toLocaleString()}`
    await beforeCreateCheckpoint?.()
    setCreatingCheckpoint(true)
    try {
      const updated = await notesApi.createCheckpoint(selectedNoteId, {
        label,
        ...(checkpointNote.trim() ? { note: checkpointNote.trim() } : {}),
      })
      onNoteUpdated(() => updated)
      onUpdated?.(updated)
      onCheckpointCreated?.()
    } catch (error) {
      onCheckpointError(error)
    } finally {
      setCreatingCheckpoint(false)
    }
  }, [
    beforeCreateCheckpoint,
    checkpointLabel,
    checkpointNote,
    onCheckpointCreated,
    onCheckpointError,
    onNoteUpdated,
    onUpdated,
    selectedNoteId,
  ])

  const openVersionPreview = useCallback(
    async (version: Pick<NoteVersion, 'version_number' | 'is_checkpoint' | 'checkpoint_label'>) => {
      if (!selectedNoteId) return
      const requestId = ++previewRequestRef.current
      setPreviewLoading(true)
      setPreviewVersion({
        versionNumber: version.version_number,
        isCheckpoint: Boolean(version.is_checkpoint),
        checkpointLabel: version.checkpoint_label || null,
      })
      try {
        const content = await notesApi.getContent(selectedNoteId, version.version_number)
        if (requestId !== previewRequestRef.current) return
        setPreviewMarkdown(content.markdown)
      } catch (error) {
        if (requestId !== previewRequestRef.current) return
        onPreviewError(error)
        setPreviewVersion(null)
      } finally {
        if (requestId === previewRequestRef.current) setPreviewLoading(false)
      }
    },
    [onPreviewError, selectedNoteId]
  )

  const createCheckpointFromPreview = useCallback(async () => {
    if (!selectedNoteId || !previewVersion || previewVersion.isCheckpoint) return
    try {
      const updated = await notesApi.createCheckpoint(selectedNoteId, {
        label: `Restored from v${previewVersion.versionNumber}`,
        version_number: previewVersion.versionNumber,
      })
      onNoteUpdated(() => updated)
      onUpdated?.(updated)
      onPreviewCheckpointCreated?.()
    } catch (error) {
      onCheckpointError(error)
    }
  }, [
    onCheckpointError,
    onNoteUpdated,
    onPreviewCheckpointCreated,
    onUpdated,
    previewVersion,
    selectedNoteId,
  ])

  const restoreVersion = useCallback(
    async (versionNumber: number) => {
      if (!selectedNoteId) return
      try {
        const updated = await notesApi.restoreVersion(selectedNoteId, versionNumber)
        onNoteUpdated(() => updated)
        onUpdated?.(updated)
        await onRestored?.(versionNumber)
      } catch (error) {
        onRestoreError(error)
      }
    },
    [onNoteUpdated, onRestoreError, onRestored, onUpdated, selectedNoteId]
  )

  return {
    loadingMoreVersions,
    setLoadingMoreVersions,
    checkpointLabel,
    setCheckpointLabel,
    checkpointNote,
    setCheckpointNote,
    creatingCheckpoint,
    setCreatingCheckpoint,
    previewVersion,
    setPreviewVersion,
    previewMarkdown,
    setPreviewMarkdown,
    previewLoading,
    setPreviewLoading,
    loadMoreVersions,
    createCheckpoint,
    openVersionPreview,
    createCheckpointFromPreview,
    restoreVersion,
  }
}
