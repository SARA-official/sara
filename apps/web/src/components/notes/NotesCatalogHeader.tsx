import { type RefObject } from 'react'
import { useTranslations } from 'next-intl'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
  SaraIcon,
  SearchField,
} from '@/design-system'
import type { NoteStatus } from '@/lib/api/notes'

export type NotesSort =
  | 'updated_desc'
  | 'updated_asc'
  | 'created_desc'
  | 'created_asc'
  | 'title_asc'
  | 'title_desc'

export const SORT_ITEMS: Array<{
  value: NotesSort
  key: 'updatedDesc' | 'updatedAsc' | 'createdDesc' | 'createdAsc' | 'titleAsc' | 'titleDesc'
}> = [
  { value: 'updated_desc', key: 'updatedDesc' },
  { value: 'updated_asc', key: 'updatedAsc' },
  { value: 'created_desc', key: 'createdDesc' },
  { value: 'created_asc', key: 'createdAsc' },
  { value: 'title_asc', key: 'titleAsc' },
  { value: 'title_desc', key: 'titleDesc' },
]

type NotesCatalogHeaderProps = {
  notesCount: number
  foldersOpen: boolean
  creatingInlineNote: boolean
  onCollapseCatalog: () => void
  onCreateNote: () => void
  statusFilter: NoteStatus | 'all' | 'pinned'
  onStatusFilterChange: (value: NoteStatus | 'all' | 'pinned') => void
  sortMode: NotesSort
  onSortModeChange: (value: NotesSort) => void
  searchInputRef: RefObject<HTMLInputElement | null>
  searchInput: string
  onSearchInputChange: (value: string) => void
  onFolderToggle: () => void
}

export function NotesCatalogHeader({
  notesCount,
  foldersOpen,
  creatingInlineNote,
  onCollapseCatalog,
  onCreateNote,
  statusFilter,
  onStatusFilterChange,
  sortMode,
  onSortModeChange,
  searchInputRef,
  searchInput,
  onSearchInputChange,
  onFolderToggle,
}: NotesCatalogHeaderProps) {
  const tNavigation = useTranslations('navigation')
  const tNotes = useTranslations('navigation.notes')
  return (
    <div className="nc-catalog-header">
      <div className="nc-catalog-titlebar">
        <div className="nc-catalog-title">
          <Button
            variant="ghost"
            appearance="toolbar"
            iconOnly
            icon="action.closeLeftPanel"
            onClick={onCollapseCatalog}
            aria-label={tNavigation('controls.collapseSidebar')}
            title={tNavigation('controls.collapseSidebar')}
          />
          <Button
            variant="ghost"
            size="xs"
            trailingIcon={foldersOpen ? 'navigation.chevronUp' : 'action.expand'}
            onClick={onFolderToggle}
            aria-expanded={foldersOpen}
          >
            {tNotes('titleCount', { count: notesCount })}
          </Button>
        </div>
        <Button
          size="sm"
          leadingIcon="action.create"
          onClick={onCreateNote}
          loading={creatingInlineNote}
        >
          {tNotes('new')}
        </Button>
      </div>

      <div className="nc-catalog-tools">
        <SearchField
          ref={searchInputRef}
          value={searchInput}
          onChange={onSearchInputChange}
          placeholder={tNotes('searchPlaceholder')}
          clearLabel={tNotes('clearSearch')}
        />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                appearance="toolbar"
                iconOnly
                icon="action.filterList"
                aria-label={tNotes('filterLabel')}
                title={tNotes('filterLabel')}
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" density="compact" width="2xs">
              <DropdownMenuLabel>{tNotes('filterTitle')}</DropdownMenuLabel>
              {(['active', 'all', 'pinned', 'archived'] as const).map((value) => (
                <DropdownMenuItem key={value} onClick={() => onStatusFilterChange(value)}>
                  <ChoiceLabel label={tNotes(`filters.${value}`)} selected={statusFilter === value} />
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                appearance="toolbar"
                iconOnly
                icon="action.sortOrder"
                aria-label={tNotes('sortLabel')}
                title={tNotes('sortLabel')}
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" density="compact" width="xs">
              <DropdownMenuLabel>{tNotes('sortTitle')}</DropdownMenuLabel>
              {SORT_ITEMS.map((item) => (
                <DropdownMenuItem key={item.value} onClick={() => onSortModeChange(item.value)}>
                  <ChoiceLabel
                    label={tNotes(`sort.${item.key}`)}
                    selected={sortMode === item.value}
                  />
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
      </div>
    </div>
  )
}

/** One choice of a menu: the label, and the check at the end edge of the row when it applies. */
function ChoiceLabel({ label, selected }: { label: string; selected: boolean }) {
  return (
    <span className="nc-menu-row">
      {label}
      {selected ? <SaraIcon name="action.approve" size="sm" decorative /> : null}
    </span>
  )
}
