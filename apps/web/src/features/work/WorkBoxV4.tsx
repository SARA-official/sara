'use client'

/**
 * Todo: the box. Composer, what was dropped, what SARA has read, the owner's own tasks and the
 * receipts of everything that left the box.
 *
 * Geometry follows internal notes, section 3. Where the
 * backend has no value the designed slot shows "?" with the reason on hover or focus; where it
 * has no capability the designed control stays in place, inert, with its reason.
 */

import type { ReactNode, RefObject } from 'react'
import { useState } from 'react'
import Link from 'next/link'
import { useFormatter, useTranslations } from 'next-intl'

import { WorkCaptureRoutineCadenceSchema } from '@sara/contracts'
import type { WorkCapture, WorkCaptureAction, WorkCaptureDispositionRequest, WorkCaptureListResponse, WorkCaptureTriageResult } from '@sara/contracts'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Avatar,
  Button,
  Checkbox,
  Field,
  Input,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StateNotice,
  Textarea,
} from '@/design-system'
import type { TaskAssigneeOption } from '@/features/tasks/panes/detail/contract'
import { STAMP, formatDisplayStamp, formatRoutineCadence } from '@/i18n/formats'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'

import { useWorkCapturePage } from './work-data'
import { CaptureList } from './WorkCaptureList'
import {
  AUDIO_UPLOAD_LIMIT_CODE,
  audioLimitLine,
  readCaptureMediaUpload,
  refusedAudioLimitMb,
  WorkCaptureAttachments,
  WorkCaptureMedia,
  type CaptureMediaDraft,
  type CaptureUploadState,
} from './WorkCaptureMedia'
import {
  HandedOverRows,
  HandoverButton,
  UndoneHandoverNote,
  type AcceptedAttachment,
  type HandoverInput,
  type HandoverReceipt,
} from './WorkHandover'
import { ListLoading } from './WorkParts'
import ui from './WorkUi.module.css'
import styles from './WorkBoxV4.module.css'

type CapturePage = ReturnType<typeof useWorkCapturePage>
type WorkT = ReturnType<typeof useTranslations<'work'>>
type RoutineDraft = NonNullable<WorkCaptureTriageResult['routine_draft']>
type RoutineCadence = NonNullable<RoutineDraft['cadence']>
type RoutineEdits = NonNullable<WorkCaptureDispositionRequest['routine_draft']>

/** `null` = the page does not know the number; it is shown as "?" and never as a dash. */
export type Count = number | null

export interface WorkBoxV4Props {
  /** "Info von SARA": directly below the capture box, above the inbox. */
  infoSlot?: ReactNode
  captureRef: RefObject<HTMLTextAreaElement | null>
  text: string
  onTextChange(value: string): void
  mediaDrafts: CaptureMediaDraft[]
  onMediaDraftsChange(files: CaptureMediaDraft[]): void
  mediaUploads: Record<string, CaptureUploadState>
  mediaActivityPending: boolean
  onMediaActivityChange(pending: boolean): void
  onSaveCapture(): void
  onSaveAndHandOver(): void
  savePending: boolean
  captureReady: boolean
  receipt: { href: string; label: string } | null
  captureFailure: boolean
  capturePartialFailure: boolean
  captureFailureCode: string | null
  savingCaptureId: string | null
  captureFailureQuota: { current: number; maximum: number } | null
  inbox: CapturePage
  keptNotes: CapturePage
  archive: CapturePage
  archivePage: number
  archiveOpen: boolean
  onArchivePageChange(page: number): void
  onArchiveOpenChange(open: boolean): void
  onRetryArchive(): void
  onArchiveCapture(capture: WorkCapture, archived: boolean): void
  trash: CapturePage
  inboxPage: number
  notesPage: number
  trashPage: number
  onInboxPageChange(page: number): void
  onNotesPageChange(page: number): void
  onTrashPageChange(page: number): void
  onRetryInbox(): void
  onRetryNotes(): void
  onRetryTrash(): void
  onDisposition(capture: WorkCapture, action: WorkCaptureAction, routineDraft?: RoutineEdits): void
  onAnalyze(capture: WorkCapture): void
  onNotNow(capture: WorkCapture): void
  assignees: readonly TaskAssigneeOption[]
  assigneesLoading: boolean
  assigneesError?: boolean
  onRetryAssignees?(): void
  onHandOver(capture: WorkCapture, input: HandoverInput): Promise<string | null>
  handedOver: CapturePage
  handedOverPage: number
  onHandedOverPageChange(page: number): void
  onRetryHandedOver(): void
  onUndoHandover(capture: WorkCapture, requestId: string): void
  onShareAttachments(
    capture: WorkCapture,
    receipt: HandoverReceipt,
    recipientProfileId: string,
    accepted: AcceptedAttachment[]
  ): Promise<string | null>
  onTrashCapture(capture: WorkCapture): void
  onRestoreCapture(capture: WorkCapture): void
  pendingAction: { id: string; action: string } | null
  actionErrors: Record<string, string>
  onClearActionError(id: string): void
  mineContent: ReactNode
  mineCount: Count
  mineTools?: ReactNode
  madeTodoCaptures: CapturePage
  madeTodoPage: number
  onMadeTodoPageChange(page: number): void
  onRetryMadeTodo(): void
  receiptsOpen: boolean
  onReceiptsOpenChange(open: boolean): void
  doneContent: ReactNode
  doneCount: Count
  doneOpen: boolean
  onDoneOpenChange(open: boolean): void
  notesOpen: boolean
  onNotesOpenChange(open: boolean): void
  trashOpen: boolean
  onTrashOpenChange(open: boolean): void
}

/** "?" for a value the backend does not deliver. The reason is the tooltip and the label. */
export function Unknown({ reason }: { reason: string }) {
  return (
    <span className={ui.unknown} title={reason} aria-label={reason} role="note" tabIndex={0}>
      ?
    </span>
  )
}

function CountValue({ value, reason }: { value: Count; reason: string }) {
  if (value === null) {
    return (
      <span className={ui.sectionCount}>
        <Unknown reason={reason} />
      </span>
    )
  }
  if (value === 0) return null
  return <span className={ui.sectionCount}>{value}</span>
}

export function SectionHead({
  id,
  label,
  count,
  countReason,
  hint,
  hintAlign,
  tone = 'ring',
  tools,
  first = false,
  spacing,
}: {
  /** The reference gives Flow's sections and Timeline's date header their own insets. */
  spacing?: 'flow' | 'dates'
  id: string
  label: string
  count: Count
  countReason: string
  hint?: string
  hintAlign?: 'end'
  tone?: 'ring' | 'teal' | 'solid' | 'tealSolid' | 'none'
  tools?: ReactNode
  first?: boolean
}) {
  return (
    <div
      className={ui.sectionHead}
      data-first={first || undefined}
      data-spacing={spacing}
      data-work-el="section-head"
    >
      {tone === 'none' ? null : (
        <span className={ui.sectionDot} data-tone={tone} aria-hidden="true" />
      )}
      <h2 className={ui.sectionLabel} id={id}>
        {label}
      </h2>
      <CountValue value={count} reason={countReason} />
      {hint ? (
        <p className={ui.sectionHint} data-align={hintAlign}>
          {hint}
        </p>
      ) : null}
      {tools ? <div className={ui.sectionTools}>{tools}</div> : null}
    </div>
  )
}

export function Disclosure({
  id,
  label,
  count,
  countReason,
  hint,
  disabled = false,
  open,
  onOpenChange,
  children,
}: {
  id: string
  label: string
  count: Count
  countReason: string
  hint?: string
  disabled?: boolean
  open: boolean
  onOpenChange(open: boolean): void
  children: ReactNode
}) {
  return (
    <section aria-labelledby={id} className={ui.disclosure} data-work-el="disclosure">
      <Accordion
        type="single"
        collapsible
        variant="plain"
        value={open ? id : ''}
        onValueChange={(value) => onOpenChange(value === id)}
      >
        <AccordionItem value={id}>
          <AccordionTrigger disabled={disabled}>
            <span className={ui.foldHead}>
              <span className={ui.sectionLabel} id={id}>
                {label}
              </span>
              <CountValue value={count} reason={countReason} />
              {hint ? <span className={ui.sectionHint}>{hint}</span> : null}
            </span>
          </AccordionTrigger>
          <AccordionContent>{children}</AccordionContent>
        </AccordionItem>
      </Accordion>
    </section>
  )
}

function Pager({
  page,
  pageInfo,
  onPageChange,
  t,
}: {
  page: number
  pageInfo: WorkCaptureListResponse['page_info']
  onPageChange(page: number): void
  t: WorkT
}) {
  if (page <= 1 && !pageInfo.has_next_page) return null
  return (
    <nav className={ui.pager} aria-label={t('box.captures.pagination')}>
      <span>{t('box.captures.pageStatus', { page, total: pageInfo.total })}</span>
      <div className={ui.pagerButtons}>
        <Button
          variant="neutral"
          size="xs"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          {t('tasks.previous')}
        </Button>
        <Button
          variant="neutral"
          size="xs"
          disabled={!pageInfo.has_next_page}
          onClick={() => onPageChange(page + 1)}
        >
          {t('tasks.next')}
        </Button>
      </div>
    </nav>
  )
}

/** Loading, failure and emptiness of one capture list, in the list's place. */
function ListState({
  query,
  empty,
  retry,
  t,
}: {
  query: CapturePage
  empty: string
  retry(): void
  t: WorkT
}) {
  if (!query.scopeReady) return <ListLoading label={t('box.captures.scopeLoading')} />
  if (query.isError) {
    return (
      <StateNotice
        kind="error"
        message={t('box.captures.loadFailed')}
        action={{ label: t('tasks.retry'), onAction: retry }}
      />
    )
  }
  if (!query.data) return <ListLoading label={t('box.captures.loading')} />
  if (query.data.items.length === 0) return <StateNotice kind="empty" message={empty} />
  return null
}

function useDropTime(t: WorkT) {
  const formatter = useFormatter()
  return (value: string | null | undefined): string | null => {
    if (!value) return null
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return null
    const now = new Date()
    const startOfDay = (input: Date) =>
      new Date(input.getFullYear(), input.getMonth(), input.getDate()).getTime()
    const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000)
    const time = formatDisplayStamp(null, date, undefined, { style: STAMP.clock, plain: true })
    if (days === 0) return t('box.captures.whenToday', { time })
    if (days === 1) return t('box.captures.whenYesterday', { time })
    if (days > 1 && days < 7) {
      return formatDisplayStamp(null, date, undefined, { style: { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }, plain: true })
    }
    return formatter.dateTime(date, { dateStyle: 'medium' })
  }
}

function CaptureCards({
  captures,
  mode,
  pendingAction,
  actionErrors,
  onDisposition,
  onAnalyze,
  onTrash,
  onRestore,
  onArchive,
  onClearActionError,
  refreshKey,
  savingCaptureId,
  t,
}: {
  savingCaptureId?: string | null
  captures: WorkCapture[]
  mode: 'inbox' | 'notes' | 'trash' | 'receipts' | 'archive'
  pendingAction: { id: string; action: string } | null
  actionErrors: Record<string, string>
  onDisposition(capture: WorkCapture, action: WorkCaptureAction): void
  onAnalyze(capture: WorkCapture): void
  onTrash(capture: WorkCapture): void
  onRestore(capture: WorkCapture): void
  onArchive?(capture: WorkCapture, archived: boolean): void
  onClearActionError(id: string): void
  refreshKey?: number
  t: WorkT
}) {
  const when = useDropTime(t)
  const [transcriptReady, setTranscriptReady] = useState<Record<string, boolean>>({})
  const [transcriptModels, setTranscriptModels] = useState<Record<string, string[]>>({})

  return (
    <CaptureList captures={captures} listKey={mode}>
      {captures.map((capture) => {
        const waiting = pendingAction?.id === capture.id ? pendingAction.action : null
        const locked = Boolean(pendingAction)
        const failure = actionErrors[capture.id]
        const readiness = readCaptureMediaUpload(capture)
        const mediaIncomplete = readiness
          ? readiness.state === 'pending' || readiness.state === 'attention_required'
          : false
        // A capture without typed text is decidable through its released, stored transcript.
        const hasDecisionContent =
          !mediaIncomplete &&
          (capture.raw_text.trim().length > 0 ||
            capture.triage.result !== null ||
            transcriptReady[capture.id] === true)
        const blockedReason = mediaIncomplete
          ? t('box.captures.mediaIncomplete')
          : t('box.captures.mediaNeedsTextOrProposal')
        const purgeTime = capture.purge_at ? new Date(capture.purge_at).getTime() : NaN
        const restorable = mode === 'trash' && Number.isFinite(purgeTime) && purgeTime > Date.now()
        // Kept past its purge date because another record still points at one of its attachments.
        const retained =
          mode === 'trash' &&
          (capture as { retained_reason?: string | null }).retained_reason ===
            'linked_asset_reference'
        const dropped = when(capture.created_at)
        const triageLine =
          capture.triage.status === 'processing'
            ? t('box.captures.saraReading')
            : capture.triage.status === 'failed'
              ? t('box.captures.saraCouldNotRead')
              : null
        const decide = (action: WorkCaptureAction) => {
          if (!hasDecisionContent || locked) return
          onClearActionError(capture.id)
          onDisposition(capture, action)
        }

        return (
          <li
            key={capture.id}
            className={`${ui.card} ${styles.captureCard}`}
            data-work-el="capture-card"
          >
            {capture.raw_text ? <p className={styles.captureText}>{capture.raw_text}</p> : null}
            {capture.source_kind === 'media' ? (
              <WorkCaptureAttachments
                captureId={capture.id}
                manifest={capture.media_manifest}
                mediaUpload={readCaptureMediaUpload(capture)}
                uploadInFlight={capture.id === savingCaptureId}
                onTranscriptReady={(ready) =>
                  setTranscriptReady((current) =>
                    current[capture.id] === ready ? current : { ...current, [capture.id]: ready }
                  )
                }
                onTranscriptModels={(models) =>
                  setTranscriptModels((current) => {
                    const previous = current[capture.id] ?? []
                    if (
                      previous.length === models.length &&
                      previous.every((model, index) => model === models[index])
                    ) {
                      return current
                    }
                    const next = { ...current }
                    if (models.length) next[capture.id] = models
                    else delete next[capture.id]
                    return next
                  })
                }
                refreshKey={refreshKey}
                processingControls={mode !== 'trash'}
              />
            ) : null}
            {mode === 'inbox' ? <UndoneHandoverNote capture={capture} /> : null}
            <div className={styles.captureFoot}>
              <p className={styles.captureMeta} data-work-el="capture-meta">
                <span>
                  {dropped ? (
                    t('box.captures.dropped', { when: dropped })
                  ) : (
                    <Unknown reason={t('box.captures.droppedUnknown')} />
                  )}
                </span>
                {transcriptModels[capture.id]?.map((model) => (
                  <span key={model} data-work-el="capture-transcript-model">
                    {model}
                  </span>
                ))}
                {mode === 'inbox' && triageLine ? <span>{triageLine}</span> : null}
                {mode === 'trash' && capture.deleted_at ? (
                  <span>
                    {t('box.captures.deletedAt', {
                      date: when(capture.deleted_at) ?? t('reads.unknown'),
                    })}
                  </span>
                ) : null}
                {mode === 'trash' && capture.purge_at && !retained ? (
                  <span>
                    {t('box.captures.purgeAt', {
                      date: when(capture.purge_at) ?? t('reads.unknown'),
                    })}
                  </span>
                ) : null}
                {capture.destination ? (
                  <Link href={capture.destination.href}>
                    {t('box.captures.destination', {
                      kind: t(`box.captures.destinationKinds.${capture.destination.kind}`),
                      label: capture.destination.label,
                    })}
                  </Link>
                ) : null}
              </p>
              {mode === 'inbox' ? (
                <Button
                  variant="ghost"
                  size="3xs"
                  iconOnly
                  loading={waiting === 'trash'}
                  icon="action.delete"
                  className={styles.trashButton}
                  aria-label={t('box.captures.trash')}
                  title={t('box.captures.trash')}
                  disabled={locked}
                  onClick={() => {
                    onClearActionError(capture.id)
                    onTrash(capture)
                  }}
                />
              ) : null}
              <div className={styles.captureActions} data-mode={mode}>
                {mode === 'inbox' ? (
                  <>
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={locked}
                      disabledReason={!hasDecisionContent ? blockedReason : undefined}
                      onClick={() => decide('keep_note')}
                    >
                      {t('box.captures.keepNote')}
                    </Button>
                    <Button
                      variant="neutral"
                      size="xs"
                      disabled={locked}
                      disabledReason={!hasDecisionContent ? blockedReason : undefined}
                      onClick={() => decide('make_todo')}
                    >
                      {t('box.captures.makeTodo')}
                    </Button>
                    <Button
                      size="xs"
                      loading={waiting === 'analyze'}
                      leadingIcon="action.forwardMessage"
                      disabled={locked}
                      onClick={() => onAnalyze(capture)}
                    >
                      {capture.triage.status === 'failed' ||
                        capture.triage.status === 'processing'
                          ? t('box.captures.retryAnalysis')
                          : t('box.captures.saraHandlesIt')}
                    </Button>
                  </>
                ) : null}
                {mode === 'inbox' || mode === 'archive' ? (
                  <Button
                    variant="neutral"
                    size="xs"
                    disabled={locked}
                    aria-busy={waiting === 'archive' || waiting === 'unarchive' || undefined}
                    onClick={() => {
                      onClearActionError(capture.id)
                      onArchive?.(capture, mode === 'inbox')
                    }}
                  >
                    {t(mode === 'inbox' ? 'box.captures.archive' : 'box.captures.unarchive')}
                  </Button>
                ) : null}
                {mode === 'trash' ? (
                  retained ? null : restorable ? (
                    <Button
                      variant="neutral"
                      size="xs"
                      disabled={locked}
                      onClick={() => {
                        onClearActionError(capture.id)
                        onRestore(capture)
                      }}
                    >
                      {t('box.captures.restore')}
                    </Button>
                  ) : (
                    <span className={styles.captureMeta}>{t('box.captures.restoreExpired')}</span>
                  )
                ) : null}
              </div>
            </div>
            {retained ? (
              <p className={styles.cardNote} data-work-el="capture-retained">
                {t('box.captures.retained')}
              </p>
            ) : null}
            {failure && !(retained && failure === t('box.captures.retained')) ? (
              <Alert density="compact" tone="danger" icon="status.error" description={failure} />
            ) : null}
            {capture.triage.status === 'failed' && capture.triage.error_code ? (
              <Alert
                density="compact"
                tone="danger"
                icon="status.error"
                description={t(`box.captures.triageFailures.${capture.triage.error_code}`)}
              />
            ) : null}
          </li>
        )
      })}
    </CaptureList>
  )
}

export function SaraFace({ size }: { size: 28 | 34 }) {
  return SARA_PORTRAIT_SRC ? (
    // The portrait is a fingerprinted static file; next/image would add nothing at this size.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={SARA_PORTRAIT_SRC}
      alt="SARA"
      width={size}
      height={size}
      className={styles.saraFace}
    />
  ) : (
    <Avatar name="SARA" size="xs" />
  )
}

export function routineDraftCadenceLabel(value: RoutineCadence, t: WorkT, fmt: ReturnType<typeof useFormatter>) {
  return formatRoutineCadence(value, fmt, (kind, values) => t(`box.routineDraft.cadence.${kind}`, values))
}

function RoutineDraftProposal({ capture, draft, overlap, locked, waiting, onDisposition }: {
  capture: WorkCapture
  draft: RoutineDraft
  overlap: WorkCaptureTriageResult['overlap']
  locked: boolean
  waiting: string | null
  onDisposition: WorkBoxV4Props['onDisposition']
}) {
  const t = useTranslations('work')
  const fmt = useFormatter()
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(draft.name)
  const [cadence, setCadence] = useState(draft.cadence)
  const [answer, setAnswer] = useState('')
  const weekday = (day: number) => fmt.dateTime(new Date(Date.UTC(2023, 0, 1 + day)), {
    weekday: 'long', timeZone: 'UTC',
  })
  const cadenceLabel = (value: RoutineCadence) => routineDraftCadenceLabel(value, t, fmt)
  const validCadence = WorkCaptureRoutineCadenceSchema.safeParse(cadence).success
  const matches = overlap.status === 'checked' ? overlap.matches : []

  if ('source' in draft) {
    const provenance = draft.provenance
    let sourceHref: string | null = null
    if (provenance?.thread_id) {
      const params = new URLSearchParams({ conversation: provenance.thread_id })
      if (provenance.message_id) params.set('message', provenance.message_id)
      sourceHref = `/chat?${params}`
    } else if (provenance?.task_id) {
      sourceHref = `/tasks?task=${encodeURIComponent(provenance.task_id)}`
    } else if (provenance?.routine_id) {
      sourceHref = `/work?routine=${encodeURIComponent(provenance.routine_id)}`
    }
    const sourceLabel = t(`box.routineDraft.sources.${draft.source}`)
    const changed = (field: typeof draft.changes[number]) => draft.target !== null && draft.changes.includes(field)
    return (
      <>
        <div className={styles.byline}>
          <SaraFace size={28} />
          <p>{t('box.routineDraft.chatReview')}</p>
        </div>
        <dl className={styles.facts} data-work-el="routine-draft-facts">
          {provenance ? (
            <div data-work-el="routine-draft-source">
              <dt>{t('box.routineDraft.source')}</dt>
              <dd>{sourceHref ? <Link href={sourceHref}>{sourceLabel}</Link> : sourceLabel}</dd>
            </div>
          ) : null}
          {draft.target ? (
            <div>
              <dt>{t('box.routineDraft.target')}</dt>
              <dd><Link href={`/work?routine=${encodeURIComponent(draft.target.id)}`}>{draft.target.name}</Link></dd>
            </div>
          ) : null}
          <div>
            <dt>{t(changed('name') ? 'box.routineDraft.newName' : 'box.routineDraft.name')}</dt>
            <dd>{draft.name}</dd>
          </div>
          <div>
            <dt>{t(changed('text') ? 'box.routineDraft.newInstruction' : 'box.routineDraft.instruction')}</dt>
            <dd><span className={styles.instruction}>{draft.text}</span></dd>
          </div>
          <div>
            <dt>{t(changed('cadence') ? 'box.routineDraft.newRhythm' : 'box.routineDraft.rhythm')}</dt>
            <dd>{cadenceLabel(draft.cadence)}</dd>
          </div>
          {draft.routine_class !== undefined ? (
            <div>
              <dt>{t('box.routineDraft.routineClass')}</dt>
              <dd>{t(`box.routineDraft.classes.${draft.routine_class}`)}</dd>
            </div>
          ) : null}
          {draft.routine_daily_limit !== undefined ? (
            <div>
              <dt>{t('box.routineDraft.dailyLimit')}</dt>
              <dd>{draft.routine_daily_limit === null ? t('box.routineDraft.noDailyLimit')
                : t('box.routineDraft.dailyLimitValue', { count: draft.routine_daily_limit })}</dd>
            </div>
          ) : null}
        </dl>
        <div className={styles.routineActions}>
          <Button size="compact" disabled={locked || !!draft.approved_at}
            loading={waiting === 'make_routine'} data-work-el="chat-routine-draft-approve"
            onClick={() => onDisposition(capture, 'make_routine', { fingerprint: draft.fingerprint })}>
            {t(draft.target ? 'box.routineDraft.approveUpdate' : 'box.routineDraft.approveCreate')}
          </Button>
        </div>
      </>
    )
  }

  return (
    <>
      <div className={styles.byline}>
        <SaraFace size={28} />
        <p>{t(cadence?.kind === 'monthly_day' || cadence?.kind === 'monthly_first_workday'
          ? 'box.routineDraft.verdictMonthly' : 'box.routineDraft.verdict')}</p>
      </div>
      <dl className={styles.facts} data-work-el="routine-draft-facts">
        <div>
          <dt>{t('box.routineDraft.name')}</dt>
          <dd>{editing ? (
            <Input aria-label={t('box.routineDraft.name')} value={name} required disabled={locked}
              onChange={(event) => setName(event.target.value)} />
          ) : name}</dd>
        </div>
        <div>
          <dt>{t('box.routineDraft.rhythm')}</dt>
          <dd>
            {cadence ? cadenceLabel(cadence) : t('box.routineDraft.unsupported')}
            {!draft.cadence && draft.cadence_suggestion ? (
              <p className={styles.cardNote}>{t('box.routineDraft.suggestion', {
                cadence: cadenceLabel(draft.cadence_suggestion),
              })}</p>
            ) : null}
            {editing ? (
              <div className={styles.routineFields}>
                <Select value={cadence?.kind ?? ''} disabled={locked} onValueChange={(kind) => {
                  const time = cadence && cadence.kind !== 'hourly' ? cadence.time : '08:00'
                  switch (kind) {
                    case 'hourly': setCadence({ kind }); break
                    case 'weekly': setCadence({ kind, time, weekdays: [1] }); break
                    case 'monthly_day': setCadence({ kind, time, day: 1 }); break
                    case 'daily': case 'monthly_first_workday': setCadence({ kind, time }); break
                  }
                }}>
                  <SelectTrigger aria-label={t('box.routineDraft.rhythm')}><SelectValue placeholder={t('box.routineDraft.chooseCadence')} /></SelectTrigger>
                  <SelectContent>
                    {(['hourly', 'daily', 'weekly', 'monthly_day', 'monthly_first_workday'] as const).map((kind) => (
                      <SelectItem key={kind} value={kind}>{t(`routine.${kind}`)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {cadence && cadence.kind !== 'hourly' ? (
                  <Field label={t('routine.time')}>
                    <Input type="time" value={cadence.time} disabled={locked} required
                      onChange={(event) => setCadence({ ...cadence, time: event.target.value })} />
                  </Field>
                ) : null}
                {cadence?.kind === 'monthly_day' ? (
                  <Field label={t('routine.day')}>
                    <Input type="number" min={1} max={31} value={cadence.day} disabled={locked} required
                      onChange={(event) => setCadence({ ...cadence, day: Number(event.target.value) })} />
                  </Field>
                ) : null}
                {cadence?.kind === 'weekly' ? (
                  <fieldset className={styles.routineFields}>
                    <legend>{t('routine.weekdays')}</legend>
                    {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                      <label key={day} className={styles.routineChoice}>
                        <Checkbox flush disabled={locked} checked={cadence.weekdays.includes(day)}
                          onCheckedChange={(checked) => setCadence({ ...cadence,
                            weekdays: checked === true ? [...cadence.weekdays, day] : cadence.weekdays.filter((value) => value !== day),
                          })} />
                        {weekday(day)}
                      </label>
                    ))}
                  </fieldset>
                ) : null}
              </div>
            ) : null}
            {!draft.cadence && draft.cadence_suggestion ? (
              <div className={styles.routineActions}>
                <Button variant="secondary" size="compact" disabled={locked}
                  onClick={() => setCadence(draft.cadence_suggestion)}>
                  {t('box.routineDraft.useSuggestion')}
                </Button>
              </div>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>{t('box.routineDraft.holder')}</dt>
          <dd>{t('box.routineDraft.signoff', { name: draft.holder_name })}</dd>
        </div>
        <div>
          <dt>{t('box.routineDraft.preparation')}</dt>
          <dd>{draft.preparation_sentence}</dd>
        </div>
      </dl>
      <div className={styles.routineFields}>
        <p id={`routine-question-${capture.id}`} className={styles.routineQuestion}>{draft.question.text}</p>
        <RadioGroup aria-labelledby={`routine-question-${capture.id}`} value={answer}
          onValueChange={setAnswer} disabled={locked}>
          {draft.question.choices.map((choice, index) => (
            <label key={index} className={styles.routineChoice}>
              <RadioGroupItem flush value={choice} />
              {choice}
            </label>
          ))}
        </RadioGroup>
      </div>
      <p className={styles.cardNote}>{t('box.routineDraft.footer')}</p>
      {matches.map((match) => (
        <p key={match.routine_id} className={styles.cardNote} data-work-el="routine-overlap">
          {t.rich('box.routineDraft.alreadyExists', {
            name: match.name,
            routine: (label) => <Link href={`/work?routine=${encodeURIComponent(match.routine_id)}`}>{label}</Link>,
          })}
        </p>
      ))}
      <div className={styles.routineActions}>
        <Button size="compact" disabled={locked || matches.length > 0 || !name.trim() || !validCadence || !answer}
          loading={waiting === 'make_routine'}
          onClick={() => onDisposition(capture, 'make_routine', { name: name.trim(), cadence, answer })}>
          {t('box.routineDraft.makeIt')}
        </Button>
        <Button variant="secondary" size="compact" disabled={locked} aria-expanded={editing}
          onClick={() => setEditing(!editing)}>
          {t(editing ? 'box.routineDraft.finishEditing' : 'box.routineDraft.changeIt')}
        </Button>
      </div>
    </>
  )
}

export function WorkBoxV4({
  captureRef,
  text,
  onTextChange,
  mediaDrafts,
  onMediaDraftsChange,
  mediaUploads,
  mediaActivityPending,
  onMediaActivityChange,
  onSaveCapture,
  onSaveAndHandOver,
  savePending,
  captureReady,
  receipt,
  captureFailure,
  capturePartialFailure,
  captureFailureCode,
  savingCaptureId,
  captureFailureQuota,
  inbox,
  infoSlot,
  keptNotes,
  archive,
  archivePage,
  archiveOpen,
  onArchivePageChange,
  onArchiveOpenChange,
  onRetryArchive,
  onArchiveCapture,
  trash,
  inboxPage,
  notesPage,
  trashPage,
  onInboxPageChange,
  onNotesPageChange,
  onTrashPageChange,
  onRetryInbox,
  onRetryNotes,
  onRetryTrash,
  onDisposition,
  onAnalyze,
  onNotNow,
  assignees,
  assigneesLoading,
  assigneesError,
  onRetryAssignees,
  onHandOver,
  handedOver,
  handedOverPage,
  onHandedOverPageChange,
  onRetryHandedOver,
  onUndoHandover,
  onShareAttachments,
  onTrashCapture,
  onRestoreCapture,
  pendingAction,
  actionErrors,
  onClearActionError,
  mineContent,
  mineCount,
  mineTools,
  madeTodoCaptures,
  madeTodoPage,
  onMadeTodoPageChange,
  onRetryMadeTodo,
  receiptsOpen,
  onReceiptsOpenChange,
  doneContent,
  doneCount,
  doneOpen,
  onDoneOpenChange,
  notesOpen,
  onNotesOpenChange,
  trashOpen,
  onTrashOpenChange,
}: WorkBoxV4Props) {
  const t = useTranslations('work')
  const when = useDropTime(t)
  const hasText = text.trim().length > 0
  const hasInput = hasText || mediaDrafts.length > 0
  const saveDisabled = !hasInput || !captureReady || savePending || mediaActivityPending

  const inboxItems = inbox.data?.items ?? []
  const sara = assignees.find((option) => option.kind === 'agent' && option.agentKey === 'sara_chief_of_staff')
  const processingCount = inboxItems.filter((capture) =>
    capture.triage.status === 'processing' ||
    (pendingAction?.id === capture.id && pendingAction.action === 'analyze')
  ).length
  const proposalCaptures = inboxItems.filter((capture) => capture.triage.result !== null)
  const untriagedCaptures = inboxItems.filter((capture) => capture.triage.result === null)
  // The list is paged as one, so the split into "dropped" and "read" is only known when the
  // whole box fits on the loaded page.
  const inboxInfo = inbox.data?.page_info
  const wholeBoxLoaded = Boolean(inboxInfo && inboxPage === 1 && !inboxInfo.has_next_page)
  const untriagedCount: Count = wholeBoxLoaded ? untriagedCaptures.length : null
  const proposalCount: Count = wholeBoxLoaded ? proposalCaptures.length : null
  const splitReason = inbox.data ? t('box.counts.splitUnknown') : t('box.counts.loading')
  const listCount = (query: CapturePage): Count => query.data?.page_info.total ?? null
  const locked = Boolean(pendingAction)

  return (
    <div className={ui.column} data-work-el="column">
      <section
        className={styles.composer}
        aria-label={t('box.capture.title')}
        data-work-el="composer"
      >
        <WorkCaptureMedia
          files={mediaDrafts}
          onFilesChange={onMediaDraftsChange}
          uploads={mediaUploads}
          disabled={!captureReady || savePending}
          onActivityPendingChange={onMediaActivityChange}
          hint={
            captureFailure ? (
              <span className={styles.hintError} role="alert">
                {capturePartialFailure
                  ? captureFailureCode === AUDIO_UPLOAD_LIMIT_CODE
                    ? audioLimitLine(t, refusedAudioLimitMb(mediaUploads))
                    : captureFailureCode === 'UPLOAD_RESOURCE_QUOTA_EXCEEDED'
                      ? captureFailureQuota
                        ? t('media.codes.quotaCounted', captureFailureQuota)
                        : t('media.codes.quotaKept')
                      : t('box.captures.mediaUploadIncomplete')
                  : t('box.captures.saveFailed')}
              </span>
            ) : receipt ? (
              <span role="status">
                {receipt.label} <Link href={receipt.href}>{t('box.receipts.open')}</Link>
              </span>
            ) : !captureReady ? (
              <span role="status">{t('box.captures.scopeLoading')}</span>
            ) : (
              <span id="work-box-capture-hint">{t('box.capture.keyboard')}</span>
            )
          }
          actions={
            <>
              <Button
                variant="neutral"
                size="sm"
                data-work-el="save-only"
                loading={savePending}
                disabled={saveDisabled}
                onClick={onSaveCapture}
              >
                {capturePartialFailure ? t('box.capture.saveAgain') : t('box.capture.saveOnly')}
              </Button>
              <Button
                size="sm"
                data-work-el="save-hand-over"
                disabled={saveDisabled}
                onClick={onSaveAndHandOver}
              >
                {t('box.capture.saveAndHandOver')}
              </Button>
            </>
          }
        >
          <label className={ui.srOnly} htmlFor="work-capture">
            {t('box.capture.title')}
          </label>
          <Textarea
            appearance="bare"
            id="work-capture"
            ref={captureRef}
            autoGrow
            maxRows={16}
            data-work-el="prompt"
            rows={3}
            value={text}
            disabled={!captureReady || savePending}
            onChange={(event) => onTextChange(event.target.value)}
            onKeyDown={(event) => {
              if (!(event.metaKey || event.ctrlKey) || event.key !== 'Enter') return
              event.preventDefault()
              if (saveDisabled) return
              if (event.shiftKey) onSaveCapture()
              else onSaveAndHandOver()
            }}
            placeholder={t('box.capture.placeholder')}
            aria-describedby="work-box-capture-hint"
          />
        </WorkCaptureMedia>
      </section>

      {infoSlot}

      <section aria-labelledby="work-box-intake-title">
        <SectionHead
          id="work-box-intake-title"
          label={t('box.sections.box')}
          count={untriagedCount}
          countReason={splitReason}
          hint={t('box.sections.boxHint')}
        />
        <ListState query={inbox} empty={t('box.captures.inboxEmpty')} retry={onRetryInbox} t={t} />
        {inboxItems.length ? (
          untriagedCaptures.length ? (
            <CaptureCards
              captures={untriagedCaptures}
              savingCaptureId={savingCaptureId}
              mode="inbox"
              pendingAction={pendingAction}
              actionErrors={actionErrors}
              onDisposition={onDisposition}
              onAnalyze={onAnalyze}
              onTrash={onTrashCapture}
              onRestore={onRestoreCapture}
              onArchive={onArchiveCapture}
              onClearActionError={onClearActionError}
              refreshKey={inbox.dataUpdatedAt}
              t={t}
            />
          ) : (
            <StateNotice kind="empty" message={t('box.captures.proposalsOnThisPage')} />
          )
        ) : null}
      </section>

      <section aria-labelledby="work-box-proposals-title">
        <SectionHead
          id="work-box-proposals-title"
          label={t('box.sections.read')}
          count={proposalCount}
          countReason={splitReason}
          hint={t('box.sections.readHint')}
          tone="teal"
        />
        {inbox.data && processingCount > 0 ? (
          <StateNotice kind="loading" message={t('box.captures.readingNow', { count: processingCount })} />
        ) : inbox.data && proposalCaptures.length === 0 ? (
          <StateNotice kind="empty" message={t('box.captures.noProposalsOnPage')} />
        ) : null}
        {proposalCaptures.length ? (
          <CaptureList captures={proposalCaptures} listKey="proposals">
            {proposalCaptures.map((capture) => {
              const proposal = capture.triage.result!
              const waiting = pendingAction?.id === capture.id ? pendingAction.action : null
              const dropped = when(capture.created_at)
              const decided =
                capture.triage.status === 'deferred' ? when(capture.triage.decision_at) : null
              return (
                <li
                  key={capture.id}
                  className={`${ui.card} ${styles.proposalCard}`}
                  data-work-el="proposal-card"
                >
                  <blockquote className={styles.quote}>
                    <p>{capture.raw_text || t('box.captures.mediaEvidence')}</p>
                    <footer>
                      {dropped ? t('box.captures.dropped', { when: dropped }) : null}
                      {decided ? ` · ${t('box.captures.deferredOn', { when: decided })}` : null}
                      <Button
                        variant="ghost"
                        size="3xs"
                        iconOnly
                        icon="action.delete"
                        aria-label={t('box.captures.trash')}
                        title={t('box.captures.trash')}
                        disabled={locked}
                        onClick={() => {
                          onClearActionError(capture.id)
                          onTrashCapture(capture)
                        }}
                      />
                    </footer>
                  </blockquote>
                  {capture.source_kind === 'media' ? (
                    <WorkCaptureAttachments
                      captureId={capture.id}
                      manifest={capture.media_manifest}
                      mediaUpload={readCaptureMediaUpload(capture)}
                      refreshKey={inbox.dataUpdatedAt}
                    />
                  ) : null}
                  <UndoneHandoverNote capture={capture} />
                  {proposal.kind === 'routine' && proposal.routine_draft ? (
                    <RoutineDraftProposal
                      key={capture.triage.request_id}
                      capture={capture}
                      draft={proposal.routine_draft}
                      overlap={proposal.overlap}
                      locked={locked}
                      waiting={waiting}
                      onDisposition={onDisposition}
                    />
                  ) : (
                    <>
                      <div className={styles.byline}>
                        <SaraFace size={28} />
                        <p>{proposal.summary}</p>
                      </div>
                      <dl className={styles.facts}>
                        <div>
                          <dt>{t('box.captures.proposalKind')}</dt>
                          <dd>{t(`box.captures.kinds.${proposal.kind}`)}</dd>
                        </div>
                        <div>
                          <dt>{t('box.captures.proposalCarrier')}</dt>
                          <dd>
                            {sara ? t('box.captures.carrierDefault', { name: sara.label })
                              : t(assigneesLoading ? 'handover.recipientLoading' : 'handover.saraUnavailable')}
                          </dd>
                        </div>
                        <div>
                          <dt>{t('box.captures.proposalFirstStep')}</dt>
                          <dd>{proposal.first_step}</dd>
                        </div>
                        {proposal.overlap.status !== 'not_checked' ? (
                          <div>
                            <dt>{t('box.captures.proposalOverlap')}</dt>
                            <dd>{proposal.overlap.coverage}</dd>
                          </div>
                        ) : null}
                      </dl>
                    </>
                  )}
                  {proposal.unread_attachments.length ? (
                    <p className={styles.cardNote} data-work-el="proposal-unread-attachments">
                      {t('box.captures.unreadAttachments', {
                        count: proposal.unread_attachments.length,
                        list: proposal.unread_attachments
                          .map(
                            (entry) =>
                              `${entry.filename || t('box.captures.unreadAttachmentUnnamed')} (${t(
                                `box.captures.unreadAttachmentReasons.${entry.reason}`
                              )})`
                          )
                          .join(', '),
                      })}
                    </p>
                  ) : null}
                  {proposal.kind === 'routine' && proposal.routine_draft ? null : (
                  <div className={styles.proposalActions}>
                    <HandoverButton
                      captureId={capture.id}
                      slots={capture.media_manifest}
                      uploadComplete={readCaptureMediaUpload(capture)?.state === 'complete'}
                      firstStep={proposal.first_step}
                      attachmentCount={capture.media_manifest.length}
                      assignees={assignees}
                      assigneesLoading={assigneesLoading}
                      assigneesError={assigneesError}
                      onRetryAssignees={onRetryAssignees}
                      disabled={locked}
                      onHandOver={(input) => onHandOver(capture, input)}
                    />
                    <Button
                      variant="neutral"
                      size="sm"
                      loading={waiting === 'make_todo'}
                      disabled={locked}
                      onClick={() => onDisposition(capture, 'make_todo')}
                    >
                      {t('box.captures.makeTodo')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={locked}
                      onClick={() => onDisposition(capture, 'keep_note')}
                    >
                      {t('box.captures.keepNote')}
                    </Button>
                    <Button
                      variant="neutral"
                      size="sm"
                      disabled={locked}
                      aria-busy={waiting === 'archive' || undefined}
                      onClick={() => onArchiveCapture(capture, true)}
                    >
                      {t('box.captures.archive')}
                    </Button>
                    {capture.triage.status === 'proposed' ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className={styles.notNow}
                        disabled={locked}
                        onClick={() => onNotNow(capture)}
                      >
                        {t('box.captures.notNow')}
                      </Button>
                    ) : null}
                  </div>
                  )}
                  {actionErrors[capture.id] ? (
                    <Alert
                      density="compact"
                      tone="danger"
                      icon="status.error"
                      description={actionErrors[capture.id]}
                    />
                  ) : null}
                </li>
              )
            })}
          </CaptureList>
        ) : null}
        {inbox.data ? (
          <Pager
            page={inboxPage}
            pageInfo={inbox.data.page_info}
            onPageChange={onInboxPageChange}
            t={t}
          />
        ) : null}
      </section>

      <section aria-labelledby="work-box-mine-title">
        <SectionHead
          id="work-box-mine-title"
          label={t('box.sections.mine')}
          count={mineCount}
          countReason={t('box.counts.loading')}
          hint={t('box.sections.mineHint')}
          tone="solid"
          tools={mineTools}
        />
        {mineContent}
        <div className={styles.receipts}>
          <Button
            variant="ghost"
            appearance="link"
            tone="accent"
            flush
            size="3xs"
            aria-expanded={receiptsOpen}
            onClick={() => onReceiptsOpenChange(!receiptsOpen)}
          >
            {t('box.sections.captureReceipts')}
            {madeTodoCaptures.data?.page_info.total
              ? ` · ${madeTodoCaptures.data.page_info.total}`
              : ''}
          </Button>
        </div>
        {receiptsOpen ? (
          <>
            <ListState
              query={madeTodoCaptures}
              empty={t('box.captures.receiptsEmpty')}
              retry={onRetryMadeTodo}
              t={t}
            />
            {madeTodoCaptures.data?.items.length ? (
              <>
                <CaptureCards
                  captures={madeTodoCaptures.data.items}
                  mode="receipts"
                  pendingAction={null}
                  actionErrors={{}}
                  onDisposition={() => undefined}
                  onAnalyze={() => undefined}
                  onTrash={() => undefined}
                  onRestore={() => undefined}
                  onClearActionError={() => undefined}
                  refreshKey={madeTodoCaptures.dataUpdatedAt}
                  t={t}
                />
                <Pager
                  page={madeTodoPage}
                  pageInfo={madeTodoCaptures.data.page_info}
                  onPageChange={onMadeTodoPageChange}
                  t={t}
                />
              </>
            ) : null}
          </>
        ) : null}
      </section>

      <Disclosure
        id="work-box-done-title"
        label={t('box.sections.done')}
        count={doneCount}
        countReason={t('box.counts.loading')}
        open={doneOpen}
        onOpenChange={onDoneOpenChange}
      >
        {doneContent}
      </Disclosure>

      <Disclosure
        id="work-box-notes-title"
        label={t('box.sections.notes')}
        count={listCount(keptNotes)}
        countReason={t('box.counts.loading')}
        hint={t('box.sections.notesHint')}
        open={notesOpen}
        onOpenChange={onNotesOpenChange}
      >
        <ListState
          query={keptNotes}
          empty={t('box.captures.notesEmpty')}
          retry={onRetryNotes}
          t={t}
        />
        {keptNotes.data?.items.length ? (
          <>
            <CaptureCards
              captures={keptNotes.data.items}
              mode="notes"
              pendingAction={pendingAction}
              actionErrors={actionErrors}
              onDisposition={onDisposition}
              onAnalyze={onAnalyze}
              onTrash={onTrashCapture}
              onRestore={onRestoreCapture}
              onArchive={onArchiveCapture}
              onClearActionError={onClearActionError}
              refreshKey={keptNotes.dataUpdatedAt}
              t={t}
            />
            <Pager
              page={notesPage}
              pageInfo={keptNotes.data.page_info}
              onPageChange={onNotesPageChange}
              t={t}
            />
          </>
        ) : null}
      </Disclosure>

      <section aria-labelledby="work-box-handoff-title">
        <SectionHead
          id="work-box-handoff-title"
          label={t('box.sections.handedOver')}
          count={listCount(handedOver)}
          countReason={t('box.counts.loading')}
          hint={t('box.sections.handedOverHint')}
          tone="tealSolid"
        />
        <ListState
          query={handedOver}
          empty={t('box.v4.handoffSlot')}
          retry={onRetryHandedOver}
          t={t}
        />
        {handedOver.data?.items.length ? (
          <>
            <HandedOverRows
              captures={handedOver.data.items}
              pendingId={pendingAction?.action === 'undo_handover' ? pendingAction.id : null}
              errors={actionErrors}
              onUndo={onUndoHandover}
              onShare={onShareAttachments}
              assignees={assignees}
            />
            <Pager
              page={handedOverPage}
              pageInfo={handedOver.data.page_info}
              onPageChange={onHandedOverPageChange}
              t={t}
            />
          </>
        ) : null}
      </section>

      <Disclosure
        id="work-box-archive-title"
        disabled={!archive.scopeReady}
        label={t('box.sections.archive')}
        count={listCount(archive)}
        countReason={t('box.counts.loading')}
        hint={t('box.sections.archiveHint')}
        open={archiveOpen}
        onOpenChange={onArchiveOpenChange}
      >
        <ListState
          query={archive}
          empty={t('box.captures.archiveEmpty')}
          retry={onRetryArchive}
          t={t}
        />
        {archive.data?.items.length ? (
          <>
            <CaptureCards
              captures={archive.data.items}
              mode="archive"
              pendingAction={pendingAction}
              actionErrors={actionErrors}
              onDisposition={onDisposition}
              onAnalyze={onAnalyze}
              onTrash={onTrashCapture}
              onRestore={onRestoreCapture}
              onArchive={onArchiveCapture}
              onClearActionError={onClearActionError}
              refreshKey={archive.dataUpdatedAt}
              t={t}
            />
            <Pager
              page={archivePage}
              pageInfo={archive.data.page_info}
              onPageChange={onArchivePageChange}
              t={t}
            />
          </>
        ) : null}
      </Disclosure>

      <Disclosure
        id="work-box-trash-title"
        label={t('box.sections.trash')}
        count={listCount(trash)}
        countReason={t('box.counts.loading')}
        hint={t('box.sections.trashHint')}
        open={trashOpen}
        onOpenChange={onTrashOpenChange}
      >
        <ListState query={trash} empty={t('box.captures.trashEmpty')} retry={onRetryTrash} t={t} />
        {trash.data?.items.length ? (
          <>
            <CaptureCards
              captures={trash.data.items}
              mode="trash"
              pendingAction={pendingAction}
              actionErrors={actionErrors}
              onDisposition={onDisposition}
              onAnalyze={onAnalyze}
              onTrash={onTrashCapture}
              onRestore={onRestoreCapture}
              onArchive={onArchiveCapture}
              onClearActionError={onClearActionError}
              refreshKey={trash.dataUpdatedAt}
              t={t}
            />
            <Pager
              page={trashPage}
              pageInfo={trash.data.page_info}
              onPageChange={onTrashPageChange}
              t={t}
            />
          </>
        ) : null}
      </Disclosure>
    </div>
  )
}

export default WorkBoxV4
