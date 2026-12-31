'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Alert, AlertDialog, AlertDialogContent, Button, Card, Textarea } from '@/design-system'
import { addWikiOwnerFact, newWikiRequestId, refreshObjectWikiPage } from '@/lib/api/object-wiki'
import type { ObjectWikiPage, WikiLanguage } from '@sara/contracts'
import { ObjectWikiPanel } from './ObjectWikiPanel'
import { ObjectWikiEditorRail } from './ObjectWikiEditorRail'
import { ObjectWikiEditorYours } from './ObjectWikiEditorYours'
import type { ObjectWikiItemActionInput, ObjectWikiItemActionState } from './ObjectWikiItemActions'
import styles from './knowledge.module.css'

export function ObjectWikiEditorArticle({
  page,
  language,
  onReload,
  itemActionStates,
  onItemAction,
  onDismissItemAction,
}: {
  page: ObjectWikiPage
  language: WikiLanguage
  onReload: () => void
  itemActionStates: Record<string, ObjectWikiItemActionState>
  onItemAction: (input: ObjectWikiItemActionInput) => void
  onDismissItemAction: (itemKey: string) => void
}) {
  const t = useTranslations('settings.wikiEditor.editor')
  const variants = page.sections
    .flatMap((section) => section.items)
    .filter(
      (item) =>
        new Set((item.original_statements ?? []).map((original) => original.statement)).size > 1
    )
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [withdrawOpen, setWithdrawOpen] = useState(false)
  useEffect(() => {
    setSelected(new Set())
  }, [page.subject.object_type, page.subject.object_id])
  const selectable = Array.from(
    new Map(
      page.sections
        .flatMap((section) => section.items)
        .filter((item) => selected.has(item.item_key) && item.unit_heads.length > 0)
        .map((item) => [item.item_key, item])
    ).values()
  )
  const canAct =
    page.actions.enabled &&
    page.generation.state !== 'stale' &&
    page.generation.state !== 'regenerating'
  const runSelected = (action: 'confirm' | 'withdraw') => {
    if (!canAct) return
    for (const item of selectable) {
      const head = item.unit_heads[0]
      onItemAction({
        itemKey: item.item_key,
        action,
        unitId: head.unit_id,
        unitHead: { head_key_hash: head.head_key_hash, head_version: head.head_version },
      })
    }
    setSelected(new Set())
  }
  const [fact, setFact] = useState('')
  const [factRequestId, setFactRequestId] = useState(() => newWikiRequestId())
  const [factStatus, setFactStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const saveFact = async () => {
    const text = fact.trim()
    if (!text || factStatus === 'saving') return
    setFactStatus('saving')
    try {
      await addWikiOwnerFact({
        objectType: page.subject.object_type,
        objectId: page.subject.object_id,
        text,
        requestId: factRequestId,
      })
      setFact('')
      setFactRequestId(newWikiRequestId())
      setFactStatus('saved')
      onReload()
    } catch {
      setFactStatus('error')
    }
  }
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState(false)
  const retry = async () => {
    setRefreshing(true)
    setRefreshError(false)
    try {
      await refreshObjectWikiPage({
        objectType: page.subject.object_type,
        objectId: page.subject.object_id,
        language,
      })
      onReload()
    } catch {
      setRefreshError(true)
    } finally {
      setRefreshing(false)
    }
  }
  const factFailed = factStatus === 'error'
  return (
    <div className={styles.editor}>
      <article className="min-w-0 space-y-4" data-testid="wiki-editor-article">
        {page.generation.regeneration.status === 'failed' || refreshError ? (
          <Alert
            tone="danger"
            density="compact"
            icon="status.danger"
            description={t('rewriteFailed')}
          >
            <Button variant="neutral" loading={refreshing} onClick={() => void retry()}>
              {t('retry')}
            </Button>
          </Alert>
        ) : null}
        {selected.size > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className={styles.strong}>{t('selectionCount', { count: selected.size })}</span>
            <Button size="sm" disabled={!canAct} onClick={() => runSelected('confirm')}>
              {t('confirmSelected')}
            </Button>
            <Button
              size="sm"
              variant="neutral"
              disabled={!canAct}
              onClick={() => setWithdrawOpen(true)}
            >
              {t('withdrawSelected')}
            </Button>
          </div>
        ) : null}
        <AlertDialog open={withdrawOpen} onOpenChange={setWithdrawOpen}>
          <AlertDialogContent
            title={t('withdrawSelected')}
            verb={t('withdrawSelectedVerb')}
            target={t('selectionCount', { count: selected.size })}
            consequence={t('withdrawSelectedConsequence')}
            cancelLabel={t('cancelSelection')}
            confirmLabel={t('withdrawSelected')}
            onConfirm={() => runSelected('withdraw')}
          />
        </AlertDialog>
        <ObjectWikiPanel
          mode="ready"
          page={page}
          onReload={onReload}
          itemActionStates={itemActionStates}
          onItemAction={onItemAction}
          onDismissItemAction={onDismissItemAction}
          selection={{
            selected,
            label: (statement) => t('selectEntry', { statement }),
            toggle: (itemKey) =>
              setSelected((previous) => {
                const next = new Set(previous)
                if (next.has(itemKey)) next.delete(itemKey)
                else next.add(itemKey)
                return next
              }),
          }}
        />
        {variants.length > 0 ? (
          <section className="space-y-2" data-testid="wiki-editor-also-recorded">
            <h2 className={styles.strong}>{t('alsoRecorded')}</h2>
            {variants.map((item) => (
              <Card key={item.item_key} size="sm">
                <p className={styles.reading}>{item.statement}</p>
                <ul className={`${styles.meta} mt-1 space-y-1 text-sara-color-text-muted`}>
                  {Array.from(
                    new Set(item.original_statements?.map((original) => original.statement))
                  ).map((statement) => (
                    <li key={statement}>{statement}</li>
                  ))}
                </ul>
              </Card>
            ))}
          </section>
        ) : null}
        <ObjectWikiEditorYours page={page} onReload={onReload} />
        <div className="[--sara-hit-neighbour-gap-block:var(--sara-space-2)] space-y-2">
          <Textarea
            aria-label={t('factLabel')}
            placeholder={t('factPlaceholder', { name: page.subject.display_name })}
            value={fact}
            maxLength={4000}
            rows={2}
            disabled={factStatus === 'saving'}
            onChange={(event) => {
              setFact(event.target.value)
              setFactRequestId(newWikiRequestId())
              setFactStatus('idle')
            }}
          />
          <Button
            size="sm"
            loading={factStatus === 'saving'}
            disabled={!fact.trim() || !page.actions.enabled}
            onClick={() => void saveFact()}
          >
            {t('addFact')}
          </Button>
          {factStatus === 'saved' ? (
            <Alert
              tone="success"
              density="compact"
              icon="status.success"
              description={t('factSaved')}
            />
          ) : null}
          {factFailed ? (
            <Alert
              tone="danger"
              density="compact"
              icon="status.danger"
              description={t('factError')}
            />
          ) : null}
        </div>
      </article>
      <ObjectWikiEditorRail page={page} />
    </div>
  )
}
