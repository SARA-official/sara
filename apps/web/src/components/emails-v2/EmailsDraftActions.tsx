'use client'

import { useTranslations } from 'next-intl'

import {
  AlertDialog,
  AlertDialogContent,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/design-system'

/** The "..." ghost button of a draft row; one item, "Entwurf löschen". */
export function DraftRowMenu({ onDelete }: { onDelete: () => void }) {
  const t = useTranslations('email.foldersV2')
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild variant="ghost" appearance="bare">
        <Button variant="ghost" size="xs" iconOnly icon="action.more" aria-label={t('rowActions')} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" aria-label={t('rowActions')}>
        <DropdownMenuItem variant="ghost" icon="action.delete" onSelect={onDelete}>
          {t('delete')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Confirm before a draft is discarded (the design system's AlertDialog, same as the other destructive confirms). */
export function DraftDeleteDialog({
  subject,
  busy,
  onCancel,
  onConfirm,
}: {
  /** Subject (or its placeholder) of the draft to delete; null keeps the dialog closed. */
  subject: string | null
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const t = useTranslations('email.foldersV2')
  return (
    <AlertDialog open={subject !== null} onOpenChange={(next) => (!next && !busy ? onCancel() : undefined)}>
      <AlertDialogContent
        title={t('deleteTitle')}
        verb={t('deleteVerb')}
        target={subject ?? ''}
        consequence={t('deleteConsequence')}
        cancelLabel={t('cancel')}
        confirmLabel={t('deleteVerb')}
        confirmDisabled={busy}
        onConfirm={(event) => {
          event.preventDefault()
          onConfirm()
        }}
      />
    </AlertDialog>
  )
}
