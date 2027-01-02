'use client'

/**
 * One turn in the conversation.
 *
 * The canon's composition (Flow A Calm): a 26px round avatar, a 12px gutter, and prose filling the
 * rest of the 752px measure. A user turn reads at 16/25 and an agent turn at 15/25; neither sits in
 * a bubble. Everything a turn carries below its body — citations, artefacts, the sources trigger,
 * the actions — hangs off the same prose column so the left edge of the reading line never moves.
 *
 * Timestamps go through `@/i18n/formats`, which is the only place a 24-hour clock is produced.
 */

import {
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type AnimationEvent,
  type ReactNode,
} from 'react'
import { QueryClient, QueryClientContext } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'
import { AnswerNotes, readAnswerNotice, ServerNotes } from './AnswerNotes'
import { readChatAnsweredBy } from '@sara/contracts'

import { Avatar, Button } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayStamp } from '@/i18n/formats'
import type { AudioPresentationJob } from '@/lib/api/audio-presentations'
import { AuthContext } from '@/lib/supabase/auth-context'
import { useUserPreferencesQuery } from '@/lib/user-preferences-query'

import { SARA_PORTRAIT_SRC } from '../../model/portrait'
import {
  chatMessageAuthorKind,
  type ChatMessageAtomicInjection,
  type ChatMessageAuthorKind,
  type ChatMessageView,
  type ChatSourceView,
} from '../../model/read-model'
import { isPlannerQuestionMessage } from '../../model/semantic-message'
import { ArtefactRow } from './ArtefactRow'
import { ChatUserApprovalBlock } from './ChatUserApprovalBlock'
import { ChoicePills } from './ChoicePills'
import { MessageActions, MessageFeedbackActions, type MessageActionsProps, type RateMessage } from './MessageActions'
import { MessageFiles } from './MessageFiles'
import { WebCaptureCard } from './WebCaptureCard'
import { MarkdownBody } from './MarkdownBody'
import { safeSourceLink } from './source-link'
import { AnsweredByLine, RunDetails } from './WorkTimeline'
import { fixedRuleLineValues, knowledgeReceiptSummary, receiptFailureReason, savedAfterAnswer, savedKnowledgeReceiptCounts } from './KnowledgeReceipt'
import receiptStyles from './KnowledgeReceipt.module.css'
import { useRunDetails } from './useRunDetails'
import {
  coverageGapCodes,
  orderedCitations,
  toArtefactViews,
  toMessageActionsView,
  type ChatCoverageGapCodeView,
} from './view-models'
import styles from './MessageTurn.module.css'
import { isRunEndLine, RunEndDetailsToggle } from './SemanticMessage'

const AUTHOR_CLASS: Record<ChatMessageAuthorKind, string> = {
  'human-user': styles.humanUser,
  'sara-assistant': styles.saraAssistant,
  system: styles.system,
}

const TOUCH_FIRST_INPUT_QUERY = '(hover: none) and (pointer: coarse)'
function touchFirstInput(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(TOUCH_FIRST_INPUT_QUERY).matches
  )
}

/** Clear air above the head of an opened block, the same as above a sticky avatar. */
const THOUGHTS_TOP_GAP_PX = 12

/**
 * Places the view after the reader opened or closed thoughts from the menu at the foot of an answer.
 * A block that opened above the view is brought to its head. `heldTop` is given when a block closed
 * above the view: the menu button stays there, because WebKit does not hold the place by itself.
 * A block in view opens and closes in place and nothing is scrolled.
 */
function placeAfterThoughts(button: HTMLElement | null, heldTop: number | null, block: () => HTMLElement | null) {
  const owner = button?.closest<HTMLElement>('[data-sara-scroll-owner]')
  if (!button || !owner) return
  // Two frames: the conversation has first settled on the new height.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const opened = block()
    if (opened) {
      const above = owner.getBoundingClientRect().top - opened.getBoundingClientRect().top
      if (above > 0) owner.scrollTop -= above + THOUGHTS_TOP_GAP_PX
    } else if (heldTop !== null) {
      const shift = button.getBoundingClientRect().top - heldTop
      if (Math.abs(shift) >= 1) owner.scrollTop += shift
    }
  }))
}

/**
 * Closing from the head that stays in the top line: the head of the block goes there first, so the answer
 * begins where the reader has just been reading, however long the thoughts were.
 */
function leaveThoughts(block: HTMLElement | null) {
  const owner = block?.closest<HTMLElement>('[data-sara-scroll-owner]')
  if (!block || !owner) return
  const above = owner.getBoundingClientRect().top + THOUGHTS_TOP_GAP_PX - block.getBoundingClientRect().top
  if (above > 0) owner.scrollTop -= above
}

export interface AnswerVersionTarget {
  thread_id: string
  message_id: string
}

export interface AnswerVersionNavigation {
  position: number
  total: number | null
  previous?: AnswerVersionTarget
  next?: AnswerVersionTarget
  loadRemaining?: () => void
}

export interface MessageTurnProps {
  message: ChatMessageView
  /** Only a saved final row can supply Core approvals. */
  showUserApprovals?: boolean
  /** Audio presentation jobs explicitly associated with this user turn's own files. */
  presentationJobsByAssetId?: ReadonlyMap<string, AudioPresentationJob> | null
  /** Canonical protected avatar proxy for the authenticated reader. */
  currentUserAvatarUrl?: string | null
  /** The rendered body, chosen by the semantic registry. */
  children: ReactNode
  /** True while the sources rail is showing this turn. */
  isSourceTurnActive: boolean
  onSelectMessageSources: (messageId: string) => void
  onOpenSourcePeek: (source: ChatSourceView) => void
  actions: Omit<MessageActionsProps, 'messageId' | 'actions'>
  onRateMessage?: RateMessage
  /** Removes only the ordinary inter-turn tail when the run timeline directly follows this turn. */
  hasFollowingTimeline?: boolean
  /** Renders this message inside ChatLeadIn's existing shared avatar and prose column. */
  sharedTurn?: boolean
  /** Keeps the reserved footer while an intermediate turn is still being written. */
  actionsPending?: boolean
  /** How the run of this request ended when it produced no answer; shown only in the (i). */
  terminalNote?: string
  /** Prefetches the knowledge receipt for the latest completed SARA answer. */
  latestSaraAnswer?: boolean
  /** Visually joins a persisted artifact revision and the assistant answer immediately after it. */
  startsArtifactGroup?: boolean
  continuesArtifactGroup?: boolean
  /** This canonical row supplies the answer entrance because the transient owner withheld markup. */
  cascadeReveal?: boolean
  /** Disarms the one-shot canonical entrance once its answer column has finished. */
  onCascadeRevealEnd?: () => void
  /** Cross-fades a durable terminal notice inside the already mounted SARA turn. */
  terminalReveal?: boolean
  /** Disarms the terminal cross-fade so navigation cannot replay it. */
  onTerminalRevealEnd?: () => void
  /** Submits an assistant-authored choice through ChatScreen's normal user-message path. */
  onChooseResponseChoice?: (value: string) => void
  onRetrySelected?: (messageId: string) => void
  retryingSelected?: boolean
  answerVersions?: AnswerVersionNavigation
  originalAnswer?: AnswerVersionTarget
  onOpenAnswerVersion?: (target: AnswerVersionTarget, direction?: 'previous' | 'next') => void
  /** Only the newest unanswered assistant choice set is actionable. */
  responseChoicesActive?: boolean
}

/**
 * A backend gap that is a reason CODE rather than a sentence: `HISTORICAL_EVENTS_OMITTED`, not
 * "Needed from you: ...". The Atomic chat-context seam writes only such codes into a turn's
 * coverage (content-free by design), so they are the one gap shape the turn itself must label; a
 * sentence stays with the sources rail that already renders it.
 *
 * This is the second family of gap codes the turn understands. The first — the branch-level
 * `retrieval.<branch>.<code>` gaps the Retrieval Gateway writes — is classified by
 * `coverageGapCodes` in `view-models`, and both families produce the SAME
 * `ChatCoverageGapCodeView`: a code, the message key that labels it, and a raw-code fallback
 * applied once at the render site. The turn therefore has one vocabulary for "the backend named a
 * gap" and the two families differ only in where the label is placed — a reason code sits with the
 * counts it explains, a branch code stands on its own line.
 */
const COVERAGE_REASON_CODE = /^[A-Z][A-Z0-9_]{2,}$/

function coverageReasonCodes(gaps: readonly string[] | undefined): ChatCoverageGapCodeView[] {
  const output: ChatCoverageGapCodeView[] = []
  for (const gap of gaps ?? []) {
    if (!COVERAGE_REASON_CODE.test(gap) || output.some((item) => item.code === gap)) continue
    output.push({ code: gap, labelKey: `gaps.reason.${gap}` })
  }
  return output
}

/**
 * The verified-facts injection of one turn, rendered (AU5 C13-a).
 *
 * The canonical agent decides once per turn whether the verified-facts bundle reaches the prompt,
 * and until this section that decision was invisible: a tenant the cell has never been granted in
 * and a tenant where the cell ran and added three facts produced exactly the same turn.
 *
 * All four states render, including the dark ones. "Not loaded" and "recorded nothing" are
 * sentences here rather than absences, because the alternative is a reader who cannot tell a step
 * that added nothing from a step nobody asked about. The rollout stage is labelled through a closed
 * table and falls back to the raw stage word; the reason falls back to the raw code. A raw code is
 * still a disclosure, silence is not.
 */
function AtomicInjectionDisclosure({
  injection,
  t,
}: {
  injection: ChatMessageAtomicInjection
  t: ReturnType<typeof useTranslations<'chat'>>
}) {
  const stageKey = injection.stage ? (`gaps.injection.stage.${injection.stage}` as const) : null
  const stageLabel = stageKey && t.has(stageKey) ? t(stageKey as never) : injection.stage
  const reasonKey = injection.fallbackReason
    ? (`gaps.reason.${injection.fallbackReason}` as const)
    : null
  const reasonLabel =
    reasonKey && t.has(reasonKey) ? t(reasonKey as never) : injection.fallbackReason

  const headline =
    injection.state === 'injected'
      ? /* An injection that ran but reported no usable count must not read like one that did not
           run at all -- `included` with a defaulted 0 says exactly the disabled sentence. */
        injection.includedUnitCount === null
        ? t('gaps.injection.includedUnknown')
        : t('gaps.injection.included', { count: injection.includedUnitCount })
      : injection.state === 'disabled'
        ? t('gaps.injection.disabled')
        : injection.state === 'not_recorded'
          ? t('gaps.injection.notRecorded')
          : t('gaps.injection.notLoaded')

  return (
    <div className={styles.atomicInjection} data-atomic-injection={injection.state}>
      <p className={styles.atomicInjectionTitle}>{t('gaps.injection.title')}</p>
      <p className={styles.atomicInjectionBody}>
        <span>{headline}</span>
        {reasonLabel ? (
          <span data-injection-reason-code={injection.fallbackReason}>{reasonLabel}</span>
        ) : null}
        {injection.state === 'injected' && (injection.omittedItemCount ?? 0) > 0 ? (
          <span data-injection-omitted-items="">
            {t('gaps.injection.omittedItems', { count: injection.omittedItemCount ?? 0 })}
          </span>
        ) : null}
        {(injection.omittedUnitCount ?? 0) > 0 ? (
          <span data-injection-omitted-units="">
            {t('gaps.injection.omittedUnits', { count: injection.omittedUnitCount ?? 0 })}
          </span>
        ) : null}
        {/* G4: a continuation is a HINT, never the opaque cursor behind it. */}
        {injection.hasContinuation ? (
          <span data-injection-continuation="">{t('gaps.injection.continuation')}</span>
        ) : null}
        {injection.cellId ? (
          <span className={styles.atomicInjectionCell} data-injection-cell={injection.cellId}>
            {t('gaps.injection.cell', {
              cell: injection.cellId,
              stage: stageLabel ?? injection.stage ?? '',
            })}
          </span>
        ) : null}
        {injection.decisionRevision ? (
          <span data-injection-decision={injection.decisionRevision}>
            {t('gaps.injection.decision', { revision: injection.decisionRevision })}
          </span>
        ) : null}
        {(injection.promptBudgetCapChars ?? 0) > 0 ? (
          <span data-injection-budget="">
            {t('gaps.injection.budget', { chars: injection.promptBudgetCapChars ?? 0 })}
          </span>
        ) : null}
      </p>
    </div>
  )
}

export function MessageTurn({
  message,
  showUserApprovals = false,
  presentationJobsByAssetId = undefined,
  currentUserAvatarUrl = null,
  children,
  isSourceTurnActive,
  onSelectMessageSources,
  onOpenSourcePeek,
  actions,
  hasFollowingTimeline = false,
  sharedTurn = false,
  actionsPending = false,
  terminalNote,
  latestSaraAnswer = false,
  startsArtifactGroup = false,
  continuesArtifactGroup = false,
  cascadeReveal = false,
  onCascadeRevealEnd,
  terminalReveal = false,
  onTerminalRevealEnd,
  onChooseResponseChoice,
  onRetrySelected,
  retryingSelected,
  answerVersions,
  originalAnswer,
  onOpenAnswerVersion,
  responseChoicesActive = false,
  onRateMessage,
}: MessageTurnProps) {
  const t = useTranslations('chat')
  const tFooter = useTranslations('chat.answerFooter')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const [sourcesExpanded, setSourcesExpanded] = useState(false)
  const [detailsExpanded, setDetailsExpanded] = useState(false)
  const detailsId = useId()
  const bodyId = useId()
  const details = message.details?.trim() ? message.details : null
  /* Saved thoughts stay closed until the reader asks for them in the message's menu. */
  const thoughts = message.role === 'assistant' ? message.reasoningContent?.trim() || null : null
  const auth = useContext(AuthContext)
  // Like `useRunDetails`, a turn also renders where no query client is provided.
  const sharedClient = useContext(QueryClientContext)
  const [isolatedClient] = useState(() => sharedClient ?? new QueryClient())
  const preferences = useUserPreferencesQuery(
    auth?.user?.id ?? null, Boolean(thoughts) && !auth?.loading, sharedClient ?? isolatedClient)
  // The reader's own switch under Settings/SARA; absent means on.
  const thoughtsAllowed = (preferences.data?.additional_preferences as
    { chat?: { live_thinking?: unknown } } | undefined)?.chat?.live_thinking !== false
  const offersThoughts = Boolean(thoughts) && thoughtsAllowed
  const [thoughtsOpen, setThoughtsOpen] = useState(false)
  const thoughtsId = useId()
  const thoughtsHeadId = useId()
  const thoughtsRef = useRef<HTMLElement | null>(null)
  const menuButtonRef = useRef<HTMLButtonElement | null>(null)
  const heldButtonTop = useRef<number | null>(null)

  const toggleThoughts = () => {
    const block = thoughtsRef.current
    const owner = block?.closest('[data-sara-scroll-owner]')
    heldButtonTop.current = block && owner &&
      block.getBoundingClientRect().bottom <= owner.getBoundingClientRect().top
      ? menuButtonRef.current?.getBoundingClientRect().top ?? null
      : null
    setThoughtsOpen((open) => !open)
  }
  const handleThoughtsMenuClosed = () => {
    menuButtonRef.current?.focus({ preventScroll: true })
    placeAfterThoughts(menuButtonRef.current, heldButtonTop.current, () => thoughtsRef.current)
  }
  const companionT = useTranslations()
  const receiptT = useTranslations('chat.knowledgeReceipt')
  const companionPage = message.role === 'user' && typeof message.messageParams.companion_page_label === 'string'
    ? message.messageParams.companion_page_label : null
  const companionCuts = useMemo(() => {
    const raw = message.role === 'user' ? message.messageParams.companion_context_cuts : null
    if (typeof raw !== 'string') return []
    try {
      const parsed: unknown = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed.filter((cut): cut is { kind: string; shown: number; total: number; setting: string } =>
        Boolean(cut) && typeof cut.kind === 'string' && typeof cut.shown === 'number' && typeof cut.total === 'number' && typeof cut.setting === 'string') : []
    } catch { return [] }
  }, [message.role, message.messageParams.companion_context_cuts])
  const turnRef = useRef<HTMLElement | null>(null)
  const [visibleRun, setVisibleRun] = useState<string | null>(null)
  const receiptEligible = message.role === 'assistant' && message.semanticType === 'plain'
  useEffect(() => {
    const runId = message.agentSessionRunId
    if (!receiptEligible || actionsPending || !runId || !turnRef.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setVisibleRun(runId); observer.disconnect() }
    })
    observer.observe(turnRef.current)
    return () => observer.disconnect()
  }, [receiptEligible, actionsPending, message.agentSessionRunId])
  const runQuery = useRunDetails(message.agentSessionRunId, detailsExpanded ||
    (receiptEligible && !actionsPending && (latestSaraAnswer || visibleRun === message.agentSessionRunId)))
  const runDetails = runQuery.data ?? null
  const runDetailsLoading = runQuery.isFetching && !runDetails
  const runDetailsError = runQuery.error?.message ?? null
  const { entries: receiptEntries, scratchpadCount } = knowledgeReceiptSummary(runDetails)

  /* The line of an ended run is the system speaking, whoever the row is stored under: no face, no footer. Left out of
     the model context it keeps its footer, so that it can be taken in again. */
  const isRunEnd = isRunEndLine(message)
  const authorKind = isRunEnd
    ? 'system'
    : message.role !== 'system' && message.semanticType === 'artifact_revision'
      ? 'sara-assistant'
      : chatMessageAuthorKind(message.role)
  // Kern stores the model-written first line as a separate assistant message before the answer.
  // Keep that semantic row explicit in the DOM while letting it use the ordinary assistant turn
  // geometry and prose typography measured on Demo.
  const isUnderstandingFirstLine = message.semanticType === 'understanding'
  const isUser = authorKind === 'human-user'
  const isSara = authorKind === 'sara-assistant'
  const isPlannerQuestion = isPlannerQuestionMessage(message)
  const hasAvatar = (isUser || isSara || isPlannerQuestion) && !sharedTurn
  const avatarSrc = isUser ? currentUserAvatarUrl : isSara ? SARA_PORTRAIT_SRC : null
  const answeredBy = isSara && message.semanticType === 'plain' && !actionsPending
    ? readChatAnsweredBy(message.messageParams.answered_by) : null
  const failedModel = answeredBy?.failed_over_from
  const omissions = message.sourceOmissions?.count
  const remembered = savedKnowledgeReceiptCounts(receiptEntries)
  const memoryPass = runDetails?.memory_pass
  const saving = memoryPass?.saving === true
  const knownEmptyReceipt = Array.isArray(memoryPass?.entries) &&
    ((memoryPass.status === 'completed' && memoryPass.reason === 'committed') ||
      (memoryPass.status === 'skipped' && memoryPass.reason === 'pass_disabled'))
  const knowledgeSummary = remembered.count > 0
    ? t('answerFooter.remembered', {
        count: remembered.count,
        breakdown: [
          remembered.owner && t('answerFooter.owner', { count: remembered.owner }),
          remembered.sara && t('answerFooter.sara', { count: remembered.sara }),
          remembered.other && t('answerFooter.other', { count: remembered.other }),
          remembered.unknown && t('answerFooter.unknown', { count: remembered.unknown }),
        ].filter(Boolean).join(', '),
      })
    : knownEmptyReceipt && !saving && !scratchpadCount ? t('answerFooter.rememberedNone') : null
  const memorySummary = [
    knowledgeSummary,
    scratchpadCount > 0 && t('answerFooter.scratchpad', { count: scratchpadCount }),
  ].filter(Boolean).join(' · ')
  const failedSave = receiptEntries.find(entry => entry.error_code === 'KNOWLEDGE_QUEUE_INTERRUPTED')
    ?? receiptEntries.find(entry => entry.action === 'rejected' || entry.action === 'unconfirmed')
  const memoryLine = [
    failedSave ? t('knowledgeReceipt.saveFailedReason', { reason: receiptFailureReason(failedSave, receiptT, companionT) }) : null,
    memorySummary,
    saving ? t('knowledgeReceipt.saving')
      : memoryPass?.status === 'failed' ? t('knowledgeReceipt.saveFailed')
      : memorySummary || failedSave ? null : t('answerFooter.rememberedUnknown'),
  ].filter(Boolean).join(' · ')
  const hasAnswerMetadata = receiptEligible && !actionsPending && Boolean(
    failedModel || message.sourceOmissions || memorySummary || saving || memoryPass?.status === 'failed' || failedSave
  )
  const actionsView = toMessageActionsView(message)
  const isExcluded = !actionsView.isInContext
  const [excludedBodyExpanded, setExcludedBodyExpanded] = useState(false)
  const isCollapsed = isExcluded && !excludedBodyExpanded
  useEffect(() => {
    if (!isExcluded) setExcludedBodyExpanded(false)
  }, [isExcluded])
  const citations = orderedCitations(message.sources)
  const readCoverage = message.coverage?.read ?? null
  const gapCodes = coverageGapCodes(message.coverage?.gaps)
  const readReasons = coverageReasonCodes(message.coverage?.gaps)
  /* The counts are the backend's. They need one corpus and a stated omission, otherwise the sentence
     stays without numbers, where a single "X of Y" would add two unrelated totals. A named gap, a count
     or a labelled code, opens the line under the answer. The rest stays under Details. */
  const counted = Boolean(readCoverage && readCoverage.omittedCount > 0 && readCoverage.incompleteReadCount === 1)
  const countedRead = counted && !readAnswerNotice(message.messageParams.source_status_notice).paged
    ? t('turn.partialRead', { returned: readCoverage!.returnedCount, total: readCoverage!.examinedCount,
      omitted: readCoverage!.omittedCount })
    : null
  const namedReasons = readReasons.filter(reason => t.has(reason.labelKey))
  const namedGaps = gapCodes.filter(gap => t.has(gap.labelKey))
  const uncountedRead = readCoverage && !counted ? t('turn.partialReadUncounted') : null
  const unnamedCode = namedReasons.length < readReasons.length || namedGaps.length < gapCodes.length
  const hasNamedGap = isSara && Boolean(countedRead || namedReasons.length || namedGaps.length)
  const hasQuietGap = isSara && Boolean(uncountedRead || unnamedCode)
  /* Artifact rows attach a revision to the answer; they do not compose another prompt. The
     answer keeps its own injection disclosure, even when the artifact has a stored user role. */
  const atomicInjection =
    isSara && message.semanticType !== 'artifact_revision'
      ? (message.atomicInjection ?? null)
      : null
  const ownerFeedback = message.ownerFeedback
  const hasFeedbackDetails = ownerFeedback != null && ownerFeedback.verdict !== 'none'
  const hasDetails = isExcluded || Boolean(companionPage) || companionCuts.length > 0 ||
    isRunEnd && Boolean(message.agentSessionRunId) || isSara && Boolean(
    details ||
    hasFeedbackDetails ||
    terminalNote ||
    message.agentSessionRunId ||
    citations.length ||
      message.readCompaction ||
      hasQuietGap ||
      atomicInjection
  )
  const artefacts = toArtefactViews(message.sources)
  const turnLabel = isPlannerQuestion ? t('turn.plannerLabel') : t(isUser
    ? 'turn.userLabel'
    : isSara ? 'turn.agentLabel' : 'turn.systemLabel')

  const handleSourcesDisclosure = () => {
    const nextExpanded = !sourcesExpanded
    setSourcesExpanded(nextExpanded)

    /* A phone expands the useful rows in place. A hover-capable layout retains the established
       rail alongside the new disclosure, so this change does not remove the desktop source path. */
    if (nextExpanded && !touchFirstInput()) onSelectMessageSources(message.id)
  }

  return (
    <article
      className={`sara-chat-turn ${styles.root} ${AUTHOR_CLASS[authorKind]}`}
      data-role={message.role}
      data-message-role={message.role}
      data-author-kind={isPlannerQuestion ? 'planner' : authorKind}
      data-understanding-first-line={isUnderstandingFirstLine || undefined}
      data-has-avatar={hasAvatar}
      data-shared-turn-message={sharedTurn || undefined}
      data-artifact-turn={message.semanticType === 'artifact_revision' || undefined}
      data-in-context={actionsView.isInContext}
      data-collapsed={isExcluded ? isCollapsed : undefined}
      data-sara-chat-message={message.id}
      ref={turnRef}
      data-following-timeline={hasFollowingTimeline}
      data-artifact-group-first={startsArtifactGroup || undefined}
      data-artifact-group-continuation={continuesArtifactGroup || undefined}
      data-cascade-reveal={cascadeReveal || undefined}
      data-terminal-reveal={terminalReveal || undefined}
      data-latest-sara-answer={latestSaraAnswer || undefined}
      aria-label={turnLabel}
    >
      {/* Planner questions use initials. The profile proxy is reserved for the current user. */}
      {hasAvatar ? (
        <span className={styles.avatarSlot} data-chat-avatar-slot="">
          <span className={styles.avatarFace}>
            <Avatar
              size="chat"
              variant={isSara ? 'primary' : 'secondary'}
              label={turnLabel}
              name={turnLabel}
              src={avatarSrc ?? undefined}
            />
          </span>
        </span>
      ) : null}

      <div
        className={styles.column}
        data-sara-chat-message-column="true"
        onAnimationEnd={(event: AnimationEvent<HTMLDivElement>) => {
          if (cascadeReveal && event.target === event.currentTarget) onCascadeRevealEnd?.()
          if (terminalReveal && event.target === event.currentTarget) onTerminalRevealEnd?.()
        }}
      >
        {offersThoughts && thoughtsOpen ? (
          <section
            ref={thoughtsRef}
            id={thoughtsId}
            className={styles.thinking}
            aria-labelledby={thoughtsHeadId}
            data-sara-chat-thinking="true"
          >
            <div className={styles.thinkingHead}>
              <p id={thoughtsHeadId} className={styles.thinkingTitle}>{t('turn.thoughts')}</p>
              <Button
                variant="ghost"
                appearance="link"
                tone="accent"
                size="sm"
                flush
                onClick={() => {
                  leaveThoughts(thoughtsRef.current)
                  setThoughtsOpen(false)
                  // The focus goes back to the menu, the view does not follow it.
                  menuButtonRef.current?.focus({ preventScroll: true })
                }}
              >
                {t('turn.closeThoughts')}
              </Button>
            </div>
            <p className={styles.thinkingText}>{thoughts}</p>
          </section>
        ) : null}

        <div className={isExcluded ? styles.excludedBodyRow : undefined}>
          <div
            id={bodyId}
            className={styles.body}
            data-artifact-body={message.semanticType === 'artifact_revision' || undefined}
            inert={isCollapsed || undefined}
          >
            {isPlannerQuestion ? <p className={styles.plannerName}>{turnLabel}</p> : null}
            {isRunEnd && hasDetails ? (
              <RunEndDetailsToggle.Provider value={{ toggle: () => setDetailsExpanded((open) => !open), expanded: detailsExpanded }}>
                {children}
              </RunEndDetailsToggle.Provider>
            ) : children}
          </div>
          {isExcluded ? (
            <div className={styles.disclosureControl}>
              <Button
                variant="ghost"
                size="xs"
                iconOnly
                icon={isCollapsed ? 'action.expand' : 'navigation.chevronUp'}
                data-action="expand"
                aria-label={t(isCollapsed ? 'turn.expandMessage' : 'turn.collapseMessage')}
                aria-controls={bodyId}
                aria-expanded={!isCollapsed}
                onClick={() => setExcludedBodyExpanded((expanded) => !expanded)}
              />
            </div>
          ) : null}
        </div>

        {message.role === 'assistant' ? <ServerNotes params={message.messageParams} /> : null}

        {/* Rule #1: what an answer did not read is disclosed to its reader, not only to the model. */}
        <AnswerNotes notice={message.messageParams.source_status_notice}
          gaps={hasNamedGap ? [countedRead ? tFooter('unread', { count: readCoverage!.omittedCount }) : '',
            ...namedReasons.map(reason => t(reason.labelKey)), ...namedGaps.map(gap => t(gap.labelKey))].slice(0, 1) : []}>
          {hasNamedGap ? (
            <>
              {countedRead || namedReasons.length ? (
                <p className={styles.readCoverage} role="note">
                  {countedRead}
                  {namedReasons.map(reason => (
                    <span key={reason.code} className={styles.readReasons} data-reason-code={reason.code}>{t(reason.labelKey)}</span>
                  ))}
                </p>
              ) : null}
              {namedGaps.map(gap => (
                <p className={styles.readCoverage} data-sara-coverage-gap={gap.code} key={gap.code} role="note">{t(gap.labelKey)}</p>
              ))}
            </>
          ) : null}
        </AnswerNotes>
        {hasAnswerMetadata ? (
          <div className={styles.answerMetadata} data-answer-metadata="">
            {failedModel ? <AnsweredByLine value={answeredBy} className={styles.metadataLine} replacement /> : null}
            <p className={styles.metadataLine}>{omissions === 0 ? memoryLine : t('answerFooter.metadata', {
              sources: omissions == null ? t('answerFooter.sourcesUnknown') : t('answerFooter.sources', { count: omissions }),
              memory: memoryLine,
            })}</p>
          </div>
        ) : null}
        {((failedModel && onRetrySelected) || answerVersions || originalAnswer) ? (
          <div className={styles.answerControls}>
            {failedModel && onRetrySelected ? (
              <Button variant="secondary" size="md" loading={retryingSelected}
                data-sara-retry-selected="" onClick={() => onRetrySelected(message.id)}>
                {t('answerFooter.retry', { chosen: failedModel.model })}
              </Button>
            ) : null}
            {answerVersions && onOpenAnswerVersion ? (
              <div className={styles.answerVersionControls} role="group" aria-label={t('answerFooter.versions')}>
                <Button variant="ghost" size="md" iconOnly icon="navigation.chevronLeft"
                  aria-label={t('answerFooter.previous')} disabled={!answerVersions.previous}
                  data-answer-version="previous"
                  onClick={() => {
                    if (answerVersions.previous) onOpenAnswerVersion(answerVersions.previous, 'previous')
                  }} />
                <span className={styles.metadataLine} aria-live="polite">
                  {answerVersions.total === null
                    ? t('answerFooter.positionUnknown', { position: answerVersions.position })
                    : t('answerFooter.position', { position: answerVersions.position, total: answerVersions.total })}
                </span>
                <Button variant="ghost" size="md" iconOnly icon="navigation.chevronRight"
                  aria-label={t(!answerVersions.next && answerVersions.loadRemaining ? 'answerFooter.loadVersions' : 'answerFooter.next')}
                  disabled={!answerVersions.next && !answerVersions.loadRemaining}
                  data-answer-version="next"
                  onClick={() => {
                    if (answerVersions.next) onOpenAnswerVersion(answerVersions.next, 'next')
                    else answerVersions.loadRemaining?.()
                  }} />
              </div>
            ) : null}
            {originalAnswer && onOpenAnswerVersion ? (
              <Button variant="ghost" size="md" onClick={() => onOpenAnswerVersion(originalAnswer)}>
                {t('answerFooter.openOriginal')}
              </Button>
            ) : null}
          </div>
        ) : null}

        {isSara && showUserApprovals ? message.userApprovals?.map(approval => (
          <ChatUserApprovalBlock
            key={approval.id}
            approval={approval}
            threadId={message.threadId}
            messageId={message.id}
          />
        )) : null}

        {/* What the turn was sent with. A file is shown, not only named in the text. */}
        {message.files?.length ? (
          <MessageFiles
            files={message.files}
            presentationJobsByAssetId={presentationJobsByAssetId}
          />
        ) : null}

        {/* What `web_browse` captured for this reply, shown rather than named by its asset id. */}
        {isSara && message.webCaptures?.length ? (
          <div className={styles.webCaptures}>
            {message.webCaptures.map((capture) => (
              <WebCaptureCard key={capture.assetId} capture={capture} />
            ))}
          </div>
        ) : null}

        {isSara && message.responseChoices?.length ? (
          <ChoicePills
            choices={message.responseChoices}
            disabled={!responseChoicesActive || !onChooseResponseChoice}
            onChoose={(value) => onChooseResponseChoice?.(value)}
          />
        ) : null}

        {artefacts.length > 0 ? (
          <div className={styles.artefacts}>
            {artefacts.map((artefact) => (
              <ArtefactRow
                key={artefact.id}
                artefact={artefact}
                onOpen={() => {
                  const source = message.sources.find((entry) => entry.id === artefact.id)
                  if (source) onOpenSourcePeek(source)
                }}
              />
            ))}
          </div>
        ) : null}

        {receiptEligible && !actionsPending ? receiptEntries.map(entry => entry.fixed_rule ? (
          <p key={`${entry.fixed_rule.rule_number}:${entry.action}`} className={`${styles.readCoverage} ${receiptStyles.details}`} data-fixed-rule-receipt="">
            {t('knowledgeReceipt.fixedRuleLine', fixedRuleLineValues(entry.fixed_rule, locale))}
          </p>
        ) : null) : null}

        {receiptEligible && !actionsPending ? savedAfterAnswer(runDetails).map(entry => (
          <p key={entry.unit_id} className={`${styles.readCoverage} ${receiptStyles.details}`} data-saved-after-answer="">
            {t('knowledgeReceipt.savedLine', { action: receiptT(`action.${entry.action}`), wording: entry.wording! })}
          </p>
        )) : null}

        {isRunEnd && !isExcluded ? null : <footer className={styles.footer}>
          <div className={styles.primaryActions} data-turn-actions="primary">
            {message.createdAt && !startsArtifactGroup ? (
              <time className={styles.time} dateTime={message.createdAt}>
                {formatDisplayStamp(locale, message.createdAt)}
              </time>
            ) : null}
            {!actionsPending ? (
              <MessageActions
                {...actions}
                onReferToAnswer={isSara && message.semanticType === 'plain' && !isExcluded &&
                  message.chatTurnId && message.content ? actions.onReferToAnswer : undefined}
                messageId={message.id}
                actions={actionsView}
                onToggleDetails={hasDetails ? () => setDetailsExpanded((open) => !open) : undefined}
                detailsExpanded={detailsExpanded}
                detailsId={detailsId}
                onToggleThoughts={offersThoughts ? toggleThoughts : undefined}
                thoughtsOpen={thoughtsOpen}
                thoughtsId={thoughtsId}
                onThoughtsMenuClosed={handleThoughtsMenuClosed}
                menuButtonRef={menuButtonRef}
              />
            ) : null}
          </div>
          {isSara ? (
            <div className={styles.feedback} data-turn-feedback="">
              {onRateMessage ? (
                <MessageFeedbackActions messageId={message.id} feedback={ownerFeedback} onRate={onRateMessage} />
              ) : null}
            </div>
          ) : null}
        </footer>}

        {/* More Info / Details: keep supplementary disclosures below the stable action row.
            Future non-message details belong here; this group adds no layout box or spacing. */}
        {hasDetails ? (
          <div id={detailsId} className={styles.details} data-message-details="">
            {detailsExpanded ? (
              <>
                {hasFeedbackDetails ? (
                  <p data-message-feedback-detail="">
                    {ownerFeedback.changed_at && Number.isFinite(Date.parse(ownerFeedback.changed_at))
                      ? t('feedback.detail', {
                          choice: t(`feedback.${ownerFeedback.verdict}`),
                          stamp: formatDisplayStamp(locale, ownerFeedback.changed_at, undefined, { separator: ' ' }),
                        })
                      : t('feedback.detailWithoutDate', { choice: t(`feedback.${ownerFeedback.verdict}`) })}
                  </p>
                ) : null}
                {terminalNote ? <p className={styles.excluded} role="note">{terminalNote}</p> : null}
                {companionPage ? <p>{companionT('companion.askedOn', { page: companionPage })}</p> : null}
                {companionCuts.map(cut => (
                  <p key={`${cut.kind}:${cut.setting}`}>{companionT(
                    cut.kind === 'list_entries' ? 'companion.contextCutEntries' : 'companion.contextCutChars',
                    { shown: cut.shown, total: cut.total, setting: cut.setting })}</p>
                ))}
                {message.agentSessionRunId ? (
                  <RunDetails
                    details={runDetails}
                    loading={runDetailsLoading}
                    error={runDetailsError}
                    onRetry={() => void runQuery.refetch()}
                  />
                ) : null}

                {details && (!message.agentSessionRunId || (
                  runDetails?.run.id === message.agentSessionRunId && !runDetailsLoading && !runDetails.web_read_history
                )) ? (
                  <section aria-label={t('turn.details')}>
                    <MarkdownBody content={details} />
                  </section>
                ) : null}

                {isExcluded ? (
                  <p className={styles.excluded} role="note">
                    {t('turn.excludedFromContext')}
                  </p>
                ) : null}

                {message.readCompaction ? (
                  <p className={styles.readCoverage} role="note">
                    {t('turn.readCompaction')}
                  </p>
                ) : null}

                {citations.length > 0 ? (
                  <div className={styles.citations}>
                    <ul className={styles.citationList}>
                      {citations.map((source) => (
                        <li key={source.id}>
                          <Button
                            variant="ghost"
                            appearance="link"
                            tone="accent"
                            size="md"
                            compactPadding
                            onClick={() => onOpenSourcePeek(source)}
                            aria-label={t('citation.label', { ordinal: source.ordinal })}
                          >
                            #{source.ordinal}
                          </Button>
                        </li>
                      ))}
                    </ul>
                    <Button
                      variant="ghost"
                      appearance="link"
                      tone={isSourceTurnActive ? 'accent' : undefined}
                      size="md"
                      compactPadding
                      leadingIcon={sourcesExpanded ? 'action.expand' : 'action.collapse'}
                      onClick={handleSourcesDisclosure}
                      aria-expanded={sourcesExpanded}
                      aria-pressed={isSourceTurnActive}
                    >
                      {t('sources.trigger', { count: citations.length })}
                    </Button>
                  </div>
                ) : null}

                {citations.some((source, index) => source.ordinal !== index + 1) ? (
                  <p className={styles.sourceMeta}>{t('citation.numbering')}</p>
                ) : null}

                {citations.length > 0 && sourcesExpanded ? (
                  <ul className={styles.sourceDetailsList}>
                    {citations.map((source) => {
                      const link = safeSourceLink(source.url)
                      const metadata = [source.kind, link?.domain].filter(
                        (value, index, values): value is string =>
                          Boolean(value) && values.indexOf(value) === index
                      )

                      return (
                        <li className={styles.sourceDetailsItem} key={source.id}>
                          <span aria-hidden="true" className={styles.sourceOrdinal}>
                            #{source.ordinal}
                          </span>
                          <span className={styles.sourceDetailsBody}>
                            {link ? (
                              <a
                                className={styles.sourceTitle}
                                href={link.href}
                                rel="noopener noreferrer"
                                target="_blank"
                              >
                                {source.title}
                              </a>
                            ) : (
                              <button
                                type="button"
                                className={styles.sourceTitleButton}
                                onClick={() => onOpenSourcePeek(source)}
                                aria-label={t('citation.label', { ordinal: source.ordinal })}
                              >
                                {source.title}
                              </button>
                            )}
                            {metadata.length > 0 ? (
                              <span className={styles.sourceMeta}>{metadata.join(' · ')}</span>
                            ) : null}
                            {source.excerpt ? (
                              <span className={styles.sourceExcerpt}>{source.excerpt}</span>
                            ) : null}
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                ) : null}

                {hasQuietGap ? (
                  <p className={styles.readCoverage} role="note">
                    {uncountedRead}
                    {unnamedCode ? <span className={styles.readReasons}>{t('gaps.unnamed')}</span> : null}
                  </p>
                ) : null}

                {atomicInjection ? (
                  <AtomicInjectionDisclosure injection={atomicInjection} t={t} />
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </article>
  )
}
