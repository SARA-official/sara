'use client'

import { useTranslations } from 'next-intl'

import { AlertDialog, AlertDialogContent } from '@/design-system'

export function ConnectionDeleteDialog({
  open,
  onOpenChange,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  const t = useTranslations('settings.connectorCatalog')
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {open ? (
        <AlertDialogContent
          title={t('delete')}
          description={t('deleteConfirm')}
          cancelLabel={t('cancel')}
          confirmLabel={t('delete')}
          onConfirm={onConfirm}
        />
      ) : null}
    </AlertDialog>
  )
}
