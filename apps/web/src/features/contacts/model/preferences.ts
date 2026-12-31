import type { ContactsV2ViewPreferenceRead } from '@/lib/api/contacts'
import { naturalOrder } from '../list/ContactsSortMenu'
import type { ContactsListUrlState } from './url-state'

export type ListPreferenceDefaults = Pick<
  ContactsV2ViewPreferenceRead,
  'sort_key' | 'group_key' | 'page_size'
>

/**
 * The list state a bare `/contacts` visit opens with once the user's stored defaults are known.
 * A value the user did not choose (`null`) keeps the list's own default; `favourites` is that
 * default structure. Returns null when nothing differs, so no second read is started.
 */
export function preferredListState(
  state: ContactsListUrlState,
  defaults: ListPreferenceDefaults
): ContactsListUrlState | null {
  const sort = defaults.sort_key ?? state.sort
  const group =
    defaults.group_key === null
      ? state.group
      : defaults.group_key === 'favourites'
        ? null
        : defaults.group_key
  const pageSize = defaults.page_size ?? state.pageSize
  if (sort === state.sort && group === state.group && pageSize === state.pageSize) return null
  return {
    ...state,
    sort,
    order: sort === state.sort ? state.order : naturalOrder(sort),
    group,
    pageSize,
    page: 1,
    cursor: null,
  }
}
