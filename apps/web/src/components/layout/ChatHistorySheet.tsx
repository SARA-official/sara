'use client'

import * as React from 'react'
import { Button, DrawerHeader, MobileDrawer, type DrawerPoint } from '@/design-system'
import { chatMenuSubjectOf, ChatRailList, ChatRailScopeMenu, type ChatRailListCopy } from '@/components/layout/chat-rail/ChatRailList'
import type { ChatRailRow } from '@/components/layout/chat-rail/chat-rail-model'
import { ChatMenu, useChatMenuStep } from '@/features/chat/panes/menu/ChatMenu'
import menuStyles from '@/features/chat/panes/menu/ChatMenu.module.css'
import type { ChatRecents } from './chat-recents'

/** The footer trigger points here while the conversation list is open. */
export const CHAT_HISTORY_DRAWER_ID = 'chat-history-drawer'

export interface ChatHistorySheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  closeLabel: string
  resizeLabel: string
  pointLabels: Record<DrawerPoint, string>
  railCopy: ChatRailListCopy
  recents: ChatRecents
  routeKey?: string
}

/**
 * Phone history reuses the desktop rail's data and list in the shared mobile drawer. The menu of a row
 * takes the drawer's place, with an arrow back to the list: there is never a drawer over a drawer. The
 * list stays mounted behind it, so the reader comes back to the same place in it.
 */
export function ChatHistorySheet({ open, onOpenChange, title, closeLabel, resizeLabel, pointLabels,
  railCopy, recents, routeKey }: ChatHistorySheetProps) {
  const lastRouteKeyRef = React.useRef(routeKey)
  const openRef = React.useRef(open)
  openRef.current = open
  const querying = Boolean(recents.search.value.trim())
  // A scope change clears the query. Keep its height request until the next search or close,
  // so a manual handle choice continues to override it without a second snap.
  const [keepSearchHeight, setKeepSearchHeight] = React.useState(false)
  React.useEffect(() => {
    if (!open || querying) setKeepSearchHeight(false)
  }, [open, querying])
  const [foldersOpen, setFoldersOpen] = React.useState(false)
  const [menuRow, setMenuRow] = React.useState<ChatRailRow | null>(null)
  const [renamingId, setRenamingId] = React.useState<string | null>(null)
  const { step, setStep, onEscapeKeyDown } = useChatMenuStep()
  // The row as it is now: a pin or a new name shows at once, and a deleted chat has no menu any more.
  const row = menuRow && (recents.railRows.find((entry) => entry.id === menuRow.id) ?? menuRow)

  React.useEffect(() => {
    if (routeKey === undefined || lastRouteKeyRef.current === routeKey) return
    lastRouteKeyRef.current = routeKey
    if (openRef.current) onOpenChange(false)
  }, [onOpenChange, routeKey])
  React.useEffect(() => {
    if (open) return
    setMenuRow(null)
    setFoldersOpen(false)
    setRenamingId(null)
  }, [open])

  const openMenu = (next: ChatRailRow) => {
    setStep('menu')
    setMenuRow(next)
  }
  const leftRowId = React.useRef<string | null>(null)
  const closeMenu = () => {
    leftRowId.current = menuRow?.id ?? null
    setMenuRow(null)
  }
  // Back in the list, the focus stands on the row the menu was opened from, unless its name is now a field.
  React.useEffect(() => {
    if (menuRow || !leftRowId.current) return
    // Inside the drawer: the desktop rail, hidden behind it, has the same rows.
    const button = document.getElementById(CHAT_HISTORY_DRAWER_ID)
      ?.querySelector<HTMLElement>(`[data-chat-row-menu="${leftRowId.current}"]`)
    leftRowId.current = null
    if (!document.activeElement || document.activeElement === document.body) button?.focus({ preventScroll: true })
  }, [menuRow])

  return (
    <MobileDrawer
      open={open}
      onOpenChange={onOpenChange}
      id={CHAT_HISTORY_DRAWER_ID}
      title={row ? `${railCopy.rowActions}: ${row.title}` : title}
      fit={row ? 'content' : 'points'}
      resizeLabel={row ? closeLabel : resizeLabel}
      edgeToEdge={Boolean(row)}
      header={
        <DrawerHeader
          title={
            <ChatRailScopeMenu inDrawer recents={recents} copy={railCopy} onSelect={() => {
              if (querying) setKeepSearchHeight(true)
              if (row) closeMenu()
            }} />
          }
          closeLabel={closeLabel}
          onClose={() => onOpenChange(false)}
          actions={recents.organizationSupported && recents.scope === 'recents' ? (
            <Button
              variant="ghost"
              size="lg"
              leadingIcon="entity.folder"
              aria-expanded={!row && (foldersOpen || querying)}
              aria-label={railCopy.folders}
              onClick={() => {
                if (row) closeMenu()
                setFoldersOpen((open) => Boolean(row) || !open)
              }}
            >
              {recents.folders.filter((folder) => folder.deleted_at === null).length}
            </Button>
          ) : null}
        />
      }
      pointLabels={pointLabels}
      requestedPoint={querying || keepSearchHeight ? 'full' : null}
      onEscapeKeyDown={(event) => {
        if (!row) return
        onEscapeKeyDown(event)
        if (event.defaultPrevented) return
        event.preventDefault()
        closeMenu()
      }}
    >
      <div className={row ? menuStyles.behind : menuStyles.list}>
        <ChatRailList recents={recents} copy={railCopy} onSelect={() => onOpenChange(false)}
          layout="sheet" foldersOpen={foldersOpen} onOpenMenu={openMenu}
          renaming={{ id: renamingId, onChange: setRenamingId }} />
      </div>
      {row ? (
        <div className={menuStyles.drawer}>
          <ChatMenu chat={chatMenuSubjectOf(row, recents)} list={recents} step={step} onStepChange={setStep}
            onRename={() => setRenamingId(row.id)} onClose={closeMenu} onBack={closeMenu}
            onOpenChat={() => onOpenChange(false)} />
        </div>
      ) : null}
    </MobileDrawer>
  )
}
