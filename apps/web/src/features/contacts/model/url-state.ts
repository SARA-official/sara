import type { ContactsV2ListQuery } from '@/lib/api/contacts'
import type { ContactTabKey, ContactsViewKey } from './ui-types'

export const CONTACT_TABS: readonly ContactTabKey[] = [
  'overview',
  'dossier',
  'communication',
  'relationships',
  'data',
]
export const CONTACT_VIEWS: readonly ContactsViewKey[] = [
  'all',
  'favourites',
  'frequent',
  'waiting-us',
  'waiting-them',
  'quiet',
  'open-work',
  'last-inbound',
  'last-outbound',
  'historical-no-reply',
  'unmatched',
  'merge',
  'trash',
  'label',
]

const CONTACTS_SERVER_VIEWS: Partial<Record<ContactsViewKey, string>> = {
  all: undefined,
  favourites: 'favourites',
  label: 'label',
  'open-work': 'open_work',
  frequent: 'frequent',
  'waiting-us': 'waiting_on_us',
  'waiting-them': 'waiting_on_them',
  quiet: 'gone_quiet',
  'last-inbound': 'last_from_contact',
  'last-outbound': 'last_from_us',
  'historical-no-reply': 'never_answered_recorded',
}

export function contactsViewIsBound(view: ContactsViewKey): boolean {
  return view in CONTACTS_SERVER_VIEWS
}

/** The rail facet Core counts for a view, where the two vocabularies differ. */
export const CONTACTS_VIEW_FACETS: Partial<Record<ContactsViewKey, string>> = {
  all: 'all',
  favourites: 'favourites',
  label: 'label',
  frequent: 'frequent',
  'waiting-us': 'waiting_on_us',
  'waiting-them': 'waiting_on_them',
  quiet: 'gone_quiet',
  'open-work': 'open_work',
  'last-inbound': 'last_from_contact',
  'last-outbound': 'last_from_us',
  'historical-no-reply': 'never_answered_recorded',
}

export const CONTACTS_SORTS = [
  'name',
  'last_name',
  'last_contact',
  'company',
  'volume',
  'updated',
] as const
export type ContactsSort = (typeof CONTACTS_SORTS)[number]

export interface ContactsListUrlState {
  view: ContactsViewKey
  search: string
  activity: 'active' | 'inactive' | 'all'
  formality: 'du' | 'Sie' | 'unknown' | null
  companyIds: string[]
  initiativeIds: string[]
  hatIds: string[]
  labelIds: string[]
  /** Maintained contact groups (F-3/M6); empty until the group catalogue is served. */
  groupIds: string[]
  addressIds: string[]
  tags: string[]
  sort: ContactsSort
  order: 'asc' | 'desc'
  direction: 'inbound' | 'outbound' | null
  /** `null` is the default structure: favourites first, then A–Z sections. */
  group: 'none' | 'alphabetical' | 'activity_age' | 'company' | null
  columns: 'details' | 'relationships'
  dateFrom: string | null
  dateTo: string | null
  legacyProjectId: string | null
  legacyIntroducedBy: string | null
  page: number
  pageSize: 25 | 50 | 100
  cursor: string | null
  peekContactId: string | null
}

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const unique = (values: string[]) => [...new Set(values)].sort()

/** Invalid values are reported to the UI; they never enter an API request. */
export function readContactsListUrl(params: URLSearchParams): {
  state: ContactsListUrlState
  invalid: string[]
} {
  const invalid: string[] = []
  const known = new Set([
    'view',
    'search',
    'q',
    'activity',
    'formality',
    'company',
    'companyId',
    'initiative',
    'hat',
    'label',
    'contactGroup',
    'address',
    'tag',
    'tags',
    'sort',
    'order',
    'direction',
    'group',
    'columns',
    'dateFrom',
    'dateTo',
    'projectId',
    'introducedBy',
    'page',
    'pageSize',
    'cursor',
    'peek',
  ])
  params.forEach((_, key) => {
    if (!known.has(key)) invalid.push(key)
  })
  const choice = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
    const value = params.get(key)
    if (value && !allowed.includes(value as T)) invalid.push(key)
    return value && allowed.includes(value as T) ? (value as T) : fallback
  }
  const ids = (key: string, legacyKey?: string) => {
    const values = [...params.getAll(key), ...(legacyKey ? params.getAll(legacyKey) : [])]
    if (values.length > 30 || values.some((value) => !idPattern.test(value))) invalid.push(key)
    return unique(values.filter((value) => idPattern.test(value)).slice(0, 30))
  }
  const number = Number(params.get('page') ?? '1')
  if (!Number.isInteger(number) || number < 1 || number > 100000) invalid.push('page')
  const pageSize = choice('pageSize', ['25', '50', '100'] as const, '100')
  const search = params.get('search') ?? params.get('q') ?? ''
  if (search.length > 500) invalid.push('search')
  const repeatedTags = params.getAll('tag')
  // Only the legacy `tags` parameter is comma-separated. A repeated `tag` can contain a comma.
  const tags = unique(
    [...repeatedTags, ...params.getAll('tags').flatMap((value) => value.split(','))]
      .map((value) => value.trim())
      .filter(Boolean)
  )
  if (tags.length > 30 || tags.some((value) => value.length > 100)) invalid.push('tag')
  const legacyId = (key: string) => {
    const value = params.get(key)
    if (value && !idPattern.test(value)) invalid.push(key)
    return value && idPattern.test(value) ? value : null
  }
  const date = (key: string) => {
    const value = params.get(key)
    if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) invalid.push(key)
    return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
  }
  // An absent group is the default structure; an explicit `none` is the flat list and must survive.
  const group = params.has('group')
    ? choice('group', ['none', 'alphabetical', 'activity_age', 'company'] as const, 'none')
    : null
  const cursor = params.get('cursor')
  if (cursor && cursor.length > 4096) invalid.push('cursor')
  const peek = params.get('peek')
  if (peek && !idPattern.test(peek)) invalid.push('peek')
  return {
    state: {
      view: choice('view', CONTACT_VIEWS, 'all'),
      search,
      activity: choice('activity', ['active', 'inactive', 'all'] as const, 'active'),
      formality: choice('formality', ['du', 'Sie', 'unknown', ''] as const, '') || null,
      companyIds: ids('company', 'companyId'),
      initiativeIds: ids('initiative'),
      hatIds: ids('hat'),
      labelIds: ids('label'),
      groupIds: ids('contactGroup'),
      addressIds: ids('address'),
      tags: tags.slice(0, 30).filter((value) => value.length <= 100),
      sort: choice('sort', CONTACTS_SORTS, 'name'),
      order: choice('order', ['asc', 'desc'] as const, 'asc'),
      direction: choice('direction', ['inbound', 'outbound', ''] as const, '') || null,
      group,
      columns: choice('columns', ['details', 'relationships'] as const, 'details'),
      dateFrom: date('dateFrom'),
      dateTo: date('dateTo'),
      legacyProjectId: legacyId('projectId'),
      legacyIntroducedBy: legacyId('introducedBy'),
      page: Number.isInteger(number) && number >= 1 && number <= 100000 ? number : 1,
      pageSize: Number(pageSize) as 25 | 50 | 100,
      cursor: cursor && cursor.length <= 4096 ? cursor : null,
      peekContactId: peek && idPattern.test(peek) ? peek : null,
    },
    invalid: unique(invalid),
  }
}

export function contactsListHref(state: ContactsListUrlState): string {
  const params = new URLSearchParams()
  if (state.view !== 'all') params.set('view', state.view)
  if (state.search) params.set('search', state.search)
  if (state.activity !== 'active') params.set('activity', state.activity)
  if (state.formality) params.set('formality', state.formality)
  for (const [key, values] of [
    ['company', state.companyIds],
    ['initiative', state.initiativeIds],
    ['hat', state.hatIds],
    ['label', state.labelIds],
    ['contactGroup', state.groupIds],
    ['address', state.addressIds],
    ['tag', state.tags],
  ] as const)
    unique(values).forEach((value) => params.append(key, value))
  if (state.sort !== 'name') params.set('sort', state.sort)
  if (state.order !== 'asc') params.set('order', state.order)
  if (state.direction) params.set('direction', state.direction)
  if (state.group) params.set('group', state.group)
  if (state.columns !== 'details') params.set('columns', state.columns)
  if (state.dateFrom) params.set('dateFrom', state.dateFrom)
  if (state.dateTo) params.set('dateTo', state.dateTo)
  if (state.legacyProjectId) params.set('projectId', state.legacyProjectId)
  if (state.legacyIntroducedBy) params.set('introducedBy', state.legacyIntroducedBy)
  if (state.page !== 1) params.set('page', String(state.page))
  if (state.pageSize !== 100) params.set('pageSize', String(state.pageSize))
  if (state.cursor) params.set('cursor', state.cursor)
  if (state.peekContactId) params.set('peek', state.peekContactId)
  return params.size ? `/contacts?${params}` : '/contacts'
}

export function contactsListQuery(state: ContactsListUrlState): ContactsV2ListQuery {
  return {
    record_domain:
      state.view === 'trash'
        ? 'trash'
        : state.view === 'unmatched'
          ? 'unmatched'
          : state.view === 'merge'
            ? 'duplicates'
            : 'active',
    view: CONTACTS_SERVER_VIEWS[state.view],
    search: state.search || undefined,
    activity: state.activity,
    company_ids: state.companyIds,
    // The legacy page's "project" was an initiative; an old `projectId` link filters by it.
    initiative_ids: state.legacyProjectId
      ? unique([...state.initiativeIds, state.legacyProjectId])
      : state.initiativeIds,
    hat_ids: state.hatIds,
    label_ids: state.labelIds,
    group_ids: state.groupIds,
    tags: state.tags,
    formality: state.formality ?? undefined,
    introduced_by: state.legacyIntroducedBy ?? undefined,
    sort: state.sort,
    order: state.order,
    // No explicit structure means favourites first, then letters — which Core only builds for
    // the name sorts. Any other order is one flat list, as the sort menu says.
    group:
      state.group ?? (state.sort === 'name' || state.sort === 'last_name' ? 'favourites' : 'none'),
    page: state.page,
    page_size: state.pageSize,
    cursor: state.cursor ?? undefined,
  }
}

export function readContactTab(params: URLSearchParams): ContactTabKey {
  const value = params.get('tab')
  return CONTACT_TABS.find((tab) => tab === value) ?? 'overview'
}

export function contactTabHref(id: string, tab: ContactTabKey, params: URLSearchParams): string {
  const next = new URLSearchParams(params)
  next.set('tab', tab)
  for (const key of ['chapter', 'section', 'item', 'source', 'draft', 'compose', 'mergedFrom'])
    next.delete(key)
  return `/contacts/${encodeURIComponent(id)}?${next}`
}

export function safeContactsReturn(value: string | null): string {
  if (!value || !value.startsWith('/contacts') || value.startsWith('//')) return '/contacts'
  try {
    const url = new URL(value, 'https://contacts.invalid')
    if (url.pathname !== '/contacts') return '/contacts'
    const parsed = readContactsListUrl(url.searchParams)
    return parsed.invalid.includes('search') ? '/contacts' : contactsListHref(parsed.state)
  } catch {
    return '/contacts'
  }
}
