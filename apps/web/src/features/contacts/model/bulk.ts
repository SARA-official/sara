import { ContactsV2HttpError, type ContactsV2BulkOutcome } from '@/lib/api/contacts'
import type { ContactsTrashRestoreResult } from '../trash/types'

/** Core's refusals of a selection or bulk job that the list can name precisely. */
const BULK_ERROR_CODES = new Set([
  'schema_pending',
  'unknown_membership',
  'expired_selection',
  'invalid_selection',
  'invalid_label',
  'request_conflict',
  'invalid_job',
])

/** Copy key under `crm.contactsV2.bulk.error` for a failed selection, job start or advance. */
export function bulkErrorKey(error: unknown): string {
  if (error instanceof ContactsV2HttpError) {
    if (error.code && BULK_ERROR_CODES.has(error.code)) return error.code
    if (error.status === 401) return 'unauthorized'
    if (error.status === 403) return 'forbidden'
    if (error.status === 503) return 'unavailable'
  }
  return 'failed'
}

/** A bulk restore outcome in the trash list's per-item vocabulary. */
export function trashRestoreStatus(
  outcome: Pick<ContactsV2BulkOutcome, 'outcome' | 'reason_code'> | undefined
): ContactsTrashRestoreResult['status'] {
  if (!outcome) return 'failed'
  if (outcome.outcome === 'applied') return 'restored'
  // Already active again (restored elsewhere): nothing left to restore.
  if (outcome.outcome === 'unchanged' && outcome.reason_code === 'not_in_trash') return 'restored'
  if (outcome.reason_code === 'restore_expired') return 'expired'
  if (outcome.outcome === 'forbidden') return 'forbidden'
  if (outcome.outcome === 'missing') return 'not_found'
  return 'failed'
}
