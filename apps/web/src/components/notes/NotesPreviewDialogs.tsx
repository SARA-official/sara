import { Button, Dialog, DialogContent, DialogFooter, Skeleton, Textarea } from '@/design-system'
import { markdownToSafeVisualHtml } from './lib/editor/markdown'
import type { NoteVersionPreview } from './hooks/useNoteVersions'
import { useTranslations } from 'next-intl'

type NoteVersionPreviewDialogProps = {
  previewVersion: NoteVersionPreview | null
  previewMarkdown: string
  previewLoading: boolean
  onOpenChange: (open: boolean) => void
  onCreateCheckpoint: () => void
  onClose: () => void
}

export function NoteVersionPreviewDialog({
  previewVersion,
  previewMarkdown,
  previewLoading,
  onOpenChange,
  onCreateCheckpoint,
  onClose,
}: NoteVersionPreviewDialogProps) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <Dialog open={previewVersion !== null} onOpenChange={onOpenChange}>
      <DialogContent
        width="full"
        flush
        title={
          previewVersion?.isCheckpoint
            ? t('checkpointItem', {
                label: previewVersion.checkpointLabel || `v${previewVersion.versionNumber}`,
              })
            : t('versionNumber', { number: previewVersion?.versionNumber ?? '' })
        }
        description={t('versionPreviewHint')}
        closeLabel={t('close')}
      >
        <div className="nc-dialog-page">
          <div className="nc-dialog-text">
            {previewLoading ? (
              <div
                className="nc-rows"
                role="status"
                aria-busy="true"
                aria-label={t('loadingPreview')}
              >
                {[0, 1, 2, 3, 4, 5].map((line) => (
                  <Skeleton key={line} size="sm" />
                ))}
              </div>
            ) : (
              <NotePreviewArticle markdown={previewMarkdown} emptyLabel={t('noContent')} />
            )}
          </div>
          <div className="nc-dialog-foot">
            <DialogFooter>
              <Button variant="neutral" onClick={onClose}>
                {t('close')}
              </Button>
              <Button
                variant="secondary"
                disabled={!previewVersion || previewVersion.isCheckpoint}
                onClick={onCreateCheckpoint}
              >
                {t('createCheckpointFromVersion')}
              </Button>
            </DialogFooter>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

type NoteAiPreviewDialogProps = {
  open: boolean
  previewMarkdown: string
  requestInstruction: string
  busy: boolean
  onOpenChange: (open: boolean) => void
  onInstructionChange: (value: string) => void
  onRequestChange: () => void
  onAccept: () => void
  onDecline: () => void
}

export function NoteAiPreviewDialog({
  open,
  previewMarkdown,
  requestInstruction,
  busy,
  onOpenChange,
  onInstructionChange,
  onRequestChange,
  onAccept,
  onDecline,
}: NoteAiPreviewDialogProps) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        width="full"
        flush
        title={t('aiPreviewTitle')}
        description={t('aiPreviewHint')}
        closeLabel={t('close')}
      >
        <div className="nc-dialog-page">
          <div className="nc-dialog-text">
            <NotePreviewArticle markdown={previewMarkdown} emptyLabel={t('noContentGenerated')} />
          </div>
          <div className="nc-dialog-foot">
            <Textarea
              value={requestInstruction}
              onChange={(event) => onInstructionChange(event.target.value)}
              placeholder={t('requestChangeInstruction')}
              aria-label={t('requestChangeInstruction')}
              rows={2}
            />
            <DialogFooter>
              <Button variant="neutral" onClick={onDecline}>
                {t('decline')}
              </Button>
              <Button variant="secondary" loading={busy} onClick={onRequestChange}>
                {t('requestChange')}
              </Button>
              <Button disabled={busy} onClick={onAccept}>
                {t('accept')}
              </Button>
            </DialogFooter>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** The note as it reads: its own type, not the type of the interface around it. */
export function NotePreviewArticle({
  markdown,
  emptyLabel,
}: {
  markdown: string
  emptyLabel: string
}) {
  return (
    <article className="nc-preview-article note-editor-font">
      {markdown.trim() ? (
        <div dangerouslySetInnerHTML={{ __html: markdownToSafeVisualHtml(markdown) }} />
      ) : (
        <p className="nc-hint">{emptyLabel}</p>
      )}
    </article>
  )
}
