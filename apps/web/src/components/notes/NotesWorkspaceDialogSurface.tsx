'use client'

import { NotesWorkspaceDialogs } from './NotesWorkspaceDialogs'
import type { NoteVersionPreview } from './hooks/useNoteVersions'

type NotesWorkspaceDialogSurfaceProps = {
  visualLinkDialogOpen: boolean
  visualLinkMode: 'insert' | 'edit'
  visualLinkTextDraft: string
  visualLinkUrlDraft: string
  previewVersion: NoteVersionPreview | null
  previewMarkdown: string
  previewLoading: boolean
  aiPreviewOpen: boolean
  aiPreviewMarkdown: string
  aiRequestInstruction: string
  aiBusy: boolean
  setVisualLinkTextDraft: (value: string) => void
  setVisualLinkUrlDraft: (value: string) => void
  closeVisualLinkDialog: () => void
  applyVisualLinkDialog: () => void
  setPreviewVersion: (value: NoteVersionPreview | null) => void
  setPreviewMarkdown: (value: string) => void
  setPreviewLoading: (value: boolean) => void
  createCheckpointFromPreview: () => void
  setAiPreviewOpen: (value: boolean) => void
  setAiRequestInstruction: (value: string) => void
  setAiSelectionTarget: (value: null) => void
  handleAiRequestChange: () => void
  handleAiAccept: () => void
}

export function NotesWorkspaceDialogSurface({
  visualLinkDialogOpen,
  visualLinkMode,
  visualLinkTextDraft,
  visualLinkUrlDraft,
  previewVersion,
  previewMarkdown,
  previewLoading,
  aiPreviewOpen,
  aiPreviewMarkdown,
  aiRequestInstruction,
  aiBusy,
  setVisualLinkTextDraft,
  setVisualLinkUrlDraft,
  closeVisualLinkDialog,
  applyVisualLinkDialog,
  setPreviewVersion,
  setPreviewMarkdown,
  setPreviewLoading,
  createCheckpointFromPreview,
  setAiPreviewOpen,
  setAiRequestInstruction,
  setAiSelectionTarget,
  handleAiRequestChange,
  handleAiAccept,
}: NotesWorkspaceDialogSurfaceProps) {
  return (
    <NotesWorkspaceDialogs
      visualLinkDialogOpen={visualLinkDialogOpen}
      visualLinkMode={visualLinkMode}
      visualLinkTextDraft={visualLinkTextDraft}
      visualLinkUrlDraft={visualLinkUrlDraft}
      previewVersion={previewVersion}
      previewMarkdown={previewMarkdown}
      previewLoading={previewLoading}
      aiPreviewOpen={aiPreviewOpen}
      aiPreviewMarkdown={aiPreviewMarkdown}
      aiRequestInstruction={aiRequestInstruction}
      aiBusy={aiBusy}
      onVisualLinkOpenChange={(open) => {
        if (!open) closeVisualLinkDialog()
      }}
      onVisualLinkTextChange={setVisualLinkTextDraft}
      onVisualLinkUrlChange={setVisualLinkUrlDraft}
      onCloseVisualLink={closeVisualLinkDialog}
      onApplyVisualLink={applyVisualLinkDialog}
      onVersionOpenChange={(open) => {
        if (!open) {
          setPreviewVersion(null)
          setPreviewMarkdown('')
          setPreviewLoading(false)
        }
      }}
      onCreateCheckpointFromPreview={createCheckpointFromPreview}
      onCloseVersionPreview={() => {
        setPreviewVersion(null)
        setPreviewMarkdown('')
        setPreviewLoading(false)
      }}
      onAiOpenChange={(open) => {
        setAiPreviewOpen(open)
        if (!open) {
          setAiRequestInstruction('')
          setAiSelectionTarget(null)
        }
      }}
      onAiInstructionChange={setAiRequestInstruction}
      onAiRequestChange={handleAiRequestChange}
      onAiAccept={handleAiAccept}
      onAiDecline={() => {
        setAiPreviewOpen(false)
        setAiRequestInstruction('')
        setAiSelectionTarget(null)
      }}
    />
  )
}
