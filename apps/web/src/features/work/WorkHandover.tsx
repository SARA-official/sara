'use client'

/**
 * Handing a read capture over (slice 1): an explicit recipient, optionally an existing Project,
 * and the receipt with its Undo. Contract: demo-journey-support …T1735Z handover READY —
 * `POST /api/work/captures/:id/disposition { action: 'hand_over', … }` and
 * `POST /api/work/captures/:id/handover/undo { request_id }`. Text and transcripts travel.
 * Attachments stay private unless the owner ticks them for a human recipient (hook
 * `demo-journey-support-human-attachments-WORK-UI-HOOK`): exact current versions, read-only,
 * never for AI employees, either with the handover (`accepted_attachments`) or later on the
 * receipt (`share_attachments`). The receipt says how many went along and how many did not.
 */

import Link from 'next/link'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { useQuery } from '@tanstack/react-query'

import type { WorkCapture } from '@sara/contracts'
import {
  Alert,
  Button,
  Checkbox,
  Combobox,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  SaraIcon,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Skeleton,
  StateNotice,
} from '@/design-system'
import type { TaskAssigneeOption } from '@/features/tasks/panes/detail/contract'
import { taskKeys } from '@/features/tasks/model/query-keys'
import { useAuth } from '@/lib/supabase/auth-context'
import { assetsAPI } from '@/lib/api/assets'
import { getTaskById } from '@/lib/api/tasks'
import { getWorkProjectsPage } from '@/lib/api/work-projects'

import { CaptureList } from './WorkCaptureList'
import { readCaptureMediaUpload, WorkCaptureAttachments } from './WorkCaptureMedia'
import { useWorkReadScope } from './work-read-data'
import ui from './WorkUi.module.css'
import styles from './WorkHandover.module.css'

type WorkT = ReturnType<typeof useTranslations<'work'>>

/** One exact current attachment version the owner chose to share, as Core expects it. */
export interface AcceptedAttachment {
  asset_id: string
  asset_version_id: string
}

export interface HandoverInput {
  firstStep: string
  recipient: { kind: 'person' | 'agent'; id: string }
  projectId: string | null
  /** Empty unless the owner ticked attachments for a human recipient. */
  acceptedAttachments: AcceptedAttachment[]
}

interface CaptureAttachmentRow {
  key: string
  name: string | null
  kind: 'file' | 'image' | 'voice'
  sizeBytes: number | null
  /** The exact pair Core accepts; `null` when this attachment cannot be shared right now. */
  pair: AcceptedAttachment | null
}

const FINALIZED = new Set(['uploaded', 'processing', 'ready'])

/**
 * Every attachment of a capture, read through all pages. A slot of the capture without a stored
 * current version is listed as not shareable, never left out.
 */
function useCaptureAttachmentRows(
  captureId: string,
  slots: readonly { slot_id: string; kind: 'file' | 'image' | 'voice' }[],
  uploadComplete: boolean,
  enabled: boolean
) {
  const [rows, setRows] = useState<CaptureAttachmentRow[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const slotKey = slots.map((slot) => `${slot.slot_id}:${slot.kind}`).join('|')
  useEffect(() => {
    if (!enabled) return
    let active = true
    setFailed(false)
    setRows(null)
    const kinds = new Map(slotKey.split('|').map((entry) => entry.split(':') as [string, string]))
    void (async () => {
      try {
        const found: CaptureAttachmentRow[] = []
        const seenSlots = new Set<string>()
        const seenCursors = new Set<string>()
        let cursor: string | undefined
        do {
          const page = await assetsAPI.listAssets({ work_capture_id: captureId, cursor })
          if (!active) return
          for (const item of page.items) {
            const slotId = (item as { work_capture_slot_id?: string | null }).work_capture_slot_id
            if (slotId) seenSlots.add(slotId)
            const version = item.current_version_info
            const size = Number(version?.size_bytes ?? item.size_bytes)
            const stored =
              uploadComplete &&
              version !== null &&
              version.version_number === item.current_version &&
              FINALIZED.has(item.status) &&
              FINALIZED.has(version.status) &&
              Number.isFinite(size) &&
              size > 0
            const slotKind = slotId ? kinds.get(slotId) : undefined
            found.push({
              key: item.id,
              name: item.original_filename || version?.filename || null,
              kind:
                slotKind === 'voice' || slotKind === 'image' || slotKind === 'file'
                  ? slotKind
                  : item.mime.startsWith('image/')
                    ? 'image'
                    : item.mime.startsWith('audio/')
                      ? 'voice'
                      : 'file',
              sizeBytes: Number.isFinite(size) && size > 0 ? size : null,
              pair: stored && version ? { asset_id: item.id, asset_version_id: version.id } : null,
            })
          }
          const next = page.next_cursor ?? undefined
          if (next && seenCursors.has(next)) throw new Error('Asset pagination did not advance')
          if (next) seenCursors.add(next)
          cursor = next
        } while (cursor)
        for (const [slotId, kind] of kinds) {
          if (!slotId || seenSlots.has(slotId)) continue
          found.push({
            key: `slot:${slotId}`,
            name: null,
            kind: kind === 'voice' || kind === 'image' ? kind : 'file',
            sizeBytes: null,
            pair: null,
          })
        }
        if (active) setRows(found)
      } catch {
        if (active) setFailed(true)
      }
    })()
    return () => {
      active = false
    }
  }, [captureId, slotKey, uploadComplete, enabled, attempt])
  return { rows, failed, retry: () => setAttempt((value) => value + 1) }
}

/** The attachments of a capture with one checkbox each; nothing is ticked unless the owner does. */
function AttachmentPicker({
  state,
  selected,
  disabled,
  onChange,
}: {
  state: ReturnType<typeof useCaptureAttachmentRows>
  selected: ReadonlySet<string>
  disabled: boolean
  onChange(next: Set<string>): void
}) {
  const t = useTranslations('work')
  const formatter = useFormatter()
  if (state.failed)
    return (
      <StateNotice
        kind="error"
        message={t('handover.attachments.listFailed')}
        action={{ label: t('media.retry'), onAction: state.retry }}
      />
    )
  const waiting = t('media.loading')
  if (!state.rows)
    return (
      <div role="status">
        <span className={ui.srOnly}>{waiting}</span>
        <Skeleton size="sm" />
        <Skeleton size="sm" />
      </div>
    )
  const size = (bytes: number | null) =>
    bytes === null
      ? t('handover.attachments.sizeUnknown')
      : bytes < 1024 * 1024
        ? `${formatter.number(Math.max(1, Math.round(bytes / 1024)))} KB`
        : `${formatter.number(bytes / (1024 * 1024), { maximumFractionDigits: 1 })} MB`
  return (
    <ul className={styles.attachments} data-work-el="handover-attachment-list">
      {state.rows.map((row) => {
        const name = row.name ?? t('handover.attachments.unnamed')
        return (
          <li key={row.key} className={styles.attachment} data-work-el="handover-attachment">
            <label className={styles.attachmentLabel} data-inert={row.pair ? undefined : 'true'}>
              <Checkbox
                flush
                checked={row.pair !== null && selected.has(row.key)}
                disabled={disabled || row.pair === null}
                aria-label={t('handover.attachments.share', { name })}
                onCheckedChange={(checked) => {
                  const next = new Set(selected)
                  if (checked === true) next.add(row.key)
                  else next.delete(row.key)
                  onChange(next)
                }}
              />
              <span className={styles.attachmentText}>
                <span className={styles.attachmentName}>{name}</span>
                <span className={styles.attachmentMeta}>
                  {row.pair
                    ? `${t(`handover.attachments.kinds.${row.kind}`)} · ${size(row.sizeBytes)}`
                    : t('handover.attachments.notStored', {
                        kind: t(`handover.attachments.kinds.${row.kind}`),
                      })}
                </span>
              </span>
            </label>
          </li>
        )
      })}
    </ul>
  )
}

function selectedPairs(
  rows: readonly CaptureAttachmentRow[] | null,
  selected: ReadonlySet<string>
): AcceptedAttachment[] {
  return (rows ?? []).flatMap((row) => (row.pair && selected.has(row.key) ? [row.pair] : []))
}

/** One receipt of `capture.handover_history`, read tolerantly. */
export interface HandoverReceipt {
  requestId: string
  firstStep: string
  recipientLabel: string
  taskId: string | null
  taskLabel: string
  taskHref: string | null
  acceptedAt: string | null
  undoUntil: string | null
  recipientKind: 'person' | 'agent' | null
  recipientId: string | null
  attachmentCount: number | null
  attachmentsNotHandedOver: number | null
  attachmentsShared: boolean
  /** The human who currently reads the shared attachments; may differ from the first recipient. */
  attachmentRecipientLabel: string | null
  attachmentRecipientId: string | null
  undoneAt: string | null
  undoOutcome: string | null
}

export function readHandoverReceipts(capture: unknown): HandoverReceipt[] {
  const history = (capture as { handover_history?: unknown } | null)?.handover_history
  if (!Array.isArray(history)) return []
  const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
  const count = (value: unknown): number | null => (typeof value === 'number' ? value : null)
  const receipts: HandoverReceipt[] = []
  for (const entry of history) {
    if (typeof entry !== 'object' || entry === null) continue
    const row = entry as Record<string, unknown>
    const requestId = text(row.request_id)
    if (!requestId) continue
    const recipient = (row.recipient ?? {}) as Record<string, unknown>
    const task = (row.task ?? {}) as Record<string, unknown>
    receipts.push({
      requestId,
      firstStep: text(row.first_step) ?? '',
      recipientLabel: text(recipient.label) ?? '',
      taskId: text(task.id),
      taskLabel: text(task.label) ?? '',
      taskHref: text(task.href),
      acceptedAt: text(row.accepted_at),
      undoUntil: text(row.undo_until),
      attachmentCount: count(row.attachment_count),
      attachmentsNotHandedOver: count(row.attachments_not_handed_over),
      recipientKind:
        recipient.kind === 'person' || recipient.kind === 'agent' ? recipient.kind : null,
      recipientId: text(recipient.id),
      attachmentsShared: row.attachments_shared === true,
      attachmentRecipientLabel: text(
        ((row.attachment_recipient ?? {}) as Record<string, unknown>).label
      ),
      attachmentRecipientId: text(((row.attachment_recipient ?? {}) as Record<string, unknown>).id),
      undoneAt: text(row.undone_at),
      undoOutcome: text(row.undo_outcome),
    })
  }
  return receipts
}

/** Plain sentences for the handover error codes; unknown codes read as the neutral failure. */
export function handoverFailure(t: WorkT, code: string | null): string {
  switch (code) {
    case 'CAPTURE_RECIPIENT_UNAVAILABLE':
      return t('handover.errors.recipient')
    case 'CAPTURE_PROJECT_UNAVAILABLE':
      return t('handover.errors.project')
    case 'CAPTURE_TRANSCRIPT_UNAVAILABLE':
      return t('handover.errors.transcript')
    case 'CAPTURE_HANDOVER_CONFLICT':
      return t('handover.errors.conflict')
    case 'CAPTURE_HANDOVER_UNDO_EXPIRED':
      return t('handover.errors.undoExpired')
    case 'CAPTURE_HANDOVER_NOT_FOUND':
      return t('handover.errors.notFound')
    case 'CAPTURE_MEDIA_INCOMPLETE':
      return t('box.captures.mediaIncomplete')
    case 'CAPTURE_TEXT_REQUIRED':
      return t('box.captures.mediaNeedsTextOrProposal')
    case 'UNCERTAIN':
      return t('handover.errors.uncertain')
    case 'SHARE_UNCERTAIN':
      return t('handover.attachments.errors.uncertain')
    case 'SHARE_CONFLICT':
      return t('handover.attachments.errors.conflict')
    default:
      return t('handover.errors.other')
  }
}

/** Name-only search keeps the server's ordering, including SARA before every group. */
function HandoverRecipient({
  options, value, loading, failed, disabled, onChange, onRetry,
}: {
  options: readonly TaskAssigneeOption[]
  value: string | null
  loading: boolean
  failed: boolean
  disabled: boolean
  onChange(value: string): void
  onRetry?(): void
}) {
  const t = useTranslations('work')
  const { user } = useAuth()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [testsOpen, setTestsOpen] = useState(false)
  const list = useRef<HTMLDivElement | null>(null)
  const storageKey = user ? `work:handover-test-assignees:${user.id}` : null
  useEffect(() => {
    try { setTestsOpen(storageKey ? localStorage.getItem(storageKey) === 'true' : false) }
    catch { /* A blocked store does not prevent choosing a recipient. */ }
  }, [storageKey])
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0
  }, [query, open])
  const normalize = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  const needle = normalize(query.trim())
  const matches = options.filter((option) => normalize(option.label).includes(needle))
  const sara = matches.find((option) => option.kind === 'agent' && option.agentKey === 'sara_chief_of_staff')
  const people = matches.filter((option) => option.kind === 'user' && !option.isTest)
  const agents = matches.filter((option) => option.kind === 'agent' && option !== sara)
  const tests = matches.filter((option) => option.isTest)
  const chosen = options.find((option) => `${option.kind}:${option.id}` === value)
  const row = (option: TaskAssigneeOption) => {
    const key = `${option.kind}:${option.id}`
    const selected = key === value
    return (
      <CommandItem key={key} value={key} data-option-value={key} data-checked={selected || undefined}
        onSelect={() => { onChange(key); setOpen(false) }}>
        <span className={styles.check} data-selected={selected || undefined} aria-hidden="true">
          <SaraIcon name="action.approve" size="sm" decorative />
        </span>
        <span className={styles.optionText}>{option.label}</span>
      </CommandItem>
    )
  }
  return (
    <>
      <Popover open={open} onOpenChange={(next) => { setOpen(next); if (next) setQuery('') }}>
        <PopoverTrigger asChild>
          <Button variant="neutral" size="sm" align="start" trailingIcon="action.expand"
            role="combobox" aria-label={t('handover.recipientLabel')}
            aria-expanded={open} aria-haspopup="listbox"
            loading={loading} disabled={disabled || failed}>
            {chosen?.label ?? t('handover.recipientPlaceholder')}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" flush width="xl">
          <Command label={t('handover.recipientLabel')} shouldFilter={false}>
            <CommandInput value={query} onValueChange={setQuery} placeholder={t('tasks.assigneeSearch')} />
            <CommandList ref={list} data-work-el="handover-recipient-list">
              <CommandEmpty>{t('tasks.noAssignees')}</CommandEmpty>
              {sara ? <CommandGroup>{row(sara)}</CommandGroup> : null}
              {people.length ? <CommandGroup heading={t('handover.groups.people')}>{people.map(row)}</CommandGroup> : null}
              {agents.length ? <CommandGroup heading={t('handover.groups.agents')}>{agents.map(row)}</CommandGroup> : null}
              {tests.length ? (
                <CommandGroup heading={t('handover.groups.test')}>
                  {!needle ? (
                    <CommandItem value="test-data-disclosure" aria-expanded={testsOpen}
                      onSelect={() => {
                        const next = !testsOpen
                        setTestsOpen(next)
                        try { if (storageKey) localStorage.setItem(storageKey, String(next)) }
                        catch { /* A blocked store does not prevent using the group. */ }
                      }}>
                      <SaraIcon name={testsOpen ? 'action.expand' : 'navigation.chevronRight'} size="xs" decorative />
                      {t('box.captures.testData', { count: tests.length })}
                    </CommandItem>
                  ) : null}
                  {testsOpen || needle ? tests.map(row) : null}
                </CommandGroup>
              ) : null}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {failed ? <StateNotice kind="error" message={t('handover.recipientFailed')}
        action={onRetry ? { label: t('tasks.retry'), onAction: onRetry } : null} /> : null}
    </>
  )
}

export function HandoverButton({
  captureId,
  slots,
  uploadComplete,
  firstStep,
  attachmentCount,
  assignees,
  assigneesLoading,
  assigneesError = false,
  onRetryAssignees,
  disabled,
  onHandOver,
}: {
  /** SARA's proposed first step; it is what the recipient gets and cannot be changed here. */
  captureId: string
  /** The capture's attachment slots; every one is listed, stored or not. */
  slots: readonly { slot_id: string; kind: 'file' | 'image' | 'voice' }[]
  /** Core reports every attachment of the capture as stored. */
  uploadComplete: boolean
  firstStep: string
  attachmentCount: number
  assignees: readonly TaskAssigneeOption[]
  assigneesLoading: boolean
  assigneesError?: boolean
  onRetryAssignees?(): void
  disabled: boolean
  /** Resolves with an error code (or `'UNKNOWN'`) when the handover failed, `null` on success. */
  onHandOver(input: HandoverInput): Promise<string | null>
}) {
  const t = useTranslations('work')
  const [open, setOpen] = useState(false)
  const [recipient, setRecipient] = useState<string | null | undefined>(undefined)
  const sara = assignees.find((option) => option.kind === 'agent' && option.agentKey === 'sara_chief_of_staff')
  const recipientValue = recipient === undefined ? (sara ? `agent:${sara.id}` : null) : recipient
  const [project, setProject] = useState<string | null>(null)
  const [projectLabels, setProjectLabels] = useState<Record<string, string>>({})
  const noneLabel = t('handover.projectNone')
  const loadProjects = useCallback(
    async (query: string, signal: AbortSignal) => {
      // Every active project is reachable: all pages are read, then filtered by the query.
      const items: Awaited<ReturnType<typeof getWorkProjectsPage>>['items'] = []
      for (let page = 1; ; page += 1) {
        const result = await getWorkProjectsPage({ page, page_size: 100, status: 'active' })
        items.push(...result.items)
        if (!result.page_info.has_next_page || signal.aborted) break
      }
      setProjectLabels((current) => ({
        ...current,
        ...Object.fromEntries(items.map((item) => [item.id, item.name])),
      }))
      const needle = query.trim().toLowerCase()
      return [
        { value: '__none__', label: noneLabel },
        ...items
          .filter((item) => !needle || item.name.toLowerCase().includes(needle))
          .map((item) => ({
            value: item.id,
            label: item.name,
            description: item.company?.label,
          })),
      ]
    },
    [noneLabel]
  )
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const chosen = assignees.find((option) => `${option.kind}:${option.id}` === recipientValue)
  const toPerson = chosen !== undefined && chosen.kind !== 'agent'
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const attachments = useCaptureAttachmentRows(
    captureId,
    slots,
    uploadComplete,
    open && attachmentCount > 0 && toPerson
  )
  const accepted = toPerson ? selectedPairs(attachments.rows, selected) : []
  const listed = attachments.rows?.length ?? attachmentCount

  const submit = async () => {
    if (!chosen || busy || assigneesLoading || assigneesError) return
    setBusy(true)
    setFailure(null)
    const code = await onHandOver({
      firstStep,
      recipient: { kind: chosen.kind === 'agent' ? 'agent' : 'person', id: chosen.id },
      projectId: project,
      acceptedAttachments: accepted,
    })
    setBusy(false)
    if (code === null) setOpen(false)
    else setFailure(handoverFailure(t, code))
  }

  return (
    <Popover open={open} onOpenChange={(next) => {
      setOpen(next)
      if (next) { setRecipient(undefined); setProject(null); setSelected(new Set()); setFailure(null) }
    }}>
      <PopoverTrigger asChild>
        <Button size="sm" data-work-el="hand-over" disabled={disabled}>
          {t('box.captures.handItOver')}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} width="2xl">
        <div className={ui.popoverBody}>
        <h3 className={ui.popoverTitle}>{t('handover.title')}</h3>
        <p className={ui.popoverText}>{firstStep}</p>
        <span className={styles.attachmentHead}>{t('handover.recipientLabel')}</span>
        <HandoverRecipient
          options={assignees}
          loading={assigneesLoading}
          failed={assigneesError}
          disabled={busy}
          value={recipientValue}
          onChange={setRecipient}
          onRetry={onRetryAssignees}
        />
        {!assigneesLoading && !assigneesError && !sara ? (
          <p className={ui.popoverText}>{t('handover.saraUnavailable')}</p>
        ) : null}
        <span className={styles.attachmentHead}>{t('handover.projectLabel')}</span>
        <Combobox
          className={styles.field}
          size="sm"
          disabled={busy}
          label={t('handover.projectLabel')}
          placeholder={
            project ? (projectLabels[project] ?? t('handover.project')) : t('handover.projectNone')
          }
          searchLabel={t('handover.project')}
          searchPlaceholder={t('handover.projectSearch')}
          emptyMessage={t('reads.noProjects')}
          loadingMessage={t('reads.loading')}
          errorMessage={t('reads.failed')}
          retryLabel={t('tasks.retry')}
          loadOptions={loadProjects}
          value={project}
          onValueChange={(value) => setProject(value === '__none__' ? null : value)}
        />
        {attachmentCount > 0 && toPerson ? (
          <div className={styles.attachmentBlock}>
            <span className={styles.attachmentHead}>
              {t('handover.attachments.title', { recipient: chosen?.label ?? '' })}
            </span>
            <AttachmentPicker
              state={attachments}
              selected={selected}
              disabled={busy}
              onChange={setSelected}
            />
          </div>
        ) : null}
        <p className={ui.popoverText} data-quiet="true" data-work-el="handover-attachment-note">
          {chosen?.agentKey === 'sara_chief_of_staff'
            ? `${t('handover.saraStarts')}${attachmentCount > 0 ? ` ${t('handover.saraAttachmentsStay', { count: attachmentCount })}` : ''}`
            : attachmentCount === 0
            ? t('handover.textOnly')
            : chosen?.kind === 'agent'
              ? t('handover.attachments.peopleOnly', { count: attachmentCount })
              : accepted.length > 0
                ? t('handover.attachments.willShare', {
                    count: accepted.length,
                    recipient: chosen?.label ?? '',
                    rest: Math.max(0, listed - accepted.length),
                  })
                : t('handover.attachmentsStay', { count: attachmentCount })}
        </p>
        {failure ? (
          <Alert density="compact" tone="danger" icon="status.error" description={failure} />
        ) : null}
        <div className={styles.actions}>
          <Button
            type="button"
            variant="primary"
            size="sm"
            loading={busy}
            disabled={!chosen || assigneesLoading || assigneesError}
            title={!chosen ? t('handover.recipientRequired') : undefined}
            onClick={() => void submit()}
          >
            {t('box.captures.handItOver')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => setOpen(false)}
          >
            {t('handover.cancel')}
          </Button>
        </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** On a capture that came back to the box: the handover was taken back and nobody else reads its attachments. */
export function UndoneHandoverNote({ capture }: { capture: WorkCapture }) {
  const t = useTranslations('work')
  const formatter = useFormatter()
  const receipt = readHandoverReceipts(capture).at(-1)
  if (!receipt || !receipt.undoneAt || capture.state === 'handed_over') return null
  const when = Number.isNaN(Date.parse(receipt.undoneAt))
    ? null
    : formatter.dateTime(new Date(receipt.undoneAt), { day: 'numeric', month: 'short' })
  return (
    <p className={styles.note} data-work-el="handover-undone-note">
      {when
        ? t('handover.attachments.undoneOn', { recipient: receipt.recipientLabel, date: when })
        : t('handover.attachments.undone', { recipient: receipt.recipientLabel })}
      {(receipt.attachmentCount ?? 0) > 0
        ? ` ${t('handover.attachments.accessEnded', { recipient: receipt.recipientLabel })}`
        : null}
    </p>
  )
}

type ShareHandler = (
  capture: WorkCapture,
  receipt: HandoverReceipt,
  /** The Task's CURRENT human, read from the Task itself — not the receipt's first recipient. */
  recipientProfileId: string,
  accepted: AcceptedAttachment[]
) => Promise<string | null>

/**
 * Who holds the handed-over Task right now. Sharing goes to that human only; the receipt's
 * recipient is history and may have been replaced by a reassignment.
 */
function useCurrentTaskHuman(taskId: string | null, enabled: boolean) {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'failed' }
    | { status: 'agent' }
    | { status: 'nobody' }
    | { status: 'person'; profileId: string }
  >({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!enabled) return
    if (!taskId) {
      setState({ status: 'failed' })
      return
    }
    let active = true
    setState({ status: 'loading' })
    getTaskById(taskId)
      .then((task) => {
        if (!active) return
        if (task.assigned_agent_id) setState({ status: 'agent' })
        else if (task.assignee_user_profile_id)
          setState({ status: 'person', profileId: task.assignee_user_profile_id })
        else setState({ status: 'nobody' })
      })
      .catch(() => {
        if (active) setState({ status: 'failed' })
      })
    return () => {
      active = false
    }
  }, [taskId, enabled, attempt])
  return { state, retry: () => setAttempt((value) => value + 1) }
}

/** What the receipt says about attachments, and sharing more of them with the Task's current human. */
function ReceiptAttachments({
  capture,
  receipt,
  assignees,
  onShare,
}: {
  capture: WorkCapture
  receipt: HandoverReceipt
  assignees: readonly TaskAssigneeOption[]
  onShare: ShareHandler
}) {
  const t = useTranslations('work')
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const total = receipt.attachmentCount ?? 0
  const held = receipt.attachmentsNotHandedOver ?? 0
  const shared = receipt.attachmentsShared ? Math.max(0, total - held) : 0
  const active = !receipt.undoneAt
  const canOffer = active && held > 0
  const current = useCurrentTaskHuman(receipt.taskId, open && canOffer)
  const person = current.state.status === 'person' ? current.state : null
  const upload = (capture as { media_upload?: { state?: string } }).media_upload
  const attachments = useCaptureAttachmentRows(
    capture.id,
    capture.media_manifest,
    upload?.state === 'complete',
    open && canOffer && person !== null
  )
  if (total === 0) return null
  const accepted = selectedPairs(attachments.rows, selected)
  const reader = receipt.attachmentRecipientLabel ?? receipt.recipientLabel
  const currentLabel = person
    ? (assignees.find((option) => option.kind !== 'agent' && option.id === person.profileId)
        ?.label ??
      (receipt.attachmentRecipientId === person.profileId
        ? receipt.attachmentRecipientLabel
        : receipt.recipientKind === 'person' && receipt.recipientId === person.profileId
          ? receipt.recipientLabel
          : null) ??
      t('handover.attachments.currentHuman'))
    : ''
  const parts = [
    shared > 0 ? t('handover.attachments.sharedCount', { count: shared, recipient: reader }) : null,
    held > 0 ? t('handover.attachmentsNotHandedOver', { count: held }) : null,
  ].filter((part): part is string => part !== null)

  const submit = async () => {
    if (busy || accepted.length === 0 || !person) return
    setBusy(true)
    setFailure(null)
    const code = await onShare(capture, receipt, person.profileId, accepted)
    setBusy(false)
    if (code === null) {
      setSelected(new Set())
      setOpen(false)
    } else {
      setFailure(handoverFailure(t, code))
      // A refusal can mean the Task changed hands: read who holds it now.
      current.retry()
    }
  }

  return (
    <span className={styles.note} data-work-el="handover-attachments">
      {parts.join(' · ')}
      {!active ? (
        <>
          {parts.length ? ' · ' : null}
          {t('handover.attachments.accessEnded', { recipient: receipt.recipientLabel })}
        </>
      ) : null}
      {canOffer ? (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className={styles.shareLater}
              data-work-el="handover-share-more"
            >
              {t('handover.attachments.shareLater')}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" sideOffset={6} width="2xl">
        <div className={ui.popoverBody}>
            <h3 className={ui.popoverTitle}>{t('handover.attachments.shareLater')}</h3>
            {current.state.status === 'loading' ? (
              <div role="status">
                <span className={ui.srOnly}>{t('media.loading')}</span>
                <Skeleton size="sm" />
              </div>
            ) : current.state.status === 'failed' ? (
              <StateNotice
                kind="error"
                message={t('handover.attachments.currentUnknown')}
                action={{ label: t('media.retry'), onAction: current.retry }}
              />
            ) : current.state.status === 'agent' ? (
              <p className={ui.popoverText} data-work-el="handover-share-agent">
                {t('handover.attachments.peopleOnly', { count: held })}
              </p>
            ) : current.state.status === 'nobody' ? (
              <p className={ui.popoverText}>{t('handover.attachments.currentNobody')}</p>
            ) : (
              <>
                <p className={ui.popoverText}>
                  {t('handover.attachments.shareLaterIntro', { recipient: currentLabel, shared })}
                </p>
                <AttachmentPicker
                  state={attachments}
                  selected={selected}
                  disabled={busy}
                  onChange={setSelected}
                />
              </>
            )}
            {failure ? (
              <Alert density="compact" tone="danger" icon="status.error" description={failure} />
            ) : null}
            <div className={styles.actions}>
              {person ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  loading={busy}
                  disabled={accepted.length === 0}
                  title={accepted.length === 0 ? t('handover.attachments.pickFirst') : undefined}
                  onClick={() => void submit()}
                >
                  {t('handover.attachments.shareAction', { count: accepted.length })}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => setOpen(false)}
              >
                {t('handover.cancel')}
              </Button>
            </div>
            </div>
          </PopoverContent>
        </Popover>
      ) : null}
    </span>
  )
}

/** Read an AI recipient's actual task while its receipt can be seen, including soft deletion. */
function HandoverTaskState({ receipt }: { receipt: HandoverReceipt }) {
  const t = useTranslations('work')
  const { scope, loading: scopeLoading } = useWorkReadScope()
  const target = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const element = target.current
    if (!element) return
    const rect = element.getBoundingClientRect()
    let intersecting = rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight
    const update = () => setVisible(
      intersecting && document.visibilityState === 'visible' &&
      !element.closest('details:not([open]), [hidden], [aria-hidden="true"]')
    )
    const details: HTMLElement[] = []
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (ancestor.tagName === 'DETAILS') details.push(ancestor)
    }
    details.forEach((ancestor) => ancestor.addEventListener('toggle', update))
    document.addEventListener('visibilitychange', update)
    const observer = new IntersectionObserver(([entry]) => {
      intersecting = entry?.isIntersecting ?? false
      update()
    })
    observer.observe(element)
    update()
    return () => {
      observer.disconnect()
      details.forEach((ancestor) => ancestor.removeEventListener('toggle', update))
      document.removeEventListener('visibilitychange', update)
    }
  }, [receipt.taskId])

  const enabled = Boolean(receipt.taskId && scope && visible)
  const query = useQuery({
    // Including deleted tasks has a different result contract from the active entity reader.
    // Keep the task prefix for normal task invalidation, and partition by the authenticated scope.
    queryKey: [...taskKeys.entity(receipt.taskId ?? ''), {
      includeDeleted: true, tenant: scope?.tenantId ?? null, user: scope?.userId ?? null,
    }],
    queryFn: () => getTaskById(receipt.taskId!, { includeDeleted: true }),
    enabled,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    retry: false,
    refetchInterval: (current) => enabled && current.state.data?.status !== 'done' ? 15_000 : false,
    refetchIntervalInBackground: false,
  })
  const task = query.data
  // Track successful reads even when structural sharing keeps an unchanged task object.
  // This lets a todo receipt cross the two-minute boundary on the next regular read.
  const now = Math.max(Date.now(), query.dataUpdatedAt)
  type ReceiptState = 'failed' | 'loading' | 'trashed' | 'done' | 'cancelled' |
    'waitingForYou' | 'working' | 'starting' | 'notStarted'
  const state = ((): ReceiptState => {
    if (!scope && scopeLoading) return 'loading'
    if (!receipt.taskId || !scope || query.isError) return 'failed'
    if (!task) return 'loading'
    if (task.deleted_at) return 'trashed'
    if (task.status === 'done') return 'done'
    if (task.status === 'cancelled') return 'cancelled'
    if (task.status === 'review') return 'waitingForYou'
    if (task.status === 'in_progress' || (task.runs_today_count ?? 0) > 0) return 'working'
    if (task.status === 'todo') {
      const createdAt = Date.parse(task.created_at || receipt.acceptedAt || '')
      return Number.isFinite(createdAt) && now - createdAt < 120_000 ? 'starting' : 'notStarted'
    }
    return task.status === 'backlog' ? 'notStarted' : 'failed'
  })()
  return (
    <span ref={target} data-work-el="handover-task-state" role={state === 'failed' ? 'alert' : 'status'}
      className={styles.stateText}>
      {t(`handover.state.${state}`, { name: receipt.recipientLabel })}
      {state === 'failed' && receipt.taskId && scope ? (
        <Button type="button" variant="ghost" size="xs" disabled={query.isFetching}
          onClick={() => void query.refetch()}>
          {t('tasks.retry')}
        </Button>
      ) : null}
    </span>
  )
}

/** The "Übergeben" receipts: what went to whom, what stayed behind, and Undo while it is open. */
export function HandedOverRows({
  captures,
  pendingId,
  errors,
  onUndo,
  onShare,
  assignees,
}: {
  captures: readonly WorkCapture[]
  pendingId: string | null
  errors: Record<string, string>
  onUndo(capture: WorkCapture, requestId: string): void
  assignees: readonly TaskAssigneeOption[]
  /** Resolves with an error code when sharing failed, `null` on success. */
  onShare: ShareHandler
}) {
  const t = useTranslations('work')
  const formatter = useFormatter()
  const date = (value: string | null) =>
    value && !Number.isNaN(Date.parse(value))
      ? formatter.dateTime(new Date(value), { day: 'numeric', month: 'short' })
      : null
  const outcome = (value: string | null) =>
    value === 'task_soft_deleted'
      ? t('handover.outcomes.taskRemoved')
      : value === 'already_in_work'
        ? t('handover.outcomes.alreadyInWork')
        : value === 'task_already_deleted'
          ? t('handover.outcomes.taskAlreadyDeleted')
          : t('handover.outcomes.undone')

  return (
    <CaptureList
      captures={captures}
      listKey="handed-over"
      listClassName={`${ui.card} ${styles.rows}`}
      listMarker="handover-list"
    >
      {captures.map((capture) => {
        const receipts = readHandoverReceipts(capture)
        const receipt = receipts[receipts.length - 1]
        if (!receipt) return null
        const undoOpen =
          !receipt.undoneAt &&
          receipt.undoUntil !== null &&
          Date.parse(receipt.undoUntil) > Date.now()
        return (
          <li key={capture.id} className={styles.row} data-work-el="handover-row">
            <span className={styles.kind}>{t('flow.kinds.oneOff')}</span>
            <div className={styles.main}>
              {receipt.taskHref && !receipt.undoneAt ? (
                <Link href={receipt.taskHref} className={styles.title} title={receipt.taskLabel}>
                  {receipt.taskLabel || receipt.firstStep}
                </Link>
              ) : (
                <span className={styles.title} data-quiet="true">
                  {receipt.taskLabel || receipt.firstStep}
                </span>
              )}
              {capture.media_manifest.length > 0 ? (
                <WorkCaptureAttachments
                  captureId={capture.id}
                  manifest={capture.media_manifest}
                  mediaUpload={readCaptureMediaUpload(capture)}
                  refreshKey={Date.parse(capture.updated_at)}
                  processingControls={false}
                />
              ) : null}
              <ReceiptAttachments
                capture={capture}
                receipt={receipt}
                assignees={assignees}
                onShare={onShare}
              />
              {errors[capture.id] ? (
                <Alert
                  density="compact"
                  tone="danger"
                  icon="status.error"
                  description={errors[capture.id]}
                />
              ) : null}
            </div>
            <span className={styles.state} data-quiet={receipt.undoneAt ? 'true' : undefined}>
              {receipt.undoneAt ? outcome(receipt.undoOutcome)
                : receipt.recipientKind === 'agent'
                  ? <HandoverTaskState receipt={receipt} />
                  : t('handover.inFlight')}
            </span>
            <span className={styles.person}>{receipt.recipientLabel}</span>
            <span className={styles.date}>{date(receipt.acceptedAt) ?? ''}</span>
            {undoOpen ? (
              <Button
                variant="neutral"
                size="2xs"
                loading={pendingId === capture.id}
                disabled={pendingId !== null}
                onClick={() => onUndo(capture, receipt.requestId)}
              >
                {t('box.captures.undo')}
              </Button>
            ) : receipt.taskHref && !receipt.undoneAt ? (
              <Button
                asChild
                iconOnly
                icon="navigation.chevronRight"
                variant="ghost"
                size="3xs"
                aria-label={t('box.receipts.open')}
              >
                <Link href={receipt.taskHref} />
              </Button>
            ) : (
              <span />
            )}
          </li>
        )
      })}
    </CaptureList>
  )
}
