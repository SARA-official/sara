'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { SettingsPageFrame } from '@/components/settings/shared/SettingsPageFrame'
import { ObjectWikiBoundary } from '@/components/knowledge/ObjectWikiBoundary'
import { getObjectWikiPage, listObjectWikiPages, type GetObjectWikiPageInput } from '@/lib/api/object-wiki'
import { Badge, Button, Card, Dialog, DialogContent, Input, SaraIcon, Skeleton, StateNotice } from '@/design-system'
import styles from './WikiEditorPage.module.css'
import type { ObjectWikiOverviewPage, ObjectWikiOverviewResponse } from '@sara/contracts'

export interface WikiEditorPageProps {
  loadOverview?: typeof listObjectWikiPages
  loadWikiPage?: (input: GetObjectWikiPageInput) => ReturnType<typeof getObjectWikiPage>
}

export function WikiEditorPage({ loadOverview = listObjectWikiPages, loadWikiPage = getObjectWikiPage }: WikiEditorPageProps) {
  const t = useTranslations('settings.wikiEditor')
  const locale = useLocale()
  const [search, setSearch] = useState('')
  const [overview, setOverview] = useState<ObjectWikiOverviewResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [selected, setSelected] = useState<ObjectWikiOverviewPage | null>(null)
  const [retry, setRetry] = useState(0)
  const [switchOpen, setSwitchOpen] = useState(false)
  const request = useRef(0)

  const load = useCallback(async (offset: number, query: string) => {
    const id = ++request.current
    setLoading(true)
    setFailed(false)
    try {
      const result = await loadOverview({ language: locale === 'de' ? 'de' : 'en', limit: 500, offset, q: query })
      if (id !== request.current) return
      setOverview(previous => offset && previous ? { ...result, pages: [...previous.pages, ...result.pages] } : result)
    } catch {
      if (id === request.current) setFailed(true)
    } finally {
      if (id === request.current) setLoading(false)
    }
  }, [loadOverview, locale])

  useEffect(() => {
    setOverview(null)
    const timer = window.setTimeout(() => void load(0, search), 300)
    return () => { window.clearTimeout(timer); request.current += 1 }
  }, [load, search, retry])

  const searchInput = (autoFocus: boolean) => (
    <Input
      autoFocus={autoFocus}
      leadingAdornment={<SaraIcon name="action.search" size="sm" decorative />}
      aria-label={t('overviewSearch')}
      placeholder={t('overviewSearch')}
      value={search}
      onChange={event => setSearch(event.target.value)}
    />
  )
  const listState = (
    <>
      {failed ? <div><Button variant="secondary" size="sm" leadingIcon="action.refresh" onClick={() => setRetry(value => value + 1)}>{t('overviewRetry')}</Button></div> : null}
      {loading && !overview ? [0, 1, 2, 3, 4].map(index => <Skeleton key={index} size="lg" />) : null}
      {overview && overview.pages.length === 0 && !loading ? <StateNotice kind={search ? 'filteredEmpty' : 'empty'} message={t('overviewEmpty')} /> : null}
    </>
  )
  const more = overview?.has_more
    ? <div><Button variant="secondary" size="sm" loading={loading} onClick={() => void load(overview.pages.length, search)}>{t('overviewMore')}</Button></div>
    : null

  return (
    <div data-testid="wiki-editor-page">
      <SettingsPageFrame title={t('wikiEditor')} description={t('overviewDescription')}>
        {!selected ? (
          <div className={styles.stack}>
            {overview ? <p className={styles.text}>{t('overviewSummary', { total: overview.summary.total, rewriting: overview.summary.rewriting, outdated: overview.summary.outdated, needs: overview.summary.needs_you, thin: overview.summary.thin, current: overview.summary.current })}</p> : null}
            <p className={styles.secondary}>{t('overviewFirstRead')}</p>
            {searchInput(false)}
            <div className={styles.list}>
              {listState}
              {overview?.pages.map(page => (
                <Card key={`${page.object_type}:${page.object_id}`} size="sm" interactive onActivate={() => setSelected(page)}>
                  <div className={styles.row}>
                    <div className={styles.name}><span className={styles.strong}>{page.name || t('untitledObject')}</span>{' '}<span className={styles.secondary}>{t(`overviewTypes.${page.object_type}`)}</span></div>
                    <Badge size="xs" tone={page.state === 'needs_you' || page.state === 'outdated' ? 'warning' : page.state === 'current' ? 'success' : 'neutral'} icon={page.state === 'rewriting' ? 'status.running' : page.state === 'thin' ? 'status.info' : undefined}>{page.state === 'needs_you' ? t('overviewNeedsYou', { count: page.needs_you_count }) : t(`overviewStates.${page.state}`)}</Badge>
                  </div>
                </Card>
              ))}
            </div>
            {more}
          </div>
        ) : (
          <div className={styles.stack}>
            <div className={styles.bar}>
              <Button variant="ghost" size="sm" leadingIcon="navigation.back" onClick={() => setSelected(null)}>{t('overviewBack')}</Button>
              <Button variant="neutral" size="sm" trailingIcon="action.expand" onClick={() => { setSearch(''); setSwitchOpen(true) }}>{selected.name || t('untitledObject')}</Button>
            </div>
            <Dialog open={switchOpen} onOpenChange={setSwitchOpen}>
              <DialogContent title={t('editor.switchPage')} closeLabel={t('editor.close')}>
                <div className={styles.list}>
                  {searchInput(true)}
                  {listState}
                  {overview?.pages.map(page => <Card key={`${page.object_type}:${page.object_id}`} size="sm" interactive onActivate={() => { setSelected(page); setSwitchOpen(false) }}>
                    <span className={styles.text}>{page.name || t('untitledObject')} · {t(`overviewTypes.${page.object_type}`)}</span>
                  </Card>)}
                  {more}
                </div>
              </DialogContent>
            </Dialog>
            <ObjectWikiBoundary key={`${selected.object_type}:${selected.object_id}`} mode="editor" enabled objectType={selected.object_type} objectId={selected.object_id} displayName={selected.name || t('untitledObject')} loadPage={loadWikiPage} legacyFallback={<Card>{t('theWikiEndpointDidNotReturnAUsablePageThisIsNotAnEmptyWiki')}</Card>} />
          </div>
        )}
      </SettingsPageFrame>
    </div>
  )
}
