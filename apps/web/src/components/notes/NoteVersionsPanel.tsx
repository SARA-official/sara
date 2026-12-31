import { Button, Card, Input, ListRow, StateNotice } from '@/design-system'
import type { NoteDetail, NoteVersion } from '@/lib/api/notes'
import { formatDate } from './lib/note-formatting'
import { useTranslations } from 'next-intl'

type NoteVersionsPanelProps = {
  visible: boolean
  selectedNote: NoteDetail | null
  checkpointLabel: string
  onCheckpointLabelChange: (value: string) => void
  checkpointNote: string
  onCheckpointNoteChange: (value: string) => void
  creatingCheckpoint: boolean
  onCreateCheckpoint: () => void
  checkpointVersions: NoteVersion[]
  autoVersions: NoteVersion[]
  loadingMoreVersions: boolean
  onPreviewVersion: (version: NoteVersion) => void
  onRestoreVersion: (versionNumber: number) => void
  onLoadMoreVersions: () => void
}

export function NoteVersionsPanel({
  visible,
  selectedNote,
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
}: NoteVersionsPanelProps) {
  const t = useTranslations('navigation.notes.editor')
  if (!visible || !selectedNote) return null
  return (
    <div className="nc-stack">
      <Card size="sm" className="nc-stack">
        <Input
          size="sm"
          value={checkpointLabel}
          onChange={(event) => onCheckpointLabelChange(event.target.value)}
          placeholder={t('checkpointLabel')}
          aria-label={t('checkpointLabel')}
        />
        <Input
          size="sm"
          value={checkpointNote}
          onChange={(event) => onCheckpointNoteChange(event.target.value)}
          placeholder={t('optionalNote')}
          aria-label={t('optionalNote')}
        />
        <Button
          size="sm"
          variant="secondary"
          loading={creatingCheckpoint}
          onClick={() => void onCreateCheckpoint()}
        >
          {t('createCheckpoint')}
        </Button>
      </Card>

      <section className="nc-rows">
        <h3 className="nc-eyebrow">{t('checkpoints')}</h3>
        {checkpointVersions.length === 0 && (
          <StateNotice kind="empty" message={t('noCheckpoints')} />
        )}
        {checkpointVersions.map((version) => (
          <NoteVersionRow
            key={version.id}
            label={t('checkpointItem', {
              label: version.checkpoint_label || `v${version.version_number}`,
            })}
            detail={version.checkpoint_note}
            onPreview={() => void onPreviewVersion(version)}
            onRestore={() => void onRestoreVersion(version.version_number)}
          />
        ))}
      </section>

      <section className="nc-rows">
        <h3 className="nc-eyebrow">{t('autoVersions')}</h3>
        {autoVersions.length === 0 && <StateNotice kind="empty" message={t('noAutoVersions')} />}
        {autoVersions.map((version) => (
          <NoteVersionRow
            key={version.id}
            label={`v${version.version_number}`}
            detail={formatDate(version.created_at)}
            onPreview={() => void onPreviewVersion(version)}
            onRestore={() => void onRestoreVersion(version.version_number)}
          />
        ))}
      </section>

      {(selectedNote.version_total ?? selectedNote.versions.length) >
        selectedNote.versions.length && (
        <Button
          variant="ghost"
          size="sm"
          loading={loadingMoreVersions}
          onClick={() => void onLoadMoreVersions()}
        >
          {t('loadOlderVersions')}
        </Button>
      )}
    </div>
  )
}

/** One saved version: the row opens the preview, the button at its end restores it. */
export function NoteVersionRow({
  label,
  detail,
  onPreview,
  onRestore,
}: {
  label: string
  detail?: string | null
  onPreview: () => void
  onRestore: () => void
}) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <div className="nc-version">
      <ListRow
        divider="none"
        title={label}
        meta={detail}
        tooltip={t('previewTitle')}
        onClick={onPreview}
      />
      <Button
        variant="ghost"
        size="sm"
        iconOnly
        icon="navigation.history"
        aria-label={t('restore')}
        title={t('restore')}
        onClick={onRestore}
      />
    </div>
  )
}
