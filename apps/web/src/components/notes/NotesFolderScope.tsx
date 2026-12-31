import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { ActionRow, ActionRowList, Button, DrawerHeader, Input, MobileDrawer, SaraIcon } from '@/design-system'
import type { NoteFolder } from '@/lib/api/notes'

export const NOTE_DRAG_TYPE = 'application/x-sara-note'

type NotesFolderScopeProps = {
  open: boolean
  /** Phone: a bottom sheet instead of the panel under the title. */
  sheet: boolean
  /** 'all' or a note folder id. */
  scope: string
  notesCount: number
  folders: NoteFolder[]
  onToggle: () => void
  onScopeChange: (scope: string) => void
  onCreateFolder: (name: string) => void
  onRenameFolder: (folderId: string, name: string) => void
  onDeleteFolder: (folderId: string) => void
  onMoveNoteToFolder: (noteId: string, folderId: string | null) => void
}

export function NotesFolderScope({
  open,
  sheet,
  scope,
  notesCount,
  folders,
  onToggle,
  onScopeChange,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onMoveNoteToFolder,
}: NotesFolderScopeProps) {
  const tNotes = useTranslations('navigation.notes')
  const [editingId, setEditingId] = useState<string | 'new' | null>(null)
  const [draft, setDraft] = useState('')
  const [dragOverId, setDragOverId] = useState<string | null>(null)
  if (!open) return null
  const size = 'xs'

  const commit = () => {
    const name = draft.trim()
    if (name && editingId === 'new') onCreateFolder(name)
    else if (name && editingId) onRenameFolder(editingId, name)
    setEditingId(null)
    setDraft('')
  }

  const nameInput = (
    <Input
      autoFocus
      size="sm"
      value={draft}
      placeholder={tNotes('folderNamePlaceholder')}
      aria-label={tNotes('folderNamePlaceholder')}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') commit()
        if (event.key === 'Escape') {
          setEditingId(null)
          setDraft('')
        }
      }}
    />
  )

  const dropProps = (folderId: string | null) => ({
    onDragOver: (event: React.DragEvent) => {
      if (!event.dataTransfer.types.includes(NOTE_DRAG_TYPE)) return
      event.preventDefault()
      setDragOverId(folderId ?? 'all')
    },
    onDragLeave: () =>
      setDragOverId((current) => (current === (folderId ?? 'all') ? null : current)),
    onDrop: (event: React.DragEvent) => {
      const noteId = event.dataTransfer.getData(NOTE_DRAG_TYPE)
      setDragOverId(null)
      if (!noteId) return
      event.preventDefault()
      onMoveNoteToFolder(noteId, folderId)
    },
  })

  const optionLabel = (name: string, count: number, selected: boolean) => (
    <span className="nc-menu-row">
      <span className="nc-truncate">{name}</span>
      <span className="nc-folder-count">{count}</span>
      {/* Every row keeps the place of the check, so the counts stand in one column. */}
      <span className="nc-check-slot">
        {selected ? <SaraIcon name="action.approve" size="sm" decorative /> : null}
      </span>
    </span>
  )

  const rows = (
    <>
      <div
        className="nc-folder-row"
        data-dragover={dragOverId === 'all' || undefined}
        {...dropProps(null)}
      >
        <Button
          variant="ghost"
          size={size}
          align="start"
          leadingIcon="entity.folder"
          onClick={() => {
            onScopeChange('all')
            onToggle()
          }}
        >
          {optionLabel(tNotes('folders.all'), notesCount, scope === 'all')}
        </Button>
      </div>

      {folders.map((folder) => {
        if (editingId === folder.id) return <div key={folder.id}>{nameInput}</div>
        return (
          <div
            key={folder.id}
            className="nc-folder-row"
            data-dragover={dragOverId === folder.id || undefined}
            {...dropProps(folder.id)}
          >
            <Button
              variant="ghost"
              size={size}
              align="start"
              leadingIcon="entity.folder"
              onClick={() => {
                onScopeChange(folder.id)
                onToggle()
              }}
            >
              {optionLabel(folder.name, folder.note_count, scope === folder.id)}
            </Button>
            <span className="nc-folder-actions">
              <Button
                variant="ghost"
                size={size}
                iconOnly
                icon="action.edit"
                title={tNotes('renameFolder')}
                aria-label={`${tNotes('renameFolder')}: ${folder.name}`}
                onClick={() => {
                  setEditingId(folder.id)
                  setDraft(folder.name)
                }}
              />
              <Button
                variant="ghost"
                size={size}
                iconOnly
                icon="action.delete"
                title={tNotes('deleteFolder')}
                aria-label={`${tNotes('deleteFolder')}: ${folder.name}`}
                onClick={() => onDeleteFolder(folder.id)}
              />
            </span>
          </div>
        )
      })}

      {editingId === 'new' ? (
        <div>{nameInput}</div>
      ) : (
        <Button
          variant="ghost"
          size={size}
          align="start"
          leadingIcon="action.newFolder"
          onClick={() => {
            setEditingId('new')
            setDraft('')
          }}
        >
          {tNotes('newFolder')}
        </Button>
      )}
    </>
  )

  if (sheet) {
    const trailing = (count: number, selected: boolean) => (
      <span className="nc-sheet-trailing">
        {count}
        <span className="nc-check-slot">
          {selected ? <SaraIcon name="action.approve" size="sm" decorative /> : null}
        </span>
      </span>
    )
    const pick = (next: string) => {
      onScopeChange(next)
      onToggle()
    }
    return (
      <MobileDrawer
        open
        onOpenChange={(next) => {
          if (!next) onToggle()
        }}
        title={tNotes('phone.foldersTitle')}
        fit="content"
        flush
        resizeLabel={tNotes('editor.close')}
        header={
          <DrawerHeader title={tNotes('phone.foldersTitle')} closeLabel={tNotes('editor.close')} onClose={onToggle} />
        }
      >
        <div className="nc-phone-sheet">
          <ActionRowList divider="none">
            <div className="nc-sheet-folder">
              <ActionRow
                density="compact"
                icon="entity.folder"
                label={tNotes('folders.all')}
                aria-pressed={scope === 'all'}
                trailing={trailing(notesCount, scope === 'all')}
                onClick={() => pick('all')}
              />
              {folders.length > 0 ? <span className="nc-sheet-folder-spacer" /> : null}
            </div>
            {folders.map((folder) =>
              editingId === folder.id ? (
                <div key={folder.id}>{nameInput}</div>
              ) : (
                <div key={folder.id} className="nc-sheet-folder">
                  <ActionRow
                    density="compact"
                    icon="entity.folder"
                    label={folder.name}
                    aria-pressed={scope === folder.id}
                    trailing={trailing(folder.note_count, scope === folder.id)}
                    onClick={() => pick(folder.id)}
                  />
                  <Button
                    variant="ghost"
                    iconOnly
                    icon="action.edit"
                    aria-label={`${tNotes('renameFolder')}: ${folder.name}`}
                    onClick={() => {
                      setEditingId(folder.id)
                      setDraft(folder.name)
                    }}
                  />
                  <Button
                    variant="ghost"
                    iconOnly
                    icon="action.delete"
                    aria-label={`${tNotes('deleteFolder')}: ${folder.name}`}
                    onClick={() => onDeleteFolder(folder.id)}
                  />
                </div>
              )
            )}
            {editingId === 'new' ? (
              <div>{nameInput}</div>
            ) : (
              <ActionRow
                density="compact"
                icon="action.newFolder"
                label={tNotes('newFolder')}
                onClick={() => {
                  setEditingId('new')
                  setDraft('')
                }}
              />
            )}
          </ActionRowList>
        </div>
      </MobileDrawer>
    )
  }

  return (
    <section className="nc-folder-menu" aria-label={tNotes('folderLabel')}>
      <div className="nc-eyebrow">{tNotes('folderLabel')}</div>
      {rows}
    </section>
  )
}
