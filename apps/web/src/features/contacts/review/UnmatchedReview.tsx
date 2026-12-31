'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { useQueryClient } from '@tanstack/react-query'
import {
  Alert,
  AlertDialog,
  AlertDialogContent,
  Avatar,
  Button,
  Card,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Field,
  Input,
  SearchField,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
} from '@/design-system'
import { generateContactEmailImportCandidates } from '@/lib/api/contact-email-import'
import {
  ContactsReviewRequestError,
  decideContactsUnmatchedReview,
  type ContactsUnmatchedClassification,
  type ContactsUnmatchedDecision,
  type ContactsUnmatchedReviewItem,
  type ContactsUnmatchedStatus,
} from '@/lib/api/contacts-review'
import { invalidateContactsReview } from '@/lib/queries/contacts'
import { ContactPicker } from './ContactPicker'
import {
  UNMATCHED_PAGE_SIZE,
  useContactSummaries,
  useEmailImportSummary,
  useUnmatchedReview,
  type ReviewContactOption,
} from './review-queries'
import { splitSourceName } from './review-model'
import styles from './review.module.css'

const STATUSES: ContactsUnmatchedStatus[] = ['pending', 'ignored', 'classified', 'linked']
const CLASSIFICATIONS: Array<Exclude<ContactsUnmatchedClassification, 'person'>> = [
  'company_mailbox',
  'system_sender',
  'other_non_person',
]
const GENERATE_LIMITS = [100, 250, 500, 1000] as const

type Feedback = {
  tone: 'success' | 'danger' | 'info'
  text: string
  contactId?: string | null
  /** The action Core offers for this refusal: a trashed contact is restored from the trash. */
  trashLink?: boolean
}

function errorKey(error: unknown): string {
  if (error instanceof ContactsReviewRequestError) {
    // Core's lifecycle refusals (`deletedAddressError` in services/contacts/lifecycle): the
    // address belongs to a contact in the trash, or to one deleted permanently.
    if (error.code === 'CONTACT_IN_TRASH') return 'contactInTrash'
    if (error.code === 'ADDRESS_SUPPRESSED') return 'addressOfDeleted'
    if (error.status === 409 && /already linked/i.test(error.detail ?? '')) return 'alreadyLinked'
    if (error.status === 409 && /suppressed/i.test(error.detail ?? '')) return 'suppressed'
    if (error.status === 409) return 'changed'
    if (error.status === 422) return 'nameRequired'
    if (error.status === 404) return 'notFound'
    if (error.status === 403) return 'forbidden'
    if (error.status === 401) return 'signedOut'
  }
  return 'saveFailed'
}

/** Re-run Core's candidate generation from mail. A write, so it always goes through a confirm. */
function GenerateCandidates({ onDone }: { onDone: (feedback: Feedback) => void }) {
  const t = useTranslations('crm.contactsV2.review2.generate')
  const format = useFormatter()
  const client = useQueryClient()
  const summary = useEmailImportSummary()
  const [open, setOpen] = useState(false)
  const [limit, setLimit] = useState<(typeof GENERATE_LIMITS)[number]>(250)
  const [busy, setBusy] = useState(false)

  async function run() {
    setBusy(true)
    try {
      const result = await generateContactEmailImportCandidates(limit)
      await invalidateContactsReview(client)
      onDone({
        tone: 'success',
        text: t('done', { created: result.created, updated: result.updated }),
      })
    } catch {
      onDone({ tone: 'danger', text: t('failed') })
    } finally {
      setBusy(false)
      setOpen(false)
    }
  }

  const unlinked = summary.data?.unlinked_participant_emails
  return (
    <Card className={styles.panel} size="sm">
      <div className={styles.panelRow}>
        <p className={styles.panelText}>
          {typeof unlinked === 'number'
            ? t.rich('summary', {
                count: unlinked,
                formatted: format.number(unlinked),
                strong: (chunks) => <strong>{chunks}</strong>,
              })
            : summary.isError
              ? t('summaryUnavailable')
              : t('summaryLoading')}{' '}
          {t('explain')}
        </p>
        <AlertDialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="action.refresh"
            onClick={() => setOpen(true)}
          >
            {t('open')}
          </Button>
          <AlertDialogContent
            title={t('confirmTitle')}
            verb={t('confirmVerb')}
            target={t('confirmTarget', { limit })}
            consequence={t('confirmConsequence')}
            cancelLabel={t('cancel')}
            confirmLabel={busy ? t('running') : t('confirm')}
            confirmDisabled={busy}
            onConfirm={(event) => {
              event.preventDefault()
              void run()
            }}
          >
            <div className={styles.dialogExtra}>
              <Select
                value={String(limit)}
                disabled={busy}
                onValueChange={(value) =>
                  setLimit(Number(value) as (typeof GENERATE_LIMITS)[number])
                }
              >
                <Field className={styles.fill} label={t('limitLabel')}>
                  <SelectTrigger fill>
                    <SelectValue />
                  </SelectTrigger>
                </Field>
                <SelectContent>
                  {GENERATE_LIMITS.map((value) => (
                    <SelectItem key={value} value={String(value)}>
                      {t('limitOption', { limit: value })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </Card>
  )
}

function LinkedContact({ id }: { id: string }) {
  const t = useTranslations('crm.contactsV2.review2.unmatched')
  const summary = useContactSummaries([id]).get(id)
  return (
    <Link className={styles.link} href={`/contacts/${encodeURIComponent(id)}`}>
      {summary?.name
        ? t('linkedTo', { name: summary.name })
        : summary?.settled
          ? t('linkedToUnknown')
          : t('linkedLoading')}
    </Link>
  )
}

function AddressRow({
  item,
  onFeedback,
}: {
  item: ContactsUnmatchedReviewItem
  onFeedback: (feedback: Feedback) => void
}) {
  const t = useTranslations('crm.contactsV2.review2.unmatched')
  const te = useTranslations('crm.contactsV2.review2.errors')
  const client = useQueryClient()
  const [mode, setMode] = useState<'create' | 'link' | null>(null)
  const [names, setNames] = useState({ first: '', last: '' })
  const [target, setTarget] = useState<ReviewContactOption | null>(null)
  const [busy, setBusy] = useState(false)
  // Core refused a create because the address belonged to a permanently deleted contact; it
  // creates one only on this separate confirmation (`recreate_deleted`).
  const [recreate, setRecreate] = useState(false)
  const can = (action: ContactsUnmatchedDecision) => item.available_actions.includes(action)
  // Core counts the evidence; this page states its number. Adding the rows up here would be a
  // second, unverifiable total beside Core's (C070). The fallback covers only a Core older than
  // this change.
  const threads =
    item.evidence_count?.value ??
    item.source_refs.reduce((sum, source) => sum + source.thread_count, 0)
  const messages =
    item.evidence_messages?.value ??
    item.source_refs.reduce((sum, source) => sum + source.message_count, 0)
  const sourceName = item.display_name_from_source?.trim()

  const evidence = [
    sourceName ? t('sourceName', { name: sourceName }) : t('noSourceName'),
    threads || messages ? t('evidence', { threads, messages }) : null,
  ]
    .filter(Boolean)
    .join(' · ')

  async function decide(
    decision: ContactsUnmatchedDecision,
    extra: {
      contact_id?: string
      classification?: Exclude<ContactsUnmatchedClassification, 'person'>
      first_name?: string
      last_name?: string
      recreate_deleted?: boolean
    } = {}
  ) {
    setBusy(true)
    try {
      const result = await decideContactsUnmatchedReview(item.address_ref, {
        request_id: crypto.randomUUID(),
        expected_version: item.version,
        decision,
        ...extra,
      })
      setMode(null)
      setTarget(null)
      setRecreate(false)
      onFeedback({
        tone: 'success',
        text: t(`done.${decision}`, { address: item.address, name: target?.name ?? '' }),
        contactId: result.contact_id,
      })
      await invalidateContactsReview(client)
    } catch (error) {
      const code = errorKey(error)
      // Linking to a trashed contact and creating for a trashed contact's address differ.
      const key = code === 'contactInTrash' && decision === 'link' ? 'linkTargetInTrash' : code
      if (key === 'addressOfDeleted' && decision === 'create') {
        // Keep the names; the row now asks for the explicit confirmation Core requires.
        setRecreate(true)
        return
      }
      onFeedback({
        tone: 'danger',
        text: te(key, { address: item.address }),
        trashLink: code === 'contactInTrash',
      })
      // A version conflict means the row on screen is stale; show Core's current state.
      if (error instanceof ContactsReviewRequestError && error.status === 409)
        await invalidateContactsReview(client)
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className={styles.row}>
      <div className={styles.rowMain}>
        <div className={styles.identity}>
          <Avatar decorative size="sm" name={(sourceName || item.address).charAt(0)} />
          <div className={styles.nameBlock}>
            <span className={styles.primaryLine}>{item.address}</span>
            <span className={styles.subLine} title={evidence}>
              {evidence}
            </span>
          </div>
        </div>
        <div className={styles.actions} aria-label={t('actionsFor', { address: item.address })}>
          {item.contact_id &&
          (item.disposition === 'linked' || item.disposition === 'created_contact') ? (
            <LinkedContact id={item.contact_id} />
          ) : null}
          {item.disposition === 'classified' && item.classification ? (
            <span className={styles.state}>{t(`classification.${item.classification}`)}</span>
          ) : null}
          {can('create') ? (
            <Button
              variant="neutral"
              size="sm"
              leadingIcon="action.create"
              aria-expanded={mode === 'create'}
              disabled={busy}
              onClick={() => {
                if (mode !== 'create') setNames(splitSourceName(item.display_name_from_source))
                setMode(mode === 'create' ? null : 'create')
              }}
            >
              {t('create')}
            </Button>
          ) : null}
          {can('link') ? (
            <Button
              variant="neutral"
              size="sm"
              aria-expanded={mode === 'link'}
              disabled={busy}
              onClick={() => {
                setTarget(null)
                setMode(mode === 'link' ? null : 'link')
              }}
            >
              {t('link')}
            </Button>
          ) : null}
          {can('classify') ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="sm" disabled={busy}>
                  {t('notHuman')}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" collisionPadding={16}>
                {CLASSIFICATIONS.map((classification) => (
                  <DropdownMenuItem
                    key={classification}
                    onSelect={() => void decide('classify', { classification })}
                  >
                    {t(`classification.${classification}`)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {can('ignore') ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              title={t('ignoreTitle')}
              onClick={() => void decide('ignore')}
            >
              {t('ignore')}
            </Button>
          ) : null}
          {can('reopen') ? (
            <Button
              variant="neutral"
              size="sm"
              disabled={busy}
              onClick={() => void decide('reopen')}
            >
              {t('reopen')}
            </Button>
          ) : null}
        </div>
      </div>
      {mode === 'create' ? (
        <form
          className={styles.editor}
          onSubmit={(event) => {
            event.preventDefault()
            if (!names.first.trim() || !names.last.trim()) return
            void decide('create', { first_name: names.first, last_name: names.last })
          }}
        >
          <div className={styles.field}>
            <Field label={t('firstName')}>
              <Input
                size="sm"
                value={names.first}
                maxLength={160}
                autoFocus
                aria-label={t('firstNameFor', { address: item.address })}
                onChange={(event) => setNames((value) => ({ ...value, first: event.target.value }))}
              />
            </Field>
          </div>
          <div className={styles.field}>
            <Field label={t('lastName')}>
              <Input
                size="sm"
                value={names.last}
                maxLength={160}
                aria-label={t('lastNameFor', { address: item.address })}
                onChange={(event) => setNames((value) => ({ ...value, last: event.target.value }))}
              />
            </Field>
          </div>
          {recreate ? (
            <Alert className={styles.editorNotice} density="compact" tone="info" role="alert">
              <span>{te('addressOfDeleted', { address: item.address })}</span>
            </Alert>
          ) : null}
          <Button
            size="sm"
            besideField
            type={recreate ? 'button' : 'submit'}
            disabled={busy || !names.first.trim() || !names.last.trim()}
            onClick={
              recreate
                ? () =>
                    void decide('create', {
                      first_name: names.first,
                      last_name: names.last,
                      recreate_deleted: true,
                    })
                : undefined
            }
          >
            {busy ? t('saving') : recreate ? t('recreateConfirm') : t('createConfirm')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            besideField
            onClick={() => {
              setMode(null)
              setRecreate(false)
            }}
          >
            {t('cancel')}
          </Button>
        </form>
      ) : null}
      {mode === 'link' ? (
        <div className={styles.editor} data-align="top">
          {target ? (
            <>
              <span className={styles.chosen}>
                <span>
                  {target.name}
                  {target.email ? ` · ${target.email}` : ''}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  besideField
                  iconOnly
                  icon="action.close"
                  aria-label={t('changeTarget')}
                  onClick={() => setTarget(null)}
                />
              </span>
              <Button
                size="sm"
                besideField
                disabled={busy}
                onClick={() => void decide('link', { contact_id: target.id })}
              >
                {busy ? t('saving') : t('linkConfirm', { name: target.name })}
              </Button>
            </>
          ) : (
            <ContactPicker
              label={t('linkSearch', { address: item.address })}
              autoFocus
              onPick={setTarget}
            />
          )}
          <Button variant="ghost" size="sm" besideField onClick={() => setMode(null)}>
            {t('cancel')}
          </Button>
        </div>
      ) : null}
    </li>
  )
}

export function UnmatchedReview() {
  const t = useTranslations('crm.contactsV2.review2.unmatched')
  const tr = useTranslations('crm.contactsV2.review2')
  const ti = useTranslations('crm.contactsV2.index')
  const [status, setStatus] = useState<ContactsUnmatchedStatus>('pending')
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
  const query = useUnmatchedReview(status, q, page)
  const items = query.data?.items ?? []
  const total = query.data?.total ?? 0
  // The range describes the rows on screen: while the next page loads, those are Core's last answer.
  const shownPage = query.data?.page ?? page
  const pageSize = query.data?.page_size ?? UNMATCHED_PAGE_SIZE
  const from = items.length ? (shownPage - 1) * pageSize + 1 : 0
  const to = items.length ? from + items.length - 1 : 0
  const lastPage = Math.max(1, Math.ceil(total / pageSize))
  const loadingPage = query.isPlaceholderData && query.isFetching

  return (
    <section aria-labelledby="review-unmatched-title">
      <h2 id="review-unmatched-title" className="sr-only">
        {tr('tabs.unmatched')}
      </h2>
      <p className={styles.intro}>{t('intro')}</p>
      <GenerateCandidates onDone={setFeedback} />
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
            setStatus(value as ContactsUnmatchedStatus)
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
        // A later page emptied (decisions elsewhere shrank the list): the rest is still there.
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
              <AddressRow key={item.address_ref} item={item} onFeedback={setFeedback} />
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
