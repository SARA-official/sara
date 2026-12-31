import type { ComponentProps, TouchEventHandler } from 'react'
import type { NoteDetail, NoteStatus } from '@/lib/api/notes'
import { NotesInspectorContent } from '../NotesInspectorContent'
import { NotesInspectorSurface } from '../NotesInspectorSurface'
import type { LinkDraft, LinkEntityCache } from './useNoteLinks'

type NotesInspectorContentProps = ComponentProps<typeof NotesInspectorContent>

type UseNotesInspectorSurfacePropsOptions = {
  isMobileViewport: boolean
  editorFocused: boolean
  previewVisible: boolean
  showContext: boolean
  onToggleContext: () => void
  onTouchStart: TouchEventHandler<HTMLElement>
  onTouchEnd: TouchEventHandler<HTMLElement>
  sections: NotesInspectorContentProps['sections']
  onSectionsChange: NotesInspectorContentProps['onSectionsChange']
  selectedNote: NoteDetail | null
  selectedNoteId: string | null
  aiBusy: boolean
  aiMenuOpen: boolean
  aiProgressLabel: string
  onToggleAiMenu: () => void
  onRunAiAction: NotesInspectorContentProps['onRunAiAction']
  linkDraft: LinkDraft
  onLinkDraftChange: NotesInspectorContentProps['onLinkDraftChange']
  advancedLinkMode: boolean
  onAdvancedLinkModeChange: NotesInspectorContentProps['onAdvancedLinkModeChange']
  linkSearching: boolean
  linkResults: NotesInspectorContentProps['linkResults']
  showLinkResults: boolean
  onShowLinkResultsChange: NotesInspectorContentProps['onShowLinkResultsChange']
  addingLink: boolean
  linkCache: LinkEntityCache
  onSelectLinkResult: NotesInspectorContentProps['onSelectLinkResult']
  onAddLink: () => void
  onRemoveLink: (linkId: string) => void
  onNavigate: NotesInspectorContentProps['onNavigate']
  status: NoteStatus
  onStatusChange: NotesInspectorContentProps['onStatusChange']
  currentVersion: string
  words: number
  characters: number
  charactersExcludingSpaces: number
  createdBy: string
  checkpointLabel: string
  onCheckpointLabelChange: (value: string) => void
  checkpointNote: string
  onCheckpointNoteChange: (value: string) => void
  creatingCheckpoint: boolean
  onCreateCheckpoint: () => void
  checkpointVersions: NotesInspectorContentProps['checkpointVersions']
  autoVersions: NotesInspectorContentProps['autoVersions']
  loadingMoreVersions: boolean
  onPreviewVersion: NotesInspectorContentProps['onPreviewVersion']
  onRestoreVersion: NotesInspectorContentProps['onRestoreVersion']
  onLoadMoreVersions: () => void
}

export function useNotesInspectorSurfaceProps({
  isMobileViewport,
  editorFocused,
  previewVisible,
  showContext,
  onToggleContext,
  onTouchStart,
  onTouchEnd,
  sections,
  onSectionsChange,
  selectedNote,
  selectedNoteId,
  aiBusy,
  aiMenuOpen,
  aiProgressLabel,
  onToggleAiMenu,
  onRunAiAction,
  linkDraft,
  onLinkDraftChange,
  advancedLinkMode,
  onAdvancedLinkModeChange,
  linkSearching,
  linkResults,
  showLinkResults,
  onShowLinkResultsChange,
  addingLink,
  linkCache,
  onSelectLinkResult,
  onAddLink,
  onRemoveLink,
  onNavigate,
  status,
  onStatusChange,
  currentVersion,
  words,
  characters,
  charactersExcludingSpaces,
  createdBy,
  checkpointLabel,
  onCheckpointLabelChange,
  checkpointNote,
  onCheckpointNoteChange,
  creatingCheckpoint,
  onCreateCheckpoint,
  checkpointVersions,
  autoVersions,
  loadingMoreVersions,
  onPreviewVersion,
  onRestoreVersion,
  onLoadMoreVersions,
}: UseNotesInspectorSurfacePropsOptions): ComponentProps<typeof NotesInspectorSurface> {
  return {
    inspectorProps: {
      isMobileViewport,
      editorFocused,
      previewVisible,
      showContext,
      onToggleContext,
      onTouchStart,
      onTouchEnd,
    },
    children: (
      <NotesInspectorContent
        sections={sections}
        onSectionsChange={onSectionsChange}
        selectedNote={selectedNote}
        selectedNoteId={selectedNoteId}
        aiBusy={aiBusy}
        aiMenuOpen={aiMenuOpen}
        aiProgressLabel={aiProgressLabel}
        onToggleAiMenu={onToggleAiMenu}
        onRunAiAction={onRunAiAction}
        linkDraft={linkDraft}
        onLinkDraftChange={onLinkDraftChange}
        advancedLinkMode={advancedLinkMode}
        onAdvancedLinkModeChange={onAdvancedLinkModeChange}
        linkSearching={linkSearching}
        linkResults={linkResults}
        showLinkResults={showLinkResults}
        onShowLinkResultsChange={onShowLinkResultsChange}
        addingLink={addingLink}
        linkCache={linkCache}
        onSelectLinkResult={onSelectLinkResult}
        onAddLink={onAddLink}
        onRemoveLink={onRemoveLink}
        onNavigate={onNavigate}
        status={status}
        onStatusChange={onStatusChange}
        currentVersion={currentVersion}
        words={words}
        characters={characters}
        charactersExcludingSpaces={charactersExcludingSpaces}
        createdBy={createdBy}
        checkpointLabel={checkpointLabel}
        onCheckpointLabelChange={onCheckpointLabelChange}
        checkpointNote={checkpointNote}
        onCheckpointNoteChange={onCheckpointNoteChange}
        creatingCheckpoint={creatingCheckpoint}
        onCreateCheckpoint={onCreateCheckpoint}
        checkpointVersions={checkpointVersions}
        autoVersions={autoVersions}
        loadingMoreVersions={loadingMoreVersions}
        onPreviewVersion={onPreviewVersion}
        onRestoreVersion={onRestoreVersion}
        onLoadMoreVersions={onLoadMoreVersions}
      />
    ),
  }
}
