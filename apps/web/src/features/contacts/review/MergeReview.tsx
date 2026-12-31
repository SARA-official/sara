'use client'

import Link from 'next/link'
import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useQueryClient } from '@tanstack/react-query'
import {
  Alert,
  AlertDialog,
  AlertDialogContent,
  Avatar,
  Badge,
  Button,
  Card,
  Field,
  Input,
  RadioGroup,
  RadioGroupItem,
  Skeleton,
  StateNotice,
} from '@/design-system'
import {
  ContactsV2HttpError,
  decideContactsDuplicate,
  type ContactsDuplicateGroup,
} from '@/lib/api/contacts'
import {
  ContactsReviewRequestError,
  confirmContactsMergeReview,
  previewContactsMergeReview,
  type ContactsMergeFieldPath,
  type ContactsMergePreviewRead,
} from '@/lib/api/contacts-review'
import { invalidateContactsReview } from '@/lib/queries/contacts'
import { ContactPicker } from './ContactPicker'
import {
  DUPLICATES_PAGE_SIZE,
  invalidateReviewNames,
  useContactSummaries,
  useDuplicateReview,
  type ReviewContactSummary,
} from './review-queries'
import {
  defaultFieldChoices,
  formatMergeValue,
  mergeCarryOver,
  mergeContactName,
  orderedConflicts,
  shortContactRef,
  unresolvedConflicts,
} from './review-model'
import styles from './review.module.css'

/** Core's list route adds `conflicts` (e.g. `name_mismatch`) and coverage the older type omits. */
type DuplicateGroup = ContactsDuplicateGroup & { conflicts?: string[] }
type ContactSummary = {
  id: string
  name: string | null
  email: string | null
  settled: boolean
  unavailable?: boolean
}
type Feedback = { tone: 'success' | 'danger'; text: string; contactId?: string }

function contactLabel(
  contact: ContactSummary | undefined,
  id: string,
  t: (key: string, values?: Record<string, string>) => string
) {
  if (contact?.name) return contact.name
  return contact?.settled ? t('unknownContact', { ref: shortContactRef(id) }) : t('loadingName')
}

function ContactTile({
  id,
  contact,
  kept,
}: {
  id: string
  contact: ContactSummary | undefined
  kept?: boolean
}) {
  const t = useTranslations('crm.contactsV2.review2.merge')
  const label = contactLabel(contact, id, t)
  // "No email address" only when Core returned the record without one; while it loads the name
  // line already says so, and a failed read is unknown, not empty.
  const contactLine = contact?.email
    ? contact.email
    : !contact?.settled
      ? null
      : contact.unavailable
        ? t('detailUnavailable')
        : t('noEmail')
  return (
    <Card size="xs">
      <div className={styles.contact}>
        <Avatar decorative size="sm" name={contact?.name?.charAt(0)} />
        <div className={styles.nameBlock}>
          <span className={styles.primaryLine}>{label}</span>
          {contactLine ? <span className={styles.subLine}>{contactLine}</span> : null}
        </div>
        {kept ? (
          <Badge icon={false} size="xs" tone="success">
            {t('keptTag')}
          </Badge>
        ) : null}
        <Link
          className={styles.link}
          href={`/contacts/${encodeURIComponent(id)}`}
          aria-label={t('openContactNamed', { name: label })}
        >
          {t('open')}
        </Link>
      </div>
    </Card>
  )
}

function previewErrorKey(error: unknown): string {
  if (error instanceof ContactsReviewRequestError) {
    // Core never merges a contact that is in the trash (merge/preview.ts `in_trash`).
    if (error.code === 'in_trash') return 'mergeInTrash'
    if (error.status === 409 && error.code === 'stale_preview') return 'listChanged'
    if (error.status === 409) return 'alreadyMerged'
    if (error.status === 404) return 'notFound'
    if (error.status === 403) return 'forbidden'
    if (error.status === 400) return 'invalid'
    if (error.status === 503) return 'unavailable'
  }
  return 'previewFailed'
}

function confirmErrorKey(error: unknown): string {
  if (error instanceof ContactsReviewRequestError) {
    if (error.code === 'in_trash') return 'mergeInTrash'
    if (error.status === 409) return 'mergeChanged'
    if (error.status === 403) return 'forbidden'
    if (error.status === 404) return 'notFound'
    if (error.status === 503) return 'unavailable'
  }
  return 'mergeFailed'
}

const FORMALITY = new Set(['du', 'Sie', 'unknown'])
const GENDER = new Set(['male', 'female', 'non-binary', 'other', 'unknown'])

function useValueFormatter() {
  const t = useTranslations('crm.contactsV2.review2.merge')
  const locale = useLocale()
  return (field: ContactsMergeFieldPath, value: unknown): string => {
    const text = formatMergeValue(value)
    if (field === 'formality' && FORMALITY.has(text)) return t(`formality.${text}`)
    if (field === 'gender' && GENDER.has(text)) return t(`gender.${text.replace('-', '_')}`)
    if (field === 'preferred_language' && /^[a-z]{2,3}(-[A-Za-z]{2})?$/.test(text)) {
      try {
        return new Intl.DisplayNames([locale], { type: 'language' }).of(text) ?? text
      } catch {
        return text
      }
    }
    return text
  }
}

/**
 * Keep one contact, choose the surviving value for every field where the two disagree, then
 * confirm. Core recomputes the plan at confirm time and refuses if anything moved since the preview.
 */
export function MergeWorkbench({
  ids,
  contacts,
  expectedVersions,
  onCancel,
  onMerged,
}: {
  ids: [string, string]
  contacts: Map<string, ContactSummary>
  expectedVersions?: Record<string, number>
  onCancel: () => void
  onMerged: (targetId: string, name: string) => void
}) {
  const t = useTranslations('crm.contactsV2.review2.merge')
  const te = useTranslations('crm.contactsV2.review2.errors')
  const client = useQueryClient()
  const formatValue = useValueFormatter()
  const [keepId, setKeepId] = useState<string | null>(null)
  const [preview, setPreview] = useState<ContactsMergePreviewRead | null>(null)
  const [choices, setChoices] = useState<Partial<Record<ContactsMergeFieldPath, string>>>({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [useListVersions, setUseListVersions] = useState(true)

  async function load(nextKeep: string, withListVersions = useListVersions) {
    setKeepId(nextKeep)
    setPreview(null)
    setError(null)
    setLoading(true)
    try {
      const next = await previewContactsMergeReview({
        target_contact_id: nextKeep,
        source_contact_ids: ids.filter((id) => id !== nextKeep),
        expected_versions: withListVersions ? expectedVersions : undefined,
      })
      setPreview(next)
      setChoices(defaultFieldChoices(next))
    } catch (nextError) {
      setError(previewErrorKey(nextError))
    } finally {
      setLoading(false)
    }
  }

  const names = new Map<string, string>()
  if (preview) {
    for (const contact of [preview.target_contact, ...preview.source_contacts])
      names.set(
        contact.id,
        mergeContactName(contact) || contactLabel(contacts.get(contact.id), contact.id, t)
      )
  }
  const nameOf = (id: string) => names.get(id) ?? contactLabel(contacts.get(id), id, t)
  const sourceId = keepId ? ids.find((id) => id !== keepId)! : null
  const conflicts = preview ? orderedConflicts(preview) : []
  const open = preview ? unresolvedConflicts(preview, choices) : []
  const carry = preview ? mergeCarryOver(preview) : null

  async function confirm() {
    if (!preview || !keepId || !sourceId) return
    if (Date.parse(preview.expires_at) <= Date.now()) {
      setConfirmOpen(false)
      setError('expired')
      return
    }
    setBusy(true)
    try {
      const result = await confirmContactsMergeReview({
        preview,
        field_decisions: choices,
        // A failed confirm is stored under its id; every attempt gets its own.
        request_id: crypto.randomUUID(),
      })
      setConfirmOpen(false)
      await Promise.all([invalidateContactsReview(client), invalidateReviewNames(client, ids)])
      onMerged(result.merged_into_contact_id, nameOf(keepId))
    } catch (nextError) {
      setConfirmOpen(false)
      setError(confirmErrorKey(nextError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.workbench}>
      <p className={styles.stepTitle} id={`keep-${ids.join('-')}`}>
        {t('keepQuestion')}
      </p>
      <RadioGroup
        className={styles.choices}
        aria-labelledby={`keep-${ids.join('-')}`}
        value={keepId ?? ''}
        disabled={loading || busy}
      >
        {ids.map((id) => (
          <label
            key={id}
            className={styles.choice}
            onKeyDown={(event) => {
              // A radio answers Space and arrows only; this choice has always answered Enter too.
              if (event.key === 'Enter' && !event.repeat && !loading && !busy) void load(id)
            }}
          >
            {/* onClick, not onValueChange: picking the same contact again reloads its preview. */}
            <RadioGroupItem value={id} onClick={() => void load(id)} />
            <span className={styles.choiceText}>
              <span className={styles.choiceValue}>{nameOf(id)}</span>
              <span className={styles.choiceOwner}>
                {keepId === id ? t('keepThis') : (contacts.get(id)?.email ?? t('keepPick'))}
              </span>
            </span>
          </label>
        ))}
      </RadioGroup>

      {loading ? (
        <div className={styles.skeletons} role="status" aria-label={t('previewLoading')}>
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      ) : null}

      {error ? (
        <Alert className={styles.inlineNotice} density="compact" tone="danger" role="alert">
          <div className={styles.noticeRow}>
            <span>{te(error)}</span>
            {keepId &&
            (error === 'listChanged' || error === 'expired' || error === 'mergeChanged') ? (
              <Button
                variant="neutral"
                size="sm"
                onClick={() => {
                  setUseListVersions(false)
                  void invalidateContactsReview(client)
                  void load(keepId, false)
                }}
              >
                {t('reloadPreview')}
              </Button>
            ) : null}
          </div>
        </Alert>
      ) : null}

      {preview && keepId && sourceId ? (
        <>
          {conflicts.length ? (
            <>
              <p className={styles.stepTitle}>{t('conflictsTitle', { count: conflicts.length })}</p>
              {conflicts.map((conflict) => (
                <fieldset key={conflict.field} className={styles.conflict}>
                  <legend>{t(`fields.${conflict.field.replace('.', '_')}`)}</legend>
                  <RadioGroup
                    className={styles.choices}
                    aria-label={t(`fields.${conflict.field.replace('.', '_')}`)}
                    value={choices[conflict.field] ?? ''}
                    onValueChange={(contactId) =>
                      setChoices((value) => ({ ...value, [conflict.field]: contactId }))
                    }
                  >
                    {conflict.values.map((entry) => (
                      <label key={entry.contact_id} className={styles.choice}>
                        <RadioGroupItem value={entry.contact_id} />
                        <span className={styles.choiceText}>
                          <span className={styles.choiceValue}>
                            {formatValue(conflict.field, entry.value)}
                          </span>
                          <span className={styles.choiceOwner}>
                            {t('valueFrom', { name: nameOf(entry.contact_id) })}
                          </span>
                        </span>
                      </label>
                    ))}
                  </RadioGroup>
                </fieldset>
              ))}
            </>
          ) : (
            <p className={styles.state}>{t('noConflicts')}</p>
          )}
          {carry ? (
            <ul className={styles.facts} aria-label={t('factsLabel')}>
              <li>{t('factFill')}</li>
              {carry.channels || carry.labels || carry.relationships ? (
                <li>
                  {t('factCarry', {
                    channels: carry.channels,
                    labels: carry.labels,
                    relationships: carry.relationships,
                  })}
                </li>
              ) : null}
              <li>{t('factRedirect', { source: nameOf(sourceId), target: nameOf(keepId) })}</li>
            </ul>
          ) : null}
          <div className={styles.cardFoot}>
            <span className={styles.state} role="status">
              {open.length ? t('unresolved', { count: open.length }) : t('readyToMerge')}
            </span>
            <div className={styles.actions}>
              <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
                {t('cancel')}
              </Button>
              <AlertDialog
                open={confirmOpen}
                onOpenChange={(next) => !busy && setConfirmOpen(next)}
              >
                <Button
                  size="sm"
                  leadingIcon="action.merge"
                  disabled={open.length > 0 || busy}
                  onClick={() => setConfirmOpen(true)}
                >
                  {t('merge')}
                </Button>
                <AlertDialogContent
                  title={t('confirmTitle', { source: nameOf(sourceId), target: nameOf(keepId) })}
                  verb={t('confirmVerb')}
                  target={t('confirmTarget', { source: nameOf(sourceId), target: nameOf(keepId) })}
                  consequence={t('confirmConsequence')}
                  cancelLabel={t('cancel')}
                  confirmLabel={busy ? t('merging') : t('confirm')}
                  confirmDisabled={busy}
                  onConfirm={(event) => {
                    event.preventDefault()
                    void confirm()
                  }}
                />
              </AlertDialog>
            </div>
          </div>
        </>
      ) : !loading && !keepId ? (
        <div className={styles.cardFoot}>
          <span className={styles.state}>{t('keepHint')}</span>
          <Button variant="ghost" size="sm" onClick={onCancel}>
            {t('cancel')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function DismissForm({
  group,
  onDone,
  onCancel,
}: {
  group: DuplicateGroup
  onDone: (feedback: Feedback) => void
  onCancel: () => void
}) {
  const t = useTranslations('crm.contactsV2.review2.merge')
  const te = useTranslations('crm.contactsV2.review2.errors')
  const client = useQueryClient()
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const presets = [t('presets.differentHumans'), t('presets.sharedMailbox'), t('presets.sameRole')]

  async function submit() {
    const trimmed = reason.trim()
    if (!trimmed) return
    setBusy(true)
    setError(null)
    try {
      await decideContactsDuplicate({
        contact_ids: group.contact_ids,
        input_fingerprint: group.input_fingerprint,
        expected_version: group.decision_version,
        action: 'dismiss',
        reason: trimmed,
      })
      onDone({ tone: 'success', text: t('dismissed') })
      await invalidateContactsReview(client)
    } catch (nextError) {
      setError(
        nextError instanceof ContactsV2HttpError && nextError.status === 409
          ? 'groupChanged'
          : nextError instanceof ContactsV2HttpError && nextError.status === 403
            ? 'forbidden'
            : 'saveFailed'
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className={styles.workbench}
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <div className={styles.chips} role="group" aria-label={t('presetsLabel')}>
        {presets.map((preset) => (
          <Button
            key={preset}
            variant="neutral"
            size="xs"
            shape="pill"
            onClick={() => setReason(preset)}
          >
            {preset}
          </Button>
        ))}
      </div>
      <div className={styles.inlineForm}>
        <div className={styles.field}>
          <Field label={t('dismissReason')}>
            <Input
              size="sm"
              value={reason}
              maxLength={500}
              autoFocus
              placeholder={t('dismissPlaceholder')}
              onChange={(event) => setReason(event.target.value)}
            />
          </Field>
        </div>
        <Button size="sm" besideField type="submit" disabled={busy || !reason.trim()}>
          {busy ? t('saving') : t('dismissConfirm')}
        </Button>
        <Button variant="ghost" size="sm" besideField onClick={onCancel}>
          {t('cancel')}
        </Button>
      </div>
      {error ? (
        <Alert className={styles.inlineNotice} density="compact" tone="danger" role="alert">
          <span>{te(error)}</span>
        </Alert>
      ) : null}
    </form>
  )
}

function DuplicateCard({
  group,
  contacts,
  onFeedback,
}: {
  group: DuplicateGroup
  contacts: Map<string, ContactSummary>
  onFeedback: (feedback: Feedback) => void
}) {
  const t = useTranslations('crm.contactsV2.review2.merge')
  const te = useTranslations('crm.contactsV2.review2.errors')
  const client = useQueryClient()
  const [mode, setMode] = useState<'merge' | 'dismiss' | null>(null)
  const [busy, setBusy] = useState(false)
  const kinds = [...new Set(group.evidence.map((item) => item.kind))]
  const dismissed = group.status === 'dismissed'

  async function reopen() {
    setBusy(true)
    try {
      await decideContactsDuplicate({
        contact_ids: group.contact_ids,
        input_fingerprint: group.input_fingerprint,
        expected_version: group.decision_version,
        action: 'reopen',
      })
      await invalidateContactsReview(client)
    } catch (error) {
      onFeedback({
        tone: 'danger',
        text: te(
          error instanceof ContactsV2HttpError && error.status === 409
            ? 'groupChanged'
            : 'saveFailed'
        ),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card
      role="article"
      size="sm"
      aria-label={t('cardLabel', {
        a: contactLabel(contacts.get(group.contact_ids[0]), group.contact_ids[0], t),
        b: contactLabel(contacts.get(group.contact_ids[1]), group.contact_ids[1], t),
      })}
    >
      <div className={styles.cardHead}>
        <Badge icon={false} size="xs" tone={group.confidence === 'high' ? 'success' : 'neutral'}>
          {t(`confidence.${group.confidence}`)}
        </Badge>
        <span>
          {kinds
            .map((kind) =>
              kind === 'verified_channel' || kind === 'external_source' || kind === 'shared_address'
                ? t(`evidence.${kind}`)
                : t('evidence.other')
            )
            .join(' · ')}
        </span>
        {group.conflicts?.includes('name_mismatch') ? (
          <Badge icon={false} size="xs" tone="warning">
            {t('nameMismatch')}
          </Badge>
        ) : null}
      </div>
      <div className={styles.pair}>
        {group.contact_ids.map((id) => (
          <ContactTile key={id} id={id} contact={contacts.get(id)} />
        ))}
      </div>
      {mode === 'merge' ? (
        <MergeWorkbench
          ids={group.contact_ids}
          contacts={contacts}
          expectedVersions={group.versions}
          onCancel={() => setMode(null)}
          onMerged={(targetId, name) => {
            setMode(null)
            onFeedback({ tone: 'success', text: t('merged', { name }), contactId: targetId })
          }}
        />
      ) : mode === 'dismiss' ? (
        <DismissForm group={group} onDone={onFeedback} onCancel={() => setMode(null)} />
      ) : (
        <div className={styles.cardFoot}>
          <span className={styles.state}>
            {dismissed
              ? group.review_reason
                ? t('dismissedWith', { reason: group.review_reason })
                : t('dismissedPlain')
              : null}
          </span>
          <div className={styles.actions}>
            {dismissed ? (
              <Button variant="neutral" size="sm" disabled={busy} onClick={() => void reopen()}>
                {t('reopen')}
              </Button>
            ) : (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!group.input_fingerprint}
                  onClick={() => setMode('dismiss')}
                >
                  {t('notDuplicate')}
                </Button>
                <Button size="sm" leadingIcon="action.merge" onClick={() => setMode('merge')}>
                  {t('startMerge')}
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    </Card>
  )
}

type PickedContact = { id: string; name: string; email: string | null }

function ManualCompare({
  onFeedback,
  preselect,
}: {
  onFeedback: (feedback: Feedback) => void
  /** A contact the user came from ("Merge with another contact"): opened as the first pick. */
  preselect?: PickedContact | null
}) {
  const t = useTranslations('crm.contactsV2.review2.merge')
  const [open, setOpen] = useState(Boolean(preselect))
  const [picked, setPicked] = useState<PickedContact[]>(preselect ? [preselect] : [])
  const contacts = new Map<string, ContactSummary>(
    picked.map((contact) => [contact.id, { ...contact, settled: true }])
  )
  if (!open) {
    return (
      <Card className={styles.panel} size="sm">
        <div className={styles.panelRow}>
          <p className={styles.panelText}>{t('manualIntro')}</p>
          <Button variant="neutral" size="sm" onClick={() => setOpen(true)}>
            {t('manualOpen')}
          </Button>
        </div>
      </Card>
    )
  }
  return (
    <Card className={styles.panel} size="sm">
      <p className={styles.stepTitle}>{t('manualTitle')}</p>
      <div className={styles.inlineForm}>
        {picked.map((contact) => (
          <span key={contact.id} className={styles.chosen}>
            <span>
              {contact.name}
              {contact.email ? ` · ${contact.email}` : ''}
            </span>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="action.close"
              aria-label={t('manualRemove', { name: contact.name })}
              onClick={() => setPicked((value) => value.filter((item) => item.id !== contact.id))}
            />
          </span>
        ))}
        {picked.length < 2 ? (
          <ContactPicker
            label={picked.length ? t('manualSecond') : t('manualFirst')}
            excludeIds={picked.map((contact) => contact.id)}
            autoFocus
            onPick={(contact) => setPicked((value) => [...value, contact].slice(0, 2))}
          />
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          besideField
          onClick={() => {
            setPicked([])
            setOpen(false)
          }}
        >
          {t('cancel')}
        </Button>
      </div>
      {picked.length === 2 ? (
        <MergeWorkbench
          key={`${picked[0]!.id}:${picked[1]!.id}`}
          ids={[picked[0]!.id, picked[1]!.id]}
          contacts={contacts}
          onCancel={() => setPicked([])}
          onMerged={(targetId, name) => {
            setPicked([])
            setOpen(false)
            onFeedback({ tone: 'success', text: t('merged', { name }), contactId: targetId })
          }}
        />
      ) : null}
    </Card>
  )
}

export function MergeReview({ preselect }: { preselect?: PickedContact | null } = {}) {
  const t = useTranslations('crm.contactsV2.review2.merge')
  const tr = useTranslations('crm.contactsV2.review2')
  const [page, setPage] = useState(1)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const query = useDuplicateReview(page)
  const groups = (query.data?.items ?? []) as DuplicateGroup[]
  const contacts: Map<string, ReviewContactSummary> = useContactSummaries(
    groups.flatMap((group) => group.contact_ids)
  )
  const pending = groups.filter((group) => group.status !== 'dismissed')
  const dismissed = groups.filter((group) => group.status === 'dismissed')
  // Core's total counts open and dismissed pairs together and the route cannot filter by status,
  // so the open count is exact only when this page holds every pair; otherwise it is per page.
  const total = query.data?.total ?? 0
  const shownPage = query.data?.page ?? page
  const pageSize = query.data?.page_size ?? DUPLICATES_PAGE_SIZE
  const from = groups.length ? (shownPage - 1) * pageSize + 1 : 0
  const to = groups.length ? from + groups.length - 1 : 0
  const lastPage = Math.max(1, Math.ceil(total / pageSize))
  const wholeList = shownPage === 1 && groups.length >= total
  const sectionCount = (count: number) => (wholeList ? count : t('onThisPage', { count }))
  const coverage = query.data?.coverage as { reason_codes?: string[] } | undefined
  const partial = coverage?.reason_codes?.includes('high_fanout_identity_keys_excluded')

  return (
    <section aria-labelledby="review-merge-title">
      <h2 id="review-merge-title" className="sr-only">
        {tr('tabs.merge')}
      </h2>
      <p className={styles.intro}>{t('intro')}</p>
      {feedback ? (
        <Alert className={styles.notice} density="compact" tone={feedback.tone} role="status">
          <div className={styles.noticeRow}>
            <span>{feedback.text}</span>
            {feedback.contactId ? (
              <Link
                className={styles.link}
                href={`/contacts/${encodeURIComponent(feedback.contactId)}`}
              >
                {t('openMerged')}
              </Link>
            ) : null}
            <Button variant="ghost" size="sm" onClick={() => setFeedback(null)}>
              {tr('dismissNotice')}
            </Button>
          </div>
        </Alert>
      ) : null}
      <ManualCompare key={preselect?.id ?? 'none'} onFeedback={setFeedback} preselect={preselect} />
      {query.isPending ? (
        <div className={styles.skeletons} role="status" aria-label={t('loading')}>
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      ) : query.isError ? (
        <Alert className={styles.notice} density="compact" tone="danger" role="alert">
          <div className={styles.noticeRow}>
            <span>
              {query.error instanceof ContactsV2HttpError && query.error.status === 403
                ? tr('errors.forbidden')
                : t('loadFailed')}
            </span>
            <Button variant="neutral" size="sm" onClick={() => void query.refetch()}>
              {tr('retry')}
            </Button>
          </div>
        </Alert>
      ) : groups.length === 0 && total > 0 ? (
        // A later page emptied (merges or dismissals shrank the list): the rest is still there.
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
      ) : groups.length === 0 ? (
        <StateNotice className={styles.empty} kind="empty" message={t('empty')} />
      ) : (
        <>
          <h3 className={styles.sectionTitle}>
            {t('suggested')}{' '}
            <span className={styles.sectionCount}>{sectionCount(pending.length)}</span>
          </h3>
          {pending.length ? (
            <div className={styles.cards}>
              {pending.map((group) => (
                <DuplicateCard
                  key={group.id}
                  group={group}
                  contacts={contacts}
                  onFeedback={setFeedback}
                />
              ))}
            </div>
          ) : (
            <StateNotice
              className={styles.empty}
              kind="empty"
              message={wholeList ? t('nothingOpen') : t('nothingOpenPage')}
            />
          )}
          {dismissed.length ? (
            <>
              <h3 className={styles.sectionTitle}>
                {t('dismissedSection')}{' '}
                <span className={styles.sectionCount}>{sectionCount(dismissed.length)}</span>
              </h3>
              <div className={styles.cards}>
                {dismissed.map((group) => (
                  <DuplicateCard
                    key={group.id}
                    group={group}
                    contacts={contacts}
                    onFeedback={setFeedback}
                  />
                ))}
              </div>
            </>
          ) : null}
          <div className={styles.pager}>
            <span>{t('range', { from, to, total })}</span>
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
                  disabled={to >= total}
                  onClick={() => setPage((value) => value + 1)}
                >
                  {tr('next')}
                </Button>
              </div>
            ) : null}
          </div>
        </>
      )}
      {partial && !query.isPending && !query.isError ? (
        <p className={styles.intro}>{t('coveragePartial')}</p>
      ) : null}
    </section>
  )
}
