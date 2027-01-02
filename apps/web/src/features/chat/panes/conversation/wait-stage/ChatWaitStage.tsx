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
import { LOOP_MS, usePlaces } from './places'
import { ElapsedTime } from './ElapsedTime'
import { StagePortrait } from './StagePortrait'
import { StageCatch, StageScene, StageThoughtTrail } from './StageScene'
import styles from './ChatWaitStage.module.css'

export interface ChatWaitStageProps {
  leaving?: boolean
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

const STILL_MS = 1000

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

/** What is in the box and its word. The one before leaves upwards while the new one follows. */
function BoxContent({ box, large }: { box: StageBox; large: boolean }) {
  const frame = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!box.scene || prefersReducedCascadeMotion()) return
    const handle = window.setInterval(() => {
      const svg = frame.current?.querySelector('[data-now] > svg')
      for (const animation of svg?.getAnimations?.({ subtree: true }) ?? []) {
        if (animation.effect?.getTiming().iterations === Infinity) continue
        animation.currentTime = 0
        animation.play()
      }
    }, LOOP_MS)
    return () => window.clearInterval(handle)
  }, [box.id, box.scene])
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
        <span className={styles.frame} ref={frame}>
          {shown.map((layer) => (
            <span
              key={layer.id}
              className={styles.picture}
              data-now={layer.id === box.id || undefined}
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
  place,
  running,
  large,
}: {
  box: StageBox
  side: 'left' | 'right'
  place: 'upper' | 'lower' | 'right'
  running: boolean
  large: boolean
}) {
  return (
    <span
      className={styles.orbit}
      data-side={side}
      data-place={place}
      data-chat-wait-running={running ? box.toolName : undefined}
      data-chat-wait-kind={box.kind}
    >
      {box.scene === 'thinking' ? (
        <StageThoughtTrail />
      ) : running ? (
        <StageCatch key={box.id} scene={box.scene} />
      ) : null}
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
  leaving = false,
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
  const { running, steps } = stageSteps(events, thinking)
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
    if (!step.params.read_number && name === t('timeline.working')) return thinkingAct
    const label = scene ? t(`stage.scene.${scene}`) : t(`stage.kind.${kind}`)
    return {
      box: {
        id: step.params.read_number ? (scene ?? kind) : runtimeStepIdentity(step),
        scene,
        kind,
        label,
        toolName: step.toolName ?? '',
      },
      sentence: leadingText && normalized(leadingText) === normalized(name) ? label : name,
      side: 'left',
    }
  }
  const attach = steps.find(step => step.params.preflight === 'true')?.occurredAt ?? ''
  const isRunning = (step: ChatRuntimeEventView) => Boolean(step.params.read_number)
    ? !TERMINAL_RUNTIME_PHASES.has(step.phase) && !writes && !leaving
    : step === running && !step.params.preflight
  const activities = steps.flatMap(step => {
    if (writes || leaving || step.phase === 'errored' || step.params.preflight === 'true') return []
    if (step.params.read_number ? !isRunning(step) && step.occurredAt < attach : step !== running) return []
    return [{ id: runtimeStepIdentity(step), area: stageScene(step) ?? stageKind(step), running: isRunning(step) }]
  })
  const slots = usePlaces(activities)
  const boxes = slots.flatMap((id, index) => {
    const step = steps.find(item => runtimeStepIdentity(item) === id)
    if (!step) return []
    const act = actOf(step)
    return act.side === 'left' ? [{ act, step, index }] : []
  })
  // Only visible pictures remain, in display order. The lower one can stand alone.
  const [first, second] = boxes
  const areaName = ({ act }: typeof boxes[number]) => {
    const kind = act.box.kind
    if (kind === 'project' || kind === 'board' || kind === 'initiative') return t('stage.scene.initiativeSearch')
    return kind === 'thinking' ? act.box.label : t(`stage.kind.${kind}`)
  }
  const act = writes || leaving ? null : first?.act ?? thinkingAct
  const sentence = writing ? nameOf(writing)
    : first && second && areaName(first) !== areaName(second)
      ? t('stage.parallel', { first: areaName(first), second: areaName(second) })
      : act?.sentence ?? thinkingAct.sentence
  const [still, setStill] = useState(true)
  useEffect(() => {
    const handle = window.setTimeout(() => setStill(false), STILL_MS)
    return () => window.clearTimeout(handle)
  }, [])

  const stepItems = steps.map((step) => (
    <li
      key={runtimeStepIdentity(step)}
      className={styles.item}
      data-running={isRunning(step) || undefined}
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
        {isRunning(step) ? (
          <span className={styles.itemRunning}> {t('stage.running')}</span>
        ) : null}
      </span>
    </li>
  ))

  // Under the headline the way leads back: the newest step first.
  const newestFirst = [...stepItems].reverse()
  // The headline already names the step that runs.
  const before = stepItems.filter((_, index) => !boxes.some(box => box.step === steps[index])).reverse()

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
          {boxes.map(({ index, act, step }) => (
            <BoxOnStage
              key={index}
              box={act.box}
              side="left"
              place={index ? 'lower' : 'upper'}
              running={isRunning(step)}
              large={!beside}
            />
          ))}
          {act?.side === 'right' ? (
            <BoxOnStage box={act.box} side="right" place="right" running={false} large={!beside} />
          ) : null}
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
                          data-shown={boxes.some(box => box.step === step) || undefined}
                          data-running={isRunning(step) || undefined}
                          data-failed={step.phase === 'errored' || undefined}
                        >
                          <SaraIcon name={markOf(step)} size="xs" decorative />
                          {step.phase === 'completed' ? (
                            <span className={styles.tick}><SaraIcon name="status.success" size="xs" decorative /></span>
                          ) : null}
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
