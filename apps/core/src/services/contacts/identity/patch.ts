import type { ContactTable } from '../../../config/database'

type ContactJson = NonNullable<ContactTable['contacts']>

/** Only the three legacy scalar contact keys belong to W01 identity writes. */
export function patchPrimaryContactFields(
  existing: ContactTable['contacts'],
  changes: Partial<Pick<ContactJson, 'email' | 'phone' | 'role'>>
): ContactJson {
  const next: ContactJson = { ...(existing ?? {}) }
  for (const key of ['email', 'phone', 'role'] as const) {
    if (Object.hasOwn(changes, key) && changes[key] !== undefined) next[key] = changes[key]
  }
  return next
}
