'use client'

import { NoteAiPreviewDialog, NoteVersionPreviewDialog } from './NotesPreviewDialogs'
import { NoteVisualLinkDialog } from './NoteVisualLinkDialog'
import type { NoteVersionPreview } from './hooks/useNoteVersions'

type NotesWorkspaceDialogsProps = {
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
  onVisualLinkOpenChange: (open: boolean) => void
  onVisualLinkTextChange: (value: string) => void
  onVisualLinkUrlChange: (value: string) => void
  onCloseVisualLink: () => void
  onApplyVisualLink: () => void
  onVersionOpenChange: (open: boolean) => void
  onCreateCheckpointFromPreview: () => void
  onCloseVersionPreview: () => void
  onAiOpenChange: (open: boolean) => void
  onAiInstructionChange: (value: string) => void
  onAiRequestChange: () => void
  onAiAccept: () => void
  onAiDecline: () => void
}

export function NotesWorkspaceDialogs({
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
  onVisualLinkOpenChange,
  onVisualLinkTextChange,
  onVisualLinkUrlChange,
  onCloseVisualLink,
  onApplyVisualLink,
  onVersionOpenChange,
  onCreateCheckpointFromPreview,
  onCloseVersionPreview,
  onAiOpenChange,
  onAiInstructionChange,
  onAiRequestChange,
  onAiAccept,
  onAiDecline,
}: NotesWorkspaceDialogsProps) {
  return (
    <>
      <NoteVisualLinkDialog
        open={visualLinkDialogOpen}
        mode={visualLinkMode}
        text={visualLinkTextDraft}
        url={visualLinkUrlDraft}
        onOpenChange={onVisualLinkOpenChange}
        onTextChange={onVisualLinkTextChange}
        onUrlChange={onVisualLinkUrlChange}
        onClose={onCloseVisualLink}
        onApply={onApplyVisualLink}
      />
      <NoteVersionPreviewDialog
        previewVersion={previewVersion}
        previewMarkdown={previewMarkdown}
        previewLoading={previewLoading}
        onOpenChange={onVersionOpenChange}
        onCreateCheckpoint={onCreateCheckpointFromPreview}
        onClose={onCloseVersionPreview}
      />
      <NoteAiPreviewDialog
        open={aiPreviewOpen}
        previewMarkdown={aiPreviewMarkdown}
        requestInstruction={aiRequestInstruction}
        busy={aiBusy}
        onOpenChange={onAiOpenChange}
        onInstructionChange={onAiInstructionChange}
        onRequestChange={onAiRequestChange}
        onAccept={onAiAccept}
        onDecline={onAiDecline}
      />
    </>
  )
}
