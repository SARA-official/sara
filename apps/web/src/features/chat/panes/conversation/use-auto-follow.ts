'use client'

/**
 * Auto-follow for the conversation, and the rule that suppresses it.
 *
 * The pane does not own a scroller. `SplitLayout` marks the primary region with
 * `data-sara-scroll-owner` and the layout's own invariant warns when a route nests a second
 * full-height scroller inside it, so this hook walks up to the region the shell already owns and
 * drives that. That is the pattern `ChatScreen` establishes; a route-local `overflow: auto` here
 * would compete with it.
 *
 * The behaviour: while a turn streams the view follows the tail, unless the reader has scrolled up.
 * Scrolling up is a decision, and the surface respects it — it stops following and offers one quiet
 * way back instead of yanking the viewport.
 *
 * An answer is read from its beginning (decided 2026-12-29): the view follows its tail only until its
 * first line reaches the top, and stands there while the rest arrives and after it is saved. Going past
 * that, by scrolling to the bottom or with the arrow, follows the very end again, and so does the
 * reader's next message.
 *
 * It is the only place that moves the view, so it is also the only one that knows which scrolling is the
 * reader's. It tells that on (`onReading`): the input on a phone is there or not by where the view stands.
 */

import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** How close to the bottom still counts as "at the tail". One short line of slack. */
export const AUTO_FOLLOW_THRESHOLD_PX = 64

/**
 * How much has to follow below before the jump arrow is offered (decided 2026-12-29), whatever the
 * direction of the last scroll. Deliberately larger than the follow slack: a few lines of drift is still
 * "at the tail" to the eye, and the arrow should not flicker in for them.
 */
export const JUMP_OFFER_THRESHOLD_PX = 120
/** A tap on the arrow moves the view smoothly; until then its scroll events are the view's own. */
const SMOOTH_MOVE_MS = 900
/** A new answer and the reader's own message come into place in one short glide. */
const GLIDE_MS = 460
/** So much of an answer has to be in view before it counts as seen: its first line. */
const SEEN_PX = 40

/** What stays free above the first line of an answer that is longer than the pane. */
export const ANSWER_START_GAP_PX = 24

export interface ScrollPosition {
  scrollTop: number
  clientHeight: number
  scrollHeight: number
}

/** Distance from the bottom of the scroller, in pixels. Never negative in practice. */
export function distanceFromBottom(position: ScrollPosition): number {
  return position.scrollHeight - position.scrollTop - position.clientHeight
}

/** Whether the reader is at the tail, within the slack. */
export function isAtBottom(
  position: ScrollPosition,
  thresholdPx: number = AUTO_FOLLOW_THRESHOLD_PX
): boolean {
  return distanceFromBottom(position) <= thresholdPx
}

/**
 * The follow state after a scroll event.
 *
 * Pure on purpose: the suppression rule is the part worth testing, and it is testable without a
 * layout engine. Following resumes only by returning to the tail, never by a new chunk arriving.
 */
export function nextFollowState(
  position: ScrollPosition,
  thresholdPx: number = AUTO_FOLLOW_THRESHOLD_PX
): boolean {
  return isAtBottom(position, thresholdPx)
}

/**
 * Whether the jump-to-latest arrow is worth showing: the conversation really scrolls (more hidden
 * content than the threshold) AND the reader is further than the threshold from the tail. A short
 * conversation that fits the pane never offers it, whatever else happened.
 */
export function shouldOfferJump(
  position: ScrollPosition,
  thresholdPx: number = JUMP_OFFER_THRESHOLD_PX
): boolean {
  const scrollable = position.scrollHeight - position.clientHeight > thresholdPx
  return scrollable && distanceFromBottom(position) > thresholdPx
}

function lessMotion(): boolean {
  if (typeof document === 'undefined') return true
  const preference = document.documentElement.dataset.reducedMotion
  if (preference === 'always') return true
  if (preference === 'never') return false
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

/** Where the view stands, and who brought it there. */
export interface ConversationReading extends ScrollPosition {
  by: 'reader' | 'view'
  /** The view has just stopped at the beginning of an answer that goes on below. */
  answerBegins: boolean
}

function scrollOwnerOf(element: HTMLElement | null): HTMLElement | null {
  return element?.closest<HTMLElement>('[data-sara-scroll-owner]') ?? null
}

const READER_INPUTS = ['touchstart', 'wheel'] as const
/** Other ways to scroll; pressed anywhere on the page. */
const READER_KEYS = ['keydown', 'mousedown'] as const

interface PrependAnchor {
  id: string
  top: number
}

function firstVisibleMessage(pane: HTMLElement, owner: HTMLElement): PrependAnchor | null {
  const viewport = owner.getBoundingClientRect()
  for (const row of pane.querySelectorAll<HTMLElement>('[data-sara-chat-message]')) {
    const bounds = row.getBoundingClientRect()
    const id = row.dataset.saraChatMessage
    if (id && bounds.height > 0 && bounds.bottom > viewport.top && bounds.top < viewport.bottom) {
      return { id, top: bounds.top - viewport.top }
    }
  }
  return null
}

function measurePrependAnchor(pane: HTMLElement, owner: HTMLElement, anchor: PrependAnchor) {
  const row = pane.querySelector<HTMLElement>(`[data-sara-chat-message="${CSS.escape(anchor.id)}"]`)
  if (!row) return null
  const top = row.getBoundingClientRect().top - owner.getBoundingClientRect().top
  return {
    top,
    contentTop: Math.round(top + owner.scrollTop),
    scrollHeight: owner.scrollHeight,
    clientHeight: owner.clientHeight,
  }
}

/** One press of Send in this tab. `nth` tells a second try of the same message from its row coming back. */
export interface OwnSend {
  turnId: string
  nth: number
}

export interface UseAutoFollowOptions {
  /** An element inside the shell's scrolling region. */
  anchorRef: RefObject<HTMLElement | null>
  /** True while a turn is in flight; durable and late layout growth follow the same anchor. */
  isStreaming: boolean
  /** Changes whenever the tail grew, so the effect re-runs without polling. */
  tailKey: string | number
  /** Identifies the first message so an older page can restore the reader's anchor after commit. */
  headKey?: string
  /** Invoked when the reader scrolls up to the beginning of the loaded history. */
  onReachStart?: (beforePrepend: () => void) => void
  /**
   * Identifies the newest turn of the reader's own, or null when the conversation has none.
   *
   * A change here brings the tail into view even when no stream is open — the one growth that must
   * not wait for `isStreaming`, because at the instant of a send the phase is still `idle` and the
   * message the reader just wrote could otherwise be appended below the fold. It is an id rather
   * than a counter so a re-render that does not add a turn cannot trigger a scroll. By itself it
   * only moves a reader who follows: the turn may have come from another tab or device, or gone
   * out by itself after waiting. What the reader sends here and now is `ownSend`.
   */
  jumpKey?: string | null
  /**
   * That turn went out by itself: it was written while SARA worked and waited for her answer. It does not
   * take the reader away from the beginning of the answer that has just come.
   */
  jumpIsQuiet?: boolean
  /**
   * The message the reader has just sent in this tab (decided 2026-12-29): it comes into view wherever
   * they had scrolled to, once, as soon as its turn is the newest.
   */
  ownSend?: OwnSend | null
  /**
   * Identifies a newly persisted turn. Its beginning is the reading position when it is longer than the pane.
   *
   * The caller owns the typed meaning of the key. This hook only locates the matching rendered
   * message and reveals it once, and only while the reader has not opted out by scrolling up.
   */
  revealKey?: string | null
  /** Told after every move of the view. */
  onReading?: (reading: ConversationReading) => void
}

export interface AutoFollowState {
  /** False once the reader scrolled up; the affordance appears then. */
  isFollowing: boolean
  /** True when there is content below the fold worth offering a jump to. */
  hasUnseenTail: boolean
  /** An answer has come and its beginning was not in view yet. */
  hasUnseenAnswer: boolean
  /** To the beginning of an answer that was not seen yet, else to the very end. */
  scrollToLatest: (options?: { smooth?: boolean }) => void
  capturePrependAnchor: () => void
}

export function useAutoFollow({
  anchorRef,
  isStreaming,
  tailKey,
  headKey,
  onReachStart,
  jumpKey = null,
  jumpIsQuiet = false,
  ownSend = null,
  revealKey = null,
  onReading,
}: UseAutoFollowOptions): AutoFollowState {
  const [isFollowing, setIsFollowing] = useState(true)
  const [hasUnseenTail, setHasUnseenTail] = useState(false)
  const [hasUnseenAnswer, setHasUnseenAnswer] = useState(false)
  const revealedKeyRef = useRef<string | null>(null)
  const prependAnchor = useRef<{
    saved: PrependAnchor
    geometry: NonNullable<ReturnType<typeof measurePrependAnchor>>
  } | null>(null)
  const previousScrollTop = useRef(0)
  const readerScroll = useRef(0)
  const latestJump = useRef(0)
  const onReachStartRef = useRef(onReachStart)

  const followingRef = useRef(isFollowing)
  followingRef.current = isFollowing

  const onReadingRef = useRef(onReading)
  useLayoutEffect(() => {
    onReachStartRef.current = onReachStart
    onReadingRef.current = onReading
  }, [onReachStart, onReading])
  /* What this view did itself: the offset it set last, until when it is on a smooth way, and the offset
     its last real move came from, as long as the reader has not touched anything since. */
  const own = useRef({ top: null as number | null, until: 0, from: null as number | null })
  // The offset the reader saw last, before the content changed under it.
  const shownTop = useRef(0)
  const shownHeight = useRef(0)
  const answerWasThere = useRef(false)
  const seenAnswerOf = useRef<string | null>(null)
  const settle = useRef<number | undefined>(undefined)

  const turnRef = useRef({ jumpKey, revealKey })
  // The answer of this turn stays its answer when the stream that brought it is let go of.
  turnRef.current = {
    jumpKey,
    revealKey: revealKey ?? (turnRef.current.jumpKey === jumpKey ? turnRef.current.revealKey : null),
  }
  // The reader went on past the beginning of the newest answer, until the next one is awaited.
  const readsOn = useRef(false)
  // The view stands at the beginning of an answer, and the reader has not gone back above it.
  const holdsAtStart = useRef(false)

  const gliding = useRef<Animation | null>(null)

  /** The offset at which the answer of the newest turn begins at the top, or null without one. */
  const answerStart = useCallback((owner: HTMLElement): number | null => {
    const pane = anchorRef.current
    if (!pane) return null
    const { jumpKey: ownKey, revealKey: savedKey } = turnRef.current
    const message = (id: string | null) =>
      id === null
        ? null
        : Array.from(pane.querySelectorAll<HTMLElement>('[data-sara-chat-message]'))
          .find(element => element.dataset.saraChatMessage === id) ?? null
    const live = pane.querySelectorAll<HTMLElement>(
      '[data-sara-chat-lead-in]:is([data-answer-visible], [data-shared-turn])'
    )
    const answer = live[live.length - 1] ?? message(savedKey)
    if (!answer) return null
    // A saved answer above the reader's newest turn is the one before.
    const own = message(ownKey)
    if (own && !(own.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING)) return null
    // While the content glides into place it is drawn beside it: what counts is the place.
    const drawnBeside = gliding.current?.playState === 'running'
      ? new DOMMatrixReadOnly(getComputedStyle(pane).transform).m42
      : 0
    const top = answer.getBoundingClientRect().top - drawnBeside - owner.getBoundingClientRect().top + owner.scrollTop
    return Math.max(0, Math.round(top) - ANSWER_START_GAP_PX)
  }, [anchorRef])

  const tell = useCallback((owner: HTMLElement, by: 'reader' | 'view', answerBegins = false) => {
    shownTop.current = Math.max(0, owner.scrollTop)
    shownHeight.current = owner.scrollHeight
    onReadingRef.current?.({
      scrollTop: owner.scrollTop,
      clientHeight: owner.clientHeight,
      scrollHeight: owner.scrollHeight,
      by,
      answerBegins,
    })
  }, [])

  /** What the arrow says: how much follows below, and whether an answer waits there unseen. */
  const survey = useCallback((owner: HTMLElement) => {
    setHasUnseenTail(shouldOfferJump(owner))
    const start = answerStart(owner)
    if (start === null) return setHasUnseenAnswer(false)
    const answerOf = turnRef.current.jumpKey ?? turnRef.current.revealKey ?? 'answer'
    const firstLine = start + ANSWER_START_GAP_PX + SEEN_PX
    if (firstLine <= owner.scrollTop + owner.clientHeight || isAtBottom(owner, 1)) {
      seenAnswerOf.current = answerOf
    }
    setHasUnseenAnswer(seenAnswerOf.current !== answerOf)
  }, [answerStart])

  /** The content has moved by `shift` in this very frame: it comes into place instead of jumping. */
  const glide = useCallback((shift: number, owner: HTMLElement) => {
    const pane = anchorRef.current
    if (!pane?.animate || lessMotion()) return
    if (Math.abs(shift) < 8 || Math.abs(shift) > owner.clientHeight * 1.5) return
    gliding.current = pane.animate([{ transform: `translateY(${shift}px)` }, { transform: 'none' }], {
      duration: GLIDE_MS,
      easing: 'cubic-bezier(0.33, 1, 0.68, 1)',
    })
  }, [anchorRef])

  /** To the end, but not past the beginning of an answer the reader has not begun to scroll. */
  const moveToEnd = useCallback((owner: HTMLElement, how: { smooth?: boolean; sent?: boolean } = {}) => {
    const start = answerStart(owner)
    if (start === null) readsOn.current = false
    const arrives = start !== null && !answerWasThere.current
    answerWasThere.current = start !== null
    // A smooth way that has begun is not cut short by the text that goes on arriving.
    if (!how.smooth && Date.now() < own.current.until) return
    const before = shownTop.current
    const end = owner.scrollHeight - owner.clientHeight
    const stops = start !== null && !readsOn.current && start < end
    const target = stops ? start : owner.scrollHeight
    if (how.smooth && typeof owner.scrollTo === 'function' && !lessMotion() &&
      Math.abs(Math.min(target, end) - owner.scrollTop) > 8) {
      own.current.until = Date.now() + SMOOTH_MOVE_MS
      own.current.from = null
      owner.scrollTo({ top: Math.min(target, end), behavior: 'smooth' })
      window.clearTimeout(settle.current)
      settle.current = window.setTimeout(() => {
        own.current.until = 0
        if (followingRef.current) moveToEndRef.current(owner)
        else tell(owner, 'view')
        survey(owner)
      }, SMOOTH_MOVE_MS)
    } else owner.scrollTop = target
    own.current.top = Math.max(0, owner.scrollTop)
    // Nothing has been shown before the first move, so that one has no place to fall back to.
    if (shownHeight.current > 0 && Math.abs(own.current.top - before) > AUTO_FOLLOW_THRESHOLD_PX) {
      own.current.from = before
    }
    // Far more follows below: from here on the reader decides, and the arrow shows the way.
    if (stops && end - start > AUTO_FOLLOW_THRESHOLD_PX) {
      holdsAtStart.current = true
      followingRef.current = false
      setIsFollowing(false)
    }
    if (arrives || how.sent) glide(own.current.top - before, owner)
    tell(owner, 'view', stops && end - start > 1)
    survey(owner)
    // A scroll event may arrive after the next measurement. Record the browser's clamped position
    // now so that event cannot turn a programmatic jump into a reader scroll.
    previousScrollTop.current = Math.max(0, owner.scrollTop)
  }, [answerStart, glide, survey, tell])
  /** Nobody has scrolled since the view stopped there: what changes above the answer moves nothing. */
  const standsAtStart = useCallback((owner: HTMLElement) =>
    holdsAtStart.current && !readsOn.current && own.current.top !== null && answerStart(owner) !== null,
  [answerStart])
  const moveToEndRef = useRef(moveToEnd)
  moveToEndRef.current = moveToEnd
  useLayoutEffect(() => () => window.clearTimeout(settle.current), [])

  const activatePrependAnchor = useCallback((saved: PrependAnchor | null) => {
    const pane = anchorRef.current
    const owner = scrollOwnerOf(pane)
    if (!saved || !pane || !owner) return
    const geometry = measurePrependAnchor(pane, owner, saved)
    if (!geometry) return
    prependAnchor.current = { saved, geometry }
    previousScrollTop.current = Math.max(0, owner.scrollTop)
    followingRef.current = false
    setIsFollowing(false)
  }, [anchorRef])

  const capturePrependAnchor = useCallback(() => {
    prependAnchor.current = null
    const pane = anchorRef.current
    const owner = scrollOwnerOf(pane)
    if (!pane || !owner || (followingRef.current && owner.scrollTop > 1)) return
    activatePrependAnchor(firstVisibleMessage(pane, owner))
  }, [activatePrependAnchor, anchorRef])

  const preparePrependAnchor = useCallback((pane: HTMLElement, owner: HTMLElement) => {
    prependAnchor.current = null
    const saved = firstVisibleMessage(pane, owner)
    const scrollAtRequest = readerScroll.current
    const jumpAtRequest = latestJump.current
    return () => {
      if (anchorRef.current !== pane || latestJump.current !== jumpAtRequest) return
      // The GET keeps this closure even if the reader reaches the same edge again before it ends.
      if (readerScroll.current === scrollAtRequest && owner.scrollTop <= 1) {
        activatePrependAnchor(saved)
      } else {
        capturePrependAnchor()
      }
    }
  }, [activatePrependAnchor, anchorRef, capturePrependAnchor])

  const restorePrependAnchor = useCallback((owner: HTMLElement, fromScroll = false) => {
    const active = prependAnchor.current
    const pane = anchorRef.current
    if (!active || !pane) return false
    const current = measurePrependAnchor(pane, owner, active.saved)
    // A changed scroll offset in the same layout belongs to the reader. A scroll event can
    // also arrive after the browser has already compensated for a layout change.
    if (!current || (fromScroll &&
      current.contentTop === active.geometry.contentTop &&
      current.scrollHeight === active.geometry.scrollHeight &&
      current.clientHeight === active.geometry.clientHeight
    )) {
      prependAnchor.current = null
      return false
    }
    active.geometry = current
    // Measure after native scroll anchoring and correct only the remaining drift.
    const drift = current.top - active.saved.top
    if (drift !== 0) owner.scrollTop += drift
    previousScrollTop.current = Math.max(0, owner.scrollTop)
    tell(owner, 'view')
    return true
  }, [anchorRef, tell])

  useLayoutEffect(() => {
    const owner = scrollOwnerOf(anchorRef.current)
    if (!owner || !restorePrependAnchor(owner)) return
    survey(owner)
  }, [anchorRef, headKey, restorePrependAnchor, survey])

  useLayoutEffect(() => {
    const pane = anchorRef.current
    const owner = scrollOwnerOf(pane)
    if (!pane || !owner) return

    const companion = Boolean(owner.closest('[data-companion-panel]'))
    const composer = owner.querySelector<HTMLElement>('[data-sara-chat-pane="composer"]')
    let composerResizeObserver: ResizeObserver | null = null
    let updateComposerHeight: (() => void) | null = null
    if (composer && typeof ResizeObserver !== 'undefined') {
      let composerHeight = composer.getBoundingClientRect().height
      const onComposerResize = () => {
        const nextHeight = composer.getBoundingClientRect().height
        const growth = nextHeight - composerHeight
        composerHeight = nextHeight
        /* A growing draft makes the sticky composer cover the tail (a 4-line draft hid the last
           choice button). Keep a reader who was at the tail there; never move one who is reading
           further up. */
        if (!prependAnchor.current && growth > 0 && (followingRef.current ||
          (!companion && distanceFromBottom(owner) - growth <= AUTO_FOLLOW_THRESHOLD_PX))) {
          moveToEnd(owner)
        }
      }
      updateComposerHeight = onComposerResize
      composerResizeObserver = new ResizeObserver(onComposerResize)
      composerResizeObserver.observe(composer)
      const field = composer.querySelector<HTMLElement>('textarea')
      if (field) composerResizeObserver.observe(field)
      composer.addEventListener('focusin', onComposerResize)
      onComposerResize()
    }

    previousScrollTop.current = Math.max(0, owner.scrollTop)
    /* A touch or the wheel takes a smooth way over at once: from there on it is the reader's. */
    const onReaderInput = () => {
      own.current.from = null
      if (Date.now() >= own.current.until) return
      own.current.until = 0
      window.clearTimeout(settle.current)
      owner.scrollTo({ top: owner.scrollTop, behavior: 'auto' })
      own.current.top = Math.max(0, owner.scrollTop)
      followingRef.current = nextFollowState(owner)
      setIsFollowing(followingRef.current)
    }
    const onReaderKey = () => { own.current.from = null }
    /* A phone scrolls beside the page: while its own scroll still runs out (the spring at the end of the
       conversation), it drops a move of this view and goes on from the old place. Nobody has scrolled
       there, so the move is made again. An end that has come nearer is something else. */
    const isMoveDropped = (scrollTop: number) => {
      const { top, from } = own.current
      return top !== null && from !== null && Math.abs(scrollTop - from) <= AUTO_FOLLOW_THRESHOLD_PX &&
        top <= owner.scrollHeight - owner.clientHeight
    }
    const onScroll = () => {
      const scrollTop = Math.max(0, owner.scrollTop)
      const previous = previousScrollTop.current
      if (scrollTop === previous) return
      if (restorePrependAnchor(owner, true)) {
        survey(owner)
        return
      }
      if (Date.now() < own.current.until ||
        (own.current.top !== null && Math.abs(scrollTop - own.current.top) < 2)) {
        previousScrollTop.current = scrollTop
        tell(owner, 'view')
        survey(owner)
        return
      }
      if (isMoveDropped(scrollTop)) return moveToEnd(owner)
      own.current.top = null
      own.current.from = null
      /* The browser keeps the place while something above it grows, and stops at an end that has come
         nearer. Both arrive as a scroll and are nobody's. */
      const grown = owner.scrollHeight - shownHeight.current
      const moved = scrollTop - shownTop.current
      const isBrowser = grown !== 0 &&
        (Math.abs(moved - grown) < 2 || (moved < 0 && grown < 0 && isAtBottom(owner, 1)))
      tell(owner, isBrowser ? 'view' : 'reader')
      const atDrawerEnd = companion && isAtBottom(owner, 1)
      const reachedStart = scrollTop <= 1 && scrollTop < previous && !atDrawerEnd
      previousScrollTop.current = scrollTop
      if (scrollTop > 1 || previous > 1) readerScroll.current += 1
      // This view never goes past the beginning of an answer by itself: beyond it the reader has scrolled.
      const start = scrollTop > previous || holdsAtStart.current ? answerStart(owner) : null
      const isPastStart = start !== null && scrollTop > start + 2 && scrollTop > previous
      if (isPastStart && isAtBottom(owner)) readsOn.current = true
      if (start !== null && scrollTop < start - 2) holdsAtStart.current = false
      // A taller drawer can clamp the offset backwards onto the new end. Preserve the
      // prior intent in that case. Resume a paused reader only on a move down to the end.
      if (companion) {
        if ((scrollTop < previous || isPastStart) && !atDrawerEnd) followingRef.current = false
        if (scrollTop > previous && atDrawerEnd) followingRef.current = true
      } else followingRef.current = nextFollowState(owner)
      setIsFollowing(followingRef.current)
      survey(owner)
      if (reachedStart) onReachStartRef.current?.(preparePrependAnchor(pane, owner))
    }
    const onOlderButtonClick = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-older-messages] button')) {
        prependAnchor.current = null
      }
    }
    /* The arrow follows the geometry, not only scroll events: a pane that grows tall enough to
       hold the conversation (a resize, a window change) must drop it without a scroll. */
    const onGeometry = () => {
      // ResizeObserver runs before paint. Keep the tail pinned through late markdown/images
      // and reconciliation, without a settling timeout. User scrolls update the ref immediately.
      if (!restorePrependAnchor(owner) && (followingRef.current || standsAtStart(owner))) moveToEnd(owner)
      survey(owner)
    }
    onGeometry()
    let geometryObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      geometryObserver = new ResizeObserver(onGeometry)
      geometryObserver.observe(owner)
      geometryObserver.observe(pane)
      // The column includes the notebook and composer, both outside the transcript.
      const column = companion && pane.closest('[data-sara-chat-drop-zone]')
      if (column) geometryObserver.observe(column)
    }

    owner.addEventListener('scroll', onScroll, { passive: true })
    for (const input of READER_INPUTS) owner.addEventListener(input, onReaderInput, { passive: true })
    for (const key of READER_KEYS) window.addEventListener(key, onReaderKey, { capture: true, passive: true })
    pane.addEventListener('click', onOlderButtonClick)
    return () => {
      prependAnchor.current = null
      owner.removeEventListener('scroll', onScroll)
      for (const input of READER_INPUTS) owner.removeEventListener(input, onReaderInput)
      for (const key of READER_KEYS) window.removeEventListener(key, onReaderKey, { capture: true })
      pane.removeEventListener('click', onOlderButtonClick)
      geometryObserver?.disconnect()
      composerResizeObserver?.disconnect()
      if (updateComposerHeight) composer?.removeEventListener('focusin', updateComposerHeight)
    }
  }, [anchorRef, answerStart, moveToEnd, preparePrependAnchor, restorePrependAnchor, standsAtStart, survey, tell])

  useLayoutEffect(() => {
    const owner = scrollOwnerOf(anchorRef.current)
    if (!owner) return
    if (followingRef.current || standsAtStart(owner)) moveToEnd(owner)
    else survey(owner)
  }, [anchorRef, isStreaming, moveToEnd, revealKey, standsAtStart, survey, tailKey])

  /* The reader's own newest turn. What they send here and now comes into view from wherever they were.
     Every other new turn only while they are still following or reading the answer that was shown from its
     beginning. Opening a conversation lands on its newest turn, which is where a reader expects to be. */
  const lastJumpKey = useRef<string | null>(null)
  const jumpIsQuietRef = useRef(jumpIsQuiet)
  jumpIsQuietRef.current = jumpIsQuiet
  const broughtSend = useRef(0)
  useLayoutEffect(() => {
    // Opening a conversation lands on its newest turn at once; only a message that is added glides in.
    const sent = lastJumpKey.current !== null
    const isNewTurn = lastJumpKey.current !== jumpKey
    lastJumpKey.current = jumpKey
    const sendsNow = ownSend !== null && ownSend.turnId === jumpKey && ownSend.nth !== broughtSend.current
    if (sendsNow) broughtSend.current = ownSend.nth
    // The press of Send comes a moment before its row: until that is there nothing has changed below.
    if (!jumpKey || !(isNewTurn || sendsNow)) return
    /* A message that went out by itself leaves the reader where they read, and so does its answer: the
       arrow tells them about it. */
    if (!sendsNow && jumpIsQuietRef.current) holdsAtStart.current = false
    if (!(sendsNow || followingRef.current || (holdsAtStart.current && !jumpIsQuietRef.current))) return
    const owner = scrollOwnerOf(anchorRef.current)
    if (!owner) return
    // From further away the view goes there smoothly, as with the arrow.
    const wasAway = !followingRef.current
    if (wasAway) {
      prependAnchor.current = null
      latestJump.current += 1
    }
    holdsAtStart.current = false
    followingRef.current = true
    setIsFollowing(true)
    moveToEnd(owner, { sent, smooth: wasAway })
  }, [anchorRef, jumpKey, moveToEnd, ownSend])

  /* Completion shows the newest reply from its beginning, on the same user-controlled follow terms. */
  useLayoutEffect(() => {
    if (!revealKey || revealedKeyRef.current === revealKey || !followingRef.current) return
    const anchor = anchorRef.current
    const owner = scrollOwnerOf(anchor)
    if (!anchor || !owner || !Array.from(anchor.querySelectorAll<HTMLElement>('[data-sara-chat-message]'))
      .some(element => element.dataset.saraChatMessage === revealKey)) return
    moveToEnd(owner)
    revealedKeyRef.current = revealKey
  }, [anchorRef, moveToEnd, revealKey, tailKey])

  const scrollToLatest = useCallback((options: { smooth?: boolean } = {}) => {
    const owner = scrollOwnerOf(anchorRef.current)
    prependAnchor.current = null
    latestJump.current += 1
    followingRef.current = true
    setIsFollowing(true)
    if (!owner) return
    // An answer nobody has seen is read from its beginning; one that was seen, or is none, from its end.
    const start = answerStart(owner)
    const answerOf = turnRef.current.jumpKey ?? turnRef.current.revealKey ?? 'answer'
    readsOn.current = !(start !== null && seenAnswerOf.current !== answerOf && owner.scrollTop < start)
    moveToEnd(owner, options)
  }, [anchorRef, answerStart, moveToEnd])

  return { isFollowing, hasUnseenTail, hasUnseenAnswer, scrollToLatest, capturePrependAnchor }
}
