import { useState } from 'react'
import { useTranslations } from 'next-intl'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  EmptyState,
  MobileBarTitleSwitcher,
  SaraIcon,
  ScrollArea,
  Skeleton,
  StateNotice,
} from '@/design-system'
import type { Note, NoteFolder, NoteStatus } from '@/lib/api/notes'
import { NotesCatalogHeader, type NotesSort } from './NotesCatalogHeader'
import { NotesCatalogList } from './NotesCatalogList'
import { NOTE_DRAG_TYPE, NotesFolderScope } from './NotesFolderScope'
import { NotesPhoneList, useLongPress } from './NotesPhoneList'

type NotesCatalogProps = {
  isMobileViewport: boolean
  creatingInlineNote: boolean
  searchInputRef: React.RefObject<HTMLInputElement | null>
  searchInput: string
  statusFilter: NoteStatus | 'all' | 'pinned'
  sortMode: NotesSort
  folderScope: string
  foldersOpen: boolean
  notes: Note[]
  visibleNotes: Note[]
  folders: NoteFolder[]
  onCreateFolder: (name: string) => void
  onRenameFolder: (folderId: string, name: string) => void
  onDeleteFolder: (folderId: string) => void
  onMoveNoteToFolder: (noteId: string, folderId: string | null) => void
  selectedNoteId: string | null
  loadingNotes: boolean
  /** The last read of the list failed; `notes` is then the last known state or empty. */
  notesFailed: boolean
  retryingNotes: boolean
  onRetryNotes: () => void
  /** A search or filter is narrowing the list, so an empty result is not an empty account. */
  filtered: boolean
  onResetFilters: () => void
  viewportRef?: React.Ref<HTMLDivElement>
  onScroll?: React.UIEventHandler<HTMLDivElement>
  onCollapseCatalog: () => void
  onCreateNote: () => void
  onSearchInputChange: (value: string) => void
  onStatusFilterChange: (value: NoteStatus | 'all' | 'pinned') => void
  onSortModeChange: (value: NotesSort) => void
  onFolderToggle: () => void
  onFolderScopeChange: (scope: string) => void
  onSelectNote: (note: Note) => void
  onContextMenu: (note: Note, event: React.MouseEvent<HTMLButtonElement>) => void
  onLongPress: (note: Note) => void
}

export function NotesCatalog({
  isMobileViewport,
  creatingInlineNote,
  searchInputRef,
  searchInput,
  statusFilter,
  sortMode,
  folderScope,
  foldersOpen,
  notes,
  visibleNotes,
  folders,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onMoveNoteToFolder,
  selectedNoteId,
  loadingNotes,
  notesFailed,
  retryingNotes,
  onRetryNotes,
  filtered,
  onResetFilters,
  viewportRef,
  onScroll,
  onCollapseCatalog,
  onCreateNote,
  onSearchInputChange,
  onStatusFilterChange,
  onSortModeChange,
  onFolderToggle,
  onFolderScopeChange,
  onSelectNote,
  onContextMenu,
  onLongPress,
}: NotesCatalogProps) {
  const tNotes = useTranslations('navigation.notes')
  const tEditor = useTranslations('navigation.notes.editor')
  const showSkeleton = loadingNotes || (retryingNotes && notes.length === 0)
  // The phone sheet does not follow the stored desktop panel: the page never opens with a sheet over it.
  const [folderSheetOpen, setFolderSheetOpen] = useState(false)
  const foldersShown = isMobileViewport ? folderSheetOpen : foldersOpen
  const toggleFolders = isMobileViewport
    ? () => setFolderSheetOpen((open) => !open)
    : onFolderToggle
  const longPress = useLongPress(onLongPress)
  const select = (note: Note) => {
    if (!longPress.consumed()) onSelectNote(note)
  }
  const scopedFolder = folders.find((folder) => folder.id === folderScope)
  // Desktop right-click menu: move the note into a folder (touch uses the action sheet).
  const [moveMenu, setMoveMenu] = useState<{ note: Note; x: number; y: number } | null>(null)

  return (
    <aside className="nc-left">
      {isMobileViewport ? (
        // The phone has no tool rows: the app bar's title switches the folder, the footer searches and filters.
        <MobileBarTitleSwitcher
          label={scopedFolder?.name ?? tNotes('folders.all')}
          count={showSkeleton ? null : (scopedFolder?.note_count ?? notes.length)}
          expanded={folderSheetOpen}
          onClick={toggleFolders}
        />
      ) : (
        <NotesCatalogHeader
          notesCount={notes.length}
          foldersOpen={foldersOpen}
          creatingInlineNote={creatingInlineNote}
          onCollapseCatalog={onCollapseCatalog}
          onCreateNote={onCreateNote}
          statusFilter={statusFilter}
          onStatusFilterChange={onStatusFilterChange}
          sortMode={sortMode}
          onSortModeChange={onSortModeChange}
          searchInputRef={searchInputRef}
          searchInput={searchInput}
          onSearchInputChange={onSearchInputChange}
          onFolderToggle={toggleFolders}
        />
      )}
      <NotesFolderScope
        open={foldersShown}
        sheet={isMobileViewport}
        scope={folderScope}
        notesCount={notes.length}
        folders={folders}
        onToggle={toggleFolders}
        onScopeChange={onFolderScopeChange}
        onCreateFolder={onCreateFolder}
        onRenameFolder={onRenameFolder}
        onDeleteFolder={onDeleteFolder}
        onMoveNoteToFolder={onMoveNoteToFolder}
      />
      <ScrollArea
        quiet
        className="nc-catalog-scroll"
        viewportRef={viewportRef}
        viewportProps={{ role: 'region', 'aria-label': tNotes('folders.all'), onScroll }}
      >
        {showSkeleton ? (
          <div
            className="nc-catalog-skeleton"
            role="status"
            aria-busy="true"
            aria-label={tNotes('loadingList')}
          >
            {[0, 1, 2, 3, 4, 5].map((row) => (
              <div key={row} className="nc-skeleton-row">
                <Skeleton size="sm" />
                <Skeleton size="xs" />
                <Skeleton size="xs" className="nc-skeleton-short" />
              </div>
            ))}
          </div>
        ) : null}
        {!showSkeleton && notesFailed ? (
          <div className="nc-catalog-notice">
            <StateNotice
              kind="error"
              message={notes.length > 0 ? tNotes('staleList') : tEditor('toast.loadNotesFailed')}
              action={{ label: tNotes('retry'), onAction: onRetryNotes }}
            />
          </div>
        ) : null}
        {!showSkeleton && !notesFailed && visibleNotes.length === 0 ? (
          filtered ? (
            <div className="nc-catalog-notice">
              <StateNotice
                kind="filteredEmpty"
                message={tNotes('filteredEmpty')}
                action={{ label: tNotes('resetFilters'), onAction: onResetFilters }}
              />
            </div>
          ) : (
            <EmptyState
              state="empty"
              presentation="first-use"
              icon="entity.note"
              className="nc-catalog-empty"
              title={tNotes('empty')}
              description={tNotes('emptyHint')}
              action={
                <Button
                  size="sm"
                  leadingIcon="action.create"
                  onClick={onCreateNote}
                  loading={creatingInlineNote}
                >
                  {tNotes('createFirst')}
                </Button>
              }
            />
          )
        ) : null}
        {!showSkeleton && isMobileViewport ? (
          <NotesPhoneList
            notes={visibleNotes}
            onSelect={select}
            onContextMenu={onContextMenu}
            longPress={longPress}
          />
        ) : null}
        {!showSkeleton && !isMobileViewport ? (
          <NotesCatalogList
            notes={visibleNotes}
            selectedNoteId={selectedNoteId}
            onSelect={onSelectNote}
            onContextMenu={(note, event) => {
              event.preventDefault()
              setMoveMenu({ note, x: event.clientX, y: event.clientY })
            }}
            onDragStart={(note, event) => {
              event.dataTransfer.setData(NOTE_DRAG_TYPE, note.id)
              event.dataTransfer.effectAllowed = 'move'
            }}
          />
        ) : null}
      </ScrollArea>
      {/* The menu opens at the pointer: the trigger is an empty point there. */}
      <DropdownMenu
        modal={false}
        open={moveMenu !== null}
        onOpenChange={(open) => {
          if (!open) setMoveMenu(null)
        }}
      >
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden="true"
            className="nc-pointer-anchor"
            style={moveMenu ? { left: moveMenu.x, top: moveMenu.y } : undefined}
          />
        </DropdownMenuTrigger>
        {moveMenu ? (
          <DropdownMenuContent
            align="start"
            sideOffset={2}
            alignOffset={2}
            density="compact"
            width="2xs"
            aria-label={tNotes('moveToFolder')}
          >
            <DropdownMenuLabel>{tNotes('moveToFolder')}</DropdownMenuLabel>
            {folders.map((folder) => (
              <DropdownMenuItem
                key={folder.id}
                icon="entity.folder"
                onSelect={() => onMoveNoteToFolder(moveMenu.note.id, folder.id)}
              >
                <span className="nc-menu-row">
                  {folder.name}
                  {moveMenu.note.note_folder_id === folder.id ? (
                    <SaraIcon name="action.approve" size="sm" decorative />
                  ) : null}
                </span>
              </DropdownMenuItem>
            ))}
            {moveMenu.note.note_folder_id ? (
              <DropdownMenuItem
                icon="action.close"
                onSelect={() => onMoveNoteToFolder(moveMenu.note.id, null)}
              >
                {tNotes('removeFromFolder')}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        ) : null}
      </DropdownMenu>
    </aside>
  )
}
