'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  StateNotice,
} from '@/design-system'
import { useInfiniteQuery } from '@tanstack/react-query'
import { getContactHistory } from '@/lib/api/contacts-relations'
import { getActiveWorkspaceId } from '@/lib/active-workspace'
import { useAuth } from '@/lib/supabase/auth-context'
import { ContactsScopeChangedError } from '@/lib/queries/contacts'
import { sameRevision } from '@/lib/queries/contacts-relations'
import { ContactHistoryRow } from '../detail/data/ContactProvenance'
import { ReadStatus } from '../detail/data/LinkedSection'
import { getLegacyContactSnapshots, type LegacyContactSnapshot } from '@/lib/api/contacts'
import { DetailCard, LoadingRows, TextAction } from '../detail/DetailBlocks'
import { formatDate } from '../detail/data/LinkedSection'
import styles from '../detail/detail.module.css'
import local from '../detail/data/data.module.css'

/** The snapshot endpoint returns at most this many and no total. */
const SNAPSHOT_LIMIT = 100

/** Keeps historical knowledge and stored AI snapshots reachable from Data. */
export function ContactHistory({
  contactId,
  dossierHref,
}: {
  contactId: string
  dossierHref: string
}) {
  const t = useTranslations('crm.contactsV2.detail3.data')
  const base = useTranslations('crm.contactsV2')
  const locale = useLocale()
  const historyText = useTranslations('crm.contactsV2.relations2')
  const { user } = useAuth()
  const tenantId = user?.id ? getActiveWorkspaceId(user.id) : null
  const [auditOpen, setAuditOpen] = useState(false)
  const audit = useInfiniteQuery({
    queryKey: ['contact-audit-history', tenantId, user?.id, contactId],
    queryFn: async ({ signal, pageParam }) => {
      const page = await getContactHistory(
        contactId,
        { limit: 30, ...(pageParam ? { cursor: pageParam } : {}) },
        { signal }
      )
      if (page.scope.principal_id !== user?.id || (tenantId && page.scope.tenant_id !== tenantId)) {
        throw new ContactsScopeChangedError('Contacts scope changed; refresh the workspace.')
      }
      return page
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last, all) =>
      last.next_cursor && sameRevision(all).length === all.length ? last.next_cursor : undefined,
    enabled: Boolean(auditOpen && user?.id && contactId),
    retry: false,
  })
  const auditPages = audit.data?.pages ?? []
  const currentPages = sameRevision(auditPages)
  const auditItems = currentPages
    .flatMap((page) => page.items)
    .filter((item) => item.kind === 'audit')
  const auditLast = currentPages.at(-1)
  const auditComplete = Boolean(
    auditLast && !auditLast.next_cursor && auditLast.coverage === 'complete'
  )
  const [open, setOpen] = useState(false)
  const [snapshots, setSnapshots] = useState<LegacyContactSnapshot[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    if (!open) return
    let active = true
    setStatus('loading')
    setSnapshots([])
    void getLegacyContactSnapshots(contactId).then(
      (items) => {
        if (!active) return
        setSnapshots(items)
        setStatus('ready')
      },
      () => {
        if (active) setStatus('error')
      }
    )
    return () => {
      active = false
    }
  }, [contactId, open, retry])

  const snapshotCount =
    status === 'ready' && open ? (
      <span className={local.subCount}>
        {snapshots.length >= SNAPSHOT_LIMIT ? `${snapshots.length}+` : snapshots.length}
      </span>
    ) : undefined

  return (
    <DetailCard title={t('history')}>
      <p className={styles.muted}>
        <Link href={dossierHref} className={local.link}>
          {t('historyDossier')}
        </Link>
      </p>
      <Accordion
        className={local.subAfter}
        type="multiple"
        variant="plain"
        value={[...(auditOpen ? ['audit'] : []), ...(open ? ['snapshots'] : [])]}
        onValueChange={(next) => {
          setAuditOpen(next.includes('audit'))
          setOpen(next.includes('snapshots'))
        }}
      >
        <AccordionItem value="audit">
          <AccordionTrigger>{historyText('history.auditTitle')}</AccordionTrigger>
          <AccordionContent>
            {auditOpen ? (
              <section aria-label={historyText('history.auditTitle')}>
                <ReadStatus query={audit} hasData={Boolean(currentPages.length)} />
                {currentPages.length !== auditPages.length ? (
                  <p role="alert">{historyText('changedWhileLoading')}</p>
                ) : null}
                {auditComplete && !auditItems.length ? (
                  <p className={styles.muted}>{historyText('history.auditNone')}</p>
                ) : null}
                {auditItems.length ? (
                  <ol className={styles.rows}>
                    {auditItems.map((item) => (
                      <ContactHistoryRow
                        key={`${item.kind}-${item.id}`}
                        item={item}
                        contactId={contactId}
                        scope={currentPages[0]?.scope}
                      />
                    ))}
                  </ol>
                ) : null}
                {audit.hasNextPage && currentPages.length === auditPages.length ? (
                  <TextAction
                    disabled={audit.isFetchingNextPage}
                    onClick={() => void audit.fetchNextPage()}
                  >
                    {audit.isFetchingNextPage
                      ? historyText('loading')
                      : historyText('history.auditMore')}
                  </TextAction>
                ) : null}
              </section>
            ) : null}
          </AccordionContent>
        </AccordionItem>
        <AccordionItem value="snapshots">
          <AccordionTrigger aside={snapshotCount}>{t('snapshots')}</AccordionTrigger>
          <AccordionContent>
            {open ? (
              <section aria-label={t('snapshots')}>
                {status === 'loading' ? <LoadingRows label={t('snapshotsLoading')} /> : null}
                {status === 'error' ? (
                  <StateNotice
                    kind="error"
                    message={t('snapshotsFailed')}
                    action={{
                      label: base('retry'),
                      onAction: () => setRetry((value) => value + 1),
                    }}
                  />
                ) : null}
                {status === 'ready' && snapshots.length === 0 ? (
                  <p className={styles.muted}>{t('snapshotsNone')}</p>
                ) : null}
                {snapshots.length ? (
                  <ol className={styles.rows}>
                    {snapshots.map((snapshot) => (
                      <li key={snapshot.id} className={styles.row}>
                        <div className={styles.rowMain}>
                          {snapshot.summary ? (
                            <p className={`${styles.rowTitle} ${local.pre}`}>{snapshot.summary}</p>
                          ) : null}
                          {snapshot.next_action ? (
                            <p className={`${styles.rowMeta} ${local.pre}`}>
                              {snapshot.next_action}
                            </p>
                          ) : null}
                        </div>
                        <time dateTime={snapshot.created_at} className={styles.rowWhen}>
                          {formatDate(locale, snapshot.created_at, true)}
                        </time>
                      </li>
                    ))}
                  </ol>
                ) : null}
                {status === 'ready' && snapshots.length >= SNAPSHOT_LIMIT ? (
                  <p className={local.status}>
                    {t('snapshotsCapped', { count: snapshots.length })}
                  </p>
                ) : null}
              </section>
            ) : null}
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </DetailCard>
  )
}
