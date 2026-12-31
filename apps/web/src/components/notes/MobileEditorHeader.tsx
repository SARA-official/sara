'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { ActionRow, ActionRowList, Button, MobileDrawer, Separator } from '@/design-system'
import { TopBarSlot } from '@/features/chat/panes/topbar/TopBarSlot'
import type { NoteStatus } from '@/lib/api/notes'

type MobileEditorHeaderProps = {
  /** `app-bar`: back and "..." stand in the shell's one phone bar. `inline`: a note embedded in another page. `none`: the list is the page. */
  placement?: 'app-bar' | 'inline' | 'none'
  title: string
  hasNote: boolean
  noteId: string | null
  aiBusy: boolean
  editorMode: 'text' | 'visual'
  pinned: boolean
  status: NoteStatus
  hasMarkdown: boolean
  onOpenList: () => void
  onAiHelp: () => void
  onToggleMode: () => void
  onPreview: () => void
  onOpenContext: () => void
  onOpenLinks: () => void
  onOpenCheckpoint: () => void
  onTogglePinned: () => void
  onToggleStatus: () => void
  onDelete: () => void
}

/**
 * The phone controls of an open note: back and "...". The note actions are a long list, so they open in
 * the canonical bottom sheet (MobileDrawer: handle, scrim, tap outside closes) rather than a small dropdown.
 */
export function MobileEditorHeader({
  placement = 'inline',
  title,
  hasNote,
  noteId,
  aiBusy,
  editorMode,
  pinned,
  status,
  hasMarkdown,
  onOpenList,
  onAiHelp,
  onToggleMode,
  onPreview,
  onOpenContext,
  onOpenLinks,
  onOpenCheckpoint,
  onTogglePinned,
  onToggleStatus,
  onDelete,
}: MobileEditorHeaderProps) {
  const t = useTranslations('navigation.notes.editor')
  const [menuOpen, setMenuOpen] = useState(false)

  const run = (action: () => void) => () => {
    setMenuOpen(false)
    action()
  }

  if (placement === 'none') return null

  const back = (
    <Button
      variant="ghost"
      iconOnly
      icon="navigation.back"
      onClick={onOpenList}
      aria-label={t('backToList')}
      title={t('backToList')}
    />
  )
  const pin = (
    <Button
      variant="ghost"
      iconOnly
      icon="action.pin"
      iconFilled={pinned}
      data-sara-bar-kind="pin"
      data-pinned={pinned || undefined}
      onClick={onTogglePinned}
      disabled={!hasNote}
      aria-label={pinned ? t('unpin') : t('pin')}
      title={pinned ? t('unpin') : t('pin')}
    />
  )
  const more = (
    <Button
      variant="ghost"
      iconOnly
      icon="action.more"
      data-sara-bar-kind="menu"
      onClick={() => setMenuOpen(true)}
      aria-label={t('options')}
      title={t('options')}
      aria-haspopup="dialog"
      aria-expanded={menuOpen}
    />
  )
  const menu = (
    <MobileDrawer
      open={menuOpen}
      onOpenChange={setMenuOpen}
      title={t('options')}
      fit="content"
      flush
      closeLabel={t('close')}
    >
      <div className="nc-phone-sheet">
        <ActionRowList divider="none">
          <ActionRow density="compact" icon="action.generate" label={aiBusy ? t('aiBusy') : t('aiHelp')} onClick={run(onAiHelp)} disabled={aiBusy || !noteId} />
          <ActionRow
            density="compact"
            icon={editorMode === 'visual' ? 'editor.source' : 'editor.preview'}
            label={editorMode === 'visual' ? t('toMarkdownMode') : t('toVisualMode')}
            onClick={run(onToggleMode)}
          />
          <ActionRow density="compact" icon="action.show" label={t('preview')} onClick={run(onPreview)} disabled={!noteId || !hasMarkdown} />
          <ActionRow density="compact" icon="status.info" label={t('details')} onClick={run(onOpenContext)} disabled={!hasNote} />
          <ActionRow density="compact" icon="action.link" label={t('linkedEntities')} onClick={run(onOpenLinks)} disabled={!hasNote} />
          <ActionRow density="compact" icon="action.bookmark" label={t('createCheckpoint')} onClick={run(onOpenCheckpoint)} disabled={!hasNote} />
          <ActionRow
            density="compact"
            icon={status === 'active' ? 'action.archive' : 'action.undo'}
            label={status === 'active' ? t('archive') : t('setActive')}
            onClick={run(onToggleStatus)}
            disabled={!hasNote}
          />
        </ActionRowList>
        <div className="nc-sheet-line"><Separator /></div>
        <ActionRowList divider="none">
          <ActionRow density="compact" icon="action.delete" label={t('delete')} tone="danger" onClick={run(onDelete)} disabled={!noteId} />
        </ActionRowList>
      </div>
    </MobileDrawer>
  )

  if (placement === 'app-bar') {
    return (
      <>
        <TopBarSlot at="bar-leading">{back}</TopBarSlot>
        <TopBarSlot at="bar-actions">
          {pin}
          {more}
        </TopBarSlot>
        {menu}
      </>
    )
  }
  return (
    <div className="nc-phone-bar">
      {back}
      <p className="nc-bar-title">{title || t('untitled')}</p>
      {pin}
      {more}
      {menu}
    </div>
  )
}
