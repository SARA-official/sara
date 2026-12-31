'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Button,
  Field,
  FilterMenuGroup,
  FilterMenuSection,
  SearchField,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StateNotice,
} from '@/design-system'
import type { ContactsAuthIdentity } from '@/lib/queries/contacts'
import { useContactsV2FacetNames, useContactsV2FacetSearch } from '@/lib/queries/contacts'
import type { ContactsV2FacetKey } from '@/lib/api/contacts'
import type { ContactsListUrlState } from '../model/url-state'
import styles from './contacts-list.module.css'

/** "Any form of address"; an item value cannot be empty. */
const ANY = '__any__'

/** What "clear filters" puts back. The two filters only a link can set stay, as they always did. */
export const CLEARED_FILTERS = {
  companyIds: [],
  initiativeIds: [],
  hatIds: [],
  labelIds: [],
  groupIds: [],
  tags: [],
  formality: null,
  activity: 'active',
} satisfies Partial<ContactsListUrlState>

interface Props {
  state: ContactsListUrlState
  identity: ContactsAuthIdentity | null
  onChange: (patch: Partial<ContactsListUrlState>) => void
}

const facetKeys: ContactsV2FacetKey[] = ['company', 'initiative', 'hat', 'label', 'group', 'tag']
/**
 * Core serves every facet catalogue keyed by the ID its list filter takes (a company, initiative,
 * hat or label UUID; the tag text), so a picked value is exactly what the filter sends.
 */
const selectableFacets: ContactsV2FacetKey[] = facetKeys
const formalities = ['du', 'Sie', 'unknown'] as const
const formalityLabel = {
  du: 'header.formalityDu',
  Sie: 'header.formalitySie',
  unknown: 'header.formalityUnknown',
} as const
const facetStateKey: Record<ContactsV2FacetKey, keyof ContactsListUrlState> = {
  company: 'companyIds',
  initiative: 'initiativeIds',
  hat: 'hatIds',
  label: 'labelIds',
  group: 'groupIds',
  tag: 'tags',
}

export function ContactsFilters({ state, identity, onChange }: Props) {
  const t = useTranslations('crm.contactsV2')
  const [facet, setFacet] = useState<ContactsV2FacetKey>('company')
  const [facetSearch, setFacetSearch] = useState('')
  const [debouncedFacetSearch, setDebouncedFacetSearch] = useState('')
  const [cursor, setCursor] = useState<string | undefined>()
  // Chips name what was picked; an opaque ID is never what the user reads.
  const [names, setNames] = useState<Record<string, string>>({})
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedFacetSearch(facetSearch), 300)
    return () => window.clearTimeout(timer)
  }, [facetSearch])
  const facetQuery = useMemo(
    () => ({
      facet,
      activity: state.activity,
      search: debouncedFacetSearch.trim() || undefined,
      page: 1 as const,
      page_size: 25 as const,
      cursor,
    }),
    [cursor, debouncedFacetSearch, facet, state.activity]
  )
  const { read } = useContactsV2FacetSearch(identity, facetQuery)
  const facetData = read.data?.data
  // Core answered but has no catalogue to serve: say why (e.g. maintained groups need their
  // migration) rather than leaving the list silently empty, which would read as "there are none".
  const facetUnavailable =
    read.data && !read.data.data ? (read.data.availability?.reason_code ?? 'unknown') : null
  const facetError =
    read.error instanceof Error ? read.error.message : read.error ? t('filters.error') : null
  useEffect(() => {
    if (!facetData?.items.length) return
    setNames((current) => {
      const fresh = facetData.items.filter((item) => current[`${facet}:${item.key}`] !== item.label)
      // Returning the same object keeps React from re-rendering when nothing new was learned.
      if (!fresh.length) return current
      const next = { ...current }
      for (const item of fresh) next[`${facet}:${item.key}`] = item.label
      return next
    })
  }, [facet, facetData])
  const activeValues = state[facetStateKey[facet]] as string[]
  const chips = facetKeys.flatMap((key) =>
    (state[facetStateKey[key]] as string[]).map((value) => ({ key, value }))
  )
  // Values that arrived with the URL (reload, shared link) are named by Core, not shown as IDs.
  const lookups = {
    company: useContactsV2FacetNames(identity, 'company', state.companyIds),
    initiative: useContactsV2FacetNames(identity, 'initiative', state.initiativeIds),
    hat: useContactsV2FacetNames(identity, 'hat', state.hatIds),
    label: useContactsV2FacetNames(identity, 'label', state.labelIds),
    group: useContactsV2FacetNames(identity, 'group', state.groupIds),
  }
  const chipName = (key: ContactsV2FacetKey, value: string): string => {
    const known = names[`${key}:${value}`]
    if (known) return known
    // A tag's filter value is its text.
    if (key === 'tag') return value
    const lookup = lookups[key]
    const found = lookup.data?.data?.items.find(
      (item) => item.key.toLowerCase() === value.toLowerCase()
    )
    if (found) return found.label
    if (lookup.isPending) return t('filters.naming')
    // Core answered without it: no contact in the list carries it any more.
    return lookup.data?.data ? t('filters.unlinked') : t('filters.nameUnavailable')
  }

  const setFacetValues = (values: string[]) => {
    onChange({ [facetStateKey[facet]]: values })
    if (values.length <= activeValues.length) return
    setFacetSearch('')
    setCursor(undefined)
  }
  const removeFacet = (key: ContactsV2FacetKey, value: string) => {
    const stateKey = facetStateKey[key]
    onChange({ [stateKey]: (state[stateKey] as string[]).filter((item) => item !== value) })
  }

  return (
    <section aria-label={t('filters.title')}>
      {chips.length || state.formality ? (
        <FilterMenuSection label={t('filters.active')}>
          <div className={styles.chips}>
            {state.formality ? (
              <Button
                variant="neutral"
                size="2xs"
                shape="pill"
                trailingIcon="action.close"
                aria-label={t('filters.remove', { value: t(formalityLabel[state.formality]) })}
                onClick={() => onChange({ formality: null })}
              >
                {`${t('formality')}: ${t(formalityLabel[state.formality])}`}
              </Button>
            ) : null}
            {chips.map(({ key, value }) => (
              <Button
                key={`${key}:${value}`}
                variant="neutral"
                size="2xs"
                shape="pill"
                trailingIcon="action.close"
                aria-label={t('filters.remove', {
                  value: `${t(`filters.${key}`)} ${chipName(key, value)}`,
                })}
                onClick={() => removeFacet(key, value)}
              >
                {`${t(`filters.${key}`)}: ${chipName(key, value)}`}
              </Button>
            ))}
          </div>
        </FilterMenuSection>
      ) : null}

      <FilterMenuSection label={t('filters.activity')}>
        <SegmentedControl
          fullWidth
          size="compact"
          label={t('filters.activity')}
          value={state.activity}
          options={(['active', 'inactive', 'all'] as const).map((activity) => ({
            value: activity,
            label: t(`filters.activityOptions.${activity}`),
          }))}
          onValueChange={(activity) => {
            setCursor(undefined)
            onChange({ activity: activity as ContactsListUrlState['activity'] })
          }}
        />
      </FilterMenuSection>

      <FilterMenuSection label={t('filters.facet')}>
        <div className={styles.facetPick}>
          <Select
            value={facet}
            onValueChange={(value) => {
              setFacet(value as ContactsV2FacetKey)
              setCursor(undefined)
            }}
          >
            <SelectTrigger size="sm" fill aria-label={t('filters.facet')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {selectableFacets.map((key) => (
                <SelectItem key={key} value={key} density="compact">
                  {t(`filters.${key}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <SearchField
            value={facetSearch}
            placeholder={t('filters.search')}
            clearLabel={t('index.clearSearch')}
            onChange={(value) => {
              setFacetSearch(value)
              setCursor(undefined)
            }}
          />
        </div>
      </FilterMenuSection>
      <FilterMenuGroup
        label={t(`filters.${facet}`)}
        value={activeValues}
        onValueChange={setFacetValues}
        options={(facetData?.items ?? []).map((item) => ({
          value: item.key,
          label: item.label,
          count:
            item.count.relation === 'unknown'
              ? '?'
              : item.count.relation === 'lower_bound'
                ? `${item.count.value}+`
                : item.count.value,
          countTitle:
            item.count.relation === 'unknown'
              ? t('countUnknown')
              : item.count.relation === 'lower_bound'
                ? t('countAtLeast', { count: item.count.value ?? 0 })
                : undefined,
        }))}
        notice={
          facetUnavailable ? (
            facetUnavailable === 'contact_group_schema_pending' ? (
              t('filters.groupsPending')
            ) : (
              t('filters.facetUnavailable')
            )
          ) : facetError ? (
            <StateNotice
              kind="error"
              message={t('filters.error')}
              action={{ label: t('retry'), onAction: () => void read.refetch() }}
            />
          ) : read.isPending ? (
            <StateNotice kind="loading" message={t('loading')} />
          ) : undefined
        }
        footer={
          facetData?.page_info.has_more ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setCursor(facetData.page_info.next_cursor ?? undefined)}
            >
              {t('filters.more')}
            </Button>
          ) : undefined
        }
      />

      <div className={styles.fieldPair}>
        <Select
          value={state.formality ?? ANY}
          onValueChange={(value) =>
            onChange({
              formality: (value === ANY ? null : value) as ContactsListUrlState['formality'],
            })
          }
        >
          <Field className={styles.fill} label={t('formality')}>
            <SelectTrigger size="sm" fill>
              <SelectValue />
            </SelectTrigger>
          </Field>
          <SelectContent>
            <SelectItem value={ANY} density="compact">
              {t('filters.formalityAny')}
            </SelectItem>
            {formalities.map((value) => (
              <SelectItem key={value} value={value} density="compact">
                {t(formalityLabel[value])}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={String(state.pageSize)}
          onValueChange={(value) =>
            onChange({ pageSize: Number(value) as ContactsListUrlState['pageSize'] })
          }
        >
          <Field className={styles.fill} label={t('filters.pageSize')}>
            <SelectTrigger size="sm" fill>
              <SelectValue />
            </SelectTrigger>
          </Field>
          <SelectContent>
            {[25, 50, 100].map((size) => (
              <SelectItem key={size} value={String(size)} density="compact">
                {size}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </section>
  )
}
