'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button, Combobox } from '@/design-system'
import {
  AssetApiError,
  assetsAPI,
  isLinkableEntityType,
  type AssetEntityLink,
  type LinkTarget,
  type LinkableEntityType,
} from '@/lib/api/assets'
import { getContactsEnhanced } from '@/lib/api/contacts'
import { getCompanies } from '@/lib/api/companies'
import { getProjects } from '@/lib/api/projects'
import styles from './EntityLinkPicker.module.css'

const SEARCH_DEBOUNCE_MS = 250
const MIN_QUERY_LENGTH = 2
const MAX_RESULTS = 20

/**
 * Until the record search (Z-211, `GET /api/search/records`) is deployed, the same picker reads the
 * existing, already visibility-scoped list endpoints for contacts, companies and projects.
 */
async function searchWithFallback(query: string, signal: AbortSignal): Promise<LinkTarget[]> {
  try {
    return await assetsAPI.searchLinkTargets(query, { signal })
  } catch (error) {
    if (!(error instanceof AssetApiError) || error.status !== 404) throw error
  }
  const needle = query.toLocaleLowerCase()
  const [contacts, companies, projects] = await Promise.all([
    getContactsEnhanced({ activity: 'all', search: query, page: 1, pageSize: 10 })
      .then((r) => r.people)
      .catch(() => []),
    getCompanies({ activity: 'all' }).catch(() => []),
    getProjects().catch(() => []),
  ])
  if (signal.aborted) return []
  return [
    ...contacts.map((c) => ({
      type: 'contact' as const,
      id: c.id,
      name: `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim() || c.contacts?.email || '',
      extra: c.contacts?.email ?? null,
    })),
    ...companies
      .filter((c) => c.name?.toLocaleLowerCase().includes(needle))
      .map((c) => ({ type: 'company' as const, id: c.id, name: c.name, extra: c.domain ?? null })),
    ...projects
      .filter((p) => p.name?.toLocaleLowerCase().includes(needle))
      // /api/projects serves initiatives, so these ids are initiative ids.
      .map((p) => ({ type: 'initiative' as const, id: p.id, name: p.name, extra: null })),
  ]
    .filter((hit) => hit.name)
    .slice(0, MAX_RESULTS)
}

/** Name search over contacts, companies, projects, initiatives and tasks; picking one calls `onPick`. */
export function EntityLinkPicker({
  id,
  onPick,
  excluded = [],
  disabled = false,
  placeholder,
  className,
}: {
  id?: string
  onPick: (target: LinkTarget) => void
  /** `type:id` keys already linked; they are not offered again. */
  excluded?: string[]
  disabled?: boolean
  placeholder?: string
  className?: string
}) {
  const t = useTranslations('dam.links')
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<LinkTarget[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [search])

  useEffect(() => {
    if (query.length < MIN_QUERY_LENGTH) {
      setHits([])
      setLoading(false)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    void searchWithFallback(query, controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) setHits(items)
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setHits([])
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [query])

  const searching = loading || (search.trim().length >= MIN_QUERY_LENGTH && search.trim() !== query)
  const visible = searching ? [] : hits.filter((hit) => !excluded.includes(`${hit.type}:${hit.id}`))

  return (
    <Combobox
      id={id}
      className={className}
      size="sm"
      label={placeholder ?? t('title')}
      value={null}
      inputValue={search}
      onInputValueChange={setSearch}
      shouldFilter={false}
      optionsLoading={searching}
      loadingMessage={t('searching')}
      placeholder={placeholder ?? t('title')}
      searchLabel={t('searchPlaceholder')}
      searchPlaceholder={t('searchPlaceholder')}
      emptyMessage={
        search.trim().length < MIN_QUERY_LENGTH ? t('typeHint') : (error ?? t('noResults'))
      }
      disabled={disabled}
      options={visible.map((hit) => ({
        value: `${hit.type}:${hit.id}`,
        label: hit.name,
        description: hit.extra
          ? `${t(`types.${hit.type}`)} · ${hit.extra}`
          : t(`types.${hit.type}`),
      }))}
      onValueChange={(key) => {
        const hit = visible.find((item) => `${item.type}:${item.id}` === key)
        if (hit) {
          onPick(hit)
          setSearch('')
        }
      }}
    />
  )
}

/** One removable chip per link: type, then name. */
export function EntityLinkChips({
  links,
  onRemove,
  disabled = false,
  busyKey = null,
}: {
  links: AssetEntityLink[]
  onRemove?: (link: { entity_type: LinkableEntityType; entity_id: string; label: string }) => void
  disabled?: boolean
  busyKey?: string | null
}) {
  const t = useTranslations('dam.links')
  const linkable = links.filter((link) => isLinkableEntityType(link.entity_type))
  if (!linkable.length) return <p className={styles.empty}>{t('empty')}</p>
  return (
    <ul className={styles.chips} aria-label={t('title')}>
      {linkable.map((link) => {
        const type = link.entity_type as LinkableEntityType
        const name = link.label || t('deletedRecord')
        const key = `${type}:${link.entity_id}`
        return (
          <li key={key} className={styles.chip}>
            <span className={styles.type}>{t(`types.${type}`)}</span>
            <span className={styles.name} title={name}>
              {name}
            </span>
            {onRemove ? (
              <Button
                variant="ghost"
                size="3xs"
                iconOnly
                icon="action.close"
                aria-label={t('remove', { name })}
                disabled={disabled}
                loading={busyKey === key}
                onClick={() =>
                  onRemove({ entity_type: type, entity_id: link.entity_id, label: name })
                }
              />
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}
