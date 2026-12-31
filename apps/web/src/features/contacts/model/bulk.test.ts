import { describe, expect, it } from 'vitest'
import { ContactsV2HttpError } from '@/lib/api/contacts'
import { bulkErrorKey, trashRestoreStatus } from './bulk'

describe('bulk refusals and outcomes', () => {
  it("names Core's refusal codes and falls back to the status, never to a raw code", () => {
    expect(bulkErrorKey(new ContactsV2HttpError(409, 'schema_pending'))).toBe('schema_pending')
    expect(bulkErrorKey(new ContactsV2HttpError(409, 'unknown_membership'))).toBe(
      'unknown_membership'
    )
    expect(bulkErrorKey(new ContactsV2HttpError(400, 'expired_selection'))).toBe(
      'expired_selection'
    )
    expect(bulkErrorKey(new ContactsV2HttpError(403, 'something_new'))).toBe('forbidden')
    expect(bulkErrorKey(new ContactsV2HttpError(500))).toBe('failed')
    expect(bulkErrorKey(new Error('network'))).toBe('failed')
  })

  it('maps a bulk restore outcome to the trash list status', () => {
    expect(trashRestoreStatus({ outcome: 'applied', reason_code: null })).toBe('restored')
    expect(trashRestoreStatus({ outcome: 'unchanged', reason_code: 'not_in_trash' })).toBe(
      'restored'
    )
    expect(trashRestoreStatus({ outcome: 'forbidden', reason_code: 'restore_expired' })).toBe(
      'expired'
    )
    expect(trashRestoreStatus({ outcome: 'forbidden', reason_code: 'write_not_permitted' })).toBe(
      'forbidden'
    )
    expect(trashRestoreStatus({ outcome: 'missing', reason_code: 'contact_not_found' })).toBe(
      'not_found'
    )
    // No recorded outcome is not a success.
    expect(trashRestoreStatus(undefined)).toBe('failed')
  })
})
