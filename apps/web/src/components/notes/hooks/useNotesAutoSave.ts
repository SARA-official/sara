import { useCallback, useRef, useState, type MutableRefObject } from 'react'

import type { NoteDetail, NoteStatus } from '@/lib/api/notes'
import { notesApi } from '@/lib/api/notes'

export type MetadataPatch = { title?: string; status?: NoteStatus; pinned?: boolean }

type UseNotesAutoSaveOptions = {
  activeNoteIdRef: MutableRefObject<string | null>
  lastSavedMarkdownRef: MutableRefObject<string>
  unmountedRef: MutableRefObject<boolean>
  applyNoteToList: (detail: NoteDetail) => void
  onContentUpdated: (detail: NoteDetail) => void
  onMetadataUpdated: (detail: NoteDetail, patch: MetadataPatch) => void
}

export async function saveContentBeforeCheckpoint(
  noteId: string,
  markdown: string,
  lastSavedMarkdownRef: MutableRefObject<string>
) {
  if (markdown === lastSavedMarkdownRef.current) return
  await notesApi
    .updateContent(noteId, markdown)
    .then(() => {
      lastSavedMarkdownRef.current = markdown
    })
    .catch(() => {})
}

export function useNotesAutoSave({
  activeNoteIdRef,
  lastSavedMarkdownRef,
  unmountedRef,
  applyNoteToList,
  onContentUpdated,
  onMetadataUpdated,
}: UseNotesAutoSaveOptions) {
  const [contentSaving, setContentSaving] = useState(false)
  const [metaSaving, setMetaSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const contentSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const metadataSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const queuedContentRef = useRef<{ noteId: string; markdown: string } | null>(null)
  const queuedMetadataRef = useRef<{ noteId: string; patch: MetadataPatch } | null>(null)
  const contentInFlightRef = useRef(false)
  const metadataInFlightRef = useRef(false)

  const flushMetadata = useCallback(
    async (noteId: string, patch: MetadataPatch) => {
      if (metadataInFlightRef.current) {
        queuedMetadataRef.current = { noteId, patch }
        return
      }
      metadataInFlightRef.current = true
      setMetaSaving(true)
      setSaveError(null)
      try {
        const updated = await notesApi.patchNote(noteId, patch)
        if (activeNoteIdRef.current !== noteId) return
        onMetadataUpdated(updated, patch)
        applyNoteToList(updated)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to save note metadata'
        if (!queuedMetadataRef.current) setSaveError(message)
      } finally {
        metadataInFlightRef.current = false
        setMetaSaving(false)
        const queued = queuedMetadataRef.current
        queuedMetadataRef.current = null
        if (!unmountedRef.current && queued && queued.noteId === activeNoteIdRef.current) {
          void flushMetadata(queued.noteId, queued.patch)
        }
      }
    },
    [activeNoteIdRef, applyNoteToList, onMetadataUpdated, unmountedRef]
  )

  const flushContent = useCallback(
    async (noteId: string, content: string) => {
      if (contentInFlightRef.current) {
        queuedContentRef.current = { noteId, markdown: content }
        return
      }
      contentInFlightRef.current = true
      setContentSaving(true)
      setSaveError(null)
      try {
        const updated = await notesApi.updateContent(noteId, content)
        if (activeNoteIdRef.current !== noteId) return
        onContentUpdated(updated)
        applyNoteToList(updated)
        lastSavedMarkdownRef.current = content
      } catch (error) {
        setSaveError(error instanceof Error ? error.message : 'Failed to save note content')
      } finally {
        contentInFlightRef.current = false
        setContentSaving(false)
        const queued = queuedContentRef.current
        queuedContentRef.current = null
        if (
          !unmountedRef.current &&
          queued &&
          queued.noteId === activeNoteIdRef.current &&
          queued.markdown !== lastSavedMarkdownRef.current
        ) {
          void flushContent(queued.noteId, queued.markdown)
        }
      }
    },
    [activeNoteIdRef, applyNoteToList, lastSavedMarkdownRef, onContentUpdated, unmountedRef]
  )

  const scheduleContentSave = useCallback(
    (noteId: string, content: string, delay = 900) => {
      if (contentSaveTimerRef.current) clearTimeout(contentSaveTimerRef.current)
      contentSaveTimerRef.current = setTimeout(() => {
        if (activeNoteIdRef.current === noteId) void flushContent(noteId, content)
      }, delay)
    },
    [activeNoteIdRef, flushContent]
  )

  const scheduleMetadataSave = useCallback(
    (noteId: string, patch: MetadataPatch, delay = 650) => {
      if (metadataSaveTimerRef.current) clearTimeout(metadataSaveTimerRef.current)
      metadataSaveTimerRef.current = setTimeout(() => {
        if (activeNoteIdRef.current === noteId) void flushMetadata(noteId, patch)
      }, delay)
    },
    [activeNoteIdRef, flushMetadata]
  )

  const flushBeforeSwitch = useCallback(
    async (leavingNoteId: string, currentMarkdown: string) => {
      const pending = queuedContentRef.current
      const unsaved =
        pending && pending.noteId === leavingNoteId
          ? pending.markdown
          : currentMarkdown !== lastSavedMarkdownRef.current
            ? currentMarkdown
            : null
      if (unsaved === null) return
      await notesApi.updateContent(leavingNoteId, unsaved).catch(() => {
        // A failed background flush must not block switching; the next visit loads saved content.
      })
    },
    [lastSavedMarkdownRef]
  )

  return {
    contentSaving,
    setContentSaving,
    metaSaving,
    setMetaSaving,
    saveError,
    setSaveError,
    contentSaveTimerRef,
    metadataSaveTimerRef,
    queuedContentRef,
    queuedMetadataRef,
    contentInFlightRef,
    metadataInFlightRef,
    flushContent,
    flushMetadata,
    scheduleContentSave,
    scheduleMetadataSave,
    flushBeforeSwitch,
  }
}
