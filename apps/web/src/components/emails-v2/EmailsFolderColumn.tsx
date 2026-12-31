'use client'

import type { CSSProperties } from 'react'

import {
  Button,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  type IconName,
} from '@/design-system'
import { ColumnResizeHandle } from '@/components/layout/ColumnResizeHandle'
import { useChatRailResize } from '@/components/layout/chat-rail/useChatRailResize'

import styles from './EmailsFolderColumn.module.css'

export type EmailsFolderKey = 'inbox' | 'drafts' | 'sent' | 'followUp' | 'archive'

export interface EmailsFolderItem {
  key: EmailsFolderKey
  label: string
  icon: IconName
  /** Only real counts; null renders none. */
  count: number | null
  disabled?: boolean
  /** Tooltip of a disabled folder (why it is not wired yet). */
  disabledReason?: string
}

export const EMAILS_FOLDER_WIDTH_DEFAULT = 224
export const EMAILS_FOLDER_WIDTH_MIN = 160
export const EMAILS_FOLDER_WIDTH_MAX = 320

export function clampEmailsFolderWidth(value: number): number {
  return Math.min(EMAILS_FOLDER_WIDTH_MAX, Math.max(EMAILS_FOLDER_WIDTH_MIN, Math.round(value)))
}

export interface EmailsFolderColumnCopy {
  label: string
  collapse: string
  expand: string
  resize: string
  resizeHint: string
  countAria: (count: number) => string
}

export interface EmailsFolderColumnProps {
  folders: readonly EmailsFolderItem[]
  selected: EmailsFolderKey
  onSelect: (key: EmailsFolderKey) => void
  open: boolean
  onOpenChange: (open: boolean) => void
  width: number
  onWidthChange: (width: number) => void
  /** Persists an accepted width (the shell owns the storage key). */
  onWidthPersist: (width: number) => void
  copy: EmailsFolderColumnCopy
}

/**
 * Route sidebar of /emails-v2 (Outlook style): the folders left of the list. The width gesture and the
 * 7 px separator are the chat rail's (`useChatRailResize`, `ColumnResizeHandle`); only the persistence
 * (localStorage, like the list split) and the clamp (160..320, default 224) are this route's. Collapsed it is
 * a zero-width cell like the chat rail (no strip, border or fill); the re-open button floats at the same edge position and the toolbar reserves room for it (`reserveToggle`).
 */
export function EmailsFolderColumn({
  folders,
  selected,
  onSelect,
  open,
  onOpenChange,
  width,
  onWidthChange,
  onWidthPersist,
  copy,
}: EmailsFolderColumnProps) {
  const resize = useChatRailResize(width, onWidthChange, {
    clamp: clampEmailsFolderWidth,
    persist: onWidthPersist,
    edge: 'end',
    resetWidth: EMAILS_FOLDER_WIDTH_DEFAULT,
  })

  return (
    <aside
      className={styles.column}
      data-open={open || undefined}
      aria-label={copy.label}
      style={open ? ({ '--emails-folder-width': `${width}px` } as CSSProperties) : undefined}
    >
      {open ? (
        <header className={styles.header}>
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            icon="action.closeLeftPanel"
            aria-label={copy.collapse}
            aria-expanded
            onClick={() => onOpenChange(false)}
          />
          <span className={styles.title}>{copy.label}</span>
        </header>
      ) : (
        // Collapsed is a zero-width cell (like the chat rail): only the re-open button floats at the edge.
        <span className={styles.reopen}>
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            icon="action.openLeftPanel"
            aria-label={copy.expand}
            aria-expanded={false}
            onClick={() => onOpenChange(true)}
          />
        </span>
      )}
      {open ? (
        <TooltipProvider delayDuration={200}>
          <nav className={styles.list} aria-label={copy.label}>
            {folders.map((folder) => {
              const isSelected = folder.key === selected
              const button = (
                <Button
                  variant="ghost"
                  size="xs"
                  align="start"
                  leadingIcon={folder.icon}
                  disabled={folder.disabled}
                  disabledLook="dimmed"
                  aria-current={isSelected ? 'page' : undefined}
                  onClick={() => onSelect(folder.key)}
                >
                  <span className={styles.rowText}>
                    <span className={styles.rowLabel}>{folder.label}</span>
                    {folder.count === null ? null : (
                      <span className={styles.rowCount} aria-label={copy.countAria(folder.count)}>
                        {folder.count}
                      </span>
                    )}
                  </span>
                </Button>
              )
              return (
                <div key={folder.key} className={styles.item} data-selected={isSelected || undefined}>
                  {folder.disabled && folder.disabledReason ? (
                    <Tooltip>
                      <TooltipTrigger asChild appearance="bare">
                        <span
                          tabIndex={0}
                          className={styles.hintTarget}
                          {...({ 'aria-description': folder.disabledReason } as Record<string, string>)}
                        >
                          {button}
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>{folder.disabledReason}</TooltipContent>
                    </Tooltip>
                  ) : (
                    button
                  )}
                </div>
              )
            })}
          </nav>
        </TooltipProvider>
      ) : null}
      {open ? (
        <ColumnResizeHandle
          edge="end"
          dragging={resize.dragging}
          onPointerDown={resize.onPointerDown}
          onDoubleClick={resize.reset}
          min={EMAILS_FOLDER_WIDTH_MIN}
          max={EMAILS_FOLDER_WIDTH_MAX}
          value={width}
          label={copy.resize}
          title={copy.resizeHint}
        />
      ) : null}
    </aside>
  )
}
