'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button, Card, Skeleton, toast } from '@/design-system'
import { listWikiRevisionPage, newWikiRequestId, revertWikiRevision } from '@/lib/api/object-wiki'
import type { ObjectWikiPage, WikiRevision } from '@sara/contracts'
import styles from './knowledge.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

export function ObjectWikiEditorYours({
  page,
  onReload,
}: {
  page: ObjectWikiPage
  onReload: () => void
}) {
  const t = useTranslations('settings.wikiEditor.editor')
  const [revisions, setRevisions] = useState<WikiRevision[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [total, setTotal] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [restoring, setRestoring] = useState<string | null>(null)
  const requestIds = useRef<Record<string, string>>({})
  const objectType = page.subject.object_type
  const objectId = page.subject.object_id
  const load = useCallback(
    async (next?: string) => {
      setLoading(true)
      try {
        const result = await listWikiRevisionPage({ objectType, objectId, cursor: next })
        setRevisions((previous) => (next ? [...previous, ...result.revisions] : result.revisions))
        setTotal(result.total)
        setCursor(result.next_cursor)
        setFailed(false)
      } catch {
        setFailed(true)
        toast.error({ title: t('historyError') })
      } finally {
        setLoading(false)
      }
    },
    [objectType, objectId, t]
  )
  useEffect(() => {
    void load()
  }, [load])

  const reverted = new Set(
    revisions
      .filter((revision) => revision.status === 'applied')
      .map((revision) => revision.reverts_revision_id)
      .filter(Boolean)
  )
  const items = page.sections.flatMap((section) => section.items)
  const restore = async (revision: WikiRevision) => {
    const item = items.find((entry) => entry.item_key === revision.item_key)
    const head = item?.unit_heads.find(
      (entry) =>
        entry.unit_id === revision.unit_id &&
        entry.head_version === revision.report?.after.head_version
    )
    if (!head || !page.projection) return
    setRestoring(revision.revision_id)
    try {
      await revertWikiRevision({
        objectType,
        objectId,
        revisionId: revision.revision_id,
        requestId: (requestIds.current[revision.revision_id] ??= newWikiRequestId()),
        expected: {
          projection_id: page.projection.projection_id,
          head_version: page.projection.head_version,
          unit_set_hash: page.projection.unit_set_hash,
          unit_head: { head_key_hash: head.head_key_hash, head_version: head.head_version },
        },
      })
      delete requestIds.current[revision.revision_id]
      toast.success({ title: t('restoreSuccess') })
      await load()
      onReload()
    } catch {
      toast.error({ title: t('restoreError') })
    } finally {
      setRestoring(null)
    }
  }
  return (
    <section className="space-y-2" data-testid="wiki-editor-yours">
      <h2 className={styles.strong}>{t('historyHeading')}</h2>
      {total !== null ? (
        <p className={`${styles.meta} text-sara-color-text-muted`}>
          {t('historyCount', { count: total })}
        </p>
      ) : null}
      {loading && total === null ? <Skeleton size="lg" /> : null}
      {failed ? (
        <Button variant="neutral" size="sm" onClick={() => void load(cursor ?? undefined)}>
          {t('retry')}
        </Button>
      ) : null}
      {revisions.map((revision) => {
        const item = items.find((entry) => entry.item_key === revision.item_key)
        const head = item?.unit_heads.find(
          (entry) =>
            entry.unit_id === revision.unit_id &&
            entry.head_version === revision.report?.after.head_version
        )
        const canRestore =
          revision.action === 'withdraw' &&
          revision.status === 'applied' &&
          !reverted.has(revision.revision_id) &&
          head &&
          page.projection &&
          page.actions.enabled &&
          page.generation.state !== 'stale' &&
          page.generation.state !== 'regenerating'
        return (
          <Card key={revision.revision_id} size="sm">
            <p className={styles.reading}>
              {revision.statement_change?.after ??
                item?.statement ??
                t('historyStatementUnavailable')}
            </p>
            <p className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
              {t(`historyAction.${revision.action}`)} · {t(`historyStatus.${revision.status}`)} ·{' '}
              {formatDisplayStamp(null, revision.created_at, undefined, { style: STAMP.full })}
            </p>
            {canRestore ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={restoring !== null}
                onClick={() => void restore(revision)}
              >
                {t('restore')}
              </Button>
            ) : revision.action === 'withdraw' &&
              revision.status === 'applied' &&
              !reverted.has(revision.revision_id) ? (
              <p className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
                {t('restoreUnavailable')}
              </p>
            ) : null}
          </Card>
        )
      })}
      {cursor && !failed ? (
        <Button variant="neutral" size="sm" loading={loading} onClick={() => void load(cursor)}>
          {t('historyMore')}
        </Button>
      ) : null}
    </section>
  )
}
