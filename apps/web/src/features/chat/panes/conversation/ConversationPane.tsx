'use client'

/**
 * The conversation column inside the 600px measure.
 *
 * It renders the message list, the in-flight assistant draft, and the run's runtime state. It
 * selects a renderer per message through `presentSemanticMessage` (6C.1); it never inspects message
 * content to decide what a message is, and it never reads a sentence to decide whether a run is
 * alive (6C.2).
 *
 * Three behaviours are worth stating out loud because they are easy to get wrong:
 *
 * - **Supersede chains are already resolved.** `liveMessages` upstream drops anything a later
 *   message supersedes; the filter here is the second belt, not the first.
 * - **The pane does not own a scroller.** `SplitLayout`'s primary region does, and the pane drives
 *   it through `useAutoFollow` — following the tail while a turn streams, and stopping the moment
 *   the reader scrolls up.
 * - **Destructive actions never open a confirm dialogue.** Deleting a message acts immediately and
 *   leaves a six-second undo in the surface.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'

import { useChatWaitStyle } from '@/components/layout/ChatWaitStyleProvider'
import { Button, Skeleton } from '@/design-system'
import type { AudioPresentationJob } from '@/lib/api/audio-presentations'
import type { ChatWaitingTurn } from '@/lib/chat-queries'

import { useAudioPresentationChat } from '../../data/audio-presentation-jobs'
import { pendingRowId, type WaitingDraft } from '../../data/use-chat-send'
import type { ChatStreamError, ChatStreamPhase } from '../../data/stream-session'
import {
  placeResearchResultsAtOrigin,
  type ChatMessageView,
  type ChatSourceView,
} from '../../model/read-model'
import type { ChatRuntimeActivity, ChatRuntimeEventView } from '../../model/runtime-event'
import { presentSemanticMessage } from '../../model/semantic-message'
import { toTranslationValues } from '../../model/translation-values'
import { useToast } from '@/lib/toast'
import { StopButton } from '../composer/StopButton'
import { AudioPresentationStatus } from './AudioPresentationStatus'
import {
  ChatLeadIn,
  toStreamingDisplayText,
  WAIT_STAGE_LEAVE_MS,
  type CascadeHandoverOptions,
  prefersReducedCascadeMotion,
} from './ChatLeadIn'
import {
  ChatAudioRequestSenderContext,
  type ChatAudioRequest,
  type ChatAudioRequestSender,
} from './MessageFiles'
import type { RateMessage } from './MessageActions'
import { MessageTurn, type AnswerVersionNavigation, type AnswerVersionTarget } from './MessageTurn'
import { RouterNotice, type RouterNoticeChoice } from './RouterNotice'
import { SemanticMessage, isRunEndLine, runFailureTranslationParams } from './SemanticMessage'
import { JumpArrow } from './JumpArrow'
import { QueuedNote, QueuedTurn } from './QueuedTurn'
import { useAutoFollow, type ConversationReading, type OwnSend } from './use-auto-follow'
import { useSoftAvatars } from './use-soft-avatars'
import type { ChatRouterNoticeView } from './view-models'
import type { WriteProposalAnswer } from './WriteProposalCard'
import styles from './ConversationPane.module.css'

/** How long the undo for a destructive action stays offered. */
export const UNDO_WINDOW_MS = 6_000

const IN_FLIGHT_PHASES: readonly ChatStreamPhase[] = ['starting', 'streaming', 'resuming']

/** Terminal message renderers that can describe the same persisted run outcome. */
const TERMINAL_NOTICE_RENDERERS = new Set(['errorNotice', 'runtimeStatus'])

function terminalNoticeRunId(message: ChatMessageView): string | null {
  if (!TERMINAL_NOTICE_RENDERERS.has(presentSemanticMessage(message).rendererId)) return null
  const runId = message.messageParams.runId
  return typeof runId === 'string' && runId.trim() ? runId : null
}

/** A run's end is never an inline block in the stream (owner rule: no inline status): the current
 * failure belongs to the input, other notices to the toast and the acknowledgement details. */
function isRuntimeStatusRow(message: ChatMessageView): boolean {
  if (message.isSuperseded) return false
  const presentation = presentSemanticMessage(message)
  if (message.role === 'system' && presentation.rendererId === 'runtimeStatus') return true
  return presentation.rendererId === 'errorNotice' &&
    presentation.body.kind === 'translated' && presentation.body.messageKey === 'chat.notice.runFailed'
}

function terminalNoticePriority(message: ChatMessageView): number {
  const presentation = presentSemanticMessage(message)
  if (message.role === 'system' && presentation.rendererId === 'runtimeStatus') return 3
  if (message.role === 'system') return 2
  return 1
}

/**
 * The presentation runs a turn started, as cards inside that turn (dummy line 308): they scroll
 * with the conversation instead of stacking above the composer. The card's content stays
 * `AudioPresentationStatus`'s; this is only where it is mounted, one card per job.
 */
function ThreadPresentationJobs({
  jobs,
  latestJobByAssetId,
  hasAvatarGutter = false,
}: {
  jobs: readonly AudioPresentationJob[]
  latestJobByAssetId: ReadonlyMap<string, AudioPresentationJob>
  hasAvatarGutter?: boolean
}) {
  const t = useTranslations('chat')
  const olderFailures = jobs.filter(
    (job) => {
      if (job.status !== 'failed' || job.asset_id === null) return false
      const latest = latestJobByAssetId.get(job.asset_id)
      return latest !== undefined && Date.parse(latest.created_at) > Date.parse(job.created_at)
    }
  )
  const olderFailureIds = new Set(olderFailures.map((job) => job.job_id))
  const currentIds = jobs.filter((job) => !olderFailureIds.has(job.job_id)).map((job) => job.job_id)

  return (
    <>
      {currentIds.map((jobId) => (
        <div
          key={jobId}
          className={styles.threadJob}
          data-avatar-gutter={hasAvatarGutter || undefined}
          data-sara-audio-presentation-job={jobId}
        >
          <AudioPresentationStatus onlyJobIds={[jobId]} />
        </div>
      ))}
      {olderFailures.length > 0 ? (
        <details
          className={styles.threadJob}
          data-avatar-gutter={hasAvatarGutter || undefined}
          data-older-presentation-failures=""
        >
          <summary>
            {t('audioPresentation.previousFailedAttempts', { count: olderFailures.length })}
          </summary>
          {olderFailures.map((job) => (
            <div key={job.job_id} data-sara-audio-presentation-job={job.job_id}>
              <AudioPresentationStatus onlyJobIds={[job.job_id]} />
            </div>
          ))}
        </details>
      ) : null}
    </>
  )
}

/** Only a live error can offer to join the same run again. */
export type ChatStreamFault =
  | { error: ChatStreamError; onRetry: (() => void) | null }
  | { storedNotice: string }

export interface ConversationPaneProps {
  /** Supersede chain already resolved. Render `message.isSuperseded === false` as live state. */
  messages: ChatMessageView[]
  /** A reader's explicit request to resume at the newest turn. */
  scrollToLatestRequest?: number
  /** Canonical protected avatar proxy for the authenticated reader, never another identity. */
  currentUserAvatarUrl?: string | null
  /**
   * In-flight assistant text for the turn this tab owns, or null. Uses the same message and
   * Markdown composition as the persisted row. A tab that only observes gets null.
   */
  streamingDraft: string | null
  /** In-flight reasoning for the turn this tab owns, or null. Shown live, collapsed once saved. */
  streamingReasoning?: string | null
  /** Exact final stream-owned content while the query transcript catches up. */
  persistedReplyContent?: string | null
  /** Authoritative SSE row, mapped by the same mapper as the query transcript. */
  persistedReplyMessage?: ChatMessageView | null
  streamPhase: ChatStreamPhase
  /** The answer is stored and being read: SARA no longer works on it. */
  answerLoading?: boolean
  /** Ordered by each event's own sequence, never by arrival time. */
  runtimeEvents: ChatRuntimeEventView[]
  /** `stalled` replaces the spinner after the defined interval; there is no eternal spinner. */
  runtimeActivity: ChatRuntimeActivity
  /** Rendered through `errors.<code>`; the diagnostic belongs in support detail only. */
  streamError: ChatStreamError | null
  /** Exact user message the live stream answers; durable terminal ownership is scoped to it. */
  streamTurnMessageId?: string | null
  feedbackRun?: boolean
  waitingTurns?: readonly ChatWaitingTurn[]
  nowMs?: number
  onWithdrawWaitingTurn?: (turn: ChatWaitingTurn) => void
  /** Requests another answer using the original turn's recorded selection. */
  onRetrySelected?: ((messageId: string) => void) | null
  retryingAnswerIds?: ReadonlySet<string>
  answerVersionsByMessage?: ReadonlyMap<string, AnswerVersionNavigation>
  originalAnswer?: AnswerVersionTarget
  onOpenAnswerVersion?: (target: AnswerVersionTarget, direction?: 'previous' | 'next') => void
  /** Non-null only when the backend marked the failure retryable. Never decided client-side. */
  onRetry: (() => void) | null
  /** The input owns failures without a visible answer or a separate error row. */
  onStreamFault?: (fault: ChatStreamFault | null) => void
  /** Fills the sources rail from one turn. */
  onSelectMessageSources: (messageId: string) => void
  /** Opens the 412px source peek, the only overlay on this screen. */
  onOpenSourcePeek: (source: ChatSourceView) => void
  /** The turn whose sources the rail currently shows. */
  activeSourceMessageId: string | null

  /* ---- Additive (T1). Every one is optional, so `ChatScreen`'s existing call still type-checks. -- */

  /** The "this resembles an existing conversation" notice, or null. */
  routerNotice?: ChatRouterNoticeView | null
  /** Null when the notice cannot be answered from here. */
  onRouterNoticeChoice?: ((noticeId: string, choice: RouterNoticeChoice) => void) | null
  onRateMessage?: RateMessage
  /** Copies one message body. Null hides the action. */
  onReferToAnswer?: (messageId: string) => void
  onCopyMessage?: ((messageId: string) => void) | null
  /** Branches a new conversation from a message. Null hides the action. */
  onForkFromMessage?: ((messageId: string) => void) | null
  /** Takes a message out of, or back into, the next reply's context. Null hides the action. */
  onToggleMessageContext?: ((messageId: string, nextInContext: boolean) => void) | null
  /** Deletes a message. Acts immediately — the pane offers the undo, never a confirm dialogue. */
  onDeleteMessage?: ((messageId: string) => void) | null
  /** Reverses the delete within the undo window. */
  onUndoDeleteMessage?: ((messageId: string) => void) | null
  /** Answers a controlled-write proposal or a confirmation request. */
  onAnswerWriteProposal?: ((messageId: string, answer: WriteProposalAnswer) => void) | null
  /** Opens the run a handoff points at. Null when this build offers no run surface. */
  onOpenRun?: ((runId: string) => void) | null
  /** Sends a typed assistant choice through the same normal user-message submission path. */
  onSubmitResponseChoice?: ((value: string) => void) | null
  /**
   * The presentation jobs of this conversation, keyed by the assistant turn that started them: the
   * run's card sits inside the conversation under SARA's own message (dummy line 308), not in a
   * stack above the composer. A job whose starting turn is not on screen arrives in
   * `presentationJobsUnplaced` and keeps a place at the tail rather than disappearing.
   */
  presentationJobsByMessageId?: ReadonlyMap<string, readonly AudioPresentationJob[]>
  presentationJobsUnplaced?: readonly AudioPresentationJob[]
  /** Jobs started from each exact user attachment turn, keyed by recording asset id. */
  presentationJobsBySourceMessageId?: ReadonlyMap<string, ReadonlyMap<string, AudioPresentationJob>>
  /** Sends a prepared request from a recording's menu as the reader's own turn, recording attached
      by reference. Null keeps the menu's entries disabled. */
  onSendAudioRequest?: ChatAudioRequestSender | null
  /** Loading names what loads: a loader circle beside a sentence. There is no skeleton here. */
  isLoading?: boolean
  /**
   * True for the stretch between the reader pressing send and the stream transport taking over —
   * the thread-create / message-persist round trip that has no server-sent event of its own. Drives
   * `ChatLeadIn`, so that window holds her turn taking shape rather than nothing. Runtime events
   * may coexist with it; only primary assistant content or a terminal turn displaces it.
   */
  isSending?: boolean
  /** True once this turn's authoritative assistant row has arrived from the stream. */
  hasPersistedReply?: boolean
  /** SARA works in this conversation, also where this tab only knows it from the server. */
  isWorking?: boolean
  /** Messages of the reader that wait in this tab for their turn, in the order they go out. */
  queuedDrafts?: readonly WaitingDraft[]
  /** The message the reader has just sent in this tab; it comes into view wherever they are. */
  ownSend?: OwnSend | null
  /** The queued ones wait for the connection, not for an answer. */
  isOffline?: boolean
  onWithdrawQueuedDraft?: (key: string) => void
  /** Non-null while Stop belongs into SARA's status line because the button in the field sends. */
  onStop?: (() => void) | null
  /** Told whether that line is on screen. Without it Stop stays in the field. */
  onStopPlace?: (has: boolean) => void
  /** Told after every move of the view: the input on a phone follows from it (`InputDock`). */
  onReading?: (reading: ConversationReading) => void
  /** Where the arrow stands, above the input or its handle. Without it the arrow is in the column. */
  arrowPlace?: HTMLElement | null
  /**
   * The list holds the newest messages only. When older ones exist this names how many and loads the
   * next page on request; null when the thread's first message is already in the list.
   */
  olderMessages?: {
    count: number
    isLoading: boolean
    hasFailed: boolean
    onLoad: (beforePrepend?: () => void) => void
  } | null
}

/** SARA's own words about a stopped run, as Core stores them directly after the stop line. */
function isInterimReply(message: ChatMessageView | undefined): boolean {
  return message?.role === 'assistant' &&
    ['interim_reply', 'visible_stream_retained'].includes(String(message.messageParams.sara_writer))
}

export function ConversationPane({
  messages,
  scrollToLatestRequest,
  currentUserAvatarUrl = null,
  streamingDraft,
  streamingReasoning = null,
  persistedReplyContent = null,
  persistedReplyMessage = null,
  streamPhase,
  answerLoading = false,
  runtimeEvents,
  runtimeActivity,
  streamError,
  streamTurnMessageId = null,
  feedbackRun = false,
  waitingTurns,
  nowMs,
  onWithdrawWaitingTurn,
  onRetry,
  onStreamFault,
  onRetrySelected,
  retryingAnswerIds,
  answerVersionsByMessage,
  originalAnswer,
  onOpenAnswerVersion,
  onSelectMessageSources,
  onOpenSourcePeek,
  activeSourceMessageId,
  routerNotice = null,
  onRouterNoticeChoice = null,
  onRateMessage,
  onReferToAnswer,
  onCopyMessage = null,
  onForkFromMessage = null,
  onToggleMessageContext = null,
  onDeleteMessage = null,
  onUndoDeleteMessage = null,
  onAnswerWriteProposal = null,
  onOpenRun = null,
  onSubmitResponseChoice = null,
  presentationJobsByMessageId,
  presentationJobsUnplaced,
  presentationJobsBySourceMessageId,
  onSendAudioRequest = null,
  isLoading = false,
  isSending = false,
  hasPersistedReply = false,
  isWorking = false,
  queuedDrafts,
  ownSend = null,
  isOffline = false,
  onWithdrawQueuedDraft,
  onStop = null,
  onStopPlace,
  onReading,
  arrowPlace = null,
  olderMessages = null,
}: ConversationPaneProps) {
  const t = useTranslations('chat')
  const { toast } = useToast()
  const seenTerminalKeys = useRef<Set<string> | null>(null)
  /* Runs that ended without any answer: one entry per run, its sentence, and the 'understanding'
     acknowledgement of the same request, whose (i) carries the state. */
  const unansweredRuns = useMemo(() => {
    const byRun = new Map<string, { key: string; text: string; ackId: string | null; specific: boolean; message: ChatMessageView }>()
    messages.forEach((message, index) => {
      if (!isRuntimeStatusRow(message)) return
      const presentation = presentSemanticMessage(message)
      if (presentation.body.kind !== 'translated') return
      const turnId = message.chatTurnId
      const answered = messages.slice(index + 1).some(
        (row) => !row.isSuperseded && row.role === 'assistant' && row.semanticType === 'plain'
      ) || (Boolean(turnId) && messages.some(
        (row) => !row.isSuperseded && row.role === 'assistant' && row.semanticType === 'plain' &&
          row.chatTurnId === turnId
      ))
      if (answered) return
      const specific = presentation.body.messageKey === 'chat.notice.runFailed'
      const params = specific ? runFailureTranslationParams(message, presentation.body.params) : presentation.body.params
      if (specific && params.reason === 'cancelled') return
      const text = specific
        ? t('notice.runFailed', { hasPartialReply: 'no', partialReply: '', ...toTranslationValues(params) })
        : t('runtime.terminalStatus', toTranslationValues(params))
      let ackId: string | null = null
      for (let back = index - 1; back >= 0; back -= 1) {
        const row = messages[back]
        if (row.role === 'user' && row.semanticType !== 'artifact_revision') break
        if (!row.isSuperseded && row.role === 'assistant' && row.semanticType === 'understanding') {
          ackId = row.id
          break
        }
      }
      const runId = typeof params.runId === 'string' && params.runId ? params.runId : message.id
      const current = byRun.get(runId)
      if (!current || (specific && !current.specific)) byRun.set(runId, { key: runId, text, ackId, specific, message })
    })
    return [...byRun.values()]
  }, [messages, t])
  const terminalNotes = useMemo(
    () => new Map(unansweredRuns.filter((run) => run.ackId).map((run) => [run.ackId as string, run.text])),
    [unansweredRuns]
  )
  // The clips of the waiting stage are fetched while nothing else is going on, long before the first
  // wait. Without the stage, with less motion or on a saving connection nothing is loaded.
  const { style: waitStyle } = useChatWaitStyle()
  useEffect(() => {
    const connection = (navigator as { connection?: { saveData?: boolean } }).connection
    if (waitStyle !== 'stage' || prefersReducedCascadeMotion() || connection?.saveData) return
    const load = () => {
      void import('./wait-stage/stage-clips').then((clips) => clips.preloadStageClips())
      // Its code as well: the first wait already keeps the stage's room, so the question does not move.
      void import('./wait-stage/ChatWaitStage').catch(() => undefined)
    }
    if (typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(load, { timeout: 5000 })
      return () => window.cancelIdleCallback(handle)
    }
    const handle = window.setTimeout(load, 2500)
    return () => window.clearTimeout(handle)
  }, [waitStyle])
  const audioPresentation = useAudioPresentationChat()
  const anchorRef = useRef<HTMLDivElement>(null)
  const [pendingUndoMessageId, setPendingUndoMessageId] = useState<string | null>(null)
  const [cascadeActive, setCascadeActive] = useState(
    isSending || IN_FLIGHT_PHASES.includes(streamPhase) || streamPhase === 'interrupted'
  )
  const [releasedReplyMessageId, setReleasedReplyMessageId] = useState<string | null>(null)
  const [animatedReplyMessageId, setAnimatedReplyMessageId] = useState<string | null>(null)
  const [releasedTerminalMessageId, setReleasedTerminalMessageId] = useState<string | null>(null)
  const [animatedTerminalMessageId, setAnimatedTerminalMessageId] = useState<string | null>(null)
  const [releasedReplyAnnouncement, setReleasedReplyAnnouncement] = useState('')
  /* The waiting stage of a turn whose answer has just taken its place in the transcript. */
  const [stageLeaving, setStageLeaving] = useState(false)
  useEffect(() => {
    if (!stageLeaving) return
    const handle = window.setTimeout(() => setStageLeaving(false), WAIT_STAGE_LEAVE_MS)
    return () => window.clearTimeout(handle)
  }, [stageLeaving])

  const { liveTurns, canonicalReply, persistedReply, persistedTerminalOwnerId } = useMemo(() => {
    const ownerThreadId = messages.find((message) => message.id === streamTurnMessageId)?.threadId
    const streamOwnedReply = persistedReplyMessage?.role === 'assistant' &&
      persistedReplyMessage.semanticType !== 'understanding' &&
      persistedReplyMessage.threadId === ownerThreadId &&
      (!persistedReplyMessage.chatTurnUserMessageId ||
        persistedReplyMessage.chatTurnUserMessageId === streamTurnMessageId)
      ? persistedReplyMessage : null
    const currentReply = streamOwnedReply
      ? messages.find((message) => message.id === streamOwnedReply.id)
      : null
    const savedReply = streamPhase === 'completed' && currentReply && streamOwnedReply &&
      currentReply.role === 'assistant' && currentReply.threadId === streamOwnedReply.threadId &&
      (currentReply.chatTurnId ?? null) === (streamOwnedReply.chatTurnId ?? null) &&
      (currentReply.chatTurnUserMessageId ?? null) === (streamOwnedReply.chatTurnUserMessageId ?? null)
      ? currentReply : null
    // Once complete, the exact saved row owns all metadata as well as its body. While the stream
    // is active, only mutable context state may replace part of its committed snapshot.
    const ownedReply = savedReply ?? (streamOwnedReply && currentReply
      ? {
          ...streamOwnedReply,
          messageParams: {
            ...streamOwnedReply.messageParams,
            aiContextEnabled: currentReply.messageParams.aiContextEnabled,
          },
        }
      : streamOwnedReply)
    const messageRows = ownedReply
      ? messages.some((message) => message.id === ownedReply.id)
        ? messages.map((message) => message.id === ownedReply.id ? ownedReply : message)
        : [...messages, ownedReply]
      : messages
    const canonicalTerminalByRun = new Map<string, ChatMessageView>()
    for (const message of messageRows) {
      if (message.isSuperseded) continue
      const runId = terminalNoticeRunId(message)
      if (!runId) continue
      const current = canonicalTerminalByRun.get(runId)
      if (!current || terminalNoticePriority(message) >= terminalNoticePriority(current)) {
        canonicalTerminalByRun.set(runId, message)
      }
    }

    const currentTurnIndex = streamTurnMessageId
      ? messageRows.findIndex((message) => message.id === streamTurnMessageId)
      : -1
    let persistedTerminalOwnerId: string | null = null

    /* The stream's turn-message id is the exact durable correlation key available to this
       surface. A typed terminal row ordered after that user message belongs to this turn; an old
       terminal row earlier in the conversation does not. Keep the last canonical row so a later
       terminal projection wins without inspecting either row's prose. */
    if (streamError && feedbackRun && streamTurnMessageId) {
      persistedTerminalOwnerId = [...messageRows].reverse().find(message => !message.isSuperseded &&
        message.chatTurnUserMessageId === streamTurnMessageId &&
        TERMINAL_NOTICE_RENDERERS.has(presentSemanticMessage(message).rendererId))?.id ?? null
    } else if (streamError && currentTurnIndex >= 0) {
      for (let index = currentTurnIndex + 1; index < messageRows.length; index += 1) {
        const message = messageRows[index]
        if (message.isSuperseded) continue
        const rendererId = presentSemanticMessage(message).rendererId
        if (!TERMINAL_NOTICE_RENDERERS.has(rendererId)) continue
        const runId = terminalNoticeRunId(message)
        if (runId && canonicalTerminalByRun.get(runId)?.id !== message.id) continue
        persistedTerminalOwnerId = message.id
      }
    }

    const turns = messageRows.filter((message, index) => {
      if (message.isSuperseded) return false
      const rendererId = presentSemanticMessage(message).rendererId
      const runId = terminalNoticeRunId(message)
      if (runId && canonicalTerminalByRun.get(runId)?.id !== message.id) return false

      /* Before the message query has reconciled, the transient stream notice owns this turn. Once
         its durable terminal row arrives, that row is the only terminal projection after the
         exact user message. Historical terminal turns stay visible throughout. */
      if (
        streamError &&
        TERMINAL_NOTICE_RENDERERS.has(rendererId) &&
        currentTurnIndex >= 0 &&
        index > currentTurnIndex
      ) {
        return message.id === persistedTerminalOwnerId
      }

      /* Callers without a turn correlation keep the previous fail-closed behavior: they may show
         the transport error, but cannot claim that an arbitrary persisted error belongs to it. */
      if (streamError && !feedbackRun && currentTurnIndex < 0 && rendererId === 'errorNotice') return false
      return true
    })

    const currentLiveTurnIndex = streamTurnMessageId
      ? turns.findIndex((message) => message.id === streamTurnMessageId)
      : -1
    const nextUserTurnIndex = turns.findIndex(
      (message, index) =>
        index > currentLiveTurnIndex &&
        message.role === 'user' &&
        message.semanticType !== 'artifact_revision'
    )
    const canonicalReply =
      currentLiveTurnIndex >= 0
        ? (turns
            .slice(currentLiveTurnIndex + 1, nextUserTurnIndex >= 0 ? nextUserTurnIndex : undefined)
            .find(
              (message) =>
                message.role === 'assistant' && message.semanticType !== 'understanding'
            ) ?? null)
        : null
    const persistedReply = ownedReply ?? (hasPersistedReply ? canonicalReply : null)

    return {
      liveTurns: turns,
      canonicalReply,
      persistedReply,
      persistedTerminalOwnerId,
    }
  }, [feedbackRun, hasPersistedReply, messages, persistedReplyMessage, streamError, streamTurnMessageId, streamPhase])

  /*
   * The work timeline belongs under the message that started the work — the user turn, not a
   * trailing sibling of the whole transcript. `runtimeEvents` is a single flat list describing
   * only the thread's current run, so there is at most one anchor: the most recent user turn.
   * When no user turn is live yet (e.g. an edge case before the optimistic send lands), the
   * timeline falls back to rendering at the end so it is never silently dropped.
   */
  const lastUserTurn = useMemo(() => {
    for (let index = liveTurns.length - 1; index >= 0; index -= 1) {
      if (liveTurns[index].role === 'user' && liveTurns[index].semanticType !== 'artifact_revision') {
        return liveTurns[index]
      }
    }
    return null
  }, [liveTurns])
  const lastUserTurnId = lastUserTurn?.id ?? null
  // A stored terminal notice completes the stream and clears its transient error. Keep the
  // exact latest question's failure in the same input line, including on a fresh history read.
  const currentFailure = lastUserTurn && !isSending && !feedbackRun &&
    (!streamTurnMessageId || streamTurnMessageId === lastUserTurn.id)
    ? unansweredRuns.find(({ specific, message }) => specific && message.role === 'assistant' &&
        message.threadId === lastUserTurn.threadId && message.chatTurnUserMessageId === lastUserTurn.id &&
        message.chatTurnId && (!lastUserTurn.chatTurnId || lastUserTurn.chatTurnId === message.chatTurnId))
    : null
  const storedNotice = streamPhase !== 'cancelled' ? currentFailure?.text : undefined

  /* A stored failure that shows no row of its own, only a short notice: the line in the input stands on
     instead of that notice (decided 2026-12-30). */
  const storedRow = persistedTerminalOwnerId
    ? liveTurns.find((message) => message.id === persistedTerminalOwnerId) ?? null : null
  const saidByLine = streamError && streamError.kind !== 'transport' && storedRow && isRuntimeStatusRow(storedRow)
    ? storedRow : null
  const saidRunKey = currentFailure && (onStreamFault || streamPhase === 'cancelled')
    ? currentFailure.key
    : saidByLine ? terminalNoticeRunId(saidByLine) ?? saidByLine.id : null
  useEffect(() => {
    const seen = seenTerminalKeys.current
    if (seen === null) {
      // First load: the history was already read, so it is never announced.
      seenTerminalKeys.current = new Set(unansweredRuns.map((run) => run.key))
      return
    }
    for (const run of unansweredRuns) {
      if (seen.has(run.key)) continue
      seen.add(run.key)
      if (run.key !== saidRunKey) toast.error({ title: run.text })
    }
  }, [unansweredRuns, saidRunKey, toast])
  const terminalHandoverPending = Boolean(
    streamError &&
    !streamError.retryable &&
    persistedTerminalOwnerId &&
    releasedTerminalMessageId !== persistedTerminalOwnerId
  )
  const transportStatus = streamError?.kind === 'transport' && !persistedTerminalOwnerId ? streamError : null
  const transientStreamError = streamPhase !== 'completed' && streamError?.kind !== 'transport' &&
    (terminalHandoverPending || !persistedTerminalOwnerId || saidByLine) ? streamError : null
  /* What went wrong with this answer is said in the input, not in a box here (decided 2026-12-29), and only
     as long as its stored row does not say it. */
  const streamFault = transientStreamError ?? transportStatus
  const retryStream = transientStreamError?.retryable ? onRetry : null
  useLayoutEffect(() => {
    onStreamFault?.(streamFault ? { error: streamFault, onRetry: retryStream }
      : storedNotice ? { storedNotice } : null)
    return () => onStreamFault?.(null)
  }, [onStreamFault, retryStream, storedNotice, streamFault])

  /* A send begins a moment before its own row is in the list. Until then the newest question is the one
     before, and once that is answered SARA does not wait under it: her row there would push the answer
     down just when the view is placed at its beginning. */
  const lastUserTurnIsAnswered = useMemo(() => {
    const index = liveTurns.findIndex(message => message.id === lastUserTurnId)
    return index >= 0 && liveTurns.slice(index + 1).some(
      later => later.role === 'assistant' && later.semanticType !== 'understanding')
  }, [lastUserTurnId, liveTurns])
  // Feedback has no transcript row to own the shared run display.
  const liveCascadeMessageId = feedbackRun ? null : streamTurnMessageId &&
    liveTurns.some(message => message.id === streamTurnMessageId && message.role === 'user')
    ? streamTurnMessageId
    : (isSending || streamTurnMessageId) && lastUserTurnIsAnswered ? null : lastUserTurnId

  const isStreaming = IN_FLIGHT_PHASES.includes(streamPhase)
  const hasPartialDraft = Boolean(streamingDraft) &&
    (streamPhase === 'interrupted' || streamPhase === 'cancelled')
  const finalReplyContent = persistedReplyContent?.trim()
    ? persistedReplyContent
    : persistedReply?.content?.trim()
      ? persistedReply.content
      : null
  const activeAssistantContent = finalReplyContent || streamingDraft
  const persistedReplyAwaitingRender = hasPersistedReply && persistedReply === null
  // The reader's own send or its reconnect. An error, a stop and a finished turn end the wait.
  const awaitsOwnReply = (isSending || isStreaming) && !streamError && !answerLoading
  const cascadeTrigger = isSending || isStreaming || Boolean(streamingDraft)
  const showPendingAssistant =
    !activeAssistantContent &&
    (isSending || isStreaming || persistedReplyAwaitingRender)
  /* After an error she works on nothing until the reader asks for a second try (decided 2026-12-30): what
     has arrived of the answer stays, the row that waits for it goes. */
  const showLiveCascade =
    (hasPartialDraft || !streamError) &&
    releasedReplyMessageId !== persistedReply?.id &&
    (cascadeActive || cascadeTrigger || persistedReplyAwaitingRender) &&
    (Boolean(activeAssistantContent) || showPendingAssistant)
  const persistedTerminalRow =
    liveTurns.find((message) => message.id === persistedTerminalOwnerId) ?? null
  const persistedTerminalOutcome =
    persistedTerminalRow && isRuntimeStatusRow(persistedTerminalRow) ? null : persistedTerminalRow
  const liveCascadeKey = 'live-cascade'
  const waitByMessageId = useMemo(() => new Map(
    waitingTurns?.map(turn => [turn.user_message_id, turn] as const)
  ), [waitingTurns])
  /* S1 stops the thread poll while a stream is open, so `waiting_turns` keeps naming the turn
     after the worker took it over. A reported runtime event is that takeover, before any text. */
  const streamTurnHasRuntimeEvent =
    Boolean(streamTurnMessageId) && runtimeEvents.length > 0
  /* SARA's line that says what she does: there until her first words, and not while the message still waits
     for her (then it says so itself). */
  const hasStatusLine = showLiveCascade && !activeAssistantContent &&
    !(liveCascadeMessageId && waitByMessageId.has(liveCascadeMessageId) && !streamTurnHasRuntimeEvent)
  useLayoutEffect(() => {
    onStopPlace?.(hasStatusLine)
    return () => onStopPlace?.(false)
  }, [hasStatusLine, onStopPlace])
  const stopAction = onStop && hasStatusLine ? <StopButton place="status" onStop={onStop} /> : null
  const tailKey = `${liveTurns.length}:${activeAssistantContent?.length ?? 0}:${runtimeEvents.length}:${queuedDrafts?.length ?? 0}`
  /* Whether the newest turn went out by itself after waiting. Its first row is `pending-<key>`
     (use-chat-send.ts); the saved row that takes its place is the same turn. */
  const waitedKeysRef = useRef(new Set<string>())
  const turnWaitedRef = useRef(false)
  for (const draft of queuedDrafts ?? []) waitedKeysRef.current.add(pendingRowId(draft.key))
  if (lastUserTurnId?.startsWith('pending-')) turnWaitedRef.current = waitedKeysRef.current.has(lastUserTurnId)
  /*
   * A turn of the reader's own is the one tail growth that must reach the viewport whether or not a
   * stream is open. Following is otherwise gated on `isStreaming`, and at the instant of the send
   * the phase is still `idle` — the stream has not been requested yet — so their own message could
   * be appended below the fold and stay there for the whole pre-flight window. Sending is an act of
   * intent; bringing what was just sent into view is not a yank.
   */
  const {
    isFollowing, hasUnseenTail, hasUnseenAnswer, scrollToLatest, capturePrependAnchor,
  } = useAutoFollow({
    anchorRef,
    isStreaming,
    tailKey,
    headKey: messages[0]?.id,
    onReachStart: olderMessages?.hasFailed ? undefined : olderMessages?.onLoad,
    jumpKey: lastUserTurnId,
    jumpIsQuiet: turnWaitedRef.current,
    ownSend,
    revealKey: persistedReply?.id ?? null,
    onReading,
  })
  useSoftAvatars(anchorRef, `${tailKey}:${messages[0]?.id ?? ''}`)
  const loadOlder = () => olderMessages?.onLoad(capturePrependAnchor)
  const olderLoadFailed = olderMessages?.hasFailed
  useEffect(() => {
    if (olderLoadFailed) toast.error({ title: t('older.failed') })
  }, [olderLoadFailed, t, toast])
  useLayoutEffect(() => {
    if (scrollToLatestRequest !== undefined) scrollToLatest()
  }, [scrollToLatest, scrollToLatestRequest])

  useEffect(() => {
    if (!pendingUndoMessageId) return
    const handle = window.setTimeout(() => setPendingUndoMessageId(null), UNDO_WINDOW_MS)
    return () => window.clearTimeout(handle)
  }, [pendingUndoMessageId])

  useEffect(() => {
    if (
      animatedReplyMessageId &&
      !liveTurns.some((message) => message.id === animatedReplyMessageId)
    ) {
      setAnimatedReplyMessageId(null)
    }
  }, [animatedReplyMessageId, liveTurns])

  useEffect(() => {
    if (!animatedReplyMessageId) return
    const disarmPausedReveal = () => {
      if (document.visibilityState !== 'visible') setAnimatedReplyMessageId(null)
    }
    document.addEventListener('visibilitychange', disarmPausedReveal)
    return () => document.removeEventListener('visibilitychange', disarmPausedReveal)
  }, [animatedReplyMessageId])

  useEffect(() => {
    if (!animatedTerminalMessageId) return
    if (persistedTerminalOwnerId !== animatedTerminalMessageId) {
      setAnimatedTerminalMessageId(null)
      return
    }
    const disarmPausedReveal = () => {
      if (document.visibilityState !== 'visible') setAnimatedTerminalMessageId(null)
    }
    document.addEventListener('visibilitychange', disarmPausedReveal)
    return () => document.removeEventListener('visibilitychange', disarmPausedReveal)
  }, [animatedTerminalMessageId, persistedTerminalOwnerId])

  useEffect(() => {
    if (!terminalHandoverPending || !persistedTerminalOwnerId) return

    const release = (animate: boolean) => {
      setReleasedTerminalMessageId(persistedTerminalOwnerId)
      setAnimatedTerminalMessageId(animate ? persistedTerminalOwnerId : null)
    }
    if (document.visibilityState !== 'visible') {
      release(false)
      return
    }

    const handle = window.setTimeout(() => release(true), 200)
    const catchUpWhileHidden = () => {
      if (document.visibilityState !== 'visible') {
        window.clearTimeout(handle)
        release(false)
      }
    }
    document.addEventListener('visibilitychange', catchUpWhileHidden)
    return () => {
      window.clearTimeout(handle)
      document.removeEventListener('visibilitychange', catchUpWhileHidden)
    }
  }, [persistedTerminalOwnerId, terminalHandoverPending])

  useEffect(() => {
    if (streamError) {
      setCascadeActive(false)
      return
    }
    if (cascadeTrigger || persistedReplyAwaitingRender) {
      setCascadeActive(true)
      if (isSending) {
        setReleasedReplyMessageId(null)
        setAnimatedReplyMessageId(null)
        setReleasedReplyAnnouncement('')
      }
      return
    }
    if (!activeAssistantContent) setCascadeActive(false)
  }, [activeAssistantContent, cascadeTrigger, isSending, persistedReplyAwaitingRender, streamError])

  const handleCascadeHandover = useCallback(
    (options: CascadeHandoverOptions) => {
      if (!persistedReply) return
      setReleasedReplyMessageId(persistedReply.id)
      setAnimatedReplyMessageId(options.animateCanonical ? persistedReply.id : null)
      setStageLeaving(options.stageLeaving)
      setReleasedReplyAnnouncement(toStreamingDisplayText(persistedReply.content ?? ''))
      setCascadeActive(false)
    },
    [persistedReply]
  )

  const handleCascadeRevealEnd = useCallback((messageId: string) => {
    setAnimatedReplyMessageId((current) => (current === messageId ? null : current))
  }, [])

  const handleTerminalRevealEnd = useCallback((messageId: string) => {
    setAnimatedTerminalMessageId((current) => (current === messageId ? null : current))
  }, [])

  const handleDelete = useCallback(
    (messageId: string) => {
      onDeleteMessage?.(messageId)
      if (onUndoDeleteMessage) setPendingUndoMessageId(messageId)
    },
    [onDeleteMessage, onUndoDeleteMessage]
  )

  const handleUndo = useCallback(() => {
    if (pendingUndoMessageId) onUndoDeleteMessage?.(pendingUndoMessageId)
    setPendingUndoMessageId(null)
  }, [onUndoDeleteMessage, pendingUndoMessageId])

  /* The transcript belongs to the conversation, not to a turn, so a turn never offers it. The
     conversation's one copy of it is the top-bar action the screen hangs in the shell's bar
     (`panes/menu/ChatHeaderMenu`); this pane draws none. */
  const turnActions = {
    onReferToAnswer,
    onCopyMessage,
    onCopyTranscript: null,
    onFork: onForkFromMessage,
    onToggleContext: onToggleMessageContext,
    onDelete: onDeleteMessage ? handleDelete : null,
  }

  // Artifact rows keep their durable position; an answer may refer to the card above it.
  const renderedLiveTurns = placeResearchResultsAtOrigin(
    liveTurns.filter(
      (message) =>
        !(showLiveCascade && message.id === persistedReply?.id) &&
        message.id !== persistedTerminalOwnerId &&
        /* The runtime status is never an inline block in the stream (owner rule: no inline status);
           a run that ended without an answer is announced once. */
        !isRuntimeStatusRow(message)
    )
  )
  const latestUserTurn = lastUserTurnId
    ? renderedLiveTurns.find((message) => message.id === lastUserTurnId) ?? null
    : null
  const latestTurnUnderstanding = latestUserTurn
    ? renderedLiveTurns.find(
        (message) =>
          message.role === 'assistant' &&
          message.semanticType === 'understanding' &&
          message.threadId === latestUserTurn.threadId &&
          message.chatTurnUserMessageId != null &&
          message.chatTurnUserMessageId === latestUserTurn.id
      ) ?? null
    : null
  /* The server projects the understanding's exact persisted user-message owner. The user row
     need not carry a chatTurnId. During an active stream, also require its exact user-message owner;
     a neighbouring historical row can never be pulled into the live status block. Keep the
     latest persisted pair grouped after activity ends so completion, failure and reload retain
     the same understanding row and avatar. */
  const sharedUnderstanding =
    latestTurnUnderstanding &&
    (!showLiveCascade || streamTurnMessageId === latestUserTurn?.id)
      ? latestTurnUnderstanding
      : null
  const turnsForRendering = sharedUnderstanding
    ? renderedLiveTurns.filter((message) => message.id !== sharedUnderstanding.id)
    : renderedLiveTurns
  const visibleCanonicalReplyId =
    canonicalReply && renderedLiveTurns.some((message) => message.id === canonicalReply.id)
      ? canonicalReply.id
      : null
  useLayoutEffect(() => {
    // An API-first reply has already been painted. Late SSE must not hide it for another cascade.
    if (visibleCanonicalReplyId && releasedReplyMessageId !== visibleCanonicalReplyId) {
      setReleasedReplyMessageId(visibleCanonicalReplyId)
    }
  }, [releasedReplyMessageId, visibleCanonicalReplyId])
  const activeResponseChoiceMessageId = [...renderedLiveTurns]
    .reverse()
    .find((message) => message.semanticType !== 'artifact_revision' &&
      (message.role === 'assistant' || message.role === 'user'))
  const activeResponseChoiceId =
    activeResponseChoiceMessageId?.role === 'assistant' &&
    activeResponseChoiceMessageId.responseChoices?.length
      ? activeResponseChoiceMessageId.id
      : null
  const hasPendingQuestion = Boolean(activeResponseChoiceId || audioPresentation.transcriptChoice)

  const turnInFlight = isSending || isStreaming
  const latestCompletedSaraAnswer = [...liveTurns].reverse().find((message) =>
    message.role === 'assistant' && message.semanticType === 'plain' &&
    !(turnInFlight && streamTurnMessageId &&
      message.chatTurnUserMessageId === streamTurnMessageId))

  // Both SSE and persisted rows pass through this one message composition. Only a backend
  // persisted message owns durable actions, timestamps and source metadata.
  const renderMessageTurn = (
    message: ChatMessageView,
    options: {
      sharedTurn?: boolean
      hasFollowingTimeline?: boolean
      startsArtifactGroup?: boolean
      continuesArtifactGroup?: boolean
      transient?: boolean
    } = {}
  ) => {
    const { transient = false, ...turnOptions } = options
    const threadJobs = presentationJobsByMessageId?.get(message.id)
    const presentation = presentSemanticMessage(message)
    const notice = message.sourceOmissions?.notice
    // Remove only the complete line named by the message's own persisted receipt.
    if (!transient && message.semanticType === 'plain' && notice && message.sourceOmissions?.count != null &&
      presentation.body.kind === 'verbatim') {
      const { content } = presentation.body
      const { start, end } = notice
      if (start < end && end <= content.length && (start === 0 || content[start - 1] === '\n') &&
          (end === content.length || content[end] === '\n')) {
        presentation.body = { kind: 'verbatim',
          content: content.slice(0, start) + content.slice(end === content.length ? end : end + 1) }
      }
    }
    return (
      <MessageTurn
        key={transient ? 'stream-answer' : 'message:' + message.id}
        message={message}
        showUserApprovals={!transient}
        onRateMessage={transient ? undefined : onRateMessage}
        terminalNote={terminalNotes.get(message.id)}
        actionsPending={transient || Boolean(turnInFlight &&
          message.semanticType === 'understanding' && streamTurnMessageId &&
          message.chatTurnUserMessageId === streamTurnMessageId)}
        latestSaraAnswer={!transient && message.id === latestCompletedSaraAnswer?.id}
        presentationJobsByAssetId={presentationJobsBySourceMessageId?.get(message.id) ?? null}
        currentUserAvatarUrl={currentUserAvatarUrl}
        isSourceTurnActive={!transient && message.id === activeSourceMessageId}
        onSelectMessageSources={onSelectMessageSources}
        onOpenSourcePeek={onOpenSourcePeek}
        actions={transient ? {
          onCopyMessage: null, onCopyTranscript: null, onFork: null,
          onToggleContext: null, onDelete: null,
        } : turnActions}
        onRetrySelected={!transient && message.chatTurnUserMessageId ? onRetrySelected ?? undefined : undefined}
        retryingSelected={!transient && retryingAnswerIds?.has(message.id)}
        answerVersions={transient ? undefined : answerVersionsByMessage?.get(message.id)}
        originalAnswer={!transient && message.role === 'user' && message.messageParams.answer_variant_question === true
          ? originalAnswer : undefined}
        onOpenAnswerVersion={onOpenAnswerVersion}
        onChooseResponseChoice={onSubmitResponseChoice ?? undefined}
        responseChoicesActive={!transient && !isSending &&
          activeResponseChoiceId === message.id && Boolean(onSubmitResponseChoice)}
        cascadeReveal={animatedReplyMessageId === message.id}
        onCascadeRevealEnd={() => handleCascadeRevealEnd(message.id)}
        {...turnOptions}
      >
        <SemanticMessage
          message={message}
          presentation={presentation}
          onAnswerProposal={onAnswerWriteProposal}
          onOpenRun={onOpenRun}
          onOpenSource={onOpenSourcePeek}
          onSubmitResponseChoice={onSubmitResponseChoice}
          interimBelow={isRunEndLine(message) && isInterimReply(messages[messages.findIndex(row => row.id === message.id) + 1])}
        />
        {threadJobs && threadJobs.length > 0 ? (
          <ThreadPresentationJobs
            jobs={threadJobs}
            latestJobByAssetId={audioPresentation.latestJobByAssetId}
            hasAvatarGutter={message.role !== 'system' && message.semanticType !== 'artifact_revision'}
          />
        ) : null}
      </MessageTurn>
    )
  }
  const liveAnswerMessage: ChatMessageView | null = persistedReply ?? (activeAssistantContent ? {
    id: 'stream-answer',
    threadId: latestUserTurn?.threadId ?? '',
    role: 'assistant',
    content: activeAssistantContent,
    semanticType: 'plain',
    messageKey: null,
    messageParams: {},
    supersededByMessageId: null,
    isSuperseded: false,
    createdAt: null,
    sources: [],
  } : null)
  const liveAnswer = liveAnswerMessage
    ? renderMessageTurn(liveAnswerMessage, { sharedTurn: true, transient: !persistedReply })
    : null

  const arrow = (
    <JumpArrow
      offered={hasUnseenTail}
      working={(turnInFlight && !answerLoading) || (isWorking && !transientStreamError)}
      unseenAnswer={hasUnseenAnswer}
      questionOpen={hasPendingQuestion}
      onJump={() => scrollToLatest({ smooth: true })}
    />
  )

  return (
    <ChatAudioRequestSenderContext.Provider value={onSendAudioRequest}>
      <div
        ref={anchorRef}
        className={styles.root}
        data-sara-chat-pane="conversation"
        data-stream-phase={streamPhase}
        data-stream-partial={hasPartialDraft || undefined}
        data-runtime-activity={runtimeActivity}
        data-message-count={liveTurns.length}
        data-following={isFollowing}
        data-loading={isLoading || undefined}
        aria-busy={isLoading || undefined}
      >
        {olderMessages ? (
          <div className={styles.older} role="status" data-older-messages="">
            <span>
              {t('older.hint', { count: olderMessages.count })}
            </span>
            <Button
              variant="secondary"
              size="sm"
              loading={olderMessages.isLoading}
              onClick={loadOlder}
            >
              {t('older.action')}
            </Button>
          </div>
        ) : null}

        {isLoading && liveTurns.length === 0 ? (
          <div aria-hidden="true" className={styles.skeleton}>
            {[0, 1].map((turn) => (
              <div className={styles.skeletonTurn} key={turn}>
                <Skeleton size="sm" className={styles.skeletonShort} />
                <Skeleton size="sm" />
                <Skeleton size="sm" />
              </div>
            ))}
          </div>
        ) : null}

        {turnsForRendering.flatMap((message, index) => {
          const ownsLiveCascade = showLiveCascade && message.id === liveCascadeMessageId
          const ownsSharedUnderstanding =
            Boolean(sharedUnderstanding) && message.id === latestUserTurn?.id
          const waiting = message.id === streamTurnMessageId &&
            (activeAssistantContent || streamTurnHasRuntimeEvent)
            ? undefined
            : waitByMessageId.get(message.id)
          const waitingSince = waiting ? Date.parse(waiting.created_at) : NaN
          const waitMinutes = nowMs !== undefined && Number.isFinite(waitingSince)
            ? Math.max(0, Math.floor((nowMs - waitingSince) / 60_000))
            : null
          const previousMessage = turnsForRendering[index - 1]
          const nextMessage = turnsForRendering[index + 1]
          const sharesArtifactTurn = (other: ChatMessageView | undefined) =>
            Boolean(
              message.chatTurnId && other?.chatTurnId === message.chatTurnId &&
              other?.threadId === message.threadId
            )
          const startsArtifactGroup =
            (message.role === 'assistant' && message.semanticType === 'plain' &&
              nextMessage?.semanticType === 'artifact_revision' && sharesArtifactTurn(nextMessage)) ||
            (message.role !== 'system' && message.semanticType === 'artifact_revision' &&
              nextMessage?.role === 'assistant' && nextMessage.semanticType === 'plain' &&
              sharesArtifactTurn(nextMessage)) ||
            (!message.chatTurnId && message.role !== 'system' &&
              message.semanticType === 'artifact_revision' && nextMessage?.role === 'assistant')
          const continuesArtifactGroup =
            (message.semanticType === 'artifact_revision' && sharesArtifactTurn(previousMessage) &&
              (previousMessage?.role === 'assistant' || previousMessage?.semanticType === 'artifact_revision')) ||
            (message.role === 'assistant' && message.semanticType === 'plain' &&
              previousMessage?.role !== 'system' && previousMessage?.semanticType === 'artifact_revision' &&
              sharesArtifactTurn(previousMessage)) ||
            (!message.chatTurnId && message.role === 'assistant' &&
              previousMessage?.role !== 'system' && previousMessage?.semanticType === 'artifact_revision')

          const turn = renderMessageTurn(message, {
            hasFollowingTimeline: ownsLiveCascade,
            startsArtifactGroup,
            continuesArtifactGroup,
          })
          const leadInContent = ownsSharedUnderstanding && sharedUnderstanding
            ? renderMessageTurn(sharedUnderstanding, { sharedTurn: true })
            : null
          // Behind the answer SARA works on, a message only waits; she has no line of her own for it yet.
          if (waiting && showLiveCascade && !ownsLiveCascade && message.id !== liveCascadeMessageId) {
            return [turn, <QueuedNote
              key={`queued-note:${message.id}`}
              underSaved
              onWithdraw={onWithdrawWaitingTurn ? () => onWithdrawWaitingTurn(waiting) : undefined}
            />]
          }
          // The send time belongs to this wait only while no answer follows the message.
          const unanswered = turnsForRendering.slice(index + 1).every(
            later => later.role !== 'assistant' || later.semanticType === 'understanding')
          const ownsLeavingStage =
            stageLeaving && !ownsLiveCascade && message.id === liveCascadeMessageId
          const liveCascade = ownsLiveCascade || ownsSharedUnderstanding || waiting || ownsLeavingStage ? (
            /* The live key follows the optimistic row into its saved UUID. Other waiting turns
             retain their own keys and cannot inherit the live turn's disclosure or draft. */
            <ChatLeadIn
              key={message.id === liveCascadeMessageId ? liveCascadeKey : `chat-waiting:${message.id}`}
              leadingContent={leadInContent}
              leadingText={ownsSharedUnderstanding ? sharedUnderstanding?.content : null}
              activityVisible={ownsLiveCascade || Boolean(waiting)}
              content={ownsLiveCascade ? activeAssistantContent : null}
              reasoning={ownsLiveCascade || ownsLeavingStage ? streamingReasoning : null}
              answerContent={ownsLiveCascade ? liveAnswer : null}
              runtimeEvents={ownsLiveCascade || ownsLeavingStage ? runtimeEvents : []}
              runtimeActivity={ownsLiveCascade ? runtimeActivity : 'idle'}
              queued={waiting ? { minutes: waitMinutes, onWithdraw: onWithdrawWaitingTurn
                ? () => onWithdrawWaitingTurn(waiting) : undefined } : null}
              isSending={ownsLiveCascade && isSending}
              answerLoading={ownsLiveCascade && answerLoading}
              stopAction={ownsLiveCascade ? stopAction : null}
              waitStage={ownsLiveCascade && awaitsOwnReply
                ? { sentAt: unanswered ? message.createdAt : null } : null}
              stageLeaving={ownsLeavingStage}
              canHandover={ownsLiveCascade && Boolean(persistedReply)}
              onHandover={ownsLiveCascade ? handleCascadeHandover : undefined}
            />
          ) : null
          return [turn, liveCascade]
        })}

        {/* A run whose starting turn is not on screen (started elsewhere, or its reply still
          streaming): its card keeps a place at the tail rather than vanishing. */}
        {presentationJobsUnplaced && presentationJobsUnplaced.length > 0 ? (
          <ThreadPresentationJobs
            jobs={presentationJobsUnplaced}
            latestJobByAssetId={audioPresentation.latestJobByAssetId}
          />
        ) : null}

        {audioPresentation.transcriptChoice ? (
          <div className={styles.threadJob} data-audio-transcript-choice-line="">
            <AudioPresentationStatus onlyTranscriptChoice />
          </div>
        ) : null}

        {routerNotice && onRouterNoticeChoice ? (
          <RouterNotice notice={routerNotice} onChoose={onRouterNoticeChoice} />
        ) : null}

        {liveCascadeMessageId === null && showLiveCascade ? (
          /* Edge case ahead of the optimistic user turn landing: keep the same continuous SARA row
           at the tail rather than dropping the waiting/answer transition. The same direct-child
           key lets React retain it when the optimistic row appears. */
          <ChatLeadIn
            key={liveCascadeKey}
            content={activeAssistantContent}
            reasoning={streamingReasoning}
            answerContent={liveAnswer}
            runtimeEvents={runtimeEvents}
            runtimeActivity={runtimeActivity}
            isSending={isSending}
            answerLoading={answerLoading}
            stopAction={stopAction}
            waitStage={awaitsOwnReply ? { sentAt: null } : null}
            canHandover={Boolean(persistedReply)}
            onHandover={handleCascadeHandover}
          />
        ) : null}

        {queuedDrafts?.map((draft) => (
          <QueuedTurn
            key={`queued:${draft.key}`}
            draft={draft}
            avatarUrl={currentUserAvatarUrl}
            offline={isOffline}
            onWithdraw={onWithdrawQueuedDraft}
          />
        ))}

        <p
          className={styles.visuallyHidden}
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-sara-chat-answer-announcement="true"
        >
          {releasedReplyAnnouncement}
        </p>

        {persistedTerminalOutcome && !streamFault ? (
          <MessageTurn
            key="live-terminal-outcome"
            message={{ ...persistedTerminalOutcome, role: 'assistant' }}
            currentUserAvatarUrl={currentUserAvatarUrl}
            isSourceTurnActive={false}
            onSelectMessageSources={onSelectMessageSources}
            onOpenSourcePeek={onOpenSourcePeek}
            actions={turnActions}
            onRateMessage={onRateMessage}
            terminalReveal={animatedTerminalMessageId === persistedTerminalOutcome.id}
            onTerminalRevealEnd={() => handleTerminalRevealEnd(persistedTerminalOutcome.id)}
          >
            <SemanticMessage
              message={persistedTerminalOutcome}
              presentation={presentSemanticMessage(persistedTerminalOutcome)}
              onAnswerProposal={onAnswerWriteProposal}
              onOpenRun={onOpenRun}
              onOpenSource={onOpenSourcePeek}
              onSubmitResponseChoice={onSubmitResponseChoice}
            />
          </MessageTurn>
        ) : null}

        {pendingUndoMessageId ? (
          <div className={styles.undo} role="status">
            <span>{t('undo.messageDeleted')}</span>
            <Button variant="ghost" size="sm" onClick={handleUndo}>
              {t('undo.action')}
            </Button>
          </div>
        ) : null}

        {arrowPlace ? createPortal(arrow, arrowPlace) : <div className={styles.jump}>{arrow}</div>}
      </div>
    </ChatAudioRequestSenderContext.Provider>
  )
}
