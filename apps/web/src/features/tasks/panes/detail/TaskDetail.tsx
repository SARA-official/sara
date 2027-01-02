'use client'

/**
 * The task detail drawer — 640px, the screen's whole width below 1080px (canon: "SARA Tasks Calm",
 * `drawerW: s.vw < 1080 ? '100%' : '640px'`).
 *
 * **It composes the read model with canonical detail reads.** The task's properties still come from
 * the shared list projection. Checklist rows, normal child Tasks, results, history and comments are
 * separate backend-owned collections fetched only for the open detail.
 *
 * **It is a modal overlay and behaves like one.** The focus idiom is ported from
 * `features/chat/panes/sources/SourcePeek.tsx` — focus moves in on open, Tab cycles inside, Escape
 * closes and focus returns to the control that opened it — ported rather than imported, because a
 * feature that imports another feature's component has made the two one feature.
 *
 * **The property list is live, and so are the title and the description.** Status, priority,
 * assignee and due date each call their own callback and each failure is reported where the edit
 * was made. `busy` disables all of them rather than hiding them: a control that vanishes mid-edit
 * is a control the reader will hunt for.
 *
 * **The title and the description are edited in place.** The title is a heading until it is asked
 * to become a field; the description is readable Markdown until its editor is opened, with explicit Save/Cancel. Both are dropped by Escape,
 * and an empty title is refused here rather than sent — the route's update schema types a title as
 * at least one character, so a drawer that sent an empty one would be asking for a failure it can
 * predict.
 *
 * Two things this drawer deliberately does not do:
 *
 * - It prints no UUID. The one human reference (`displayId`) is the small element at the end of the breadcrumb row. `Part of` renders the project and initiative 1B resolved by name — and omits itself when none was resolved. A child Task resolves its parent through
 *   the canonical Task read before drawing the parent link (UI-004).
 * - It never computes a date. The visible due date is formatted through `@/i18n/formats`; the date
 *   field edits the stored instant's UTC calendar date. Those two can disagree by one day for an
 *   instant near midnight, which is a property of a due date stored as a timestamp: a date-only
 *   `due_date` in 1B would remove the ambiguity, and until then the drawer states the store's date
 *   rather than inventing a local one.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'

import {
  STATUS_TRANSLATION_KEY,
  TASK_WORKFLOW_STATUS_KEYS,
  type TaskPriorityKey,
  type TaskWorkflowStatusKey,
} from '@sara/contracts'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDialog,
  AlertDialogContent,
  Avatar,
  Badge,
  Button,
  DrawerHeader,
  type IconName,
  Input,
  MobileDrawer,
  MobileDrawerCoordinator,
  SaraIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  SideDrawer,
  StatusBadge,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate, formatDisplayStamp, formatDisplayStampParts } from '@/i18n/formats'
import { useTaskBoardMembershipEditor } from './TaskBoardMembershipEditor'
import { TaskChildren, TaskParentLink } from './TaskChildren'
import { TaskCommentComposer } from './TaskCommentComposer'
import { MarkdownBody } from '@/features/chat/panes/conversation/MarkdownBody'
import { TaskActivity } from './TaskActivity'
import { TaskExecutionControls } from './TaskExecutionControls'
import { RunDetails } from '@/features/chat/panes/conversation/WorkTimeline'
import { fetchChatRunDetails } from '@/lib/api/chat-run-details'
import { getAiEmployeeTaskTrace } from '@/lib/api/ai-employees'
import { useAuth } from '@/lib/supabase/auth-context'
import { useTaskResultValidation, useTaskResults } from '../../data/use-task-results'
import { countResultGaps, selectTaskResult } from '../../model/result'
import { taskKeys } from '../../model/query-keys'
import { subscribeToTaskEvents } from '@/lib/task-events'
import { SectionLoading } from './SectionStates'
import { TaskResult } from './TaskResult'
import { WorkTaskAttachments } from '@/features/work/WorkTaskAttachments'
import { TaskSteps } from './TaskSteps'
import { TaskMobileProperty } from './TaskMobileProperty'
import { TaskDueDateEditor } from './TaskDueDateEditor'
import { TaskPropertyChoiceList, type TaskPropertyChoiceOption } from './TaskPropertyChoiceList'
import { TaskMobileDescription } from './TaskMobileDescription'
import { TaskBoardProperties } from '@/lib/boards/TaskBoardProperties'
import { OrderDetailView } from '../../project/OrderSections'
import { useOrder, useOrderProjectOfBoard } from '../../data/use-project'
import { PropertyRow, type PropertyActionLabels } from './PropertyRow'

import { TASK_PRIORITY_KEYS, taskPriorityTranslationKey } from '../../model/priority'
import { assigneeAvatarSrc, type TaskDetailView } from '../../model/read-model'
import type { TaskAssigneeOption, TaskDetailProps } from './contract'
import styles from './TaskDetail.module.css'
import propertyStyles from './PropertyRow.module.css'

/**
 * Key names as constants rather than inline literals: comparing anything against a capitalised
 * string literal is the shape the feature-wide no-text-inference guard forbids, and a keyboard key
 * is not content. Naming it keeps both the assertion and the intent readable.
 */
const KEY_ENTER = 'Enter'
const KEY_ESCAPE = 'Escape'
const KEY_TAB = 'Tab'

/**
 * The combobox value that means "no one".
 *
 * Every real option is `kind:id`, so a sentinel without a colon cannot collide with one. Explicit
 * unassignment is a value the drawer can send; "absent" is not.
 */
const UNASSIGNED_VALUE = 'unassigned'

const PRIORITY_BADGE_TONE = {
  low: 'neutral',
  medium: 'info',
  high: 'warning',
  urgent: 'danger',
} as const

const PRIORITY_BADGE_ICON = {
  low: 'status.pending',
  medium: 'status.info',
  high: 'status.warning',
  urgent: 'status.danger',
} as const

/** High and urgent read in the same attention tones the due date uses; low and medium stay quiet. */
const PRIORITY_VALUE_TONE = {
  low: undefined,
  medium: undefined,
  high: 'dueSoon',
  urgent: 'overdue',
} as const

/**
 * The drawer's width stops (spec section 10: 640 px, or full width). The design system's default
 * `standard` stop tops out at 600 px, so the two stops are passed in: 640 px, and the whole room.
 */
const TASK_DRAWER_STANDARD_WIDTH = 640
function taskDrawerStops(available: number) {
  const room = Math.max(Math.round(available), 0)
  const standard = Math.min(TASK_DRAWER_STANDARD_WIDTH, room)
  /* Decided 04.12.2026: a stop between standard and full width, as before (the wide stop of the shared
     drawer, clamp(680, 58%, 860), never narrower than standard). */
  const wide = Math.max(Math.min(Math.min(860, Math.max(680, Math.round(room * 0.58))), room), standard)
  return [
    { id: 'standard', width: standard },
    { id: 'wide', width: wide },
    { id: 'full', width: room },
  ]
}

/** How many characters of an ISO 8601 instant are its UTC calendar date. */
const ISO_DATE_LENGTH = 10

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

function focusableWithin(panel: HTMLElement | null): HTMLElement[] {
  if (!panel) return []
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
}

interface TaskDetailPanelProps extends Omit<TaskDetailProps, 'task'> {
  task: TaskDetailView
  runScopeKey: string
  requesterUserId: string | null
  mobile: boolean
  phoneActions: HTMLSpanElement | null
}

/** One assignee's option value. The kind travels with the id because they are not interchangeable. */
function assigneeOptionValue(option: Pick<TaskAssigneeOption, 'kind' | 'id'>): string {
  return `${option.kind}:${option.id}`
}

function parseAssigneeValue(value: string): { kind: 'user' | 'agent'; id: string } | null {
  const separator = value.indexOf(':')
  if (separator <= 0) return null
  const kind = value.slice(0, separator)
  const id = value.slice(separator + 1)
  if (!id) return null
  return { kind: kind === 'agent' ? 'agent' : 'user', id }
}

/** Mounted only while disclosed; a new run gets a new observer and no previous response. */
function TaskRunDetailsContent({ runId, scopeKey }: { runId: string; scopeKey: string }) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: taskKeys.runDetails(runId, scopeKey),
    queryFn: () => fetchChatRunDetails(runId),
    gcTime: 0,
    retry: false,
  })
  return (
    <RunDetails
      details={query.data ?? null}
      loading={query.isPending}
      error={query.error?.message ?? null}
      onRetry={() => { void queryClient.refetchQueries({ queryKey: taskKeys.runDetails(runId, scopeKey) }) }}
    />
  )
}

interface TaskRunSelectionProps {
  taskId: string
  scopeKey: string
  manualRunId: string | null
}

/** The authorized task trace owns run membership; the reader chooses among its complete list. */
function TaskRunSelection({ taskId, scopeKey, manualRunId }: TaskRunSelectionProps) {
  const t = useTranslations('tasks.detail.execution')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const queryClient = useQueryClient()
  const trace = useQuery({
    queryKey: taskKeys.runTrace(taskId, scopeKey),
    queryFn: () => getAiEmployeeTaskTrace({ taskId }),
    gcTime: 0,
    retry: false,
  })
  // Reuse the exact result selection that the existing result card displays. Its run must
  // also belong to this freshly authorized task trace before it becomes a default selection.
  const results = useTaskResults(taskId)
  const result = selectTaskResult(results.data ?? [])
  const runs = trace.data?.runs ?? []
  const resultRunId = runs.some((run) => run.id === result?.agent_session_run_id)
    ? result?.agent_session_run_id ?? null : null
  const [chosenRunId, setChosenRunId] = useState<string | null>(null)
  const selectedRunId = chosenRunId ?? manualRunId ?? resultRunId
  const labels = runs.map((run) =>
    {
    const { today, date, time } = formatDisplayStampParts(locale, run.started_at)
    return t('runAt', { today: today ? 'yes' : 'no', date, time })
  }
  )
  const manualOutsideTrace = manualRunId && !runs.some((run) => run.id === manualRunId)

  return (
    <>
      {trace.isPending ? <SectionLoading label={t('runsLoading')} /> : null}
      {trace.isError ? (
        <Alert title={t('runsError')} tone="danger">
          <Button variant="neutral" size="sm" onClick={() => {
            void queryClient.refetchQueries({ queryKey: taskKeys.runTrace(taskId, scopeKey) })
          }}>{t('runsRetry')}</Button>
        </Alert>
      ) : null}
      {trace.isSuccess && runs.length === 0 ? <p>{t('runsEmpty')}</p> : null}
      {trace.isSuccess && result && !resultRunId ? <p>{t('resultRunMissing')}</p> : null}
      {runs.length > 0 || manualOutsideTrace ? (
        <Select value={selectedRunId ?? ''} onValueChange={setChosenRunId}>
          <SelectTrigger size="sm" aria-label={t('chooseRun')}>
            <SelectValue placeholder={t('chooseRun')} />
          </SelectTrigger>
          <SelectContent>
            {manualOutsideTrace && manualRunId ? <SelectItem value={manualRunId}>{t('currentRun')}</SelectItem> : null}
            {runs.map((run, index) => {
              const label = labels[index]
              const duplicates = labels.filter((candidate) => candidate === label).length > 1
              const ordinal = labels.slice(0, index + 1).filter((candidate) => candidate === label).length
              return (
                <SelectItem key={run.id} value={run.id}>
                  {duplicates ? t('runDuplicate', { label, ordinal }) : label}
                </SelectItem>
              )
            })}
          </SelectContent>
        </Select>
      ) : null}
      {selectedRunId ? (
        <TaskRunDetailsContent key={selectedRunId} runId={selectedRunId} scopeKey={scopeKey} />
      ) : trace.isSuccess && runs.length > 0 ? <p>{t('chooseRun')}</p> : null}
    </>
  )
}

function TaskRunDetails(props: TaskRunSelectionProps) {
  const t = useTranslations('tasks.detail.execution')
  return (
    <section className={styles.foldSection}>
      <Accordion collapsible type="single" variant="plain">
        <AccordionItem value="run-details">
          <AccordionTrigger>
            <span className={styles.sectionTitle}>{t('runDetails')}</span>
          </AccordionTrigger>
          <AccordionContent>
            <div className={styles.foldBody}>
              <TaskRunSelection {...props} />
            </div>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </section>
  )
}

/**
 * The "not moving" signal from the opt-in Flow projection, or null. Core owns the rule (seven days
 * without a recorded change); this only reads its flag, tolerating an absent or older projection.
 */
function readNotMoving(flow: unknown): { since: string | null; days: number | null } | null {
  if (typeof flow !== 'object' || flow === null || !('movement' in flow)) return null
  const movement = flow.movement
  if (typeof movement !== 'object' || movement === null) return null
  if (!('no_recorded_movement_for_7_days' in movement) || movement.no_recorded_movement_for_7_days !== true) {
    return null
  }
  const since =
    'last_recorded_at' in movement && typeof movement.last_recorded_at === 'string'
      ? movement.last_recorded_at
      : null
  const days =
    'recorded_days_since_last' in movement && typeof movement.recorded_days_since_last === 'number'
      ? movement.recorded_days_since_last
      : null
  return { since, days }
}

/** One header command: a canonical ghost icon Button inside a canonical Tooltip. */
function HeaderAction({
  label,
  icon,
  onClick,
  disabled,
  buttonRef,
  size = 'sm',
}: {
  label: string
  icon: IconName
  onClick: () => void
  disabled?: boolean
  size?: 'sm' | 'lg'
  buttonRef?: Ref<HTMLButtonElement>
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild appearance="bare">
        <Button
          aria-label={label}
          disabled={disabled}
          icon={icon}
          iconOnly
          onClick={onClick}
          ref={buttonRef}
          size={size}
          type="button"
          variant="ghost"
        />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

function TaskDetailPanel({
  task,
  runScopeKey,
  mobile,
  phoneActions,
  requesterUserId,
  position,
  onClose,
  onNavigate,
  onStatusChange,
  onPriorityChange,
  onRunsPerDayLimitChange,
  onAssigneeChange,
  onDueDateChange,
  onTitleChange,
  onDescriptionChange,
  onBoardChange,
  onMembershipsChange,
  onDuplicate,
  onDelete,
  assigneeOptions,
  boardAnnouncement = null,
  announcement = null,
  busy = false,
  failure,
}: TaskDetailPanelProps) {
  const t = useTranslations('tasks')
  const [manualRun, setManualRun] = useState<{ scopeKey: string; runId: string | null } | null>(null)
  const onRunIdChange = useCallback((runId: string | null) => {
    setManualRun({ scopeKey: runScopeKey, runId })
  }, [runScopeKey])
  // Scope is checked during render, before child effects can report the new identity.
  const runId = manualRun?.scopeKey === runScopeKey ? manualRun.runId : null
  const propertyActionLabel = (action: string) =>
    t(`detail.boardProperties.labelActions.${action}` as never)
  const propertyActionLabels: PropertyActionLabels = {
    rename: propertyActionLabel('rename'),
    edit: propertyActionLabel('edit'),
    visibility: propertyActionLabel('visibility'),
    duplicate: propertyActionLabel('duplicate'),
    delete: propertyActionLabel('delete'),
    reorder: propertyActionLabel('reorder'),
    close: propertyActionLabel('close'),
    grabber: propertyActionLabel('grabber'),
  }
  /* Root translator: one drawer renders `tasks.*`, `status.*` and `errors.*` in the same panel, so
     a namespaced translator would resolve a third of the keys and print the rest as their names. */
  const root = useTranslations()
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const detailQueryClient = useQueryClient()

  /* The drawer stays current by itself: every event of the open task re-reads the task, its comments and
     its children (the same channel the notification bell uses; paused while the tab is hidden). */
  const openTaskId = task.id
  useEffect(() => {
    return subscribeToTaskEvents({
      taskId: openTaskId,
      onEvent: () => {
        void detailQueryClient.invalidateQueries({ queryKey: taskKeys.entity(openTaskId) })
        void detailQueryClient.invalidateQueries({ queryKey: taskKeys.comments(openTaskId) })
        void detailQueryClient.invalidateQueries({ queryKey: taskKeys.lists() })
      },
    })
  }, [detailQueryClient, openTaskId])

  /* An order of a project: the same drawer with the order's own state, parts and checks. */
  const { project: orderProject } = useOrderProjectOfBoard(task.board.present ? task.board.id : null)

  const order = useOrder(task.id, orderProject !== null)
  const displayId = task.displayId ?? order.data?.order.number ?? null

  const titleId = useId()
  const statusLabelId = useId()
  const priorityLabelId = useId()
  const assigneeLabelId = useId()
  const boardLabelId = useId()
  const dueLabelId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  /* Desktop only: the whole drawer (header band, body, footer) is one Tab cycle. */
  const trapRef = useRef<HTMLDivElement>(null)
  const titleButtonRef = useRef<HTMLButtonElement>(null)
  const deleteButtonRef = useRef<HTMLButtonElement>(null)

  /*
   * The two per-task commands the header carries, and the confirmation one of them owes.
   *
   * Both are open states rather than one, because the confirmation outlives the menu: the menu
   * closes the moment an item is chosen, and the dialogue it opened has to survive that.
   */
  const [propertyEditorOpen, setPropertyEditorOpen] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  /*
   * Whether closing the title editor owes the reader their focus back.
   *
   * Closing it unmounts the focused input, and an unmounted focus goes to `<body>` — the drawer's
   * Tab trap then has nothing to cycle from and the next Tab restarts at the top of the document,
   * outside the modal. So a keyboard close hands focus to the heading the editor replaced. Set
   * only on the keyboard paths: a blur close means the reader has already chosen where to be, and
   * dragging them back would be the drawer overruling them.
   */
  const restoreTitleFocus = useRef(false)

  const storedTitle = task.title
  const storedDescription = task.description ?? ''

  /*
   * Drafts are the reader's; the two `useRef`s below are how they meet the store's.
   *
   * The drawer is handed a task from the loaded page and re-renders whenever that page is refetched
   * — which an edit itself causes — so a draft is kept across re-renders and replaced only when the
   * *stored* value actually changes or the drawer moves to another task. Without that, the field
   * would be reset by the very refetch the reader's own edit triggered.
   *
   * `pendingTitle` is the saved title the heading keeps showing until the read model catches up.
   * A title that snapped back to the old one for the length of a refetch is exactly the "nothing
   * happened" this drawer is being blamed for, and it is not a second source of truth: it is
   * dropped the moment the store answers, and dropped on a failure too, which is how priority and
   * due date already behave when their write does not land.
   */
  const [titleDraft, setTitleDraft] = useState<string | null>(null)
  const [pendingTitle, setPendingTitle] = useState<string | null>(null)

  /** The stored values the drafts were last synchronised with. */
  const storedRef = useRef({ id: task.id, title: storedTitle, description: storedDescription })
  /** The last value each field actually sent, so leaving an unchanged field writes nothing. */
  const sentRef = useRef({ title: storedTitle.trim(), description: storedDescription.trim() })
  const failureRef = useRef(failure)

  if (
    storedRef.current.id !== task.id ||
    storedRef.current.title !== storedTitle ||
    storedRef.current.description !== storedDescription
  ) {
    const anotherTask = storedRef.current.id !== task.id
    const titleArrived = anotherTask || storedRef.current.title !== storedTitle

    storedRef.current = { id: task.id, title: storedTitle, description: storedDescription }
    sentRef.current = { title: storedTitle.trim(), description: storedDescription.trim() }

    /* An open title editor survives a refetch of its own task — replacing what someone is typing
       with what the server just said is the same clobbering the drafts exist to prevent. */
    if (anotherTask) setTitleDraft(null)
    if (titleArrived) setPendingTitle(null)
  }

  if (failureRef.current !== failure) {
    const failed = failure !== null
    failureRef.current = failure
    /* A write that did not land leaves nothing behind that claims it did. The failure block below
       says what happened; the fields say what the store holds. */
    if (failed) {
      setTitleDraft(null)
      setPendingTitle(null)
      sentRef.current = {
        title: storedRef.current.title.trim(),
        description: storedRef.current.description.trim(),
      }
    }
  }

  /** What the heading prints: a saved title before the read model has caught up, the store's after. */
  const displayedTitle = pendingTitle ?? storedTitle
  /** An emptied title is refused, and the field says so rather than silently keeping the old one. */
  const titleRejected = titleDraft !== null && titleDraft.trim().length === 0

  // Focus moves into the panel on open and returns to the opener on close, even when the opener was
  // a card that has since re-rendered.
  useEffect(() => {
    if (window.matchMedia?.('(width < 768px)').matches) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panelRef.current?.focus()

    return () => {
      if (opener?.isConnected) opener.focus()
    }
  }, [])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const panel = trapRef.current ?? panelRef.current

      /* Every layer the drawer opens — the More menu, its delete confirmation, the Steps remove
         confirmation, any that come later — is portalled out of the panel while staying inside its
         React tree, so its keys bubble to this handler. They are not the drawer's to act on: Escape
         must close the layer the reader opened rather than the drawer underneath it, and the
         panel's Tab cycle must not pull focus out of a layer running its own.

         Containment answers that for all of them at once. A layer's keys come from a node the panel
         does not contain, which is exactly what makes it a layer. */
      /* Radix's dismissable layers call `preventDefault` on the Escape they consumed but do not
         stop it propagating, so a defaulted Escape is one that has already been answered. */
      if (event.key === KEY_ESCAPE && event.defaultPrevented) return

      const target = event.target
      if (panel && target instanceof Node && !panel.contains(target)) return

      /* And once more for a layer that keeps focus on the trigger inside the panel: containment
         cannot see that one, because the key really does come from within. */
      if (confirmingDelete || propertyEditorOpen) return

      if (event.key === KEY_ESCAPE) {
        event.stopPropagation()
        onClose()
        return
      }

      if (event.key !== KEY_TAB) return

      const focusable = focusableWithin(panel)
      if (focusable.length === 0) {
        event.preventDefault()
        panelRef.current?.focus()
        return
      }

      const first = focusable[0]!
      const last = focusable[focusable.length - 1]!
      const active = document.activeElement

      if (event.shiftKey && (active === first || active === panelRef.current)) {
        event.preventDefault()
        last.focus()
        return
      }

      if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    },
    [confirmingDelete, onClose, propertyEditorOpen]
  )

  /** Focus moves into a title editor the moment it is asked for, without an `autoFocus` attribute. */
  const focusTitleField = useCallback((node: HTMLTextAreaElement | null) => {
    node?.focus()
  }, [])

  /* The heading exists again only after the render that closed the editor, so the hand-back waits
     for it rather than reaching for a button that is not mounted yet. */
  useEffect(() => {
    if (titleDraft !== null || !restoreTitleFocus.current) return
    restoreTitleFocus.current = false
    titleButtonRef.current?.focus()
  }, [titleDraft])

  const commitTitle = useCallback(
    (value: string) => {
      const next = value.trim()
      /* Refused, not sent, and the editor stays open holding what was typed: the store's contract
         is a title of at least one character, and the old title is still the stored one. */
      if (next.length === 0) return
      setTitleDraft(null)
      if (next === sentRef.current.title) return
      sentRef.current = { ...sentRef.current, title: next }
      setPendingTitle(next)
      onTitleChange(next)
    },
    [onTitleChange]
  )

  const commitDescription = useCallback(
    (value: string) => {
      /* Whitespace is not prose. The route's update schema types `description` as a string with no
         null in it, so a cleared description is the empty string — one representation, not two. */
      const next = value.trim()
      if (next === sentRef.current.description) return
      sentRef.current = { ...sentRef.current, description: next }
      onDescriptionChange(next)
    },
    [onDescriptionChange]
  )

  const cancelTitleEdit = useCallback(() => {
    restoreTitleFocus.current = true
    setTitleDraft(null)
  }, [])

  const handleTitleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === KEY_ENTER) {
        event.preventDefault()
        /* A refused (empty) title leaves the editor open, so the hand-back is armed only for the
           ⏎ that actually closes it. */
        if (event.currentTarget.value.trim().length > 0) restoreTitleFocus.current = true
        commitTitle(event.currentTarget.value)
        return
      }

      if (event.key !== KEY_ESCAPE) return
      /* Escape leaves the nearest thing. An open editor is nearer than the drawer, so the draft is
         dropped and the drawer stays where it is — the panel's own Escape never sees this one. */
      event.preventDefault()
      event.stopPropagation()
      cancelTitleEdit()
    },
    [cancelTitleEdit, commitTitle]
  )

  const statusChoiceOptions = useMemo<TaskPropertyChoiceOption[]>(
    () =>
      TASK_WORKFLOW_STATUS_KEYS.map((status) => {
        const label = root(STATUS_TRANSLATION_KEY[status])
        return {
          value: status,
          label,
          searchText: status,
          leadingOnly: true,
          leading: (
            <StatusBadge aria-hidden size="xs" status={status} translate={(key) => root(key)} />
          ),
        }
      }),
    [root]
  )

  /* Users first, then AI employees, each option saying which it is (UI-002). The kind travels on
     each kind:id value rather than being inferred from the label or grouped away. */
  const assigneeChoiceOptions = useMemo<TaskPropertyChoiceOption[]>(() => {
    const byKind = (kind: 'user' | 'agent') =>
      assigneeOptions
        .filter((option) => option.kind === kind)
        .map((option) => {
          const description = t(`detail.assigneeKind.${kind}`)
          return {
            value: assigneeOptionValue(option),
            label: option.label,
            description,
            searchText: `${option.label} ${description} ${option.kind}`,
            leading: (
              <Avatar
                decorative
                name={option.label}
                size="2xs"
                src={assigneeAvatarSrc(option)}
              />
            ),
          }
        })

    return [
      {
        value: UNASSIGNED_VALUE,
        label: root('tasks.relations.noAssignee'),
        searchText: 'unassigned',
        leading: <Avatar decorative size="2xs" />,
      },
      ...byKind('user'),
      ...byKind('agent'),
    ]
  }, [assigneeOptions, root, t])

  const priorityChoiceOptions = useMemo<TaskPropertyChoiceOption[]>(
    () =>
      TASK_PRIORITY_KEYS.map((priority) => {
        const label = root(taskPriorityTranslationKey(priority))
        return {
          value: priority,
          label,
          searchText: priority,
          leadingOnly: true,
          leading: (
            <Badge
              aria-hidden
              icon={PRIORITY_BADGE_ICON[priority]}
              size="xs"
              tone={PRIORITY_BADGE_TONE[priority]}
            >
              {label}
            </Badge>
          ),
        }
      }),
    [root]
  )

  const assigneeValue = task.assignee.present
    ? assigneeOptionValue(task.assignee)
    : UNASSIGNED_VALUE

  /*
   * The Boards a task can be moved to. The same cache entry the shell's Boards list and the route's
   * Board filter read (`taskKeys.boards()`), so a Board offered here is a Board that exists there —
   * archived ones are excluded by the endpoint and are not places work still happens.
   */
  /* Board, project and initiative are the relations 1B resolves by name. The parent task has its
     own authorized named read and is rendered separately below. */
  const partOf = [task.project, task.initiative].flatMap((relation) =>
    relation.present ? [relation] : []
  )

  const notMoving = readNotMoving(task.flow)
  const waitingName = task.waitingForName ?? task.waitingForPersonName
  const waitingValue = waitingName
    ? t('detail.waitingOnValue', { name: waitingName })
    : task.openQuestions?.length ? t('board.waiting') : null

  const dueInputValue = task.dueDate ? task.dueDate.slice(0, ISO_DATE_LENGTH) : ''
  const boardMembershipRows = useTaskBoardMembershipEditor({
    taskId: task.id,
    primaryBoardId: task.board.present ? task.board.id : null,
    primaryBoardName: task.board.present ? task.board.label : root(task.board.placeholderKey),
    disabled: busy,
    onMembershipsChange,
    onPrimaryBoardChange: onBoardChange,
    onEditorOpen: setPropertyEditorOpen,
    mobile,
  })

  /* Completion gate. Core publishes no acceptance criteria yet (NEEDS-CORE), so the one condition
     the drawer can judge is the task's own result: a draft is not an outcome. The list is computed
     live, so fixing the result clears the message without a second click. */
  const results = useTaskResults(task.id)
  const selectedResult = selectTaskResult(results.data ?? [])
  const [gateTried, setGateTried] = useState(false)
  const gateMissing = selectedResult?.status === 'draft' ? [t('detail.gate.resultDraft')] : []
  const markComplete = () => {
    if (gateMissing.length > 0) {
      setGateTried(true)
      return
    }
    setGateTried(false)
    onStatusChange('done')
  }
  const terminal = task.status === 'done' || task.status === 'cancelled'
  const signalVisible =
    waitingValue !== null || task.status === 'review' || notMoving !== null ||
    (task.assignee.present && task.assignee.kind === 'agent')
  const positionNode = !mobile && position ? (
    <p className={styles.position} data-sara-tasks-position="result-set">
      {t('detail.position', { index: position.index, total: position.total })}
    </p>
  ) : null
  const [stop, setStop] = useState<'standard' | 'wide' | 'full'>('standard')
  const goPrevious = () => {
    if (position?.previousTaskId) onNavigate(position.previousTaskId)
  }
  const goNext = () => {
    if (position?.nextTaskId) onNavigate(position.nextTaskId)
  }
  const openDeleteConfirm = () => setConfirmingDelete(true)
  const toggleDetails = () => setDetailsOpen((wasOpen) => !wasOpen)

  /* Project, initiative and milestone as the reader's place; each only when 1B resolved it. */
  const crumbs = orderProject ? [] : [
    task.project.present ? task.project.label : null,
    task.initiative.present ? task.initiative.label : null,
    task.milestoneLabel ?? null,
  ].flatMap((crumb) => (crumb ? [crumb] : []))

  const assigneeRow = (
    <PropertyRow
      propertyId="native:assignee"
      label={t('detail.properties.assignee')}
      labelId={assigneeLabelId}
      icon={
        <SaraIcon decorative name="navigation.profile" size="xs" />
      }
    >
      <TaskMobileProperty
        mobile={mobile}
        errorMessage={failure ? root(failure.messageKey, failure.params) : undefined}
        label={t('detail.properties.assignee')}
        leading={
          task.assignee.present ? (
            <Avatar
              decorative
              name={task.assignee.label}
              size="2xs"
              src={assigneeAvatarSrc(task.assignee)}
            />
          ) : undefined
        }
        trailing={task.assignee.present ? task.assigneeRole : undefined}
        empty={!task.assignee.present}
        value={
          task.assignee.present ? task.assignee.label : t('detail.boardProperties.empty')
        }
        disabled={busy}
        onEditorOpen={setPropertyEditorOpen}
      >
        <TaskPropertyChoiceList
          disabled={busy}
          emptyMessage={t('detail.valueSearch.empty')}
          label={t('detail.properties.assignee')}
          onValueChange={(value) =>
            onAssigneeChange(value === UNASSIGNED_VALUE ? null : parseAssigneeValue(value))
          }
          options={assigneeChoiceOptions}
          searchLabel={t('detail.valueSearch.label', {
            property: t('detail.properties.assignee'),
          })}
          searchPlaceholder={t('detail.valueSearch.placeholder')}
          selectedValue={assigneeValue}
        />
      </TaskMobileProperty>
    </PropertyRow>
  )

  const moreDetails = (
    <div className={styles.moreDetails}>
      <Button
        aria-expanded={detailsOpen}
        appearance="link"
        flush
        leadingIcon={detailsOpen ? 'action.expand' : 'action.collapse'}
        onClick={toggleDetails}
        size="sm"
        type="button"
        variant="ghost"
      >
        {t('detail.moreDetails')}
      </Button>
      {detailsOpen ? (
        <div className={propertyStyles.list}>
          <dl className={propertyStyles.rows}>
            {/* Kontakt and Firma are the task's own references, named, never a UUID; each links to its record. */}
            {task.person ? (
              <PropertyRow
                propertyId="native:contact"
                label={t('detail.properties.contact')}
                icon={<SaraIcon decorative name="entity.contact" size="xs" />}
              >
                <Link className={propertyStyles.relationChip} href={`/contacts/${encodeURIComponent(task.person.id)}`}>
                  {task.person.label}
                </Link>
              </PropertyRow>
            ) : null}

            {task.company ? (
              <PropertyRow
                propertyId="native:company"
                label={t('detail.properties.company')}
                icon={<SaraIcon decorative name="entity.company" size="xs" />}
              >
                <Link className={propertyStyles.relationChip} href={`/companies/${encodeURIComponent(task.company.id)}`}>
                  {task.company.label}
                </Link>
              </PropertyRow>
            ) : null}

            <PropertyRow
              propertyId="native:timestamps"
              label={t('detail.properties.createdChanged')}
              icon={<SaraIcon decorative name="navigation.history" size="xs" />}
            >
              <span>
                {formatDisplayStamp(locale, task.createdAt, undefined, { separator: ' ' })}
                {' / '}
                {formatDisplayStamp(locale, task.updatedAt, undefined, { separator: ' ' })}
              </span>
            </PropertyRow>
          </dl>
        </div>
      ) : null}
    </div>
  )

  const headerButtons = (
    <>
      {/* An order opened from a tree or an inbox has no place in a list, so there is no next one. */}
      {orderProject && !position ? null : (
        <>
          <HeaderAction
            size={mobile ? 'lg' : 'sm'}
            disabled={!position?.previousTaskId}
            icon="navigation.chevronLeft"
            label={t('actions.previous')}
            onClick={goPrevious}
          />
          <HeaderAction
            size={mobile ? 'lg' : 'sm'}
            disabled={!position?.nextTaskId}
            icon="navigation.chevronRight"
            label={t('actions.next')}
            onClick={goNext}
          />

          <span className={styles.headerDivider}>
            <Separator orientation="vertical" />
          </span>
        </>
      )}

      {/* Not drawn, because the function does not exist today: copy link. */}
      {orderProject ? null : (
        <HeaderAction
          disabled={busy}
          size={mobile ? 'lg' : 'sm'}
          icon="action.copy"
          label={t('detail.actions.duplicate')}
          onClick={onDuplicate}
        />
      )}
      {mobile ? null : (
        <HeaderAction
          icon={stop === 'full' ? 'action.minimize' : 'action.maximize'}
          label={stop === 'full' ? t('detail.actions.standardWidth') : t('detail.actions.fullWidth')}
          onClick={() => setStop((current) => (current === 'full' ? 'standard' : 'full'))}
        />
      )}
      <HeaderAction
        buttonRef={deleteButtonRef}
        size={mobile ? 'lg' : 'sm'}
        disabled={busy}
        icon="action.delete"
        label={t('detail.actions.delete')}
        onClick={openDeleteConfirm}
      />
      {mobile ? null : <HeaderAction icon="action.close" label={t('actions.close')} onClick={onClose} />}
    </>
  )

  const innerPanel = (
    <div
      aria-busy={busy || undefined}
      aria-labelledby={mobile ? undefined : titleId}
      aria-modal={mobile ? undefined : 'true'}
      className={styles.drawer}
      data-in-side-drawer={mobile ? undefined : ''}
      data-mobile-drawer-panel={mobile ? '' : undefined}
      data-sara-tasks-overlay="detail"
      data-sara-tasks-pane="detail"
      onKeyDown={mobile ? (event) => {
        if (event.key !== KEY_ESCAPE || event.defaultPrevented || titleDraft === null) return
        if (event.target instanceof Node && !panelRef.current?.contains(event.target)) return
        event.preventDefault()
        event.stopPropagation()
        cancelTitleEdit()
      } : undefined}
      ref={panelRef}
      role={mobile ? undefined : 'dialog'}
      tabIndex={mobile ? undefined : -1}
    >
      {/* The drawer stays mounted when paging. Its header shows the current keyed editor's
          commands so the delete confirmation and its focus target follow the task together. */}
      {mobile && phoneActions ? createPortal(
        <TooltipProvider delayDuration={200}>{headerButtons}</TooltipProvider>,
        phoneActions
      ) : null}

      {/* The same three-part destructive pattern the selection bar uses — verb, target,
          consequence — with this one task's title as the target. There is no undo to offer:
          `POST /api/tasks/bulk/delete` sets `deleted_at` and publishes no restore path, so the
          confirmation is the only place the consequence can be stated (WRK-004). */}
      <AlertDialog onOpenChange={setConfirmingDelete} open={confirmingDelete}>
        <AlertDialogContent
          /* The dialogue restores focus on its own and would drop it on the document body, outside the
             Tab cycle of the drawer. The control the reader actually used is the delete button of the header. */
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            deleteButtonRef.current?.focus()
          }}
          cancelLabel={t('detail.actions.deleteConfirm.cancel')}
          confirmLabel={t('detail.actions.deleteConfirm.confirm')}
          consequence={t('detail.actions.deleteConfirm.body')}
          confirmDisabled={busy}
          onConfirm={() => {
            setConfirmingDelete(false)
            onDelete()
          }}
          /* The own title of the task, never its id: the reader confirms a thing they can recognise. */
          target={displayedTitle}
          title={t('detail.actions.deleteConfirm.title')}
          verb={t('detail.actions.deleteConfirm.verb')}
        />
      </AlertDialog>

      <div className={styles.body} data-sara-scroll="">
        {crumbs.length > 0 || displayId || orderProject ? (
          <div className={styles.crumbRow}>
            {crumbs.length > 0 ? (
              <nav aria-label={t('detail.breadcrumb')} className={styles.crumbNav}>
                <ol className={styles.crumbs}>
                  {crumbs.map((crumb, index) => (
                    <li className={styles.crumb} key={`${index}:${crumb}`}>
                      {index > 0 ? (
                        <SaraIcon decorative name="navigation.chevronRight" size="xs" />
                      ) : null}
                      <span className={styles.crumbText}>{crumb}</span>
                    </li>
                  ))}
                </ol>
              </nav>
            ) : <span />}
            {/* The only place the task's reference is shown. Kept as one small isolated element:
                the owner expects it to move or go. */}
            {displayId ? (
              <span className={styles.taskId} title={displayId}>
                {displayId}
              </span>
            ) : null}
          </div>
        ) : null}

        {/* The heading is the title until the reader asks it to be a field, and it keeps the id
            the dialog is named by either way. */}
        <h1 className={styles.title} id={titleId}>
          {titleDraft === null ? (
            <button
              className={styles.titleButton}
              disabled={busy}
              onClick={() => setTitleDraft(displayedTitle)}
              ref={titleButtonRef}
              type="button"
            >
              {displayedTitle}
            </button>
          ) : (
            <Textarea
              appearance="bare"
              aria-label={t('detail.editTitle')}
              autoGrow
              disabled={busy}
              invalid={titleRejected}
              onBlur={(event) => commitTitle(event.target.value)}
              onChange={(event) => setTitleDraft(event.target.value.replace(/\s*\n\s*/gu, ' '))}
              onKeyDown={handleTitleKeyDown}
              ref={focusTitleField}
              rows={1}
              value={titleDraft}
            />
          )}
        </h1>

        {titleRejected ? (
          <p className={styles.fieldNotice} role="alert">
            {t('detail.titleRequired')}
          </p>
        ) : null}

        {/* Not reviewed box (spec section 8) sits here, directly under the title, once Core publishes
            the flag and its origin. NEEDS-CORE: nothing on the task read model carries it today. */}

        {orderProject ? (
          <OrderDetailView
            assigneeEditor={assigneeRow}
            mobile={mobile}
            onEditorOpen={setPropertyEditorOpen}
            onNavigate={onNavigate}
            orderId={task.id}
            project={orderProject}
          />
        ) : null}

        {signalVisible && !orderProject ? (
          <div className={styles.signalBox} data-sara-tasks-section="signal">
            {waitingValue ? (
              <Alert
                description={waitingValue}
                icon="status.pending"
                role="status"
                title={t('detail.properties.waitingOn')}
                tone="info"
              />
            ) : null}
            {task.status === 'review' ? (
              <Alert
                description={t('detail.signal.reviewBody')}
                icon="status.info"
                role="status"
                title={t('detail.signal.reviewTitle')}
                tone="info"
              />
            ) : null}
            {notMoving ? (
              <Alert
                description={
                  notMoving.days !== null
                    ? t('detail.notMoving.body', { days: notMoving.days })
                    : undefined
                }
                icon="status.warning"
                role="status"
                title={
                  notMoving.since
                    ? t('detail.notMoving.titleSince', { date: formatDisplayDate(locale, notMoving.since) })
                    : t('detail.notMoving.title')
                }
                tone="warning"
              />
            ) : null}
            {/* Agent working, with Stop / Resume: the existing execution controls. */}
            <TaskExecutionControls key={runScopeKey} task={task} busy={busy} onRunIdChange={onRunIdChange} scopeKey={runScopeKey} />
          </div>
        ) : null}

        {/* Progress is the backend's sentence with the backend's numbers. Nothing here divides. */}
        {task.progress.total > 0 || task.labelKeys.length > 0 ? (
          <div className={styles.meta}>
            {task.progress.total > 0 ? (
              <p className={styles.progress}>
                {root(task.progress.labelKey, task.progress.labelParams)}
              </p>
            ) : null}
            {task.labelKeys.map((labelKey) => (
              <Badge icon={false} key={labelKey} size="xs">
                {root(labelKey)}
              </Badge>
            ))}
          </div>
        ) : null}

        {orderProject ? null : <>
        <TaskBoardProperties
          taskId={task.id}
          boardId={task.board.present ? task.board.id : null}
          mobile={mobile}
          labelActionLabels={propertyActionLabels}
          onEditorOpen={setPropertyEditorOpen}
          afterFields={moreDetails}
        >
          <PropertyRow
            propertyId="native:status"
            label={t('detail.properties.status')}
            labelId={statusLabelId}
            icon={
              <SaraIcon decorative name="status.pending" size="xs" />
            }
          >
            <TaskMobileProperty
              mobile={mobile}
              errorMessage={failure ? root(failure.messageKey, failure.params) : undefined}
              label={t('detail.properties.status')}
              leading={<span aria-hidden className={styles.statusDot} data-status={task.status} />}
              value={root(STATUS_TRANSLATION_KEY[task.status])}
              disabled={busy}
              onEditorOpen={setPropertyEditorOpen}
            >
              <TaskPropertyChoiceList
                disabled={busy}
                emptyMessage={t('detail.valueSearch.empty')}
                label={t('detail.properties.status')}
                onValueChange={(value) => onStatusChange(value as TaskWorkflowStatusKey)}
                options={statusChoiceOptions}
                searchLabel={t('detail.valueSearch.label', {
                  property: t('detail.properties.status'),
                })}
                searchPlaceholder={t('detail.valueSearch.placeholder')}
                selectedValue={task.status}
              />
            </TaskMobileProperty>
          </PropertyRow>

          {assigneeRow}

          <PropertyRow
            propertyId="native:due"
            label={t('detail.properties.due')}
            labelId={dueLabelId}
            icon={<SaraIcon decorative name="navigation.calendar" size="xs" />}
          >
            <TaskMobileProperty
              mobile={mobile}
              errorMessage={failure ? root(failure.messageKey, failure.params) : undefined}
              label={t('detail.properties.due')}
              empty={!task.dueDate}
              valueClassName={mobile ? undefined : styles.dueValue}
              valueTone={mobile ? undefined : (task.dueTone ?? undefined)}
              value={
                task.dueDate
                  ? formatDisplayDate(locale, task.dueDate)
                  : t('detail.boardProperties.empty')
              }
              disabled={busy}
              onEditorOpen={(open) => {
                setPropertyEditorOpen(open)
              }}
            >
              <TaskDueDateEditor
                value={dueInputValue}
                disabled={busy}
                onChange={(date) => onDueDateChange(date ? toIsoInstant(date) : null)}
              />
            </TaskMobileProperty>
          </PropertyRow>

          {task.assignee.present && task.assignee.kind === 'agent' && (
            <PropertyRow propertyId="native:runs_per_day_limit" label={t('detail.runLimit.label')}>
              <div className={styles.propertyEditor}>
                <span>{t('detail.runLimit.counter', { count: task.runsTodayCount ?? 0, limit: task.runsPerDayLimit ?? 10 })}</span>
                <Input name="runs_per_day_limit" type="number" min={1} step={1} required
                  key={`${task.id}:${task.runsPerDayLimit ?? 10}:${busy}:${failure !== null}`}
                  aria-label={t('detail.runLimit.label')}
                  defaultValue={task.runsPerDayLimit ?? 10}
                  disabled={busy || !task.runsPerDayLimitActive || !onRunsPerDayLimitChange}
                  onBlur={(event) => {
                    const input = event.currentTarget
                    if (!input.reportValidity() || !Number.isSafeInteger(input.valueAsNumber)) return
                    if (input.valueAsNumber !== (task.runsPerDayLimit ?? 10)) {
                      onRunsPerDayLimitChange?.(input.valueAsNumber)
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === KEY_ENTER) {
                      event.preventDefault()
                      event.currentTarget.blur()
                    } else if (event.key === KEY_ESCAPE) {
                      event.preventDefault()
                      event.stopPropagation()
                      event.currentTarget.value = String(task.runsPerDayLimit ?? 10)
                      event.currentTarget.blur()
                    }
                  }} />
                {!task.runsPerDayLimitActive && <small>{t('detail.runLimit.notActive')}</small>}
                {failure && <small role="alert">{root(failure.messageKey, failure.params)}</small>}
              </div>
            </PropertyRow>
          )}

          <PropertyRow
            propertyId="native:priority"
            label={t('detail.properties.priority')}
            labelId={priorityLabelId}
            icon={
              <SaraIcon decorative name="status.warning" size="xs" />
            }
          >
            <TaskMobileProperty
              mobile={mobile}
              errorMessage={failure ? root(failure.messageKey, failure.params) : undefined}
              label={t('detail.properties.priority')}
              badge={mobile}
              valueClassName={mobile ? undefined : styles.dueValue}
              valueTone={mobile ? undefined : PRIORITY_VALUE_TONE[task.priority]}
              value={root(taskPriorityTranslationKey(task.priority))}
              disabled={busy}
              onEditorOpen={setPropertyEditorOpen}
            >
              <TaskPropertyChoiceList
                disabled={busy}
                emptyMessage={t('detail.valueSearch.empty')}
                label={t('detail.properties.priority')}
                onValueChange={(value) => onPriorityChange(value as TaskPriorityKey)}
                options={priorityChoiceOptions}
                searchLabel={t('detail.valueSearch.label', {
                  property: t('detail.properties.priority'),
                })}
                searchPlaceholder={t('detail.valueSearch.placeholder')}
                selectedValue={task.priority}
              />
            </TaskMobileProperty>
          </PropertyRow>

          {/*
            The Board row is drawn whatever the answer is.

            A task with no Board is the case that needs this control most, and a row that appeared
            only once a Board had been chosen would be missing from exactly the task that has to be
            put on one. The three answers the Boards list can give are three renderings of the same
            row and never an absent row: the list is there and the Board is chosen from it, the list
            has not answered yet and the control waits with the task's own Board named in it, or the
            list failed and the Board is stated as text beside the reason it cannot be changed.
          */}
          <PropertyRow
            propertyId="native:boards"
            label={t('detail.properties.boards')}
            labelId={boardLabelId}
            icon={<SaraIcon decorative name="entity.project" size="xs" />}
          >
            {boardMembershipRows.manual}
            {boardAnnouncement ? (
              <p className={styles.boardNote} role="status">
                {boardAnnouncement}
              </p>
            ) : null}
          </PropertyRow>

          {boardMembershipRows.automatic ? (
            <PropertyRow
              propertyId="native:automaticBoards"
              groupWith="native:boards"
              label={t('detail.properties.automatic')}
              icon={<SaraIcon decorative name="entity.automation" size="xs" />}
            >
              {boardMembershipRows.automatic}
            </PropertyRow>
          ) : null}

          {task.parentTaskId ? (
            <PropertyRow
              propertyId="native:parent"
              label={t('detail.properties.parent')}
              icon={
                <SaraIcon decorative name="navigation.tasks" size="xs" />
              }
            >
              <TaskParentLink parentTaskId={task.parentTaskId} onNavigate={onNavigate} mobile={mobile} />
            </PropertyRow>
          ) : null}

          {/* Omitted entirely when 1B resolved no parent of any kind: an empty row would suggest the
              task belongs somewhere the backend did not say it belongs. */}
          {partOf.length > 0 ? (
            <PropertyRow
              propertyId="native:partOf"
              label={t('detail.properties.partOf')}
              icon={
                <SaraIcon
                 
                  decorative
                  name="field.relation"
                  size="xs"
                />
              }
            >
              {partOf.map((relation) => (
                mobile ? <Badge key={relation.id} data-task-badge="" icon={false} size="sm">{relation.label}</Badge> :
                  <span key={relation.id} className={propertyStyles.relationChip}>{relation.label}</span>
              ))}
            </PropertyRow>
          ) : null}

          {task.milestoneLabel ? (
            <PropertyRow
              propertyId="native:milestone"
              label={t('detail.properties.milestone')}
              icon={<SaraIcon decorative name="entity.initiative" size="xs" />}
            >
              <span>{task.milestoneLabel}</span>
            </PropertyRow>
          ) : null}
        </TaskBoardProperties>

        <div className={styles.divider}>
          <Separator />
        </div>

        <TaskMobileDescription
          value={storedDescription}
          busy={busy}
          onSave={commitDescription}
          desktop={!mobile}
        />
        </>}

        {/* An open question belongs to the agent that asked it; it sits under the description in the
            drawer's own section form (the card only says the task waits). */}
        {task.openQuestions?.map((question) => (
          <section className={styles.descriptionSection} key={question.ask_id}>
            <div className={styles.sectionHeading}>
              <h2 className={styles.sectionTitle}>
                {task.assignee.present && task.assignee.kind === 'agent'
                  ? t('detail.openQuestion.heading', { agent: task.assignee.label })
                  : t('detail.openQuestion.headingUnknown')}
              </h2>
            </div>
            <div className={styles.descriptionBody}>
              <MarkdownBody content={question.question} density="compact" images="alt" />
            </div>
          </section>
        ))}

        {/* Acceptance criteria with evidence (spec section 10, item 7) are NEEDS-CORE: Core has no
            per-task criteria list (text, met, evidence). Nothing is drawn until it does. */}

        <TaskResult taskId={task.id} />

        {requesterUserId ? (
          <TaskRunDetails key={JSON.stringify([runScopeKey, runId])} taskId={task.id} scopeKey={runScopeKey} manualRunId={runId} />
        ) : null}

        <TaskSteps busy={busy} progress={task.progress} taskId={task.id} />

        <TaskChildren
          assigneeOptions={assigneeOptions}
          busy={busy}
          onNavigate={onNavigate}
          parentTaskId={task.parentTaskId}
          taskId={task.id}
        />

        <WorkTaskAttachments taskId={task.id} />

        {/* A finished action, said out loud. Rendered whether or not there is anything to say, so
            the region exists before the sentence arrives — one that appears with its text is a
            region a reader is never told about. Polite: it follows an action they took. */}
        <p aria-live="polite" className={styles.visuallyHidden} role="status">
          {announcement}
        </p>

        {failure ? (
          <div className={styles.failure}>
            {/* The backend decides whether trying again is worth the reader's time. */}
            <Alert
              description={failure.retryable ? t('detail.retryHint') : undefined}
              icon="status.error"
              title={root(failure.messageKey, failure.params)}
              tone="danger"
            />
          </div>
        ) : null}

        <TaskActivity task={task} />

        {terminal || orderProject ? null : (
          <section className={styles.completeSection} data-sara-tasks-section="complete">
            {gateTried && gateMissing.length > 0 ? (
              <div className={styles.gate}>
                <Alert icon="status.warning" title={t('detail.gate.title')} tone="warning" />
                <ul className={styles.gateList}>
                  {gateMissing.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {/* v7 drawer "Mark complete": the 30 px bordered toolbar button (12.5 px text, 8 px radius). */}
            <Button
              appearance="toolbar"
              disabled={busy}
              leadingIcon="action.approve"
              onClick={markComplete}
              type="button"
              variant="neutral"
            >
              {t('detail.markComplete')}
            </Button>
          </section>
        )}
      </div>

      {mobile ? <TaskCommentComposer className={styles.footer} taskId={task.id} mobile={mobile} /> : null}
    </div>
  )

  if (mobile) return innerPanel

  const composer = <TaskCommentComposer className={styles.footerDocked} taskId={task.id} mobile={false} />

  return (
    <div className={styles.drawerRoot} onKeyDown={handleKeyDown} ref={trapRef}>
      <SideDrawer
        actions={
          <TooltipProvider delayDuration={200}>
            {headerButtons}
          </TooltipProvider>
        }
        footer={composer}
        handleLabel={t('detail.drawerResize')}
        label={displayedTitle}
        layer="window"
        onMinimize={onClose}
        onOpenChange={(open) => {
          if (!open) onClose()
        }}
        onStopChange={(id) => setStop(id === 'full' ? 'full' : id === 'wide' ? 'wide' : 'standard')}
        open
        stop={stop}
        stopLabels={{ standard: t('detail.stop.standard'), wide: t('detail.stop.wide'), full: t('detail.stop.full') }}
        stops={taskDrawerStops}
        windowScrim="always"
        title={positionNode ?? <span />}
      >
        {innerPanel}
      </SideDrawer>
    </div>
  )
}

/**
 * The instant a chosen calendar date stands for.
 *
 * Midnight UTC, stated rather than hidden: `due_date` is a timestamp and the field offers a date,
 * so some instant has to be chosen. An empty field is an explicit clearing, not a missing value.
 */
function toIsoInstant(dateValue: string): string | null {
  if (!dateValue) return null
  return `${dateValue}T00:00:00.000Z`
}

export function TaskDetail({ task, ...rest }: TaskDetailProps) {
  const { user } = useAuth()
  const navigation = useTranslations('navigation')
  const taskMessages = useTranslations('tasks')
  const [mobile, setMobile] = useState(false)
  const [phoneActions, setPhoneActions] = useState<HTMLSpanElement | null>(null)
  const drawerOpen = task !== null
  /* An order is read, not only glanced at: on the phone its drawer opens at full height. */
  const { project: orderProject } = useOrderProjectOfBoard(task?.board.present ? task.board.id : null)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(width < 768px)')
    const update = () => setMobile(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  useEffect(() => {
    if (!mobile || !drawerOpen) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    return () => {
      if (document.activeElement === document.body && opener?.isConnected) opener.focus()
    }
  }, [mobile, drawerOpen])
  if (!task) return null
  // A new actor or assignee must not inherit a manual receipt or a run selection.
  // Only run children use this scope; the task editor keeps its original task identity.
  const runScopeKey = JSON.stringify([
    task.id, user?.id ?? null,
    task.assignee.present ? task.assignee.kind : null,
    task.assignee.present ? task.assignee.id : null,
  ])

  const panel = (
    <MobileDrawerCoordinator>
      <TaskDetailPanel key={task.id} task={task} runScopeKey={runScopeKey}
        requesterUserId={user?.id ?? null} mobile={mobile} phoneActions={phoneActions} {...rest} />
    </MobileDrawerCoordinator>
  )
  if (mobile) {
    const actions = <span className={styles.headerEnd} ref={setPhoneActions} />
    const { position } = rest
    const heading = position ? (
      <span data-sara-tasks-position="result-set">
        {taskMessages('detail.position', { index: position.index, total: position.total })}
      </span>
    ) : taskMessages(orderProject ? 'project.orders' : 'table.columns.title')
    return (
      <MobileDrawer open onOpenChange={(open) => { if (!open) rest.onClose() }}
        header={
          <DrawerHeader
            title={heading}
            actions={actions}
            closeLabel={taskMessages('actions.close')}
            onClose={rest.onClose}
          />
        }
        title={task.title} resizeLabel={taskMessages('detail.drawerResize')} requestedPoint={orderProject ? 'full' : null}
        pointLabels={{ compact: navigation('chatFooter.sizeCompact'),
          half: navigation('chatFooter.sizeHalf'), full: navigation('chatFooter.sizeFull') }}>
        {panel}
      </MobileDrawer>
    )
  }
  return panel
}
