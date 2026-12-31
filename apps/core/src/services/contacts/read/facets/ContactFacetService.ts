export type ContactFacetCount =
  | { value: number; relation: 'exact' | 'lower_bound' }
  | { value: null; relation: 'unknown' }

export interface ContactFacetRow {
  key: string
  label: string
  count: ContactFacetCount
}

export const CONTACT_RAIL_KEYS = [
  'all',
  'favourites',
  'frequent',
  'gone_quiet',
  'last_from_contact',
  'last_from_us',
  'never_answered_recorded',
  'waiting_on_us',
  'waiting_on_them',
  'open_work',
] as const

export function exactCount(value: number): ContactFacetCount {
  return { value, relation: 'exact' }
}

export function lowerBoundCount(value: number): ContactFacetCount {
  return { value, relation: 'lower_bound' }
}

export function unknownCount(): ContactFacetCount {
  return { value: null, relation: 'unknown' }
}

export function labelForGroup(key: string): string {
  return key === '#' ? '#' : key
}

export function groupKeyForDisplayName(displayName: string): string {
  const first = displayName.trim().slice(0, 1).toUpperCase()
  return /^[A-Z]$/.test(first) ? first : '#'
}
