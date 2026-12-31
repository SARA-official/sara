'use client'

import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'

import type { ChipComboboxOption } from '@/design-system'
import { getActiveWorkspaceId } from '@/lib/active-workspace'
import { getContactsV2ListOverview } from '@/lib/api/contacts'
import { useAuth } from '@/lib/supabase/auth-context'

/** Characters typed before the recipient search starts. One place to raise it to 2 or 3. */
export const RECIPIENT_SEARCH_MIN_CHARS = 1
/** Pause after the last keystroke before the search is sent. */
const RECIPIENT_SEARCH_DEBOUNCE_MS = 150
/** Rows per search, the same page size the contact pickers use. */
const RECIPIENT_SEARCH_PAGE_SIZE = 25

export interface RecipientHit {
  contactId: string
  name: string
  address: string
  company: string | null
}

const looksLikeAddress = (value: string | null | undefined): value is string => Boolean(value && value.includes('@'))

/**
 * Searches all contacts (`/api/contacts/overview?search=`, the canonical contacts list read) by what
 * was typed, after a short pause. A contact is offered once per mail address (a row each, the name repeated); one without a
 * mail address is counted in `withoutAddress` so the list can say so instead of hiding it silently.
 */
export function useRecipientSearch(term: string, minChars: number = RECIPIENT_SEARCH_MIN_CHARS) {
  const { user } = useAuth()
  const scope = user?.id ? `${user.id}:${getActiveWorkspaceId(user.id) ?? 'default'}` : null
  const typed = term.trim()
  const [debounced, setDebounced] = useState(typed)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(typed), RECIPIENT_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [typed])

  const enabled = Boolean(scope) && debounced.length >= minChars && debounced.length <= 200
  const query = useQuery({
    queryKey: ['mail-composer-recipient-search', scope, debounced],
    queryFn: async ({ signal }) => {
      const read = await getContactsV2ListOverview(
        { search: debounced, page_size: RECIPIENT_SEARCH_PAGE_SIZE, activity: 'all' },
        { signal }
      )
      // A read without data did not answer the search; it is a failure, not "no match".
      if (!read.data) throw new Error('Recipient search returned no data')
      const needle = debounced.toLowerCase()
      const hits: RecipientHit[] = []
      const seen = new Set<string>()
      let withoutAddress = 0
      let contacts = 0
      for (const item of read.data.items) {
        // Every current address of the contact; an older Core answers primary_email only.
        const all = (item.emails ?? (item.primary_email ? [item.primary_email] : [])).filter(looksLikeAddress)
        if (all.length === 0) {
          withoutAddress += 1
          continue
        }
        // The term names the contact (name, company): all its addresses. Otherwise it matched an
        // address (or another channel): the addresses containing it, else all of them.
        const names = `${item.display_name} ${item.company_name ?? ''}`.toLowerCase()
        const matching = all.filter((address) => address.toLowerCase().includes(needle))
        const offered = names.includes(needle) || matching.length === 0 ? all : matching
        contacts += 1
        for (const address of offered) {
          const key = address.toLowerCase()
          if (seen.has(key)) continue
          seen.add(key)
          hits.push({ contactId: item.id, name: item.display_name, address, company: item.company_name })
        }
      }
      return { hits, withoutAddress, contacts, total: read.data.count.value, hasMore: read.data.page_info.has_more }
    },
    enabled,
    staleTime: 30_000,
    retry: false,
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[1] === scope ? previous : undefined),
  })

  const options = useMemo<ChipComboboxOption[]>(
    () =>
      (query.data?.hits ?? []).map((hit) => ({
        value: hit.address,
        label: hit.name,
        description: hit.address,
        meta: hit.company ?? undefined,
      })),
    [query.data]
  )
  const hitByAddress = useMemo(
    () => new Map((query.data?.hits ?? []).map((hit) => [hit.address.toLowerCase(), hit])),
    [query.data]
  )

  return {
    options,
    hitByAddress,
    withoutAddress: query.data?.withoutAddress ?? 0,
    contacts: query.data?.contacts ?? 0,
    total: query.data?.total ?? null,
    hasMore: query.data?.hasMore ?? false,
    // Typing ahead of the debounce also counts as loading, so the list never flashes "no match".
    loading: enabled && (query.isFetching || debounced !== typed),
    error: query.isError,
    retry: () => void query.refetch(),
  }
}
