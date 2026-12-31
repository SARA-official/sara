import { ContactsV2HttpError } from '@/lib/api/contacts'

export type ContactLifecycleFailure = 'conflict' | 'expired' | 'forbidden' | 'notFound' | 'generic'

/** Maps the lifecycle HTTP outcomes Core documents (409, 410, 401/403, 404) to copy keys. */
export function contactLifecycleFailure(cause: unknown): ContactLifecycleFailure {
  if (!(cause instanceof ContactsV2HttpError)) return 'generic'
  if (cause.status === 409) return 'conflict'
  if (cause.status === 410) return 'expired'
  if (cause.status === 401 || cause.status === 403) return 'forbidden'
  if (cause.status === 404) return 'notFound'
  return 'generic'
}

const failureKeys: Record<ContactLifecycleFailure, string> = {
  conflict: 'errorConflict',
  expired: 'errorExpired',
  forbidden: 'errorForbidden',
  notFound: 'errorNotFound',
  generic: 'errorGeneric',
}

export function contactLifecycleFailureKey(cause: unknown): string {
  return failureKeys[contactLifecycleFailure(cause)]
}

/** Display options for Core instants; formatting uses the viewer's configured time zone only. */
export const lifecycleInstantFormat = { dateStyle: 'long', timeStyle: 'short' } as const
