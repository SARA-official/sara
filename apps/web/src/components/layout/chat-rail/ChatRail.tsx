'use client'


import type { ChatRecents } from '@/components/layout/chat-recents'
import { SaraIcon } from '@/design-system/icons'
import { NavigationLink } from '@/design-system/layout/GlobalNavigation/NavigationLink'
import { Button } from '@/design-system/primitives/Button'

import { ColumnResizeHandle } from '../ColumnResizeHandle'
import styles from './ChatRail.module.css'
import { ChatRailList, ChatRailScopeMenu, type ChatRailListCopy } from './ChatRailList'
import {
  MAX_CHAT_RAIL_WIDTH,
  MIN_CHAT_RAIL_WIDTH,
  useChatRailResize,
} from './useChatRailResize'

/** The rail chrome's own words on top of the list's (`context.rail.*` in the catalogue). */
export interface ChatRailCopy extends ChatRailListCopy {
  label: string
  countAria: (count: number) => string
  newChat: string
  collapse: string
  reopenLabel: string
  resize: string
  resizeReset: string
  filesFromChats: string
}

export interface ChatRailProps {
  recents: ChatRecents
  copy: ChatRailCopy
  /** Collapsed is a zero-width rail with a floating re-open button, not an unmount (SPEC §2(b)). */
  open: boolean
  onOpenChange: (open: boolean) => void
  width: number
  onWidthChange: (width: number) => void
  onNewChat: () => void
  onSelect?: (id: string) => void
}

/**
 * The chat rail (SPEC §2 "window sidebar"): the second column between the app navigation and the
 * conversation. It owns only chrome — header, resize handle, collapse, the "files from chats"
 * footer — and hands the inventory to `ChatRailList`, the same component the phone's history
 * drawer renders, so one row grammar and one Recents state serve both.
 */
export function ChatRail({
  recents,
  copy,
  open,
  onOpenChange,
  width,
  onWidthChange,
  onNewChat,
  onSelect,
}: ChatRailProps) {
  const resize = useChatRailResize(width, onWidthChange)
  const count = recents.totalCount

  return (
    <div className={open ? styles.rail : `${styles.rail} ${styles.railCollapsed}`}>
      {open ? null : (
        <span className={styles.reopen}>
          <Button
            variant="neutral"
            size="xs"
            iconOnly
            icon="action.openLeftPanel"
            aria-label={copy.reopenLabel}
            aria-expanded={false}
            onClick={() => onOpenChange(true)}
          />
        </span>
      )}
      <div className={styles.body}>
        <header className={styles.header}>
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            icon={open ? 'action.closeLeftPanel' : 'action.openLeftPanel'}
            aria-label={open ? copy.collapse : copy.reopenLabel}
            aria-expanded={open}
            onClick={() => onOpenChange(!open)}
          />
          <div className={styles.headerTextRow}>
            <span className={styles.titleGroup}>
              <span className={styles.title}>
                <span className={styles.titleWord}>{copy.label}</span>
                <SaraIcon name="entity.thread" size="sm" className={styles.titleIcon} label={copy.label} />
              </span>
              {typeof count !== 'number' ? null : (
                <span className={styles.count} aria-label={copy.countAria(count)}>
                  {count}
                </span>
              )}
            </span>
            <span className={styles.spacer} />
            <ChatRailScopeMenu recents={recents} copy={copy} />
          </div>
          <Button
            variant="primary"
            size="xs"
            iconOnly
            icon="action.create"
            hitArea="always"
            aria-label={copy.newChat}
            onClick={onNewChat}
          />
        </header>
        <ChatRailList recents={recents} copy={copy} onSelect={onSelect} />
        {recents.filesFromChats ? (
          <footer className={styles.footer}>
            <NavigationLink className={styles.footerRow} href="/dam">
              <span className={styles.footerIcon}>
                <SaraIcon name="navigation.files" size="sm" decorative />
              </span>
              <span className={styles.footerLabel}>{copy.filesFromChats}</span>
              <span className={styles.footerCount}>{recents.filesFromChats.count}</span>
            </NavigationLink>
          </footer>
        ) : null}
      </div>
      {open ? (
        <ColumnResizeHandle
          edge="end"
          dragging={resize.dragging}
          onPointerDown={resize.onPointerDown}
          onDoubleClick={resize.reset}
          min={MIN_CHAT_RAIL_WIDTH}
          max={MAX_CHAT_RAIL_WIDTH}
          value={width}
          label={copy.resize}
          title={copy.resizeReset}
        />
      ) : null}
    </div>
  )
}
