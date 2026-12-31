'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { Button, Dialog, DialogContent, DialogFooter, StateNotice } from '@/design-system'

export interface DeleteContactDialogCopy {
  title: (contactName: string) => string
  /** Title once the contact is in Trash; defaults to the confirmation title. */
  trashedTitle?: (contactName: string) => string
  description: string
  consequence: string
  trashed: (contactName: string) => string
  confirm: string
  deleting: string
  undo: string
  restoring: string
  cancel: string
  done: string
  close: string
  error: string
}

export const defaultDeleteContactDialogCopy: DeleteContactDialogCopy = {
  title: (contactName) => `Delete ${contactName}?`,
  description: 'The contact can be restored for 30 days.',
  consequence:
    'The contact will be kept for 30 days before permanent deletion. Shared emails, tasks, and documents remain available to their owners.',
  trashed: (contactName) =>
    `${contactName} is in Trash. Restore uses the server deadline and does not use your device clock.`,
  confirm: 'Move to Trash',
  deleting: 'Deleting…',
  undo: 'Undo: Restore contact',
  restoring: 'Restoring…',
  cancel: 'Cancel',
  done: 'Close',
  close: 'Close',
  error: 'The contact could not be changed.',
}

interface Props {
  contactName: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onDelete: () => Promise<void>
  onRestore?: () => Promise<void>
  copy?: Partial<DeleteContactDialogCopy>
  /** Replaces the default trashed sentence, e.g. with the purge deadline Core returned. */
  trashedNote?: ReactNode
  /** Maps a failed delete or restore to user-facing copy; defaults to the error message. */
  describeError?: (cause: unknown) => string
}

/** Delete confirmation keeps the shared communication promise explicit and restores through a caller-owned endpoint. */
export function DeleteContactDialog({
  contactName,
  open,
  onOpenChange,
  onDelete,
  onRestore,
  copy: copyOverrides,
  trashedNote,
  describeError,
}: Props) {
  const copy = { ...defaultDeleteContactDialogCopy, ...copyOverrides }
  const [pending, setPending] = useState(false)
  const [deleted, setDeleted] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // A reopened dialog always starts at the confirmation step.
  useEffect(() => {
    if (!open) return
    setDeleted(false)
    setError(null)
  }, [open])

  async function run(action: () => Promise<void>, after?: () => void) {
    setPending(true)
    setError(null)
    try {
      await action()
      after?.()
    } catch (cause) {
      setError(
        describeError ? describeError(cause) : cause instanceof Error ? cause.message : copy.error
      )
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (pending ? undefined : onOpenChange(next))}>
      <DialogContent
        title={
          deleted && copy.trashedTitle ? copy.trashedTitle(contactName) : copy.title(contactName)
        }
        description={copy.description}
        closeLabel={copy.close}
      >
        <p>{deleted ? (trashedNote ?? copy.trashed(contactName)) : copy.consequence}</p>
        {error ? <StateNotice kind="error" message={error} /> : null}
        <DialogFooter>
          <Button
            type="button"
            variant="neutral"
            disabled={pending}
            onClick={() => onOpenChange(false)}
          >
            {deleted ? copy.done : copy.cancel}
          </Button>
          {!deleted ? (
            <Button
              type="button"
              variant="danger"
              leadingIcon="action.delete"
              disabled={pending}
              onClick={() => void run(onDelete, () => setDeleted(true))}
            >
              {pending ? copy.deleting : copy.confirm}
            </Button>
          ) : onRestore ? (
            <Button
              type="button"
              disabled={pending}
              onClick={() => void run(onRestore, () => onOpenChange(false))}
            >
              {pending ? copy.restoring : copy.undo}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
