import type { ContactsV2TrashResponseSchema } from '@sara/contracts'
import type { z } from 'zod'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

export type ContactsTrashRead = z.output<typeof ContactsV2TrashResponseSchema>
export type ContactsTrashItem = NonNullable<ContactsTrashRead['data']>['items'][number]
export type ContactsTrashRestoreResult =
  | { status: 'restored'; id: string; record_version?: number }
  | {
      status: 'conflict' | 'expired' | 'forbidden' | 'not_found' | 'failed'
      id: string
      message?: string
    }

export interface ContactsTrashCopy {
  title: string
  deletedAt: string
  deletedBy: string
  purgeAt: string
  restore: string
  name: string
  pages: string
  restoreSelected: string
  selected: (count: number) => string
  empty: string
  emptyHint: string
  unavailable: string
  loading: string
  error: string
  retry: string
  next: string
  previous: string
  conflict: string
  expired: string
  pendingPurge: string
  restoreDisabled: string
}

export const defaultContactsTrashCopy: ContactsTrashCopy = {
  title: 'Trash',
  deletedAt: 'Deleted',
  deletedBy: 'Deleted by',
  purgeAt: 'Permanent deletion scheduled',
  restore: 'Restore',
  name: 'Name',
  pages: 'Trash pages',
  restoreSelected: 'Restore selected',
  selected: (count) => `${count} selected`,
  empty: 'Trash is empty.',
  emptyHint: 'Deleted contacts stay here until they are permanently deleted.',
  unavailable: 'Trash is not available for this scope.',
  loading: 'Loading trash…',
  error: 'Trash could not be loaded.',
  retry: 'Retry',
  next: 'Next',
  previous: 'Previous',
  conflict: 'This contact changed elsewhere. Refresh and review the current version.',
  expired: 'The restore deadline has passed. Permanent deletion is pending.',
  pendingPurge: 'Deadline passed; final deletion pending.',
  restoreDisabled: 'Restore is not available for this contact.',
}

export function formatServerDate(value: string, locale = 'en'): string {
  return formatDisplayStamp(locale, value, undefined, { style: STAMP.medium, plain: true })
}
