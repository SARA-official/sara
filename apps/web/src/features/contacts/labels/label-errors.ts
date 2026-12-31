import { ContactsV2HttpError } from '@/lib/api/contacts'

const LABEL_ERROR_CODES = new Set([
  'name_conflict',
  'version_conflict',
  'catalogue_changed',
  'contact_in_trash',
  'contact_merged',
  'company_in_trash',
  'company_not_found',
  'label_archived',
  'invalid_label',
])

/**
 * Copy key under `crm.contactsV2.labels.errors` for a failed label write: Core's code where it
 * names one (`routes/contact-labels.ts`), the HTTP status otherwise.
 */
export function labelErrorKey(error: unknown, entityKind: 'contact' | 'company' = 'contact'): string {
  if (error instanceof ContactsV2HttpError) {
    if (error.code === 'not_found' && entityKind === 'company') return 'company_not_found'
    if (error.code && LABEL_ERROR_CODES.has(error.code)) return error.code
    if (error.status === 401) return 'unauthorized'
    if (error.status === 403) return 'forbidden'
    if (error.status === 404) return 'not_found'
    if (error.status === 409) return 'version_conflict'
  }
  return 'failed'
}
