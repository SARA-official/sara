'use client'

import { useTranslations } from 'next-intl'
import { AlertDialog, AlertDialogContent } from '@/design-system'

/** The one confirmation before an event leaves its calendar; details and edit form share it. */
export function DeleteEventDialog({
  open,
  eventTitle,
  onOpenChange,
  onConfirm,
}: {
  open: boolean
  eventTitle: string
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  const t = useTranslations('calendar.form')
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        title={eventTitle}
        description={t('confirmDelete')}
        cancelLabel={t('cancel')}
        confirmLabel={t('delete')}
        onConfirm={onConfirm}
      />
    </AlertDialog>
  )
}
