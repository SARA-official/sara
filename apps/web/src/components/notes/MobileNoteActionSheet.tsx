'use client'

import { useTranslations } from 'next-intl'

import { ActionRow, ActionRowList, MobileDrawer, Separator } from '@/design-system'
import type { Note, NoteStatus } from '@/lib/api/notes'

type MobileNoteActionSheetProps = {
  note: Note
  onClose: () => void
  onPatch: (patch: { pinned?: boolean; status?: NoteStatus }) => void
}

/** Long-press actions of a note in the phone list, in the canonical bottom sheet. */
export function MobileNoteActionSheet({ note, onClose, onPatch }: MobileNoteActionSheetProps) {
  const t = useTranslations('navigation.notes.editor')
  const title = note.title || t('untitled')
  const run = (patch: { pinned?: boolean; status?: NoteStatus }) => () => {
    onClose()
    onPatch(patch)
  }

  return (
    <MobileDrawer
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={title}
      fit="content"
      flush
      closeLabel={t('close')}
    >
      <div className="nc-phone-sheet">
        <ActionRowList divider="none">
          <ActionRow density="compact" icon="action.pin" label={note.pinned ? t('unpin') : t('pin')} onClick={run({ pinned: !note.pinned })} />
          <ActionRow
            density="compact"
            icon={note.status === 'archived' ? 'action.undo' : 'action.archive'}
            label={note.status === 'archived' ? t('setActive') : t('archive')}
            onClick={run({ status: note.status === 'archived' ? 'active' : 'archived' })}
          />
        </ActionRowList>
        <div className="nc-sheet-line"><Separator /></div>
        <ActionRowList divider="none">
          <ActionRow density="compact" icon="action.delete" label={t('delete')} tone="danger" onClick={run({ status: 'deleted' })} />
        </ActionRowList>
      </div>
    </MobileDrawer>
  )
}
