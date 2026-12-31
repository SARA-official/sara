'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'

import type { ChatRecents } from '@/components/layout/chat-recents'
import type { GlobalNavigationContextScope } from '@/design-system/layout/GlobalNavigation'
import { NavigationLink } from '@/design-system/layout/GlobalNavigation/NavigationLink'
import { SaraIcon } from '@/design-system/icons'
import { Button } from '@/design-system/primitives/Button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/design-system/primitives/DropdownMenu'
import { SearchField } from '@/design-system/primitives/SearchField'
import type { ChatMenuSubject } from '@/features/chat/panes/menu/ChatMenu'
import { ChatMenuPopover } from '@/features/chat/panes/menu/ChatMenuShell'
import { RenameField } from '@/features/chat/panes/menu/RenameField'

import styles from './ChatRail.module.css'
import {
  buildChatRailSections,
  resolveChatRowIconName,
  resolveFolderReorder,
  type ChatRailRow,
} from './chat-rail-model'
import type { ChatThreadFolder } from '@/lib/api/chat-thread-organization'

/** The two MIME-ish markers the rail's dependency-free HTML5 drag and drop distinguishes by. */
const DRAG_THREAD = 'text/sara-chat-thread'
const DRAG_FOLDER = 'text/sara-chat-folder'

const GLOBAL_SCOPE_ORDER: readonly GlobalNavigationContextScope[] = ['recents', 'archived', 'deleted']

/**
 * Accessible names and visible words for the rail's list. The shell resolves every one of them
 * from the `navigation` catalogue (`context.rail.*`, reusing `context.*` where the word already
 * exists); this component carries no locale and no literal.
 */
export interface ChatRailListCopy {
  searchLabel: string
  searchPlaceholder: string
  /** Accessible name of the clear button in the phone sheet's search field. */
  searchClear?: string
  /** The phone sheet's placeholder with the total, e.g. "2967 Chats durchsuchen". */
  searchPlaceholderCount?: (count: number) => string
  scopeLabel: string
  scopes: Readonly<Record<GlobalNavigationContextScope, string>>
  empty: Readonly<Record<GlobalNavigationContextScope, string>>
  noMatch: (query: string) => string
  pinned: string
  pinnedLoading?: string
  pinnedLoadError?: string
  retryPins?: string
  folders: string
  folderCreate: string
  folderCreateDefaultName: string
  folderExpand: string
  folderCollapse: string
  folderRowActions: string
  folderRename: string
  folderRenameLabel: string
  folderRenameSubmit: string
  folderRenameCancel: string
  folderDelete: string
  folderDeletedNotice: string
  folderUndo: string
  dropHint: string
  emptyFolderDrop: string
  rowActions: string
  renameLabel: string
  renameSubmit: string
  renameCancel: string
  undo: string
  deletedNotice: string
  groups: Readonly<Record<string, string>>
}

export interface ChatRailListProps {
  recents: ChatRecents
  copy: ChatRailListCopy
  /** Called with the thread id when a row is chosen, in addition to the row's own navigation. */
  onSelect?: (id: string) => void
  /** Drops the list's own top gap for callers whose wrapper already pads every edge. */
  flushTop?: boolean
  /** Renders the scope menu and count above the search; the rail's own header carries them. */
  showHeader?: boolean
  /**
   * `sheet` is the phone's history sheet: the search field sits last, at the reader's thumb, and
   * the folders are one disclosure row instead of a standing list.
   */
  layout?: 'sheet'
  foldersOpen?: boolean
  /** The sheet shows the menu of a chat in its own place; without this a row opens it as a dropdown. */
  onOpenMenu?: (row: ChatRailRow) => void
  /** Which row's name is a field, for a caller whose menu stands outside the list. */
  renaming?: { id: string | null; onChange: (id: string | null) => void }
}

/** A row of the list, as the menu of a chat reads it. */
export function chatMenuSubjectOf(row: ChatRailRow, recents: ChatRecents): ChatMenuSubject {
  return {
    id: row.id,
    title: row.title,
    owned: row.owned,
    shared: row.shared,
    archived: recents.scope === 'archived',
    empty: row.empty === true,
  }
}

function ChatRow({
  recents,
  copy,
  row,
  nested,
  editing,
  onEditingChange,
  onOpenMenu,
  onSelect,
  onDragStateChange,
}: {
  recents: ChatRecents
  copy: ChatRailListCopy
  row: ChatRailRow
  nested: boolean
  editing: boolean
  onEditingChange: (editing: boolean) => void
  onOpenMenu?: (row: ChatRailRow) => void
  onSelect?: (id: string) => void
  onDragStateChange: (dragging: boolean) => void
}) {
  const router = useRouter()
  const triggerRef = React.useRef<HTMLButtonElement>(null)
  const restoreFocusRef = React.useRef(false)

  // The row control unmounts while the field is open, so focus can only return once the row is
  // rendered again — the same hand-back the shell section's rename has always done.
  React.useEffect(() => {
    if (editing || !restoreFocusRef.current) return
    restoreFocusRef.current = false
    triggerRef.current?.focus()
  }, [editing])

  if (editing) {
    return (
      <div className={nested ? `${styles.row} ${styles.rowNested}` : styles.row}>
        <RenameField
          value={row.title}
          label={copy.renameLabel}
          submitLabel={copy.renameSubmit}
          cancelLabel={copy.renameCancel}
          onSubmit={(next) => {
            recents.rowActions.onRename(row.id, next)
            restoreFocusRef.current = true
            onEditingChange(false)
          }}
          onCancel={() => {
            restoreFocusRef.current = true
            onEditingChange(false)
          }}
        />
      </div>
    )
  }

  const iconName = resolveChatRowIconName(row.kind)
  const menuLabel = `${copy.rowActions}: ${row.title}`
  const menuButton = (
    <Button
      ref={triggerRef}
      variant="ghost"
      size="sm"
      iconOnly
      icon="action.more"
      aria-label={menuLabel}
      data-chat-row-menu={row.id}
      {...(onOpenMenu ? { onClick: () => onOpenMenu(row) } : {})}
    />
  )

  return (
    <div
      className={[styles.row, nested ? styles.rowNested : '', row.active ? styles.rowActive : '']
        .filter(Boolean)
        .join(' ')}
      draggable={recents.organizationSupported}
      onDragStart={(event) => {
        event.dataTransfer.setData(DRAG_THREAD, row.id)
        event.dataTransfer.effectAllowed = 'move'
        onDragStateChange(true)
      }}
      onDragEnd={() => onDragStateChange(false)}
    >
      <NavigationLink
        className={styles.rowLink}
        href={row.href}
        prefetch={false}
        onMouseEnter={() => { if (!row.active) router.prefetch(row.href) }}
        onFocus={() => { if (!row.active) router.prefetch(row.href) }}
        aria-current={row.active ? 'page' : undefined}
        aria-label={row.title}
        title={row.title}
        onClick={onSelect ? () => onSelect(row.id) : undefined}
      >
        <span className={row.active ? `${styles.rowIcon} ${styles.rowIconActive}` : styles.rowIcon}>
          <SaraIcon name={iconName} size="sm" decorative />
        </span>
        <span className={row.active ? `${styles.rowTitle} ${styles.rowTitleActive}` : styles.rowTitle}>
          {row.title}
        </span>
        {row.running ? <span className={styles.runningDot} aria-hidden="true" /> : null}
      </NavigationLink>
      {onOpenMenu ? menuButton : (
        <ChatMenuPopover
          label={menuLabel}
          trigger={menuButton}
          chat={chatMenuSubjectOf(row, recents)}
          list={recents}
          onRename={() => onEditingChange(true)}
        />
      )}
    </div>
  )
}

function FolderRow({
  recents,
  copy,
  folder,
  items,
  expanded,
  dragOver,
  onToggle,
  onDragOver,
  onDragLeave,
  onDrop,
  renderRow,
}: {
  recents: ChatRecents
  copy: ChatRailListCopy
  folder: ChatThreadFolder
  items: readonly ChatRailRow[]
  expanded: boolean
  dragOver: boolean
  onToggle: () => void
  onDragOver: (event: React.DragEvent) => void
  onDragLeave: () => void
  onDrop: (event: React.DragEvent) => void
  renderRow: (row: ChatRailRow, nested: boolean) => React.ReactNode
}) {
  const [editing, setEditing] = React.useState(false)
  const [dragOverEmpty, setDragOverEmpty] = React.useState(false)
  const triggerRef = React.useRef<HTMLButtonElement>(null)
  const restoreFocusRef = React.useRef(false)

  React.useEffect(() => {
    if (editing || !restoreFocusRef.current) return
    restoreFocusRef.current = false
    triggerRef.current?.focus()
  }, [editing])

  return (
    <div>
      <div
        className={[styles.folderRow, dragOver ? styles.folderRowDragOver : '']
          .filter(Boolean)
          .join(' ')}
        draggable
        onDragStart={(event) => {
          event.dataTransfer.setData(DRAG_FOLDER, folder.id)
          event.dataTransfer.effectAllowed = 'move'
        }}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon={expanded ? 'action.expand' : 'action.collapse'}
          className={styles.folderChevron}
          aria-expanded={expanded}
          aria-label={`${expanded ? copy.folderCollapse : copy.folderExpand}: ${folder.name}`}
          onClick={onToggle}
        />
        <span className={styles.folderIcon}>
          <SaraIcon name="entity.folder" size="sm" decorative />
        </span>
        {editing ? (
          <RenameField
            value={folder.name}
            label={copy.folderRenameLabel}
            submitLabel={copy.folderRenameSubmit}
            cancelLabel={copy.folderRenameCancel}
            onSubmit={(next) => {
              recents.onRenameFolder(folder.id, next)
              setEditing(false)
            }}
            onCancel={() => {
              restoreFocusRef.current = true
              setEditing(false)
            }}
          />
        ) : (
          <span className={styles.folderName}>{folder.name}</span>
        )}
        <span className={styles.sectionCount}>{items.length}</span>
        <DropdownMenu>
          <DropdownMenuTrigger asChild appearance="bare">
            <Button
              ref={triggerRef}
              variant="ghost"
              size="sm"
              iconOnly
              icon="action.more"
              aria-label={`${copy.folderRowActions}: ${folder.name}`}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem
              variant="ghost"
              onSelect={() => {
                restoreFocusRef.current = false
                setEditing(true)
              }}
            >
              {copy.folderRename}
            </DropdownMenuItem>
            <DropdownMenuItem variant="danger" onSelect={() => recents.onDeleteFolder(folder.id)}>
              {copy.folderDelete}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {expanded ? (
        <>
          {items.map((row) => renderRow(row, true))}
          {items.length === 0 ? (
            <div
              className={[
                styles.emptyFolderDrop,
                dragOverEmpty ? styles.emptyFolderDropTarget : '',
              ]
                .filter(Boolean)
                .join(' ')}
              onDragOver={(event) => {
                if (!event.dataTransfer.types.includes(DRAG_THREAD)) return
                event.preventDefault()
                setDragOverEmpty(true)
              }}
              onDragLeave={() => setDragOverEmpty(false)}
              onDrop={(event) => {
                setDragOverEmpty(false)
                onDrop(event)
              }}
            >
              {copy.emptyFolderDrop}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

/** The scope menu: the archived and deleted inventories stay reachable from the rail. */
export function ChatRailScopeMenu({
  inDrawer = false,
  onSelect,
  recents,
  copy,
}: {
  recents: ChatRecents
  copy: ChatRailListCopy
  inDrawer?: boolean
  onSelect?: () => void
}) {
  return (
    // The drawer already owns focus and page scrolling. A second modal lock changes the
    // containing block of the installed app when the scope menu opens.
    <DropdownMenu modal={!inDrawer}>
      <DropdownMenuTrigger asChild variant="ghost">
        {/* Its own element: the label shortens in a narrow rail, which no Button look does. */}
        <button
          type="button"
          className={inDrawer ? styles.drawerScope : styles.scopeTrigger}
          aria-label={`${copy.scopeLabel}: ${copy.scopes[recents.scope]}`}
        >
          <span>{copy.scopes[recents.scope]}</span>
          <SaraIcon name="action.expand" size="sm" decorative />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {GLOBAL_SCOPE_ORDER.map((option) => (
          <DropdownMenuItem
            key={option}
            variant="ghost"
            aria-current={option === recents.scope ? 'true' : undefined}
            onSelect={() => { onSelect?.(); recents.onScopeChange(option) }}
          >
            {copy.scopes[option]}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * When each search-focus request was first seen by any list, by its signal value. A request is for
 * "now": the phone drawer unmounts its list when it closes, so a request that is old by the time the
 * list mounts again (Recents) must not focus the field and raise the keyboard.
 */
const searchFocusSeenAt = new Map<number, number>()
const SEARCH_FOCUS_FRESH_MS = 1000

/**
 * The rail's inventory: search, scope, PINNED, FOLDERS and the date groups (SPEC §2).
 *
 * It owns no data — every row, pin, folder and action is the caller's `ChatRecents` — and it is
 * the one row grammar for both surfaces that show the inventory: the desktop rail and the phone's
 * history drawer. Drag and drop is the mouse path; every drop target's command is also a menu
 * item, which is the keyboard path.
 */
export function ChatRailList({
  recents,
  copy,
  onSelect,
  flushTop = false,
  showHeader = false,
  layout,
  foldersOpen = false,
  onOpenMenu,
  renaming,
}: ChatRailListProps) {
  const [ownRenamingId, setOwnRenamingId] = React.useState<string | null>(null)
  const renamingId = renaming ? renaming.id : ownRenamingId
  const setRenamingId = renaming ? renaming.onChange : setOwnRenamingId
  const sheet = layout === 'sheet'
  const [expandedFolderIds, setExpandedFolderIds] = React.useState<ReadonlySet<string> | null>(null)
  const [draggingThread, setDraggingThread] = React.useState(false)
  const [dragOverFolderId, setDragOverFolderId] = React.useState<string | null>(null)
  // The dragged row is re-filed and unmounts on drop, so its own dragend never fires; the window
  // sees both events and is the one place that reliably ends a drag.
  React.useEffect(() => {
    const end = () => setDraggingThread(false)
    window.addEventListener('dragend', end)
    window.addEventListener('drop', end)
    return () => {
      window.removeEventListener('dragend', end)
      window.removeEventListener('drop', end)
    }
  }, [])
  const [dragOverGroupKey, setDragOverGroupKey] = React.useState<string | null>(null)
  const searchFieldRef = React.useRef<HTMLInputElement>(null)
  const searchFocusSignal = recents.search.focusSignal ?? 0

  React.useEffect(() => {
    if (!searchFocusSignal) return
    const now = Date.now()
    const seenAt = searchFocusSeenAt.get(searchFocusSignal) ?? now
    searchFocusSeenAt.set(searchFocusSignal, seenAt)
    if (now - seenAt > SEARCH_FOCUS_FRESH_MS) return
    searchFieldRef.current?.focus()
    searchFieldRef.current?.select()
  }, [searchFocusSignal])

  const sections = React.useMemo(
    () =>
      buildChatRailSections({
        items: recents.railRows,
        pins: recents.pins,
        folders: recents.folders,
        placements: recents.placements,
        query: recents.search.value,
        now: recents.now,
        timeZone: recents.timeZone,
        expandedFolderIds: expandedFolderIds ?? undefined,
      }),
    [
      expandedFolderIds,
      recents.folders,
      recents.now,
      recents.pins,
      recents.placements,
      recents.railRows,
      recents.search.value,
      recents.timeZone,
    ]
  )

  const toggleFolder = React.useCallback((folderId: string, currentlyExpanded: boolean) => {
    setExpandedFolderIds((current) => {
      const next = new Set(current)
      if (currentlyExpanded) next.delete(folderId)
      else next.add(folderId)
      return next
    })
  }, [])

  const dropThreadOnFolder = React.useCallback(
    (event: React.DragEvent, folderId: string) => {
      const threadId = event.dataTransfer.getData(DRAG_THREAD)
      if (!threadId) return
      event.preventDefault()
      recents.onMoveThreadToFolder(threadId, folderId)
    },
    [recents]
  )

  const folderDropHandlers = React.useCallback(
    (folderId: string) => ({
      onDragOver: (event: React.DragEvent) => {
        if (!event.dataTransfer.types.includes(DRAG_THREAD)) return
        event.preventDefault()
        setDragOverFolderId(folderId)
      },
      onDragLeave: () => setDragOverFolderId((current) => (current === folderId ? null : current)),
      onDrop: (event: React.DragEvent) => {
        setDragOverFolderId(null)
        if (event.dataTransfer.types.includes(DRAG_THREAD)) {
          dropThreadOnFolder(event, folderId)
          return
        }
        // A folder dropped on a folder reorders: the dragged one takes the target's place.
        const draggedId = event.dataTransfer.getData(DRAG_FOLDER)
        if (!draggedId) return
        event.preventDefault()
        const order = recents.folders
          .filter((folder) => folder.deleted_at === null)
          .sort((left, right) => left.position - right.position)
          .map((folder) => folder.id)
        recents.onReorderFolders(resolveFolderReorder(order, draggedId, folderId))
      },
    }),
    [dropThreadOnFolder, recents.folders, recents]
  )

  const renderRow = (row: ChatRailRow, nested: boolean) => (
    <ChatRow
      key={row.id}
      recents={recents}
      copy={copy}
      row={row}
      nested={nested}
      editing={renamingId === row.id}
      onEditingChange={(editing) => setRenamingId(editing ? row.id : null)}
      onOpenMenu={onOpenMenu}
      onSelect={onSelect}
      onDragStateChange={setDraggingThread}
    />
  )

  const querying = recents.search.value.trim().length > 0
  const nothingVisible =
    recents.railRows.length === 0 &&
    recents.pending.length === 0 &&
    recents.folderPending.length === 0
  const emptyNotice = nothingVisible
    ? querying
      ? copy.noMatch(recents.search.value)
      : copy.empty[recents.scope]
    : null

  const liveFolderCount = recents.folders.filter((folder) => folder.deleted_at === null).length
  const showPinned = recents.organizationSupported && sections.pinnedItems.length > 0

  const searchBlock = (
    <div className={sheet ? `${styles.searchBlock} ${styles.searchBlockSheet}` : styles.searchBlock}>
      <SearchField
        ref={searchFieldRef}
        textSize="label"
        suppressHydrationWarning
        aria-label={copy.searchLabel}
        clearLabel={copy.searchClear ?? copy.searchLabel}
        placeholder={
          sheet && typeof recents.totalCount === 'number' && copy.searchPlaceholderCount
            ? copy.searchPlaceholderCount(recents.totalCount)
            : copy.searchPlaceholder
        }
        value={recents.search.value}
        onChange={recents.search.onValueChange}
      />
    </div>
  )

  return (
    <>
      {showHeader ? (
        <header className={`${styles.sectionHeader} ${flushTop ? styles.sectionHeaderFirst : ''}`}>
          <ChatRailScopeMenu recents={recents} copy={copy} />
          {typeof recents.totalCount !== 'number' ? null : (
            <span className={styles.count}>{recents.totalCount}</span>
          )}
        </header>
      ) : null}
      {sheet ? null : searchBlock}
      <div
        data-sara-scroll=""
        className={[styles.list, sheet ? styles.listSheet : '', draggingThread ? styles.listDragging : '']
          .filter(Boolean)
          .join(' ')}
      >
        {recents.folderPending.map((entry) => (
          <div key={entry.id} className={styles.undo} role="status">
            <span className={styles.undoText}>{`${copy.folderDeletedNotice}: ${entry.name}`}</span>
            <Button variant="ghost" size="xs" onClick={() => recents.onUndoFolder(entry.id)}>
              {copy.folderUndo}
            </Button>
          </div>
        ))}
        {recents.pending.map((entry) => (
          <div key={entry.id} className={styles.undo} role="status">
            <span className={styles.undoText}>
              {`${copy.deletedNotice}: ${entry.title}`}
            </span>
            <Button variant="ghost" size="xs" onClick={() => recents.onUndo(entry.id)}>
              {copy.undo}
            </Button>
          </div>
        ))}
        {recents.scope !== 'recents' ? (
          recents.railRows.map((row) => renderRow(row, false))
        ) : (
          <>
            {showPinned ? (
              <section aria-label={copy.pinned}>
                <div className={`${styles.sectionHeader} ${styles.sectionHeaderFirst}`}>
                  <span className={styles.sectionLabel}>{copy.pinned}</span>
                  {recents.pinsLoading ? null : <span className={styles.sectionCount}>{sections.pinnedItems.length}</span>}
                </div>
                {sections.pinnedItems.map((row) => renderRow(row, false))}
              </section>
            ) : null}
            {recents.organizationSupported && (!sheet || foldersOpen || querying) ? (
              <section aria-label={copy.folders}>
                <div
                  className={
                    showPinned
                      ? styles.sectionHeader
                      : `${styles.sectionHeader} ${styles.sectionHeaderFirst}`
                  }
                >
                  <span className={styles.sectionLabel}>{copy.folders}</span>
                  <span className={styles.sectionCount}>{liveFolderCount}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    icon="action.create"
                    className={styles.sectionAction}
                    aria-label={copy.folderCreate}
                    onClick={() => recents.onCreateFolder(copy.folderCreateDefaultName)}
                  />
                </div>
                {sections.folderSections.map((section) => (
                  <FolderRow
                    key={section.folder.id}
                    recents={recents}
                    copy={copy}
                    folder={section.folder}
                    items={section.items}
                    expanded={section.expanded}
                    dragOver={dragOverFolderId === section.folder.id}
                    onToggle={() => toggleFolder(section.folder.id, section.expanded)}
                    {...folderDropHandlers(section.folder.id)}
                    renderRow={renderRow}
                  />
                ))}
              </section>
            ) : null}
            {sections.dateGroups.map((group) => (
              <section key={group.key} role="group" aria-label={copy.groups[group.key]}>
                <div
                  className={[
                    styles.groupHeader,
                    dragOverGroupKey === group.key ? styles.groupHeaderDragOver : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onDragOver={(event) => {
                    if (!event.dataTransfer.types.includes(DRAG_THREAD)) return
                    event.preventDefault()
                    setDragOverGroupKey(group.key)
                  }}
                  onDragLeave={() =>
                    setDragOverGroupKey((current) => (current === group.key ? null : current))
                  }
                  onDrop={(event) => {
                    setDragOverGroupKey(null)
                    const threadId = event.dataTransfer.getData(DRAG_THREAD)
                    if (!threadId) return
                    event.preventDefault()
                    // A date-group header is the drop zone that takes a conversation back out of
                    // its folder (SPEC §2(e)): the flat list is where unfiled rows live.
                    recents.onMoveThreadToFolder(threadId, null)
                  }}
                >
                  <span className={styles.sectionLabel}>{copy.groups[group.key]}</span>
                  <span className={styles.sectionCount}>{group.items.length}</span>
                </div>
                {group.items.map((row) => renderRow(row, false))}
              </section>
            ))}
            {sections.undatedItems.map((row) => renderRow(row, false))}
          </>
        )}
        {emptyNotice ? <p className={styles.emptyNotice}>{emptyNotice}</p> : null}
        {recents.hasMore ? (
          <LoadMoreSentinel loading={recents.loadingMore} onVisible={recents.onLoadMore} />
        ) : null}
      </div>
      {sheet ? searchBlock : null}
    </>
  )
}

/**
 * Loads the next page of conversations when the end of the list scrolls into view, so the rail
 * and the history drawer reach every conversation without a button (the earlier sidebar did this).
 */
function LoadMoreSentinel({ loading, onVisible }: { loading: boolean; onVisible: () => void }) {
  const ref = React.useRef<HTMLDivElement | null>(null)
  React.useEffect(() => {
    const node = ref.current
    if (!node || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onVisible()
      },
      { rootMargin: '200px 0px' }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [onVisible])
  return <div ref={ref} aria-hidden="true" style={{ minHeight: 1 }} data-loading={loading || undefined} />
}
