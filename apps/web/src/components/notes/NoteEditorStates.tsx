import { Button, EmptyState, Skeleton, StateNotice } from '@/design-system'
import { useTranslations } from 'next-intl'

type NoteEditorEmptyStateProps = { onCreateNote: () => void }

export function NoteEditorEmptyState({ onCreateNote }: NoteEditorEmptyStateProps) {
  const t = useTranslations('navigation.notes.editor')
  const tNotes = useTranslations('navigation.notes')
  return (
    <div className="nc-editor-state">
      <EmptyState
        state="empty"
        presentation="first-use"
        icon="entity.note"
        title={t('firstNote')}
        description={tNotes('emptyHint')}
        action={
          <Button size="sm" leadingIcon="action.create" onClick={onCreateNote}>
            {t('newNote')}
          </Button>
        }
      />
    </div>
  )
}

/** Title line and paragraphs, where the note is going to stand. */
export function NoteEditorLoadingState() {
  const t = useTranslations('navigation.notes.editor')
  return (
    <div
      className="nc-editor-skeleton"
      role="status"
      aria-busy="true"
      aria-label={t('loadingNote')}
    >
      <Skeleton size="md" className="nc-skeleton-short" />
      {[0, 1, 2, 3, 4, 5].map((line) => (
        <Skeleton key={line} size="sm" className={line === 5 ? 'nc-skeleton-short' : undefined} />
      ))}
    </div>
  )
}

export function NoteEditorErrorState({
  message,
  onRetry,
}: {
  message: string
  onRetry: () => void
}) {
  const tNotes = useTranslations('navigation.notes')
  return (
    <div className="nc-editor-state">
      <StateNotice
        kind="error"
        message={message}
        action={{ label: tNotes('retry'), onAction: onRetry }}
      />
    </div>
  )
}

/**
 * Nothing is open although this is no empty account: a filter without a match, or a list that failed.
 * Not the invitation to a first note, but a new note stays one click away. The phone has no list beside
 * it, so the filter is reset here.
 */
export function NoteEditorIdleState({
  onCreateNote,
  onReset,
}: {
  onCreateNote: () => void
  onReset?: () => void
}) {
  const t = useTranslations('navigation.notes.editor')
  const tNotes = useTranslations('navigation.notes')
  return (
    <div className="nc-editor-state">
      <div className="nc-stack">
        {onReset ? (
          <StateNotice
            kind="filteredEmpty"
            message={tNotes('filteredEmpty')}
            action={{ label: tNotes('resetFilters'), onAction: onReset }}
          />
        ) : (
          <StateNotice kind="empty" message={t('noNoteSelected')} />
        )}
        <Button size="sm" leadingIcon="action.create" onClick={onCreateNote}>
          {t('newNote')}
        </Button>
      </div>
    </div>
  )
}
