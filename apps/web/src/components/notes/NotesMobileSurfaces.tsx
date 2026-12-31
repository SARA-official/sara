'use client'

import type { TouchEventHandler } from 'react'
import type { LinkableEntity, Note, NoteDetail, NoteStatus } from '@/lib/api/notes'
import type { LinkDraft, LinkEntityCache } from './hooks/useNoteLinks'
import type { NotesSectionState } from './hooks/useNotesPreferences'
import { MobileCheckpointSurface } from './MobileCheckpointSurface'
import { MobileContextSurface } from './MobileContextSurface'
import { MobileLinksSurface } from './MobileLinksSurface'
import { MobileNoteActionSheet } from './MobileNoteActionSheet'
import { MobilePreviewSurface } from './MobilePreviewSurface'

type NotesMobileSurfacesProps = {
  isMobileViewport: boolean
  mobileActionNote: Note | null
  mobileContextOpen: boolean
  mobileLinksOpen: boolean
  mobileCheckpointOpen: boolean
  mobilePreviewOpen: boolean
  selectedNote: NoteDetail | null
  selectedNoteId: string | null
  statusDraft: NoteStatus
  words: number
  characters: number
  createdBy: string
  sections: NotesSectionState
  linkDraft: LinkDraft
  linkResults: LinkableEntity[]
  linkCache: LinkEntityCache
  linkSearching: boolean
  addingLink: boolean
  aiBusy: boolean
  checkpointLabel: string
  checkpointNote: string
  creatingCheckpoint: boolean
  loadingMoreVersions: boolean
  markdown: string
  onStatusChange: (status: NoteStatus) => void
  onSectionsChange: (update: (previous: NotesSectionState) => NotesSectionState) => void
  onTouchStart: TouchEventHandler<HTMLElement>
  onTouchEnd: (event: Parameters<TouchEventHandler<HTMLElement>>[0], onClose: () => void) => void
  onCloseActionNote: () => void
  onPatchNote: (noteId: string, patch: { pinned?: boolean; status?: NoteStatus }) => void
  onCloseContext: () => void
  onCreateCheckpointFromContext: () => void
  onPreviewVersion: (version: NoteDetail['versions'][number]) => void
  onRestoreVersion: (versionNumber: number) => void
  onLoadMoreVersions: () => void
  onCloseLinks: () => void
  onAiHelpFromLinks: () => void
  onLinkDraftChange: (patch: Partial<LinkDraft>) => void
  onSelectLinkResult: (item: LinkableEntity) => void
  onAddLink: () => void
  onRemoveLink: (linkId: string) => void
  onCloseCheckpoint: () => void
  onCheckpointLabelChange: (value: string) => void
  onCheckpointNoteChange: (value: string) => void
  onCreateCheckpoint: () => void
  onClosePreview: () => void
}

export function NotesMobileSurfaces({
  isMobileViewport,
  mobileActionNote,
  mobileContextOpen,
  mobileLinksOpen,
  mobileCheckpointOpen,
  mobilePreviewOpen,
  selectedNote,
  selectedNoteId,
  statusDraft,
  words,
  characters,
  createdBy,
  sections,
  linkDraft,
  linkResults,
  linkCache,
  linkSearching,
  addingLink,
  aiBusy,
  checkpointLabel,
  checkpointNote,
  creatingCheckpoint,
  loadingMoreVersions,
  markdown,
  onStatusChange,
  onSectionsChange,
  onTouchStart,
  onTouchEnd,
  onCloseActionNote,
  onPatchNote,
  onCloseContext,
  onCreateCheckpointFromContext,
  onPreviewVersion,
  onRestoreVersion,
  onLoadMoreVersions,
  onCloseLinks,
  onAiHelpFromLinks,
  onLinkDraftChange,
  onSelectLinkResult,
  onAddLink,
  onRemoveLink,
  onCloseCheckpoint,
  onCheckpointLabelChange,
  onCheckpointNoteChange,
  onCreateCheckpoint,
  onClosePreview,
}: NotesMobileSurfacesProps) {
  if (!isMobileViewport) return null

  return (
    <>
      {mobileActionNote && (
        <MobileNoteActionSheet
          note={mobileActionNote}
          onClose={onCloseActionNote}
          onPatch={(patch) => onPatchNote(mobileActionNote.id, patch)}
        />
      )}
      {mobileContextOpen && (
        <MobileContextSurface
          selectedNote={selectedNote}
          statusDraft={statusDraft}
          onStatusChange={onStatusChange}
          words={words}
          characters={characters}
          createdBy={createdBy}
          onTouchStart={onTouchStart}
          onTouchEnd={(event) => onTouchEnd(event, onCloseContext)}
          onClose={onCloseContext}
          onCreateCheckpoint={onCreateCheckpointFromContext}
          versionsExpanded={sections.versions}
          onToggleVersions={() =>
            onSectionsChange((previous) => ({ ...previous, versions: !previous.versions }))
          }
          loadingMoreVersions={loadingMoreVersions}
          onPreviewVersion={onPreviewVersion}
          onRestoreVersion={onRestoreVersion}
          onLoadMoreVersions={onLoadMoreVersions}
        />
      )}
      {mobileLinksOpen && (
        <MobileLinksSurface
          selectedNote={selectedNote}
          selectedNoteId={selectedNoteId}
          linkDraft={linkDraft}
          linkResults={linkResults}
          linkCache={linkCache}
          linkSearching={linkSearching}
          addingLink={addingLink}
          aiBusy={aiBusy}
          onTouchStart={onTouchStart}
          onTouchEnd={(event) => onTouchEnd(event, onCloseLinks)}
          onClose={onCloseLinks}
          onAiHelp={onAiHelpFromLinks}
          onDraftChange={onLinkDraftChange}
          onSelectResult={onSelectLinkResult}
          onAddLink={onAddLink}
          onRemoveLink={onRemoveLink}
        />
      )}
      {mobileCheckpointOpen && (
        <MobileCheckpointSurface
          onTouchStart={onTouchStart}
          onTouchEnd={(event) => onTouchEnd(event, onCloseCheckpoint)}
          onClose={onCloseCheckpoint}
          checkpointLabel={checkpointLabel}
          onCheckpointLabelChange={onCheckpointLabelChange}
          checkpointNote={checkpointNote}
          onCheckpointNoteChange={onCheckpointNoteChange}
          creatingCheckpoint={creatingCheckpoint}
          onCreateCheckpoint={onCreateCheckpoint}
        />
      )}
      {mobilePreviewOpen && <MobilePreviewSurface markdown={markdown} onClose={onClosePreview} />}
    </>
  )
}
