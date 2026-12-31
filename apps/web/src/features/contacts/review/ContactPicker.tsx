'use client'

import { useCallback, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Combobox, type ComboboxOption } from '@/design-system'
import {
  useContactSearchLoader,
  type ReviewContactOption,
  type ReviewContactSearch,
} from './review-queries'
import styles from './review.module.css'

/**
 * Pick an existing contact by name. Results come from Core's list search; the browser never sees
 * or types a raw contact id.
 */
export function ContactPicker({
  label,
  excludeIds = [],
  onPick,
  autoFocus = false,
}: {
  label: string
  excludeIds?: readonly string[]
  onPick: (contact: ReviewContactOption) => void
  autoFocus?: boolean
}) {
  const t = useTranslations('crm.contactsV2.review2.picker')
  const tr = useTranslations('crm.contactsV2.review2')
  const search = useContactSearchLoader()
  const [open, setOpen] = useState(autoFocus)
  const [term, setTerm] = useState('')
  const [onlyPicked, setOnlyPicked] = useState(false)
  const [more, setMore] = useState<string | null>(null)
  const found = useRef(new Map<string, ReviewContactOption>())
  const excluded = excludeIds.join('|')

  // Every contact Core returned is offered (the list scrolls); what lies beyond is said below it.
  const beyond = useCallback(
    ({ count, hasMore, items }: ReviewContactSearch) => {
      if (count.relation !== 'unknown' && typeof count.value === 'number') {
        const missing = count.value - items.length
        if (missing > 0)
          return t(count.relation === 'exact' ? 'more' : 'moreAtLeast', { count: missing })
        if (count.relation === 'exact') return null
      }
      return hasMore ? t('moreUnknown') : null
    },
    [t]
  )

  const loadOptions = useCallback(
    async (query: string, signal: AbortSignal): Promise<ComboboxOption[]> => {
      if (query.trim().length < 2) {
        if (!signal.aborted) setMore(null)
        return []
      }
      const read = await search(query)
      if (!read) return []
      const skip = new Set(excluded.split('|'))
      const options = read.items.filter((item) => !skip.has(item.id))
      if (!signal.aborted) {
        found.current = new Map(options.map((item) => [item.id, item]))
        setOnlyPicked(read.items.length > 0)
        setMore(beyond(read))
      }
      return options.map((item) => ({
        value: item.id,
        label: item.name,
        description: [item.email, item.company].filter(Boolean).join(' · ') || undefined,
      }))
    },
    [beyond, excluded, search]
  )

  return (
    <div className={styles.picker}>
      <Combobox
        size="sm"
        label={label}
        placeholder={t('placeholder')}
        searchLabel={label}
        searchPlaceholder={t('placeholder')}
        emptyMessage={
          term.trim().length < 2
            ? t('minLength')
            : t(onlyPicked ? 'onlyPicked' : 'none', { term: term.trim() })
        }
        loadingMessage={t('searching')}
        errorMessage={t('failed')}
        retryLabel={tr('retry')}
        loadOptions={loadOptions}
        debounceMs={250}
        note={more}
        open={open}
        onOpenChange={setOpen}
        inputValue={term}
        onInputValueChange={(value) => setTerm(value.slice(0, 200))}
        value={null}
        onValueChange={(id) => {
          const contact = id ? found.current.get(id) : undefined
          if (!contact) return
          setTerm('')
          onPick(contact)
        }}
      />
    </div>
  )
}
