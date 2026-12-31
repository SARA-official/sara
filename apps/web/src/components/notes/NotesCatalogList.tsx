import type { MouseEvent } from 'react'
import type { Note } from '@/lib/api/notes'
import { NoteListItem } from './NoteListItem'
import { useLocale, useTimeZone, useTranslations } from 'next-intl'
import type { UiLocale } from '@/i18n/config'
import { noteMetaLine } from './lib/note-formatting'

type NotesCatalogListProps = {
  notes: Note[]
  selectedNoteId: string | null
  onSelect: (note: Note) => void
  onContextMenu: (note: Note, event: MouseEvent<HTMLButtonElement>) => void
  onDragStart?: (note: Note, event: React.DragEvent<HTMLButtonElement>) => void
}

export function NotesCatalogList({
  notes,
  selectedNoteId,
  onSelect,
  onContextMenu,
  onDragStart,
}: NotesCatalogListProps) {
  const t = useTranslations('navigation.notes.editor')
  const locale = useLocale() as UiLocale
  const timeZone = useTimeZone()
  return (
    <div className="nc-catalog-list">
      {notes.map((note) => (
        <NoteListItem
          key={note.id}
          note={note}
          isActive={note.id === selectedNoteId}
          preview={note.preview_text?.trim() || t('noPreview')}
          meta={noteMetaLine(note, locale, timeZone, (count) => t('wordsShort', { count }))}
          onSelect={() => onSelect(note)}
          onContextMenu={(event) => onContextMenu(note, event)}
          onDragStart={onDragStart ? (event) => onDragStart(note, event) : undefined}
        />
      ))}
    </div>
  )
}
