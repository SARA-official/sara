'use client'

import { useState } from 'react'
import { useLocale } from 'next-intl'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, Button, Field, StateNotice, Textarea } from '@/design-system'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import {
  changeContactSourceLink,
  ContactRelationWriteError,
  getContactSourceLinks,
  undoContactSourceLink,
  type ContactSourceLink,
  type ContactSourceWrite,
} from '@/lib/api/contacts-relations'
import { invalidateContactEnrichment } from '@/lib/queries/contacts-relations'
import { DetailCard, LoadingRows } from '../DetailBlocks'
import { DossierFold } from '../dossier/DossierFold'
import styles from '../detail.module.css'
import local from './data.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

/** Locale copy follows the contact relationship field; no instruction is written into a record. */
const copy = {
  de: {
    title: 'Quellen derselben Person',
    loading: 'Verknüpfungen werden geladen …',
    error: 'Die Verknüpfungen konnten nicht geladen werden.',
    retry: 'Erneut versuchen',
    empty: 'Keine für dich sichtbaren Quellen verknüpft.',
    active: 'Verknüpft',
    ended: 'Gelöst',
    unavailable: 'Quelle derzeit nicht lesbar',
    unlink: 'Verknüpfung lösen',
    restore: 'Wieder verknüpfen',
    evidence: 'Beleg für diese Entscheidung',
    evidenceLimit:
      'Bitte höchstens 2000 Zeichen zitieren; die vollständige Quelle bleibt über ihren Verweis zugeordnet.',
    hint: 'Warum gehört diese Quelle zu dieser Person – oder warum nicht? Die Entscheidung und ihr Beleg bleiben im Verlauf.',
    confirm: 'Entscheidung bestätigen',
    cancel: 'Abbrechen',
    saving: 'Wird gespeichert …',
    saved: 'Gespeichert. Der Beleg steht im Verlauf.',
    undo: 'Rückgängig',
    undone: 'Rückgängig gemacht.',
    changed:
      'Die Verknüpfung wurde inzwischen geändert oder die Quelle ist nicht mehr zugänglich. Bitte neu laden.',
    failed: 'Die Entscheidung konnte nicht gespeichert werden. Dein Beleg bleibt erhalten.',
    more: 'Weitere Verknüpfungen laden',
    details: 'Quelldetails',
    scope: 'Es werden nur Quellen gezeigt, auf die du Zugriff hast.',
  },
  en: {
    title: 'Sources for the same person',
    loading: 'Loading source links…',
    error: 'Source links could not be loaded.',
    retry: 'Try again',
    empty: 'No source links are visible to you.',
    active: 'Linked',
    ended: 'Unlinked',
    unavailable: 'Source is currently unreadable',
    unlink: 'Unlink source',
    restore: 'Link again',
    evidence: 'Evidence for this decision',
    evidenceLimit:
      'Quote up to 2000 characters; the complete source remains identified by its reference.',
    hint: 'Why does this source belong to this person, or why does it not? The decision and its evidence remain in history.',
    confirm: 'Confirm decision',
    cancel: 'Cancel',
    saving: 'Saving…',
    saved: 'Saved. The evidence is in history.',
    undo: 'Undo',
    undone: 'Undone.',
    changed: 'The link has changed or its source is no longer accessible. Please reload.',
    failed: 'The decision could not be saved. Your evidence is preserved.',
    more: 'Load more source links',
    details: 'Source details',
    scope: 'Only sources accessible to you are shown.',
  },
}

export function ContactSourceLinks({
  read,
  onChanged,
}: {
  read: ContactsV2DetailRead
  onChanged?: () => void
}) {
  const text = copy[useLocale() === 'de' ? 'de' : 'en']
  const contact = read.data
  const client = useQueryClient()
  const scope = read.scope
  const queryKey = [
    'contact-source-links',
    scope.tenant_id,
    scope.principal_id,
    contact?.id,
    scope.permission_revision,
  ] as const
  const sources = useInfiniteQuery({
    queryKey,
    enabled: Boolean(contact?.capability.read),
    initialPageParam: null as string | null,
    retry: false,
    queryFn: async ({ pageParam, signal }) => {
      const page = await getContactSourceLinks(contact!.id, pageParam ?? undefined, { signal })
      if (
        page.scope.tenant_id !== scope.tenant_id ||
        page.scope.principal_id !== scope.principal_id
      )
        throw new ContactRelationWriteError(
          403,
          'source_scope_changed',
          'Source scope changed; reload the contact'
        )
      return page
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  })
  const [chosen, setChosen] = useState<ContactSourceLink | null>(null)
  const [quote, setQuote] = useState('')
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [last, setLast] = useState<ContactSourceWrite | null>(null)
  const [undone, setUndone] = useState(false)
  if (!contact) return null
  const pages = sources.data?.pages ?? []
  const first = pages[0]
  const items = pages.flatMap((page) => page.items)
  const canWrite = Boolean(
    first?.can_write && contact.lifecycle.state === 'active' && contact.capability.write
  )
  async function refresh() {
    await Promise.all([
      client.invalidateQueries({ queryKey }),
      invalidateContactEnrichment(client, scope, contact!.id),
    ])
    onChanged?.()
  }
  function failed(error: unknown) {
    setFailure(
      error instanceof ContactRelationWriteError && [401, 403, 404, 409].includes(error.status)
        ? text.changed
        : text.failed
    )
  }
  async function submit() {
    if (!chosen || !first || pending || !quote.trim() || quote.trim().length > 2000 || !canWrite)
      return
    setPending(true)
    setFailure(null)
    try {
      const result = await changeContactSourceLink(
        contact!.id,
        chosen.id,
        chosen.active ? 'unlink' : 'restore',
        {
          expected_version: first.record_version,
          expected_link_version: chosen.link_version,
          evidence: { quote, ...(chosen.source ?? {}) },
        }
      )
      setLast(result)
      setUndone(false)
      setChosen(null)
      setQuote('')
      await refresh()
    } catch (error) {
      failed(error)
      await sources.refetch()
    } finally {
      setPending(false)
    }
  }
  async function undo() {
    if (!last?.history_id || pending) return
    setPending(true)
    setFailure(null)
    try {
      await undoContactSourceLink(contact!.id, last.link_id, last.history_id)
      setUndone(true)
      await refresh()
    } catch (error) {
      failed(error)
      await sources.refetch()
    } finally {
      setPending(false)
    }
  }
  return (
    <DetailCard title={text.title}>
      <div data-testid="contact-source-links">
        <p className={styles.rowMeta}>{text.scope}</p>
        {sources.isPending ? (
          <LoadingRows label={text.loading} />
        ) : sources.isError ? (
          <StateNotice
            kind="error"
            message={text.error}
            action={{ label: text.retry, onAction: () => void sources.refetch() }}
          />
        ) : null}
        {!sources.isPending && !sources.isError && !items.length ? (
          <p className={styles.muted}>{text.empty}</p>
        ) : null}
        <ul className={styles.rows}>
          {items.map((row) => (
            <li key={row.id} className={styles.row}>
              <div className={styles.rowMain}>
                <p className={styles.rowTitle}>
                  {row.source_provider ?? text.unavailable} ·{' '}
                  {row.active ? text.active : text.ended}
                </p>
                {!row.source_available ? (
                  <p className={styles.rowMeta}>{text.unavailable}</p>
                ) : null}
                {row.source ? (
                  <DossierFold label={text.details}>
                    <p className={`${styles.rowMeta} ${local.value}`}>{row.source.ref}</p>
                  </DossierFold>
                ) : null}
                {canWrite ? (
                  <Button
                    variant="neutral"
                    size="xs"
                    disabled={
                      pending ||
                      Boolean(chosen && chosen.id !== row.id) ||
                      (!row.active && !row.source_available)
                    }
                    onClick={() => {
                      setChosen(row)
                      setQuote('')
                      setFailure(null)
                    }}
                  >
                    {row.active ? text.unlink : text.restore}
                  </Button>
                ) : null}
                {chosen?.id === row.id ? (
                  <form
                    className={local.form}
                    onSubmit={(e) => {
                      e.preventDefault()
                      void submit()
                    }}
                  >
                    <p className={local.formNote}>{text.hint}</p>
                    <Field
                      label={text.evidence}
                      description={`${text.evidenceLimit} ${quote.trim().length}/2000`}
                    >
                      <Textarea
                        size="sm"
                        value={quote}
                        onChange={(e) => setQuote(e.target.value)}
                        disabled={pending}
                      />
                    </Field>
                    <div className={local.formActions}>
                      <Button
                        type="submit"
                        size="sm"
                        loading={pending}
                        disabled={!canWrite || !quote.trim() || quote.trim().length > 2000}
                      >
                        {text.confirm}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pending}
                        onClick={() => setChosen(null)}
                      >
                        {text.cancel}
                      </Button>
                    </div>
                  </form>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
        {sources.hasNextPage ? (
          <Button
            variant="neutral"
            size="sm"
            loading={sources.isFetchingNextPage}
            onClick={() => void sources.fetchNextPage()}
          >
            {text.more} ({items.length}/{first?.total})
          </Button>
        ) : null}
        {last ? (
          <p role="status">
            {undone ? text.undone : text.saved}{' '}
            {!undone && last.history_id && canWrite ? (
              <Button variant="ghost" size="sm" disabled={pending} onClick={() => void undo()}>
                {text.undo}
              </Button>
            ) : null}
          </p>
        ) : null}
        {failure ? (
          <Alert tone="danger" density="compact">
            {failure}
          </Alert>
        ) : null}
      </div>
    </DetailCard>
  )
}

/** The existing paged Contact history owns these rows; this is only their source-link renderer. */
export function ContactSourceLinkHistoryRow({
  item,
  contactId,
  scope,
}: {
  item: import('@/lib/api/contacts-relations').ContactHistoryItem
  contactId: string
  scope?: { tenant_id: string; principal_id: string }
}) {
  const locale = useLocale()
  const text = copy[locale === 'de' ? 'de' : 'en']
  const client = useQueryClient()
  const [pending, setPending] = useState(false)
  const [undone, setUndone] = useState(false)
  const [error, setError] = useState(false)
  const source = item.source_link!
  async function undo() {
    if (pending || !scope || !item.undo?.available) return
    setPending(true)
    setError(false)
    try {
      await undoContactSourceLink(contactId, source.link_id, item.id, item.undo.href)
      setUndone(true)
      await invalidateContactEnrichment(client, scope, contactId)
      await client.invalidateQueries({
        queryKey: ['contact-source-links', scope.tenant_id, scope.principal_id, contactId],
      })
    } catch {
      setError(true)
    } finally {
      setPending(false)
    }
  }
  const title =
    locale === 'de'
      ? source.action === 'linked'
        ? 'Quelle mit dieser Person verknüpft'
        : 'Quellenverknüpfung gelöst'
      : source.action === 'linked'
        ? 'Source linked to this person'
        : 'Source unlinked from this person'
  return (
    <li className={styles.row} data-testid="contact-source-link-history">
      <div className={styles.rowMain}>
        <p className={styles.rowTitle}>
          {title}
          {source.provider ? ` · ${source.provider}` : ''}
        </p>
        {source.evidence ? (
          <>
            <p className={`${styles.rowMeta} ${local.pre}`}>{source.evidence.quote}</p>
            <DossierFold label={text.details}>
              <p className={`${styles.rowMeta} ${local.value}`}>{source.evidence.ref}</p>
            </DossierFold>
          </>
        ) : (
          <p className={styles.rowMeta}>{text.unavailable}</p>
        )}
        {undone ? (
          <p role="status">{text.undone}</p>
        ) : scope && item.undo?.available ? (
          <Button variant="ghost" size="sm" disabled={pending} onClick={() => void undo()}>
            {pending ? text.saving : text.undo}
          </Button>
        ) : (
          <p className={styles.rowMeta}>
            {item.undo?.reason === 'already_undone' ? text.undone : text.changed}
          </p>
        )}
        {error ? <p role="alert">{text.changed}</p> : null}
      </div>
      <time className={styles.rowWhen} dateTime={item.occurred_at}>
        {formatDisplayStamp(locale, item.occurred_at, undefined, { style: STAMP.medium, plain: true })}
      </time>
    </li>
  )
}
