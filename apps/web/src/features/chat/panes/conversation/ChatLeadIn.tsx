'use client'

/**
 * SARA's one continuous waiting-to-answer turn.
 *
 * The row materialises in stages, reports only backend-owned runtime state, and releases into the
 * streamed answer in the same grid cell. Nothing below it moves when the first words arrive. The
 * dots/status row is also the only visible trigger for the sanitized runtime debug disclosure;
 * debug stays closed and has no separate label in the primary surface.
 *
 * The stage ends with SARA's way to her place (see `wait-stage/journey`): once the answer is being
 * written she travels to the row's avatar and types on there beside one line. The row keeps the stage's
 * height until the answer is there.
 *
 * A reader who chose the waiting stage (Settings > Appearance) gets it in place of the dots once
 * they have gathered; the queued notice stays the same, the model's thoughts and the debug disclosure
 * open from the stage's steps. The answer is on
 * screen in the frame it arrives; the stage fades out behind it without taking any space.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { useTranslations } from 'next-intl'

import { useChatWaitStyle } from '@/components/layout/ChatWaitStyleProvider'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Avatar, Button } from '@/design-system'
import { useAuth } from '@/lib/supabase/auth-context'
import { useUserPreferencesQuery } from '@/lib/user-preferences-query'

import { SARA_PORTRAIT_SRC } from '../../model/portrait'
import {
  collapseRuntimeEvents,
  latestRuntimeEvent,
  TERMINAL_RUNTIME_PHASES,
  runtimeStepIdentity,
  type ChatRuntimeActivity,
  type ChatRuntimeEventView,
} from '../../model/runtime-event'
import { workStepHeadline } from './view-models'
import { STREAMING_REVEAL_BUDGET_MS } from './StreamingDraft'
import { RuntimeDebugDetails, useRenderWorkHeadline } from './WorkTimeline'
import type * as WaitStageModule from './wait-stage/ChatWaitStage'
import { ElapsedTime } from './wait-stage/ElapsedTime'
import {
  OPEN_MS,
  openDownwards,
  readStagePicture,
  savedAnswerAfter,
  startJourney,
  type Journey,
} from './wait-stage/journey'
import { answerStep } from './wait-stage/stage-model'
import styles from './ChatLeadIn.module.css'

const ANSWER_HAIRLINE_EXIT_MS = 150
/** The waiting notice only helps when SARA really takes a while (decided 03.12.2026: ugly and needless in the first seconds). */
const QUEUED_NOTICE_DELAY_MS = 5000
/**
 * The message is sent and the run starts first; the stage is only what the reader sees meanwhile and waits
 * for nothing of it. Until then only the question stands there: no dots and no avatar before the SARA of
 * the stage (decided 2026-12-29).
 */
const WAIT_STAGE_AFTER_MS = 1200
/** So long after her typing begins she leaves the scene; by then its light and bar are gone. */
export const WAIT_STAGE_DEPART_MS = 2900
/** How long the stage fades behind the answer; the same duration as `chat-wait-leave`. */
export const WAIT_STAGE_LEAVE_MS = 200
/** Its own chunk: only a reader who chose the stage downloads it. */
const loadWaitStage = () => import('./wait-stage/ChatWaitStage')

type CascadeReleasePhase = 'waiting' | 'revealing' | 'settled'

export interface CascadeHandoverOptions {
  /** The canonical renderer owns the first visible answer frame and therefore supplies its fade. */
  animateCanonical: boolean
  /** The waiting stage was on screen until this moment and still has to fade, see `stageLeaving`. */
  stageLeaving: boolean
}

/** Preserve stored content exactly; presentation parsing belongs to the transient renderer. */
export function toStreamingDisplayText(content: string): string {
  return content
}

export interface ChatLeadInProps {
  /** The same MessageTurn + SemanticMessage used by the persisted transcript. */
  answerContent?: ReactNode
  /** Persisted understanding row rendered above this turn's activity in the same avatar column. */
  leadingContent?: ReactNode
  /** Exact text already rendered by the persisted understanding. */
  leadingText?: string | null
  /** Keeps a persisted shared turn visible after transient activity has ended. */
  activityVisible?: boolean
  /** In-flight answer text. Null keeps the row in its waiting/reporting state. */
  content?: string | null
  /** In-flight reasoning text. Open while it streams, collapsed once the answer is saved. */
  reasoning?: string | null
  /** Typed events for this exact user turn, never a previous run's retained trace. */
  runtimeEvents?: readonly ChatRuntimeEventView[]
  runtimeActivity?: ChatRuntimeActivity
  queued?: { minutes: number | null; onWithdraw?: () => void } | null
  /** Stop, while the button in the input sends: in the stage's bar, else at the end of the status line. */
  stopAction?: ReactNode
  /** Set while this row waits for the reader's own send; `sentAt` is that message's timestamp. */
  waitStage?: { sentAt: string | null } | null
  /** The answer already stands in the transcript; this row only lets its stage fade behind it. */
  stageLeaving?: boolean
  /** Resets the debug disclosure when another user turn takes ownership. */
  disclosureResetKey?: string | null
  /** True only during a new-message preflight; retry/resume deliberately leaves it false. */
  isSending?: boolean
  /** The answer is stored and only has to be read: no wait scene, no counter, one line that says so. */
  answerLoading?: boolean
  /** True once the canonical persisted assistant row is ready to take over atomically. */
  canHandover?: boolean
  /** Releases the shared activity wrapper as soon as the persisted message exists. */
  onHandover?: (options: CascadeHandoverOptions) => void
}

export function prefersReducedCascadeMotion(): boolean {
  if (typeof window === 'undefined') return false
  const preference = document.documentElement.dataset.reducedMotion
  if (preference === 'always') return true
  if (preference === 'never') return false
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

export function ChatLeadIn({
  answerContent = null,
  leadingContent = null,
  leadingText = null,
  activityVisible = true,
  content = null,
  reasoning = null,
  runtimeEvents = [],
  queued = null,
  stopAction = null,
  waitStage = null,
  stageLeaving = false,
  disclosureResetKey = null,
  isSending = false,
  answerLoading = false,
  canHandover = false,
  onHandover,
}: ChatLeadInProps) {
  const t = useTranslations('chat')
  const { user, loading: authLoading } = useAuth()
  const preferences = useUserPreferencesQuery(user?.id ?? null, !authLoading)
  const streamingOff =
    (preferences.data?.additional_preferences as { chat?: { streaming?: unknown } } | undefined)
      ?.chat?.streaming === false
  const renderHeadline = useRenderWorkHeadline()
  const debugId = useId()
  const [isDebugOpen, setIsDebugOpen] = useState(false)
  const [isThinkingOpen, setIsThinkingOpen] = useState(true)
  const [releasePhase, setReleasePhase] = useState<CascadeReleasePhase>('waiting')
  const [revealStartedAtMs, setRevealStartedAtMs] = useState<number | null>(null)
  const [skipReleaseMotion, setSkipReleaseMotion] = useState(false)
  const [queuedNoticeVisible, setQueuedNoticeVisible] = useState(false)
  const isQueued = queued !== null
  useEffect(() => {
    setQueuedNoticeVisible(false)
    if (!isQueued) return
    const handle = window.setTimeout(() => setQueuedNoticeVisible(true), QUEUED_NOTICE_DELAY_MS)
    return () => window.clearTimeout(handle)
  }, [isQueued])
  const { style: chosenWaitStyle } = useChatWaitStyle()
  // The stage lives from motion. A reader who asked for less of it, in SARA's settings or on the device,
  // gets the dots and the "I'm thinking …" block instead of a stage that stands still.
  const waitStyle = prefersReducedCascadeMotion() ? 'dots' : chosenWaitStyle
  const [stageModule, setStageModule] = useState<typeof WaitStageModule | null>(null)
  const WaitStage = stageModule?.ChatWaitStage ?? null
  const StageRoom = stageModule?.StageRoom ?? null
  const [waitStageFailed, setWaitStageFailed] = useState(false)
  // Elapsed time counts from the send, across reconnects and resumes of the same turn.
  const [sentAtMs, setSentAtMs] = useState<number | null>(null)
  const [waitStageDue, setWaitStageDue] = useState(false)
  const [waitStageMounted, setWaitStageMounted] = useState(false)
  const [stageWasThere, setStageWasThere] = useState(false)
  // She has left the scene for her place, and the row keeps the scene's height.
  const [departure, setDeparture] = useState<{ step: string; height: number } | null>(null)
  // Stays for the turn: the avatar's entrance must not start over once she has come to it.
  const [hasCome, setHasCome] = useState(false)
  if (departure && !hasCome) setHasCome(true)
  const rootRef = useRef<HTMLDivElement>(null)
  const faceRef = useRef<HTMLSpanElement>(null)
  const waitStageRef = useRef<HTMLDivElement>(null)
  const draftRef = useRef<HTMLDivElement>(null)
  const journeyRef = useRef<Journey | null>(null)
  // This row waited for an answer that is still to come; and since when that answer opens.
  const awaitingRef = useRef(false)
  const openedAtRef = useRef<number | null>(null)
  if (waitStage && sentAtMs === null) {
    const sent = Date.parse(waitStage.sentAt ?? '')
    setSentAtMs(Number.isFinite(sent) ? Math.min(sent, Date.now()) : Date.now())
  }
  const releaseStartedRef = useRef(false)
  const releaseTimerHandlesRef = useRef<number[]>([])
  const releaseEndsAtMsRef = useRef<number | null>(null)
  const handoverCalledRef = useRef(false)
  const previousIsSendingRef = useRef(isSending)
  const displayContent = content ? toStreamingDisplayText(content) : null
  const hasContent = Boolean(displayContent)
  // Record the arrival during rendering so the first content frame never waits for an effect.
  const answerStartedAtMs = hasContent ? (revealStartedAtMs ?? Date.now()) : null
  if (hasContent && revealStartedAtMs === null) setRevealStartedAtMs(answerStartedAtMs)

  useEffect(() => setIsDebugOpen(false), [disclosureResetKey])
  useEffect(() => {
    if (!activityVisible) setIsDebugOpen(false)
  }, [activityVisible])
  const clearReleaseTimers = useCallback(() => {
    for (const handle of releaseTimerHandlesRef.current) window.clearTimeout(handle)
    releaseTimerHandlesRef.current = []
  }, [])
  useEffect(
    () => () => {
      clearReleaseTimers()
      /* StrictMode rehearses every effect by cleaning it up and setting it up again. Make that
         second setup a real owner rather than leaving a true latch beside cleared timers. */
      releaseStartedRef.current = false
      releaseEndsAtMsRef.current = null
    },
    [clearReleaseTimers]
  )
  useEffect(() => {
    const startsAnotherTurn = isSending && !previousIsSendingRef.current
    previousIsSendingRef.current = isSending
    if (!startsAnotherTurn) return
    setIsDebugOpen(false)
    setStageWasThere(false)
    clearReleaseTimers()
    releaseStartedRef.current = false
    releaseEndsAtMsRef.current = null
    handoverCalledRef.current = false
    setReleasePhase('waiting')
    setRevealStartedAtMs(null)
    setSkipReleaseMotion(false)
    setIsThinkingOpen(true)
    setSentAtMs(null)
    setDeparture(null)
    setHasCome(false)
    journeyRef.current?.end()
    journeyRef.current = null
    openedAtRef.current = null
  }, [clearReleaseTimers, isSending])

  const waitStageRequested =
    waitStyle === 'stage' && Boolean(waitStage) && activityVisible && !isQueued && !hasContent
  useEffect(() => {
    if (waitStyle !== 'stage' || WaitStage) return
    let mounted = true
    loadWaitStage().then(
      (loaded) => {
        if (mounted) setStageModule(loaded)
      },
      (error: unknown) => {
        console.error('[chat] The waiting stage could not be loaded', error)
        if (mounted) setWaitStageFailed(true)
      }
    )
    return () => {
      mounted = false
    }
  }, [waitStyle, WaitStage])
  useEffect(() => {
    if (!waitStageRequested || sentAtMs === null) {
      setWaitStageDue(false)
      return
    }
    const wait = sentAtMs + WAIT_STAGE_AFTER_MS - Date.now()
    if (wait <= 0) {
      setWaitStageDue(true)
      return
    }
    const handle = window.setTimeout(() => setWaitStageDue(true), wait)
    return () => window.clearTimeout(handle)
  }, [sentAtMs, waitStageRequested])

  // Off in the same render as the first reply content: no motion ever holds the answer back.
  const departed = departure !== null && waitStageRequested && !stageLeaving
  const showWaitStage =
    waitStageRequested && !departed && waitStageDue && sentAtMs !== null && WaitStage !== null
  // It will come: its room is kept, and nothing of the other waiting style shows before it.
  const stageAhead = waitStageRequested && !waitStageFailed && !showWaitStage && !departed
  /* The mounted stage outlives that render only behind an answer. An error, a stop and the queued
     notice remove it at once. */
  const waitStageLeaving = waitStageMounted && !showWaitStage && (hasContent || stageLeaving)
  if (waitStageMounted !== (showWaitStage || waitStageLeaving)) setWaitStageMounted(showWaitStage)
  useEffect(() => {
    if (!waitStageLeaving) return
    const handle = window.setTimeout(
      () => setWaitStageMounted(false),
      prefersReducedCascadeMotion() ? 0 : WAIT_STAGE_LEAVE_MS
    )
    return () => window.clearTimeout(handle)
  }, [waitStageLeaving])

  const writing = showWaitStage ? answerStep(runtimeEvents) : null
  // The answer step of this run: the first event tells one run's from another's.
  const runStartedAt = runtimeEvents[0]?.occurredAt ?? ''
  const writingKey = writing ? `${runStartedAt} ${runtimeStepIdentity(writing)}` : null
  useEffect(() => {
    if (writingKey === null) return
    const handle = window.setTimeout(() => {
      const stage = waitStageRef.current
      const picture = stage ? readStagePicture(stage) : null
      // The place she goes to is drawn before she starts.
      flushSync(() => setDeparture({ step: writingKey, height: stage?.offsetHeight ?? 0 }))
      if (!faceRef.current) return
      journeyRef.current?.end()
      journeyRef.current = startJourney(faceRef.current, picture, true)
    }, WAIT_STAGE_DEPART_MS)
    return () => window.clearTimeout(handle)
  }, [writingKey])

  /* A stopped or failed run, a queued turn and another conversation take her back at once. */
  const departureIsOver =
    departure !== null &&
    !stageLeaving &&
    ((!hasContent && !waitStageRequested) ||
      (runStartedAt !== '' && !departure.step.startsWith(`${runStartedAt} `)))
  useLayoutEffect(() => {
    if (!departureIsOver) return
    journeyRef.current?.end()
    journeyRef.current = null
    setDeparture(null)
  }, [departureIsOver])
  useLayoutEffect(
    () => () => {
      journeyRef.current?.end()
      journeyRef.current = null
    },
    []
  )

  /* The answer is here, as a draft in this row: it opens downwards at once, and SARA goes to her place
     or stays there as her portrait. Before the release below, which may move all of it on. */
  useLayoutEffect(() => {
    if (!hasContent) {
      awaitingRef.current = (Boolean(waitStage) || answerLoading) && !isQueued
      return
    }
    if (!awaitingRef.current) return
    awaitingRef.current = false
    if (prefersReducedCascadeMotion()) return
    const stage = waitStageRef.current
    const face = faceRef.current
    if (!journeyRef.current && stage && face) {
      const picture = readStagePicture(stage)
      if (picture?.rect) journeyRef.current = startJourney(face, picture, false)
    }
    journeyRef.current?.arrive()
    openedAtRef.current = performance.now()
    if (draftRef.current) openDownwards(draftRef.current)
  }, [answerLoading, hasContent, isQueued, waitStage])

  /* The saved message has taken the turn over: she and the opening text go on in its row. */
  useLayoutEffect(() => {
    if (!stageLeaving || !rootRef.current) return
    const journey = journeyRef.current
    journeyRef.current = null
    const answer = savedAnswerAfter(rootRef.current)
    if (!answer) {
      journey?.end()
      return
    }
    journey?.moveTo(answer.face)
    if (openedAtRef.current !== null) {
      openDownwards(answer.text, performance.now() - openedAtRef.current)
    }
  }, [stageLeaving])

  // The reasoning that streamed belongs to the saved message from the moment it is persisted.
  useEffect(() => {
    if (canHandover) setIsThinkingOpen(false)
  }, [canHandover])

  useEffect(() => {
    if (!hasContent || releaseStartedRef.current) return
    releaseStartedRef.current = true
    releaseEndsAtMsRef.current ??= (answerStartedAtMs ?? Date.now()) + STREAMING_REVEAL_BUDGET_MS
    setReleasePhase('revealing')
    // Only retire the hairline. Text is already entering in the same content render.
    const handle = window.setTimeout(
      () => setReleasePhase('settled'),
      prefersReducedCascadeMotion() ? 0 : ANSWER_HAIRLINE_EXIT_MS
    )
    releaseTimerHandlesRef.current = [handle]
  }, [answerStartedAtMs, hasContent])

  useEffect(() => {
    const catchUpAfterBackground = () => {
      if (document.visibilityState !== 'visible') return
      const releaseEndsAtMs = releaseEndsAtMsRef.current
      if (!releaseStartedRef.current || releaseEndsAtMs === null || Date.now() < releaseEndsAtMs) {
        return
      }

      clearReleaseTimers()
      if (canHandover && onHandover && !handoverCalledRef.current) {
        handoverCalledRef.current = true
        /* Returning after the release deadline is a state catch-up, not a new entrance. */
        onHandover({ animateCanonical: false, stageLeaving: false })
        return
      }

      setSkipReleaseMotion(true)
      setReleasePhase('settled')
    }

    document.addEventListener('visibilitychange', catchUpAfterBackground)
    return () => document.removeEventListener('visibilitychange', catchUpAfterBackground)
  }, [canHandover, clearReleaseTimers, onHandover])

  const isArriving = useCallback(
    () =>
      Boolean(journeyRef.current?.busy) ||
      (openedAtRef.current !== null && performance.now() - openedAtRef.current < OPEN_MS),
    []
  )
  const releaseTurn = useCallback(() => {
    if (!canHandover || !onHandover || !content || handoverCalledRef.current) return
    // The canonical message is already painted inside this shared turn. Releasing it into the
    // transcript must not wait for a separate draft renderer or an animation deadline.
    handoverCalledRef.current = true
    // While she is on her way or the text opens, this row stays for one step and passes both on.
    onHandover({ animateCanonical: false, stageLeaving: waitStageLeaving || isArriving() })
  }, [canHandover, content, isArriving, onHandover, waitStageLeaving])
  /* The transcript row stands 24px lower than this shared turn. A saved answer that replaces the
     stage is therefore released before its first paint, so its text never moves. */
  useLayoutEffect(() => {
    if (waitStageLeaving || isArriving()) releaseTurn()
  }, [isArriving, releaseTurn, waitStageLeaving])
  useEffect(() => releaseTurn(), [releaseTurn])

  const primary = runtimeEvents.filter(event => event.presentationScope === 'primary')
  const latest = latestRuntimeEvent(primary)
  const readEnded = latest?.params.read_number && TERMINAL_RUNTIME_PHASES.has(latest.phase)
  const latestPrimaryEvent = readEnded
    ? collapseRuntimeEvents(primary).reverse().find(event =>
        event.params.read_number && !TERMINAL_RUNTIME_PHASES.has(event.phase))
    : latest
  const isWriting = hasContent
  const answerVisible = hasContent
  // Primary text belongs to the backend's current content step. No local acknowledgement,
  // inferred activity or minimum dwell may keep an earlier step on screen.
  const statusText = answerLoading && !answerVisible
    ? t('turn.answerLoading')
    : !answerVisible && latestPrimaryEvent
    ? renderHeadline(workStepHeadline(latestPrimaryEvent), latestPrimaryEvent.sequence).name
    : !answerVisible && readEnded ? t('stage.thinking') : null
  const repeatsLeadingText = Boolean(
    leadingContent && leadingText && statusText &&
    leadingText.trim().replace(/\s+/gu, ' ') === statusText.trim().replace(/\s+/gu, ' ')
  )
  // The line beside her at her place says what the stage said: a system sentence.
  const arrivedName =
    departed && latestPrimaryEvent
      ? renderHeadline(
          workStepHeadline({ ...latestPrimaryEvent, statusMessage: null }),
          latestPrimaryEvent.sequence
        ).name
      : null
  const hasDebug = runtimeEvents.length > 0
  const hasThinking = Boolean(reasoning) || (streamingOff && !answerVisible)
  // While the stage is there the model's words stand folded under its steps, and they do not come back
  // above the first words of the answer. The saved message carries them.
  const stageIsThere = showWaitStage || waitStageLeaving
  if (stageIsThere && !stageWasThere) setStageWasThere(true)
  const stageIsComing = waitStageRequested && WaitStage !== null
  const showThinking = hasThinking && !answerLoading && !stageIsComing && !stageIsThere && !stageWasThere

  return (
    <div
      ref={rootRef}
      className={`sara-chat-turn ${styles.root}`}
      data-role="assistant"
      data-sara-chat-lead-in="true"
      data-shared-turn={leadingContent ? 'true' : undefined}
      data-activity-visible={leadingContent ? String(activityVisible) : undefined}
      data-writing={isWriting || undefined}
      data-release-phase={releasePhase}
      data-answer-visible={answerVisible || undefined}
      data-skip-release-motion={skipReleaseMotion || undefined}
      data-wait-stage={
        showWaitStage
          ? leadingContent || showThinking
            ? 'below'
            : 'alone'
          : undefined
      }
      data-stage-ahead={stageAhead || undefined}
      data-wait-stage-leaving={stageLeaving ? 'released' : waitStageLeaving ? 'here' : undefined}
      data-at-place={hasCome || undefined}
      data-answer-loading={(answerLoading && !answerVisible) || undefined}
    >
      <div className={styles.portrait} data-chat-avatar-slot="">
        <span className={styles.face} ref={faceRef}>
          <span className={styles.pulse} aria-hidden="true" />
          <Avatar
            className={styles.avatar}
            size="chat"
            variant="primary"
            label={t('turn.agentLabel')}
            name={t('turn.agentLabel')}
            src={SARA_PORTRAIT_SRC ?? undefined}
          />
        </span>
      </div>

      <div className={styles.body}>
        {leadingContent}

        {activityVisible && showThinking ? (
          <div
            className={styles.thinking}
            data-sara-chat-thinking="true"
            data-thinking-state={isThinkingOpen ? 'open' : 'closed'}
            data-thinking-source={reasoning ? 'stream' : 'waiting'}
          >
            <Accordion
              type="single"
              collapsible
              value={isThinkingOpen ? 'thinking' : ''}
              onValueChange={(value) => setIsThinkingOpen(value === 'thinking')}
            >
              <AccordionItem value="thinking">
                <AccordionTrigger>{t('turn.thinking')}</AccordionTrigger>
                <AccordionContent>
                  <p className={styles.thinkingText}>
                    {reasoning || t('turn.thinkingWithoutStream')}
                  </p>
                </AccordionContent>
              </AccordionItem>
            </Accordion>
          </div>
        ) : null}

        {activityVisible || (stageLeaving && waitStageLeaving) ? (
          <div
            className={styles.stage}
            style={departed && !hasContent ? { minHeight: departure.height } : undefined}
          >
            {/* The existing delayed dots wait for the answer, not for a tool event.
                Remove this control at the first token, as on the canonical answer path. */}
            {queued && queuedNoticeVisible && !answerVisible ? (
              <div className={styles.activityRow} data-queued="true">
                <span className={styles.statusStack}>
                  <span className={styles.statusText} role="status">{t('turn.waitingForSara')}</span>
                  {queued.minutes !== null && queued.minutes >= 1 ? (
                    <span className={styles.statusText}>
                      {t('turn.waitingElapsed', { minutes: queued.minutes })}
                    </span>
                  ) : null}
                </span>
                {queued.onWithdraw ? (
                  <Button variant="ghost" size="sm" onClick={queued.onWithdraw}>
                    {t('turn.withdrawWaiting')}
                  </Button>
                ) : null}
              </div>
            ) : departed && !answerVisible ? (
              <div className={styles.statusLine} data-sara-chat-at-place="">
                <span className={styles.says} role="status" aria-live="polite">
                  <span key={arrivedName} className={styles.phrase}>
                    {arrivedName}
                  </span>
                </span>
                {sentAtMs !== null ? (
                  <ElapsedTime className={styles.clock} startedAtMs={sentAtMs} />
                ) : null}
                {stopAction ? <span className={styles.statusAction}>{stopAction}</span> : null}
              </div>
            ) : stageAhead ? (
              <>
                {StageRoom ? <div className={styles.waitStage}><StageRoom /></div> : null}
                {stopAction ? (
                  <div className={styles.statusLine} data-only-action="">
                    <span className={styles.statusAction}>{stopAction}</span>
                  </div>
                ) : null}
              </>
            ) : !answerVisible && !showWaitStage && !waitStageLeaving ? (
              <div className={styles.statusLine}>
                <button
                  type="button"
                  className={styles.activityRow}
                  data-writing={isWriting || undefined}
                  data-has-debug={hasDebug || undefined}
                  disabled={!hasDebug}
                  aria-expanded={hasDebug ? isDebugOpen : undefined}
                  aria-controls={hasDebug ? debugId : undefined}
                  aria-label={
                    hasDebug
                      ? t(isDebugOpen ? 'turn.cascade.closeDebug' : 'turn.cascade.openDebug', {
                          status: statusText ?? t('turn.agentLabel'),
                        })
                      : t('turn.agentLabel')
                  }
                  onClick={() => setIsDebugOpen((current) => !current)}
                >
                  <span className={styles.dots} aria-hidden="true">
                    <span className={styles.dot} />
                    <span className={styles.dot} />
                    <span className={styles.dot} />
                  </span>
                  {statusText ? <span className={styles.statusStack}>
                    {repeatsLeadingText ? null : <span
                      key={statusText}
                      className={styles.statusText}
                      role="status"
                      aria-live="polite"
                      aria-label={statusText}
                      data-status-sequence={latestPrimaryEvent?.sequence}
                    >
                      {statusText}
                    </span>}
                  </span> : null}
                </button>
                {/* Her line without the stage: what she does, since when, and Stop. */}
                {waitStyle !== 'stage' && waitStage && statusText && sentAtMs !== null ? (
                  <ElapsedTime className={styles.clock} startedAtMs={sentAtMs} />
                ) : null}
                {stopAction ? <span className={styles.statusAction}>{stopAction}</span> : null}
              </div>
            ) : null}

            {WaitStage && sentAtMs !== null && (showWaitStage || waitStageLeaving) ? (
              <div
                ref={waitStageRef}
                className={styles.waitStage}
                aria-hidden={waitStageLeaving || undefined}
                data-leaving={waitStageLeaving || undefined}
              >
                <WaitStage
                  leaving={waitStageLeaving}
                  events={runtimeEvents}
                  reasoningLength={reasoning?.length ?? 0}
                  reasoning={streamingOff ? null : reasoning}
                  action={waitStageLeaving ? null : stopAction}
                  startedAtMs={sentAtMs}
                  leadingText={leadingContent ? leadingText : null}
                  debug={{
                    id: debugId,
                    available: hasDebug,
                    open: isDebugOpen,
                    onToggle: () => setIsDebugOpen((current) => !current),
                  }}
                />
              </div>
            ) : null}

            {displayContent && answerVisible ? (
              <div ref={draftRef} className={styles.draftStage} data-sara-chat-draft="true">
                {answerContent}
              </div>
            ) : null}
          </div>
        ) : null}

        {activityVisible && !stageAhead && !showWaitStage && !waitStageLeaving && !departed &&
        (!hasContent || releasePhase !== 'settled') ? (
          <div className={styles.hairline} data-sara-chat-hairline="true" aria-hidden="true">
            <span />
          </div>
        ) : null}

        {activityVisible && hasDebug ? (
          <div className={styles.debug}>
            <RuntimeDebugDetails
              id={debugId}
              events={runtimeEvents}
              open={isDebugOpen}
              onOpenChange={setIsDebugOpen}
              hideSummary={!isDebugOpen && !answerVisible}
            />
          </div>
        ) : null}
      </div>
    </div>
  )
}
