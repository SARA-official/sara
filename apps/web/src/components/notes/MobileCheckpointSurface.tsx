import type { TouchEventHandler } from 'react'
import { useTranslations } from 'next-intl'

import { Button, Input, Textarea } from '@/design-system'
import { NotesPhoneSheet } from './NotesPhoneSheet'

type MobileCheckpointSurfaceProps = {
  onTouchStart: TouchEventHandler<HTMLElement>
  onTouchEnd: TouchEventHandler<HTMLElement>
  onClose: () => void
  checkpointLabel: string
  onCheckpointLabelChange: (value: string) => void
  checkpointNote: string
  onCheckpointNoteChange: (value: string) => void
  creatingCheckpoint: boolean
  onCreateCheckpoint: () => void
}

export function MobileCheckpointSurface({
  onTouchStart,
  onTouchEnd,
  onClose,
  checkpointLabel,
  onCheckpointLabelChange,
  checkpointNote,
  onCheckpointNoteChange,
  creatingCheckpoint,
  onCreateCheckpoint,
}: MobileCheckpointSurfaceProps) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <NotesPhoneSheet
      title={t('createCheckpoint')}
      closeLabel={t('closeCheckpoint')}
      onClose={onClose}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      <Input
        value={checkpointLabel}
        onChange={(event) => onCheckpointLabelChange(event.target.value)}
        placeholder={t('checkpointLabelOptional')}
        aria-label={t('checkpointLabelOptional')}
      />
      <Textarea
        rows={4}
        value={checkpointNote}
        onChange={(event) => onCheckpointNoteChange(event.target.value)}
        placeholder={t('optionalNote')}
        aria-label={t('optionalNote')}
      />
      <Button loading={creatingCheckpoint} onClick={onCreateCheckpoint}>
        {t('createCheckpoint')}
      </Button>
    </NotesPhoneSheet>
  )
}
