'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useTranslations } from 'next-intl'
import { useRouter } from 'next/navigation'
import { Button, Input, PageHeader, SaraIcon, Skeleton, StateNotice } from '@/design-system'
import { semanticSearch, type SearchResult } from '@/lib/api/search'
import styles from './WorkspaceSearch.module.css'

/** One search form and result surface, reused by /search and the shell dialog. */
export function WorkspaceSearch({
  heading = false,
  onNavigate,
}: {
  heading?: boolean
  onNavigate?: () => void
}) {
  const t = useTranslations('navigation.search')
  const router = useRouter()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchResult[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [failed, setFailed] = useState(false)
  const request = useRef(0)
  useEffect(
    () => () => {
      request.current += 1
    },
    []
  )

  const search = async (event: FormEvent) => {
    event.preventDefault()
    const text = query.trim()
    if (!text || searching) return
    const current = ++request.current
    setSearching(true)
    setFailed(false)
    setResults(null)
    try {
      // Existing ranked search contract: this is a selection, never a complete source count.
      const data = await semanticSearch({ query: text, limit: 20, threshold: 0.7 })
      if (request.current === current) setResults(data.results)
    } catch {
      if (request.current === current) setFailed(true)
    } finally {
      if (request.current === current) setSearching(false)
    }
  }

  return (
    <section className={styles.root} aria-label={t('label')}>
      {heading ? <PageHeader title={t('label')} /> : null}
      <form onSubmit={search} className={styles.form} role="search">
        <Input
          type="search"
          aria-label={t('label')}
          placeholder={t('placeholder')}
          autoFocus
          leadingAdornment={<SaraIcon name="action.search" size="md" decorative />}
          value={query}
          disabled={searching}
          onChange={(event) => {
            setQuery(event.target.value)
            setResults(null)
            setFailed(false)
          }}
        />
        <div className={styles.actions}>
          <Button
            type="submit"
            loading={searching}
            disabled={!query.trim()}
            leadingIcon="action.search"
          >
            {searching ? t('searching') : t('submit')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={!query.trim()}
            onClick={() => {
              onNavigate?.()
              router.push(`/chat?${new URLSearchParams({ prompt: query.trim(), submit: '1' })}`)
            }}
          >
            {t('ask')}
          </Button>
        </div>
      </form>
      {searching ? (
        <div className={styles.results} role="status" aria-busy="true" aria-label={t('searching')}>
          <Skeleton size="lg" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      ) : null}
      {failed ? <StateNotice kind="error" message={t('error')} /> : null}
      {!searching && !failed && results === null ? (
        <p className={styles.note}>{t('initial')}</p>
      ) : null}
      {results !== null ? (
        <div aria-live="polite" className={styles.results}>
          <p className={styles.note}>
            {results.length ? t('selection', { count: results.length }) : t('empty')}
          </p>
          <p className={styles.note}>{t('scope')}</p>
          {results.map((result) => (
            <article key={result.fragment.id} className={styles.result}>
              <p>{result.fragment.content}</p>
            </article>
          ))}
        </div>
      ) : null}
    </section>
  )
}
