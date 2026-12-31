'use client'

/**
 * What the reader sees while SARA works: SARA in the middle, beside her a box with a moving picture and
 * a word for what she does, and one bar at the bottom of the scene with the sentence, the steps so far
 * and the elapsed time. She begins with a thought up on the right and turns to the left for every step.
 * Loaded as its own chunk (see `ChatLeadIn`).
 *
 * All motion is CSS, plus one short glide when the bar changes size. React re-renders on runtime
 * events and reasoning text only; the elapsed time ticks inside its own element. The stage never
 * holds the answer back: its owner shows the first reply content in the same render and lets the
 * stage fade out behind it.
 */

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { useTranslations } from 'next-intl'

import { Button, SaraIcon, type IconName } from '@/design-system'

import {
  runtimeStepIdentity,
  TERMINAL_RUNTIME_PHASES,
  type ChatRuntimeEventView,
} from '../../../model/runtime-event'
import { prefersReducedCascadeMotion } from '../ChatLeadIn'
import { workStepHeadline } from '../view-models'
import { useRenderWorkHeadline } from '../WorkTimeline'
import {
  answerStep,
  stageIcon,
  stageKind,
  stageScene,
  stageSteps,
  STAGE_STACK_VISIBLE,
  type StageKind,
  type StageSceneName,
} from './stage-model'
import { ElapsedTime } from './ElapsedTime'
import { StagePortrait } from './StagePortrait'
import { StageCatch, StageScene, StageThoughtTrail } from './StageScene'
import styles from './ChatWaitStage.module.css'

export interface ChatWaitStageProps {
  events: readonly ChatRuntimeEventView[]
  /** Length of the reasoning text received so far; growth means the model is thinking. */
  reasoningLength: number
  /** The text itself is for debugging: fast, in mixed languages, and many models give none. It stands
   * folded under the steps, for whoever opens them. */
  reasoning?: string | null
  startedAtMs: number
  /** The persisted understanding already on screen; its sentence is not repeated. */
  leadingText?: string | null
  /** The runtime debug disclosure; its line stands under the thoughts in the opened steps. */
  debug: { id: string; available: boolean; open: boolean; onToggle: () => void }
  /** Stop, while the button in the input sends: at the end of the bar, the time makes room. */
  action?: ReactNode
}

/** The bar and the list mark a step the same way: a failed one by the warning, not by its kind. */
function markOf(step: ChatRuntimeEventView): IconName {
  return step.phase === 'errored' ? 'status.warning' : stageIcon(stageKind(step))
}

function normalized(text: string): string {
  return text.trim().replace(/\s+/gu, ' ')
}

/**
 * Reasoning is newer than the newest step when its text grew after that step was reported. With no
 * step at all, any reasoning is the newest signal. While a step still runs, the first few characters
 * are the late end of the thought before it: they must not hide the step.
 */
const LATE_REASONING_CHARS = 80

function useThinking(events: readonly ChatRuntimeEventView[], reasoningLength: number): boolean {
  const latest = stageSteps(events, false).current
  const stepKey = latest ? `${runtimeStepIdentity(latest)}:${latest.phase}` : ''
  const [mark, setMark] = useState({ stepKey, length: reasoningLength })
  if (mark.stepKey !== stepKey) {
    setMark({ stepKey, length: reasoningLength })
    return false
  }
  if (stepKey === '') return reasoningLength > 0
  const stepRuns = latest !== null && !TERMINAL_RUNTIME_PHASES.has(latest.phase)
  return reasoningLength > mark.length + (stepRuns ? LATE_REASONING_CHARS : 0)
}

/** Shorter than this a thought would only flicker past. An answer still ends the stage at once. */
export const STAGE_THINKING_MIN_MS = 3000
/** Every scene is seen for this long, however short its step was: she never turns away after a second. */
const STAGE_STEP_MIN_MS = 2500
/**
 * She turns, and the box follows her look. On the way she passes the reader. The box before needs 750 ms
 * of it to go (`data-away` in the styles).
 */
const FIRST_LOOK_MS = 700
/** When the stage appears, SARA is her still portrait for this long before she looks anywhere. */
const STILL_MS = 1000
const OTHER_SIDE_MS = 1100
/** After the last reported step she waits this long for the next one before she thinks again. */
const NEXT_STEP_WAIT_MS = 2500

interface StageBox {
  id: string
  scene: StageSceneName | null
  kind: StageKind | 'thinking'
  label: string
  toolName?: string
}

/** One thing SARA does on the stage: what the box shows, what the bar says, and where it takes place. */
interface StageAct {
  box: StageBox
  sentence: string
  /** Thoughts up on the right, all work up on the left. */
  side: 'left' | 'right'
}

interface Staged {
  act: StageAct | null
  /** Counts the boxes: one box shows several acts, as long as its side stays. */
  visit: number
  /** She already looks there, but the box is not there yet. */
  shown: boolean
  since: number
  leadMs: number
  /** The box before in its own place. It is gone before the next one comes: never two at a time. */
  leaving: { visit: number; act: StageAct } | null
}

/**
 * Plays one act after the other. An act that has begun stays for its minimum, then the newest one
 * follows, so the stage is never more than one act behind the run. What was skipped is in the bar's
 * icons, its count and the list.
 *
 * The box stays and what is in it glides on. She only turns between work and thought: first she turns,
 * then the box changes its side.
 */
function useStagedActs(next: StageAct | null, idle: StageAct): Staged {
  const [staged, setStaged] = useState<Staged>(() => ({
    act: null,
    visit: 0,
    shown: false,
    since: 0,
    leadMs: 0,
    leaving: null,
  }))
  // Many models give no reasoning: with nothing to report she goes on thinking.
  const nextRef = useRef(next)
  nextRef.current = next ?? idle
  const [appearedAt] = useState(() => Date.now())
  const nextId = next?.box.id ?? null
  const idleId = idle.box.id

  useLayoutEffect(() => {
    const { act, shown, since, leadMs, visit } = staged
    const now = Date.now()
    const later = (ms: number, change: () => void) => {
      if (ms <= 0) return change()
      const handle = window.setTimeout(change, ms)
      return () => window.clearTimeout(handle)
    }
    const begin = () => {
      const to = nextRef.current
      const stays = act?.side === to.side
      const still = Math.max(0, appearedAt + STILL_MS - Date.now())
      const lead = stays ? 0 : act ? OTHER_SIDE_MS : still + FIRST_LOOK_MS
      setStaged({
        act: to,
        visit: stays ? visit : visit + 1,
        shown: lead === 0,
        since: Date.now(),
        leadMs: lead,
        leaving: act && shown && !stays ? { visit, act } : null,
      })
    }
    if (act && !shown) {
      return later(since + leadMs - now, () =>
        setStaged((current) => ({ ...current, shown: true, since: Date.now() }))
      )
    }
    if (!act) return begin()
    if ((nextId ?? idleId) === act.box.id) return
    const minimum = act.box.scene === 'thinking' ? STAGE_THINKING_MIN_MS : STAGE_STEP_MIN_MS
    return later(Math.max(since + minimum - now, nextId === null ? NEXT_STEP_WAIT_MS : 0), begin)
  }, [staged, nextId, idleId, appearedAt])

  return staged
}

/** What is in the box and its word. The one before leaves upwards while the new one follows. */
function BoxContent({ box, large }: { box: StageBox; large: boolean }) {
  const [layers, setLayers] = useState<{ now: StageBox; before: StageBox | null }>({
    now: box,
    before: null,
  })
  if (layers.now.id !== box.id) setLayers({ now: box, before: layers.now })
  const shown = [layers.now.id === box.id ? layers.before : null, box].filter(
    (layer) => layer !== null
  )
  return (
    <>
      <span className={styles.badge}>
        <span className={styles.frame}>
          {shown.map((layer) => (
            <span
              key={layer.id}
              className={styles.picture}
              data-before={layer.id !== box.id || undefined}
            >
              {layer.scene ? (
                <StageScene scene={layer.scene} />
              ) : (
                <SaraIcon
                  name={stageIcon(layer.kind as StageKind)}
                  size={large ? 'xl' : 'lg'}
                  decorative
                />
              )}
            </span>
          ))}
        </span>
      </span>
      <span className={styles.kinds}>
        {shown.map((layer) => (
          <span
            key={layer.id}
            className={styles.kind}
            data-before={layer.id !== box.id || undefined}
          >
            {layer.label}
          </span>
        ))}
      </span>
    </>
  )
}

function BoxOnStage({
  box,
  side,
  pops,
  away,
  large,
}: {
  box: StageBox
  side: 'left' | 'right'
  /** The first box of a stage pops up. */
  pops: boolean
  /** Still there to fade out, while the other place has the box. */
  away: boolean
  /** On a phone the scene is larger. */
  large: boolean
}) {
  return (
    <span
      className={styles.orbit}
      data-side={side}
      data-pops={pops || undefined}
      data-away={away || undefined}
      data-chat-wait-running={away ? undefined : box.toolName}
      data-chat-wait-kind={away ? undefined : box.kind}
    >
      {box.scene === 'thinking' ? (
        <StageThoughtTrail />
      ) : (
        <StageCatch key={box.id} scene={box.scene} />
      )}
      <span className={styles.perch}>
        <BoxContent box={box} large={large} />
      </span>
    </span>
  )
}

/**
 * The bar hangs on the scene's bottom edge, so a second line moves nothing outside it. Inside, the
 * change glides once from the old height instead of jumping.
 */
function useGlidingBar(bar: RefObject<HTMLDivElement | null>, trigger: string): void {
  const last = useRef<number | null>(null)
  const running = useRef<Animation | null>(null)
  useLayoutEffect(() => {
    if (!bar.current) return
    running.current?.cancel()
    running.current = null
    const next = bar.current.offsetHeight
    const previous = last.current
    last.current = next
    if (previous === null || previous === next) return
    if (!bar.current.animate || prefersReducedCascadeMotion()) return
    running.current = bar.current.animate([{ height: `${previous}px` }, { height: `${next}px` }], {
      duration: 220,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    })
  }, [bar, trigger])
}

/** From this width on the words stand beside the scene. */
const BESIDE_MIN_WIDTH = 600

function useIsBeside(rootRef: RefObject<HTMLDivElement | null>): boolean {
  const [beside, setBeside] = useState(false)
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const measure = () => setBeside(root.clientWidth >= BESIDE_MIN_WIDTH)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    return () => observer.disconnect()
  }, [rootRef])
  return beside
}

/** The room the stage will take, empty: kept from the send on, so nothing moves when the stage fades in. */
export function StageRoom() {
  const rootRef = useRef<HTMLDivElement>(null)
  const beside = useIsBeside(rootRef)
  return (
    <div ref={rootRef} className={styles.root} data-room="" data-beside={beside || undefined} aria-hidden="true">
      <div className={styles.scene}>
        <div className={styles.art} />
      </div>
    </div>
  )
}

/** The edge fades out only where something is hidden behind it. */
function markHidden(box: HTMLElement): void {
  box.toggleAttribute('data-more-above', box.scrollTop > 2)
  box.toggleAttribute('data-more-below', box.scrollHeight - box.scrollTop - box.clientHeight > 2)
}

/**
 * Beside the scene, where the column is wide enough: the steps before, the newest first. It is as high as
 * what is in it, up to four lines, and stays at the newest until the reader scrolls away. On a phone it is
 * not shown; there the list opens under the stage.
 */
function StageDetail({ open, children }: { open: boolean; children: ReactNode }) {
  const boxRef = useRef<HTMLDivElement>(null)
  const followsRef = useRef(true)
  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return
    const content = box.firstElementChild as HTMLElement | null
    box.style.setProperty('--chat-stage-detail', `${content?.offsetHeight ?? 0}px`)
    if (followsRef.current) box.scrollTop = 0
    markHidden(box)
  })
  return (
    <div
      ref={boxRef}
      className={styles.detail}
      data-chat-wait-detail=""
      data-open={open || undefined}
      onScroll={(event) => {
        followsRef.current = event.currentTarget.scrollTop < 24
        markHidden(event.currentTarget)
      }}
      onTransitionEnd={(event) => markHidden(event.currentTarget)}
    >
      <ol className={styles.detailSteps}>{children}</ol>
    </div>
  )
}

/** A folded line under the steps. */
function StageFold({
  label,
  open,
  controls,
  onToggle,
}: {
  label: string
  open: boolean
  controls?: string
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      className={styles.foldToggle}
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
    >
      <SaraIcon name="action.collapse" size="xs" decorative />
      {label}
    </button>
  )
}

/** The model's own words. Open, they follow their end until the reader scrolls. */
function StageThoughts({
  text,
  open,
  onToggle,
}: {
  text: string
  open: boolean
  onToggle: () => void
}) {
  const t = useTranslations('chat')
  const boxRef = useRef<HTMLDivElement>(null)
  const followsRef = useRef(true)
  useLayoutEffect(() => {
    const box = boxRef.current
    if (box && followsRef.current) box.scrollTop = box.scrollHeight
  }, [open, text])
  return (
    <li className={styles.fold} data-chat-wait-fold="thoughts">
      <StageFold label={t('stage.thoughts')} open={open} onToggle={onToggle} />
      {open ? (
        <div
          ref={boxRef}
          className={styles.thoughtsText}
          onScroll={(event) => {
            const box = event.currentTarget
            followsRef.current = box.scrollHeight - box.scrollTop - box.clientHeight < 24
          }}
        >
          {text}
        </div>
      ) : null}
    </li>
  )
}

export function ChatWaitStage({
  events,
  reasoningLength,
  reasoning = null,
  startedAtMs,
  leadingText = null,
  debug,
  action = null,
}: ChatWaitStageProps) {
  const t = useTranslations('chat')
  const renderHeadline = useRenderWorkHeadline()
  const listId = useId()
  const [listOpen, setListOpen] = useState(false)
  const [thoughtsOpen, setThoughtsOpen] = useState(false)
  const thinking = useThinking(events, reasoningLength)
  const { current, running, steps } = stageSteps(events, thinking)
  // The thinking is over: she writes, at once and whatever the stage was about to show.
  const writing = answerStep(events)
  const writes = writing !== null
  // System sentences only: the model-written status text is withheld from the headline.
  const nameOf = (event: ChatRuntimeEventView) =>
    renderHeadline(workStepHeadline({ ...event, statusMessage: null }), event.sequence).name
  const shown = steps.slice(-STAGE_STACK_VISIBLE)
  const failed = steps.filter((step) => step.phase === 'errored').length

  const thinkingAct: StageAct = {
    box: {
      id: 'thinking',
      scene: 'thinking',
      kind: 'thinking',
      label: t('stage.scene.thinking'),
    },
    sentence: t('stage.thinking'),
    side: 'right',
  }
  const actOf = (step: ChatRuntimeEventView): StageAct => {
    const kind = stageKind(step)
    const scene = stageScene(step)
    const name = nameOf(step)
    // A step without a sentence of its own says nothing to the reader: she thinks meanwhile.
    if (name === t('timeline.working')) return thinkingAct
    return {
      box: {
        id: runtimeStepIdentity(step),
        scene,
        kind,
        label: scene ? t(`stage.scene.${scene}`) : t(`stage.kind.${kind}`),
        toolName: step.toolName ?? '',
      },
      sentence:
        leadingText && normalized(leadingText) === normalized(name) ? t('stage.thinking') : name,
      side: 'left',
    }
  }
  // She always begins with a thought, whatever the run reports first.
  const [begins, setBegins] = useState(true)
  // A step nobody has seen yet goes before a thought, also when it is already over.
  const seenStepRef = useRef<string | null>(null)
  const unseen =
    current && current.phase !== 'errored' && runtimeStepIdentity(current) !== seenStepRef.current
      ? current
      : null
  const { act, visit, leaving, ...stage } = useStagedActs(
    begins
      ? thinkingAct
      : unseen
        ? actOf(unseen)
        : thinking
          ? thinkingAct
          : running
            ? actOf(running)
            : null,
    thinkingAct
  )
  if (act && act.box.kind !== 'thinking') seenStepRef.current = act.box.id
  if (begins && act?.box.kind === 'thinking' && stage.shown) setBegins(false)
  const sentence = writing ? nameOf(writing) : (act?.sentence ?? thinkingAct.sentence)
  const boxes = [
    leaving ? { ...leaving, away: true } : null,
    act && stage.shown ? { visit, act, away: writes } : null,
  ].filter((entry) => entry !== null)
  const [still, setStill] = useState(true)
  useEffect(() => {
    const handle = window.setTimeout(() => setStill(false), STILL_MS)
    return () => window.clearTimeout(handle)
  }, [])

  const stepItems = steps.map((step) => (
    <li
      key={runtimeStepIdentity(step)}
      className={styles.item}
      data-running={step === running || undefined}
      data-failed={step.phase === 'errored' || undefined}
    >
      <span className={styles.itemIcon}>
        <SaraIcon name={markOf(step)} size="xs" decorative />
      </span>
      <span>
        {nameOf(step)}
        {step.phase === 'errored' ? (
          <span className={styles.itemFailed}> {t('stage.failed')}</span>
        ) : null}
        {step === running ? (
          <span className={styles.itemRunning}> {t('stage.running')}</span>
        ) : null}
      </span>
    </li>
  ))

  // Under the headline the way leads back: the newest step first.
  const newestFirst = [...stepItems].reverse()
  // The headline already names the step that runs.
  const before = stepItems.filter((_, index) => steps[index] !== running).reverse()

  const rootRef = useRef<HTMLDivElement>(null)
  const beside = useIsBeside(rootRef)
  // Beside the scene the steps open inside the bar, so the folded lines follow them there.
  const folds = (
    <>
      {reasoning ? (
        <StageThoughts
          text={reasoning}
          open={thoughtsOpen}
          onToggle={() => setThoughtsOpen((open) => !open)}
        />
      ) : null}
      {debug.available ? (
        <li className={styles.fold} data-chat-wait-fold="debug">
          <StageFold
            label={t('stage.debug')}
            open={debug.open}
            controls={debug.id}
            onToggle={debug.onToggle}
          />
        </li>
      ) : null}
    </>
  )
  const barRef = useRef<HTMLDivElement>(null)
  useGlidingBar(barRef, sentence)

  return (
    <div
      ref={rootRef}
      className={styles.root}
      data-chat-wait-stage=""
      data-beside={beside || undefined}
      data-leans={act?.side}
      data-writes={writes || undefined}
    >
      <div className={styles.scene}>
        <div className={styles.art} aria-hidden="true">
          <span className={`${styles.blob} ${styles.blobA}`} />
          <span className={`${styles.blob} ${styles.blobB}`} />
          {boxes.map((entry) => (
            <BoxOnStage
              key={entry.visit}
              box={entry.act.box}
              side={entry.act.side}
              pops={entry.visit === 1}
              away={entry.away}
              large={!beside}
            />
          ))}
          <span className={styles.core} data-chat-wait-core="">
            <span className={styles.focusRing} />
            <StagePortrait
              gaze={
                writes ? 'keys' : still || !act ? null : act.box.kind === 'thinking' ? 'up' : 'left'
              }
            />
          </span>
        </div>

        <div
          ref={barRef}
          className={styles.bar}
          data-chat-wait-bar=""
          data-opens={steps.length > 0 || undefined}
          data-has-action={action ? '' : undefined}
          onClick={(event) => {
            // Reading the thoughts is not a wish to close the steps.
            const own = (event.target as Element).closest('button, [data-chat-wait-fold]')
            if (steps.length > 0 && !own) setListOpen((open) => !open)
          }}
        >
          <div className={styles.headline}>
            <span className={styles.sentence}>
              <span role="status" aria-live="polite">
                <span key={sentence} className={styles.phrase}>
                  {sentence}
                </span>
              </span>
            </span>
          </div>
          <StageDetail open={listOpen}>
            {listOpen ? newestFirst : before}
            {listOpen && beside ? folds : null}
          </StageDetail>
          <div className={styles.soFar}>
            {steps.length > 0 ? (
              <div className={styles.stackSlot}>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-expanded={listOpen}
                  aria-controls={listOpen ? listId : undefined}
                  aria-label={t(listOpen ? 'stage.hideSteps' : 'stage.showSteps', {
                    count: steps.length,
                    failed,
                  })}
                  onClick={() => setListOpen((open) => !open)}
                >
                  <span className={styles.done}>
                    <span className={styles.stack}>
                      {shown.map((step) => (
                        <span
                          key={runtimeStepIdentity(step)}
                          className={styles.chip}
                          data-running={step === running || undefined}
                          data-failed={step.phase === 'errored' || undefined}
                        >
                          <SaraIcon name={markOf(step)} size="xs" decorative />
                        </span>
                      ))}
                    </span>
                    <span className={styles.count}>
                      {t('stage.steps', { count: steps.length, failed })}
                    </span>
                  </span>
                </Button>
              </div>
            ) : (
              <span />
            )}
            <ElapsedTime className={styles.elapsed} startedAtMs={startedAtMs} />
          </div>
          {action ? <div className={styles.action}>{action}</div> : null}
        </div>
      </div>

      {listOpen && steps.length > 0 ? (
        <ol id={listId} className={styles.list}>
          {newestFirst}
          {beside ? null : folds}
        </ol>
      ) : null}
    </div>
  )
}
