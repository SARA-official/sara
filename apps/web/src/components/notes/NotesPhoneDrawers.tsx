import { useState } from 'react'
import { useTranslations } from 'next-intl'

import {
  DrawerHeader,
  FilterMenu,
  FilterMenuGroup,
  MobileDrawer,
  SearchField,
  Skeleton,
  StateNotice,
} from '@/design-system'
import type { Note, NoteFolder, NoteStatus } from '@/lib/api/notes'
import { useNotesSearch } from './hooks/useNotesData'
import { SORT_ITEMS, type NotesSort } from './NotesCatalogHeader'
import { NotesPhoneList, useLongPress } from './NotesPhoneList'

const STATUS_FILTERS = ['active', 'pinned', 'archived', 'all'] as const

type NotesPhoneDrawersProps = {
  drawer: 'search' | 'filter' | null
  onClose: () => void
  userId?: string
  statusFilter: NoteStatus | 'all' | 'pinned'
  onStatusFilterChange: (value: NoteStatus | 'all' | 'pinned') => void
  sortMode: NotesSort
  onSortModeChange: (value: NotesSort) => void
  folderScope: string
  folders: NoteFolder[]
  onSelectNote: (note: Note) => void
  onLongPress: (note: Note) => void
}

/** The drawers the phone footer opens on the notes list: search and filter. */
export function NotesPhoneDrawers(props: NotesPhoneDrawersProps) {
  const tNotes = useTranslations('navigation.notes')
  if (props.drawer === 'search') return <NotesSearchDrawer {...props} />
  if (props.drawer !== 'filter') return null
  return (
    <FilterMenu
      label={tNotes('phone.filterTitle')}
      title={tNotes('phone.filterTitle')}
      closeLabel={tNotes('editor.close')}
      presentation="sheet"
      showTrigger={false}
      open
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
    >
      <FilterMenuGroup
        label={tNotes('phone.statusGroup')}
        mode="single"
        options={STATUS_FILTERS.map((value) => ({ value, label: tNotes(`phone.status.${value}`) }))}
        value={[props.statusFilter]}
        onValueChange={([value]) => {
          if (value) props.onStatusFilterChange(value as NoteStatus | 'all' | 'pinned')
        }}
      />
      <FilterMenuGroup
        label={tNotes('phone.sortGroup')}
        mode="single"
        options={SORT_ITEMS.map((item) => ({ value: item.value, label: tNotes(`sort.${item.key}`) }))}
        value={[props.sortMode]}
        onValueChange={([value]) => {
          if (value) props.onSortModeChange(value as NotesSort)
        }}
      />
    </FilterMenu>
  )
}

/** Hits above, the field below, like the chat history. It searches what the list shows: folder and status apply. */
function NotesSearchDrawer({
  onClose,
  userId,
  statusFilter,
  sortMode,
  folderScope,
  folders,
  onSelectNote,
  onLongPress,
}: NotesPhoneDrawersProps) {
  const tNotes = useTranslations('navigation.notes')
  const [query, setQuery] = useState('')
  const { results, loading, failed, retry } = useNotesSearch({
    userId,
    query,
    statusFilter,
    sortMode,
    folderScope,
  })
  const longPress = useLongPress(onLongPress)
  const folder = folders.find((item) => item.id === folderScope)
  const count = folder
    ? tNotes('phone.resultCountFolder', { count: results.length, folder: folder.name })
    : tNotes('phone.resultCount', { count: results.length })
  return (
    <MobileDrawer
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={tNotes('phone.searchTitle')}
      initialPoint="full"
      expandOnKeyboard
      flush
      header={
        <DrawerHeader title={tNotes('phone.searchTitle')} closeLabel={tNotes('editor.close')} onClose={onClose} />
      }
      footer={
        <div className="nc-search-foot">
          <SearchField
            value={query}
            onChange={setQuery}
            aria-label={tNotes('phone.searchTitle')}
            placeholder={tNotes('phone.searchField')}
            clearLabel={tNotes('clearSearch')}
          />
        </div>
      }
    >
      <div data-sara-scroll="" className="nc-search-results">
        {failed ? (
          <div className="nc-catalog-notice">
            <StateNotice
              kind="error"
              message={tNotes('editor.toast.loadNotesFailed')}
              action={{ label: tNotes('retry'), onAction: retry }}
            />
          </div>
        ) : loading ? (
          <div className="nc-catalog-skeleton" role="status" aria-busy="true" aria-label={tNotes('loadingList')}>
            {[0, 1, 2].map((row) => (
              <Skeleton key={row} size="sm" />
            ))}
          </div>
        ) : (
          <>
            <p className="nc-search-count" aria-live="polite">
              {count}
            </p>
            <NotesPhoneList
              notes={results}
              onSelect={(note) => {
                if (!longPress.consumed()) onSelectNote(note)
              }}
              onContextMenu={(note, event) => {
                event.preventDefault()
                onLongPress(note)
              }}
              longPress={longPress}
            />
          </>
        )}
      </div>
    </MobileDrawer>
  )
}
