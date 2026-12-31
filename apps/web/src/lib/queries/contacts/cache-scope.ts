import type { QueryClient } from '@tanstack/react-query'

/**
 * Every contacts cache family starts with `contacts-` (`contacts-v2`, `contacts-v2-list-scope`,
 * `contacts-review`, `contacts-v2-communication-count`, …).
 */
function isContactsKey(queryKey: readonly unknown[]): boolean {
  return typeof queryKey[0] === 'string' && queryKey[0].startsWith('contacts-')
}

/**
 * Drops every cached contacts read. Called when the signed-in user or the active workspace
 * changes, so a list kept for an instant return can never outlive the scope it was read in.
 */
export function dropContactsCaches(client: QueryClient): void {
  client.removeQueries({ predicate: (query) => isContactsKey(query.queryKey) })
}
