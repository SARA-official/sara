import type { DragEventHandler, MouseEventHandler } from 'react'
import { ListRow, SaraIcon } from '@/design-system'
import type { Note } from '@/lib/api/notes'

type NoteListItemProps = {
  note: Note
  isActive: boolean
  preview: string
  meta: string
  onSelect: MouseEventHandler<HTMLButtonElement>
  onDragStart?: DragEventHandler<HTMLButtonElement>
  onContextMenu: MouseEventHandler<HTMLButtonElement>
}

export function NoteListItem({
  note,
  isActive,
  preview,
  meta,
  onSelect,
  onDragStart,
  onContextMenu,
}: NoteListItemProps) {
  return (
    <ListRow
      divider="none"
      selected={isActive}
      title={note.title}
      preview={preview}
      meta={meta}
      trailing={
        note.pinned ? <SaraIcon name="action.pin" size="xs" decorative filled /> : undefined
      }
      onClick={onSelect}
      draggable={Boolean(onDragStart)}
      onDragStart={onDragStart}
      onContextMenu={onContextMenu}
    />
  )
}
