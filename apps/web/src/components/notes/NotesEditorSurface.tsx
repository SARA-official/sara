'use client'

import type { ComponentProps, TouchEventHandler } from 'react'
import { MobileEditorHeader } from './MobileEditorHeader'
import { NoteEditor } from './NoteEditor'
import { NoteEditorContent } from './NoteEditorContent'
import { useTranslations } from 'next-intl'
import {
  NoteEditorEmptyState,
  NoteEditorErrorState,
  NoteEditorIdleState,
  NoteEditorLoadingState,
} from './NoteEditorStates'

type NotesEditorSurfaceProps = {
  selectedNoteId: string | null
  hasSelectedNote: boolean
  loadingNote: boolean
  isMobileViewport: boolean
  onTouchStart: TouchEventHandler<HTMLElement>
  onTouchEnd: TouchEventHandler<HTMLElement>
  mobileHeaderProps: ComponentProps<typeof MobileEditorHeader>
  headerPlacement?: ComponentProps<typeof MobileEditorHeader>['placement']
  contentProps: ComponentProps<typeof NoteEditorContent>
  onCreateNote: () => void
  /** State of the notes list; it decides what stands here while no note is open. */
  listState?: 'loading' | 'failed' | 'filtered' | 'ready'
  onRetryList?: () => void
  onResetFilters?: () => void
  /** The open note could not be read. */
  noteFailed?: boolean
  onRetryNote?: () => void
}

export function NotesEditorSurface({
  selectedNoteId,
  hasSelectedNote,
  loadingNote,
  isMobileViewport,
  onTouchStart,
  onTouchEnd,
  mobileHeaderProps,
  headerPlacement,
  contentProps,
  onCreateNote,
  listState = 'ready',
  onRetryList,
  onResetFilters,
  noteFailed = false,
  onRetryNote,
}: NotesEditorSurfaceProps) {
  const t = useTranslations('navigation.notes.editor.toast')
  const showSkeleton = selectedNoteId ? loadingNote : listState === 'loading'
  const failedNote = Boolean(selectedNoteId) && noteFailed && !loadingNote
  return (
    <NoteEditor onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
      {isMobileViewport && <MobileEditorHeader {...mobileHeaderProps} placement={headerPlacement} />}
      {!selectedNoteId && listState === 'ready' && (
        <NoteEditorEmptyState onCreateNote={onCreateNote} />
      )}
      {!selectedNoteId &&
        (listState === 'filtered' || (listState === 'failed' && !isMobileViewport)) && (
          <NoteEditorIdleState
            onCreateNote={onCreateNote}
            onReset={isMobileViewport ? onResetFilters : undefined}
          />
        )}
      {/* On the desktop the list beside this pane carries the message and the retry. */}
      {!selectedNoteId && listState === 'failed' && isMobileViewport && onRetryList && (
        <NoteEditorErrorState message={t('loadNotesFailed')} onRetry={onRetryList} />
      )}
      {showSkeleton && <NoteEditorLoadingState />}
      {failedNote && onRetryNote && (
        <NoteEditorErrorState message={t('loadNote')} onRetry={onRetryNote} />
      )}
      {selectedNoteId && !loadingNote && !failedNote && hasSelectedNote && (
        <NoteEditorContent {...contentProps} />
      )}
    </NoteEditor>
  )
}
