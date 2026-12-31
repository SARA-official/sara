'use client'

import { useCallback, useRef } from 'react'
import { useTranslations } from 'next-intl'
import { Combobox, type ComboboxOption } from '@/design-system'
import { getContactsV2ListOverview } from '@/lib/api/contacts'
import { getContactRelationOptions } from '@/lib/api/contacts-relations'

export interface PickedTarget {
  id: string
  name: string
}

/** Marks the closing, non-selectable row that says how many further matches exist. */
const MORE = '__more__'

/**
 * Picks the company, hat, initiative or contact to link. Core searches and counts
 * (`relationship-options` for companies, hats and initiatives, the contacts list overview read for
 * contact targets); the first matches are listed and the rest are counted in a closing row, so nothing is
 * cut off silently. A target this contact is already linked to is shown but cannot be picked, with
 * the reason. Archived initiatives are not offered: nobody joins one.
 */
export function RelationTargetPicker({
  kind,
  contactId,
  value,
  onChange,
  label,
  invalid,
  'aria-describedby': describedBy,
  'aria-errormessage': errorMessage,
}: {
  kind: 'company' | 'hat' | 'person' | 'initiative'
  contactId: string
  value: PickedTarget | null
  onChange: (value: PickedTarget | null) => void
  label: string
  invalid?: boolean
  /** Set by a surrounding `Field`, so its description and error describe the trigger. */
  'aria-describedby'?: string
  'aria-errormessage'?: string
}) {
  const t = useTranslations('crm.contactsV2.detail3.relationships.picker')
  const names = useRef(new Map<string, string>())

  const loadOptions = useCallback(
    async (query: string, signal: AbortSignal): Promise<readonly ComboboxOption[]> => {
      const term = query.trim()
      if (kind === 'person') {
        // The same canonical list read the review's contact search uses.
        const read = await getContactsV2ListOverview(
          { search: term || undefined, page_size: 25 },
          { signal }
        )
        if (!read.data) throw new Error('Contact search returned no data')
        const items = read.data.items.filter((item) => item.id !== contactId)
        const options: ComboboxOption[] = items.map((item) => {
          names.current.set(item.id, item.display_name)
          const meta = [item.primary_email ?? item.primary_channel, item.company_name]
            .filter(Boolean)
            .join(' · ')
          return {
            value: item.id,
            label: item.display_name,
            ...(meta ? { description: meta } : {}),
          }
        })
        const count = read.data.count
        const beyond =
          count.relation === 'exact'
            ? count.value - read.data.items.length
            : count.relation === 'lower_bound'
              ? count.value - read.data.items.length
              : null
        if (beyond !== null && beyond > 0)
          options.push({
            value: MORE,
            label: t(count.relation === 'exact' ? 'more' : 'moreAtLeast', { count: beyond }),
            disabled: true,
          })
        else if (read.data.page_info.has_more)
          options.push({ value: MORE, label: t('moreUnknown'), disabled: true })
        return options
      }
      const read = await getContactRelationOptions(
        contactId,
        { kind, q: term, limit: 20 },
        { signal }
      )
      const options: ComboboxOption[] = read.items.map((item) => {
        names.current.set(item.id, item.name)
        const reason = item.link ? t(`linked.${item.link.state}`) : null
        const description = reason ?? item.detail
        return {
          value: item.id,
          label: item.name,
          disabled: Boolean(item.link),
          ...(description ? { description } : {}),
        }
      })
      const beyond = read.count.value - read.items.length
      if (beyond > 0)
        options.push({ value: MORE, label: t('more', { count: beyond }), disabled: true })
      return options
    },
    [contactId, kind, t]
  )

  return (
    <Combobox
      label={label}
      size="sm"
      portalled={false}
      invalid={invalid}
      aria-describedby={describedBy}
      aria-errormessage={errorMessage}
      value={value?.id ?? null}
      onValueChange={(id) =>
        onChange(id && id !== MORE ? { id, name: names.current.get(id) ?? id } : null)
      }
      loadOptions={loadOptions}
      placeholder={t(`placeholder.${kind === 'person' ? 'contact' : kind}`)}
      searchLabel={label}
      searchPlaceholder={t('search')}
      loadingMessage={t('searching')}
      emptyMessage={t('none')}
      errorMessage={t('failed')}
      retryLabel={t('retry')}
    />
  )
}
