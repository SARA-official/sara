'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useQueryClient } from '@tanstack/react-query'
import type { ContactsHatCandidate, ContactsHatCandidateStatus } from '@sara/contracts'
import {
  Alert,
  Avatar,
  Button,
  Field,
  Input,
  SearchField,
  SegmentedControl,
  Skeleton,
  StateNotice,
} from '@/design-system'
import {
  ContactsReviewRequestError,
  acceptContactsHatCandidates,
  rejectContactsHatCandidates,
  renameContactsHatCandidate,
  type ContactsHatCandidateBlocked,
} from '@/lib/api/contacts-review'
import { invalidateContactsReview } from '@/lib/queries/contacts'
import { HAT_CANDIDATE_PAGE_SIZE, useHatCandidateReview } from './review-queries'
import { splitSourceName } from './review-model'
import styles from './review.module.css'

const STATUSES: ContactsHatCandidateStatus[] = ['pending', 'accepted', 'rejected', 'merged']

type Feedback = {
  tone: 'success' | 'danger' | 'info'
  text: string
  contactId?: string | null
  trashLink?: boolean
}

/**
 * The hat-scoped candidates SARA found in sent mail, reviewed here instead of one hat page at a
 * time. They are the same rows: Core reads them across every hat, and each decision goes back to
 * the hat owner's own endpoints, so nothing is duplicated and no second accept state exists.
 */
export function HatCandidateReview() {
  const t = useTranslations('crm.contactsV2.review2.hats')
  const tr = useTranslations('crm.contactsV2.review2')
  const ti = useTranslations('crm.contactsV2.index')
  const [status, setStatus] = useState<ContactsHatCandidateStatus>('pending')
  const [draft, setDraft] = useState('')
  const [q, setQ] = useState('')
  const [page, setPage] = useState(1)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQ(draft.trim())
      setPage(1)
    }, 300)
    return () => window.clearTimeout(timer)
  }, [draft])
  const query = useHatCandidateReview(status, q, page)
  const items = query.data?.items ?? []
  const total = query.data?.total ?? 0
  const shownPage = query.data?.page ?? page
  const pageSize = query.data?.page_size ?? HAT_CANDIDATE_PAGE_SIZE
  const from = items.length ? (shownPage - 1) * pageSize + 1 : 0
  const to = items.length ? from + items.length - 1 : 0
  const lastPage = Math.max(1, Math.ceil(total / pageSize))
  const loadingPage = query.isPlaceholderData && query.isFetching
  const hats = query.data?.hats ?? []

  return (
    <section aria-labelledby="review-hats-title">
      <h2 id="review-hats-title" className="sr-only">
        {tr('tabs.hats')}
      </h2>
      <p className={styles.intro}>{t('intro')}</p>
      {hats.length ? (
        <p className={`${styles.state} ${styles.summary}`}>
          {t('hatSummary', {
            hats: hats.length,
            names: hats.map((hat) => hat.name ?? t('unnamedHat')).join(', '),
          })}
        </p>
      ) : null}
      {feedback ? (
        <Alert className={styles.notice} density="compact" tone={feedback.tone} role="status">
          <div className={styles.noticeRow}>
            <span>{feedback.text}</span>
            {feedback.contactId ? (
              <Link
                className={styles.link}
                href={`/contacts/${encodeURIComponent(feedback.contactId)}`}
              >
                {t('openContact')}
              </Link>
            ) : null}
            {feedback.trashLink ? (
              <Link className={styles.link} href="/contacts?view=trash">
                {t('openTrash')}
              </Link>
            ) : null}
            <Button variant="ghost" size="sm" onClick={() => setFeedback(null)}>
              {tr('dismissNotice')}
            </Button>
          </div>
        </Alert>
      ) : null}
      <div className={styles.toolbar}>
        <SegmentedControl
          semantics="group"
          size="compact"
          narrow="scroll"
          label={t('statusLabel')}
          value={status}
          options={STATUSES.map((value) => ({ value, label: t(`status.${value}`) }))}
          onValueChange={(value) => {
            setStatus(value as ContactsHatCandidateStatus)
            setPage(1)
          }}
          onReselect={() => setPage(1)}
        />
        <div className={styles.search}>
          <SearchField
            value={draft}
            maxLength={200}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchLabel')}
            clearLabel={ti('clearSearch')}
            onChange={setDraft}
          />
        </div>
      </div>
      {query.isPending ? (
        <div className={styles.skeletons} role="status" aria-label={t('loading')}>
          <Skeleton size="lg" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      ) : query.isError ? (
        <Alert className={styles.notice} density="compact" tone="danger" role="alert">
          <div className={styles.noticeRow}>
            <span>
              {query.error instanceof ContactsReviewRequestError && query.error.status === 403
                ? tr('errors.forbidden')
                : t('loadFailed')}
            </span>
            <Button variant="neutral" size="sm" onClick={() => void query.refetch()}>
              {tr('retry')}
            </Button>
          </div>
        </Alert>
      ) : items.length === 0 && total > 0 ? (
        <>
          <StateNotice
            className={styles.empty}
            kind="empty"
            message={tr('pageEmpty', { page: shownPage, total })}
          />
          <div className={styles.pager}>
            <span>{tr('pageCount', { pages: lastPage })}</span>
            <div>
              <Button variant="neutral" size="sm" onClick={() => setPage(lastPage)}>
                {tr('toPage', { page: lastPage })}
              </Button>
            </div>
          </div>
        </>
      ) : items.length === 0 ? (
        <StateNotice
          className={styles.empty}
          kind={q ? 'filteredEmpty' : 'empty'}
          message={q ? t('emptySearch', { term: q }) : t(`empty.${status}`)}
        />
      ) : (
        <>
          {loadingPage ? (
            <p className={styles.state} role="status">
              {tr('loadingPage', { page })}
            </p>
          ) : null}
          <ul className={styles.rows} aria-busy={query.isFetching || undefined}>
            {items.map((item) => (
              <CandidateRow key={item.id} item={item} onFeedback={setFeedback} />
            ))}
          </ul>
          <div className={styles.pager}>
            <span>{tr('range', { from, to, total })}</span>
            {total > pageSize || shownPage > 1 ? (
              <div>
                <Button
                  variant="neutral"
                  size="sm"
                  disabled={page <= 1}
                  onClick={() => setPage((value) => Math.max(1, value - 1))}
                >
                  {tr('previous')}
                </Button>
                <Button
                  variant="neutral"
                  size="sm"
                  disabled={to >= total || loadingPage}
                  onClick={() => setPage((value) => value + 1)}
                >
                  {tr('next')}
                </Button>
              </div>
            ) : null}
          </div>
        </>
      )}
    </section>
  )
}

function CandidateRow({
  item,
  onFeedback,
}: {
  item: ContactsHatCandidate
  onFeedback: (feedback: Feedback) => void
}) {
  const t = useTranslations('crm.contactsV2.review2.hats')
  const te = useTranslations('crm.contactsV2.review2.errors')
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  // Core refused the acceptance because it cannot tell the name apart; it asks for one first.
  const [names, setNames] = useState<{ first: string; last: string } | null>(null)
  const parsed = item.name_parse

  function report(blocked: ContactsHatCandidateBlocked) {
    if (blocked.reason === 'low_name_confidence') {
      const fromParse = blocked.name_parse ?? parsed ?? null
      const guess = splitSourceName(item.display_name)
      setNames({
        first: fromParse?.first_name || guess.first,
        last: fromParse?.last_name || guess.last,
      })
      onFeedback({ tone: 'info', text: t('blocked.low_name_confidence', { name: item.email }) })
      return
    }
    if (blocked.reason === 'contact_in_trash') {
      onFeedback({
        tone: 'danger',
        text: te('contactInTrash', { address: blocked.email ?? item.email }),
        trashLink: true,
      })
      return
    }
    if (blocked.reason === 'address_suppressed') {
      onFeedback({
        tone: 'danger',
        text: t('blocked.address_suppressed', { address: blocked.email ?? item.email }),
      })
      return
    }
    // A reason this build does not know: Core's own sentence, never a guess.
    onFeedback({
      tone: 'danger',
      text: blocked.message || t('blocked.unknown', { reason: blocked.reason }),
    })
  }

  async function accept(rename?: { first: string; last: string }) {
    setBusy(true)
    try {
      if (rename) {
        await renameContactsHatCandidate(item.hat_id, item.id, {
          first_name: rename.first,
          last_name: rename.last,
        })
      }
      const result = await acceptContactsHatCandidates(item.hat_id, [item.id])
      await invalidateContactsReview(client)
      if (result.accepted_count > 0) {
        setNames(null)
        onFeedback({
          tone: 'success',
          text: t('done.accepted', { address: item.email }),
          contactId: result.accepted[0]?.contact_id ?? null,
        })
        return
      }
      if (result.blocked[0]) return report(result.blocked[0])
      if (result.errors[0]) {
        onFeedback({ tone: 'danger', text: result.errors[0].message || te('saveFailed') })
        return
      }
      onFeedback({ tone: 'danger', text: te('saveFailed') })
    } catch (error) {
      onFeedback({ tone: 'danger', text: errorText(error, te) })
    } finally {
      setBusy(false)
    }
  }

  async function ignore() {
    setBusy(true)
    try {
      await rejectContactsHatCandidates(item.hat_id, [item.id])
      await invalidateContactsReview(client)
      onFeedback({ tone: 'success', text: t('done.ignored', { address: item.email }) })
    } catch (error) {
      onFeedback({ tone: 'danger', text: errorText(error, te) })
    } finally {
      setBusy(false)
    }
  }

  const sub = [
    item.display_name ? t('nameFromMail', { name: item.display_name }) : t('noNameFromMail'),
    item.company_name,
    t('hatName', { hat: item.hat_name ?? t('unnamedHat') }),
    t('volume', { sent: item.outbound_count, received: item.inbound_count }),
    item.own_mailbox ? null : t('otherMailbox'),
  ].filter(Boolean)

  return (
    <li className={styles.row}>
      <div className={styles.rowMain}>
        <div className={styles.identity}>
          <Avatar decorative size="sm" name={(item.display_name || item.email).charAt(0)} />
          <div className={styles.nameBlock}>
            <span className={styles.primaryLine}>{item.email}</span>
            <span className={styles.subLine} title={sub.join(' · ')}>
              {sub.join(' · ')}
            </span>
            {item.contact ? (
              <span className={styles.subLine}>
                {item.contact.state === 'active' ? (
                  <>
                    {t(item.status === 'pending' ? 'linksExisting' : 'belongsTo', {
                      name: item.contact.display_name ?? t('unnamedContact'),
                    })}{' '}
                    <Link
                      className={styles.link}
                      href={`/contacts/${encodeURIComponent(item.contact.id)}`}
                    >
                      {t('openContact')}
                    </Link>
                  </>
                ) : (
                  <>
                    {t('contactInTrash')}{' '}
                    <Link className={styles.link} href="/contacts?view=trash">
                      {t('openTrash')}
                    </Link>
                  </>
                )}
              </span>
            ) : null}
            {item.status === 'pending' && parsed?.requires_review ? (
              <span className={styles.subLine}>{t('needsName')}</span>
            ) : null}
          </div>
        </div>
        <div className={styles.actions} aria-label={t('actionsFor', { address: item.email })}>
          {item.status === 'pending' || item.status === 'rejected' ? (
            <Button
              variant="neutral"
              size="sm"
              leadingIcon="action.create"
              disabled={busy}
              aria-expanded={names ? true : undefined}
              onClick={() => void accept()}
            >
              {busy ? t('saving') : t('accept')}
            </Button>
          ) : null}
          {item.status === 'pending' ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              title={t('ignoreTitle')}
              onClick={() => void ignore()}
            >
              {t('ignore')}
            </Button>
          ) : null}
        </div>
      </div>
      {names ? (
        <form
          className={styles.editor}
          onSubmit={(event) => {
            event.preventDefault()
            if (!names.first.trim() || !names.last.trim()) return
            void accept(names)
          }}
        >
          <div className={styles.field}>
            <Field label={t('firstName')}>
              <Input
                size="sm"
                value={names.first}
                maxLength={120}
                autoFocus
                aria-label={t('firstNameFor', { address: item.email })}
                onChange={(event) =>
                  setNames((value) => ({
                    ...(value ?? { first: '', last: '' }),
                    first: event.target.value,
                  }))
                }
              />
            </Field>
          </div>
          <div className={styles.field}>
            <Field label={t('lastName')}>
              <Input
                size="sm"
                value={names.last}
                maxLength={120}
                aria-label={t('lastNameFor', { address: item.email })}
                onChange={(event) =>
                  setNames((value) => ({
                    ...(value ?? { first: '', last: '' }),
                    last: event.target.value,
                  }))
                }
              />
            </Field>
          </div>
          <Button
            size="sm"
            besideField
            type="submit"
            disabled={busy || !names.first.trim() || !names.last.trim()}
          >
            {busy ? t('saving') : t('saveNameAndAccept')}
          </Button>
          <Button variant="ghost" size="sm" besideField onClick={() => setNames(null)}>
            {t('cancel')}
          </Button>
        </form>
      ) : null}
    </li>
  )
}

/** Core's refusals, as the sentence each one earns. */
function errorText(error: unknown, te: (key: string, values?: Record<string, string>) => string) {
  if (error instanceof ContactsReviewRequestError) {
    if (error.status === 403) return te('forbidden')
    if (error.status === 401) return te('signedOut')
    if (error.status === 409 && error.code === 'CANDIDATE_NEEDS_REVIEW')
      return error.detail ?? te('nameRequired')
    if (error.status === 404) return te('notFound')
    if (error.detail) return error.detail
  }
  return te('saveFailed')
}
