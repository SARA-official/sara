'use client'

/**
 * The files a turn was sent with, under its text (owner's choice 3A, 2026-12-30).
 *
 * Pictures come first and stand for themselves (`MessageImages.tsx`). Everything else, and a picture that cannot be
 * shown, is a row of ONE box as wide as the text: a glyph coloured by the kind of file, the name, which opens the
 * file in Files, and "type · size". A recording also says how long it is once that is known — the length is only
 * measured when it is transcribed, so until then the line carries no length rather than a guessed one — and offers
 * "Präsentation erstellen".
 *
 * The action is the one the Task and Work surfaces have (`features/work/WorkTaskAttachments.tsx`):
 * with more than one template it opens the template choice first — the workspace default is
 * preselected — and with one it starts at once. The templates come from the member-readable list,
 * so a member chooses as well.
 *
 * There is a play control on a recording: `@/lib/audio-playback`, the shared single-audio hook,
 * asks Core for a signed download link on the first click only and streams it through one page-wide
 * audio element, so exactly one recording plays at a time. No player component and no library.
 * Pressing play also opens the player line under the row — the clock, a scrubber that seeks, the
 * playback rate and a close control; the row's own button pauses and goes on. One row is the player at
 * a time, exactly as one recording plays at a time: a row whose recording another one took over
 * closes its player.
 *
 * A recording also carries a "⋯ mit dieser Aufnahme" menu. It lists only what has a real
 * destination today: the transcript in Files (once the job has one), the three prepared requests
 * the design gives a recording — Zusammenfassung, Protokoll, Zitate finden (dummy `fileTools`,
 * line 1060) — the presentation start (the same popover the chip's own action opens), and the
 * recording itself in Files. A prepared request is inserted AND sent as the reader's own turn with
 * the recording attached by reference (the `asset_ids` send path `use-chat-send` owns), through the
 * sender the pane provides; before the transcript exists there is nothing for SARA to work on, so
 * the three wait, disabled, and say "erst nach der Transkription". No entry without a destination
 * — a button that cannot go anywhere is a promise the product does not keep.
 *
 * The header carries the recording's presentation state instead of hiding its action while a job
 * runs (dummy `fileActs`, line 978): "Präsentation erstellen" only while no job exists, while one
 * runs the muted "Präsentation · <step the run is in>" whose click scrolls to the run's card in the
 * thread, and "Präsentation bereit" once a deck exists, whose click scrolls to the deck's card.
 * The step is the one `model/audio-presentation-steps.ts` marks current from Core's own `phase` —
 * no percentage, because `progress.percent` counts transcribed segments and nothing else.
 *
 * The gaps a partial transcript left are drawn on the scrubber, from the job's `missing_ranges` —
 * the same field the status line below the conversation turns into a sentence
 * (`AudioPresentationStatus.tsx`). No job for the asset, no markers: a chip that was never sent to
 * the process says nothing about coverage.
 */

import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import Link from 'next/link'
import { QueryClientContext } from '@tanstack/react-query'
import { ChatApiRequestError, chatQueryKeys, retryChatMessageAttachment } from '@/lib/chat-queries'
import { normalizeApiError } from '@/lib/api-error'
import { toTranslationValues } from '../../model/translation-values'
import { useLocale, useTranslations } from 'next-intl'
import { isAudioUploadMime } from '@sara/contracts'

import {
  Button,
  ListRow,
  type ListRowProps,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
  SaraIcon,
  type IconName,
} from '@/design-system'
import { WorkAudioPresentationTemplate } from '@/features/work/WorkAudioPresentation'
import {
  isAudioPresentationJobFinished,
  type AudioPresentationJob,
  type AudioPresentationMissingRange,
} from '@/lib/api/audio-presentations'
import { useAudioPlayback } from '@/lib/audio-playback'
import { formatClockRange, formatClockTime, formatFileSize, NBSP } from '@/lib/file-size'

import { useAudioPresentationChat } from '../../data/audio-presentation-jobs'
import { chatFileKind } from '../../model/file-kind'
import type { ChatMessageFileView } from '../../model/read-model'
import {
  AUDIO_PRESENTATION_STEP_KEYS,
  audioPresentationStepStates,
  type AudioPresentationStepKey,
} from '../../model/audio-presentation-steps'
import { isMessageImage, MessageImages } from './MessageImages'
import { useMessageImages } from './use-message-images'
import styles from './MessageFiles.module.css'

export interface MessageFilesProps {
  files: readonly ChatMessageFileView[]
  /** Presentation jobs started from this exact turn, keyed by attached asset id. */
  presentationJobsByAssetId?: ReadonlyMap<string, AudioPresentationJob> | null
}

/** The rates the player cycles through, in cycle order; the first is the element's own default. */
const PLAYBACK_SPEEDS: readonly number[] = [1, 1.5, 2]
const DEFAULT_PLAYBACK_SPEED = 1

function nextPlaybackSpeed(current: number): number {
  const index = PLAYBACK_SPEEDS.findIndex((speed) => speed === current)
  return PLAYBACK_SPEEDS[(index + 1) % PLAYBACK_SPEEDS.length] ?? DEFAULT_PLAYBACK_SPEED
}

/**
 * A gap as a span of the scrubber, in percent of the whole recording — the geometry the marker is
 * drawn with. A range too short to see keeps a floor width so it stays a visible sliver rather than
 * disappearing, and a range outside the known length is clamped into it.
 */
interface GapMarker {
  readonly key: string
  readonly left: string
  readonly width: string
  readonly fromSeconds: number
  readonly toSeconds: number
}

const GAP_MARKER_MIN_WIDTH_PERCENT = 0.6

function gapMarkers(
  ranges: readonly AudioPresentationMissingRange[],
  totalSeconds: number
): GapMarker[] {
  if (!(totalSeconds > 0)) return []
  return ranges.map((range, index) => {
    const from = Math.max(0, Math.min(range.from_seconds, totalSeconds))
    const to = Math.max(from, Math.min(range.to_seconds, totalSeconds))
    return {
      key: `${index}:${range.from_seconds}:${range.to_seconds}`,
      left: `${((from / totalSeconds) * 100).toFixed(2)}%`,
      width: `${Math.max(GAP_MARKER_MIN_WIDTH_PERCENT, ((to - from) / totalSeconds) * 100).toFixed(2)}%`,
      fromSeconds: from,
      toSeconds: to,
    }
  })
}

/**
 * A prepared request the recording's "⋯" menu sends as the reader's own turn.
 *
 * The menu names a catalogue key rather than a sentence: the words a turn is sent with are the
 * reader's language, so the screen that owns the send translates them (`chat.files`). The
 * recording travels by reference — the `asset_ids` of the existing send path, no upload.
 */
export interface ChatAudioRequest {
  /** A key under `chat.files.`, resolved by the sender. */
  readonly messageKey: string
  readonly assetId: string
}

export type ChatAudioRequestSender = (request: ChatAudioRequest) => void

/**
 * Provided by the pane around the turns, consumed by the chip's menu. Null outside a conversation:
 * the entries then stay disabled rather than sending into nowhere.
 */
export const ChatAudioRequestSenderContext = createContext<ChatAudioRequestSender | null>(null)

export function useChatAudioRequestSender(): ChatAudioRequestSender | null {
  return useContext(ChatAudioRequestSenderContext)
}

/**
 * The three prepared requests, in the dummy's order after the transcript (line 1060). The glyph is
 * the registry's nearest to the dummy's: `file-text` and `list-checks` exist verbatim
 * (`entity.file`, `field.multiSelect`); the registry carries no quote glyph, so the quotes entry
 * takes the two-speech-bubbles one (`entity.thread`) rather than inventing an icon.
 */
interface AudioRequestEntry {
  readonly kind: 'summary' | 'minutes' | 'quotes'
  readonly icon: IconName
  readonly labelKey: string
  readonly subKey: string
  readonly requestKey: string
}

const AUDIO_REQUEST_ENTRIES: readonly AudioRequestEntry[] = [
  {
    kind: 'summary',
    icon: 'entity.file',
    labelKey: 'menuSummary',
    subKey: 'menuSummarySub',
    requestKey: 'menuSummaryRequest',
  },
  {
    kind: 'minutes',
    icon: 'field.multiSelect',
    labelKey: 'menuMinutes',
    subKey: 'menuMinutesSub',
    requestKey: 'menuMinutesRequest',
  },
  {
    kind: 'quotes',
    icon: 'entity.thread',
    labelKey: 'menuQuotes',
    subKey: 'menuQuotesSub',
    requestKey: 'menuQuotesRequest',
  },
]

/**
 * The step a running job is in, as the strip would mark it current — the word the chip's header
 * and the line under the composer carry instead of a percentage. Null when Core reports no step:
 * the caller then says "running" without naming a step it does not know.
 */
export function audioPresentationCurrentStepKey(job: {
  status: string
  phase?: string | null
  preparation?: { step: string } | null
  transcript?: unknown | null
  artifact?: unknown | null
}): AudioPresentationStepKey | null {
  const states = audioPresentationStepStates(job)
  const index = states.findIndex((state) => state === 'current')
  return index < 0 ? null : (AUDIO_PRESENTATION_STEP_KEYS[index] ?? null)
}

/**
 * The presentation start, owned once for a chip so that both of its entry points — the chip's own
 * action and the "⋯" menu — drive the same popover, the same chosen template and the same start
 * call. The menu asks through `request()`; it never starts a second flow of its own.
 */
function useCreatePresentation(assetId: string) {
  const presentation = useAudioPresentationChat()
  const [open, setOpen] = useState(false)
  const [template, setTemplate] = useState<string | null>(null)

  const choices = presentation.templateChoices
  const withChoice = Boolean(choices && choices.templates.length > 1)
  const starting = presentation.pendingId === assetId

  const start = useCallback(() => {
    setOpen(false)
    presentation.start(assetId, template ?? undefined)
  }, [assetId, presentation, template])

  /** What a second entry point calls: the template choice when there is one, the start when not. */
  const request = useCallback(() => {
    if (starting) return
    if (withChoice) setOpen(true)
    else start()
  }, [start, starting, withChoice])

  return { choices, withChoice, starting, start, request, open, setOpen, template, setTemplate }
}

type CreatePresentationState = ReturnType<typeof useCreatePresentation>

/** One entry of the recording's menu: name and one quiet line close under it, both on the row's text edge. */
const FileMenuRow = forwardRef<
  HTMLButtonElement,
  Omit<ListRowProps, 'children' | 'title' | 'leading'> & { icon: IconName; label: string; sub: string }
>(function FileMenuRow({ icon, label, sub, ...row }, ref) {
  const glyph = (
    <span className={styles.menuItemIcon}>
      <SaraIcon name={icon} size="xs" decorative />
    </span>
  )
  const text = (
    <span className={styles.menuItemBody}>
      <span className={styles.menuItemLabel}>{label}</span>
      <span className={styles.menuItemSub}>{sub}</span>
    </span>
  )
  return (
    <ListRow {...row} ref={ref} divider="none" density="compact" leading={glyph}>
      {text}
    </ListRow>
  )
})

/** The text action under a file's name, on the same edge as the name. */
const ROW_ACTION = { variant: 'ghost', appearance: 'link', size: '3xs', flush: true } as const

function CreatePresentation({ state }: { state: CreatePresentationState }) {
  const t = useTranslations('chat')

  const trigger = (
    <Button
      {...ROW_ACTION}
      tone="accent"
      disabled={state.starting}
      onClick={state.withChoice ? undefined : state.start}
    >
      {state.starting ? t('files.presentationStarting') : t('files.createPresentation')}
    </Button>
  )

  if (!state.withChoice || state.starting) return trigger
  return (
    <Popover open={state.open} onOpenChange={state.setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} width="lg">
        <div className={styles.choice}>
          <span className={styles.choiceLabel}>{t('files.templateLabel')}</span>
          <WorkAudioPresentationTemplate
            choices={state.choices}
            value={state.template}
            onChange={state.setTemplate}
            className={styles.choiceField}
          />
          <Button type="button" variant="primary" size="sm" onClick={state.start}>
            {t('files.startPresentation')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/**
 * The recording's presentation state as a header action (dummy line 978): while a job runs it names
 * the step the run is in, once a deck exists it says so, and both take the reader to the card in
 * the thread that carries the rest. Muted ink, the document glyph, never absent while a job runs.
 */
function PresentationJobAction({ job }: { job: AudioPresentationJob }) {
  const t = useTranslations('chat')
  const tSteps = useTranslations('chat.audioPresentation')
  const hasDeck = job.status === 'done' || job.status === 'partial'
  const stepKey = audioPresentationCurrentStepKey(job)
  const label = hasDeck
    ? t('files.presentationReady')
    : stepKey !== null
      ? t('files.presentationState', { step: tSteps(`steps.${stepKey}`) })
      : t('files.presentationRunning')
  const tip = hasDeck ? t('files.presentationReadyTip') : t('files.presentationRunningTip')

  const goToCard = () => {
    /* The deck's own card first when there is one, the run's card otherwise: both live inside the
       conversation now, so the state action always has somewhere to take the reader. */
    const target =
      (hasDeck && job.artifact_id
        ? document.querySelector(`[data-sara-chat-artefact="${job.artifact_id}"]`)
        : null) ?? document.querySelector(`[data-sara-audio-presentation-job="${job.job_id}"]`)
    target?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }

  return (
    <Button {...ROW_ACTION} title={tip} onClick={goToCard}>
      {label}
    </Button>
  )
}

/** The clock, the scrubber with its gap markers, the rate and the close control, under the chip. */
function AudioPlayer({
  totalSeconds,
  gaps,
  playback,
  onClose,
}: {
  totalSeconds: number
  gaps: readonly GapMarker[]
  playback: ReturnType<typeof useAudioPlayback>
  onClose: () => void
}) {
  const t = useTranslations('chat')
  const known = totalSeconds > 0
  const shown = known ? Math.min(playback.position, totalSeconds) : 0
  const fill = known ? `${((shown / totalSeconds) * 100).toFixed(2)}%` : '0.00%'

  /* The element reports the fraction under the pointer; the row never computes a position from
     anything but the track's own rendered box, so a wrapped or narrowed row still seeks correctly.
     One arithmetic serves a click, a mouse drag and a finger alike (U8 D2): pointer down seeks at
     once and captures the pointer, so moving — with a mouse button held or a finger down — keeps
     seeking to the point under it until the gesture ends. */
  const seeking = useRef(false)

  const seekTo = (clientX: number, track: HTMLDivElement) => {
    if (!known) return
    const box = track.getBoundingClientRect()
    if (box.width <= 0) return
    const fraction = Math.max(0, Math.min(1, (clientX - box.left) / box.width))
    playback.seek(fraction * totalSeconds)
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    seeking.current = true
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      /* A platform that refuses the capture still seeks on every pointer that lands on the row. */
    }
    seekTo(event.clientX, event.currentTarget)
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (seeking.current) seekTo(event.clientX, event.currentTarget)
  }
  const endSeek = () => {
    seeking.current = false
  }

  return (
    <div className={styles.player} data-sara-audio-player="">
      <span className={styles.position}>{formatClockTime(shown)}</span>
      <div
        className={styles.track}
        role="slider"
        aria-label={t('files.position')}
        aria-valuemin={0}
        aria-valuemax={known ? Math.round(totalSeconds) : 0}
        aria-valuenow={Math.round(shown)}
        aria-valuetext={formatClockTime(shown)}
        aria-disabled={known ? undefined : true}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endSeek}
        onPointerCancel={endSeek}
      >
        <span className={styles.trackBase} />
        <span className={styles.trackFill} style={{ width: fill }} />
        {gaps.map((gap) => (
          <span
            key={gap.key}
            className={styles.gap}
            style={{ insetInlineStart: gap.left, inlineSize: gap.width }}
            title={t('files.gapMarker', {
              range: formatClockRange(gap.fromSeconds, gap.toSeconds),
            })}
          />
        ))}
      </div>
      <span className={styles.total}>{known ? formatClockTime(totalSeconds) : NBSP}</span>
      <Button
        variant="ghost"
        tone="accent"
        appearance="link"
        size="2xs"
        hitArea="always"
        aria-label={t('files.speedLabel', { rate: playback.rate })}
        title={t('files.speedLabel', { rate: playback.rate })}
        onClick={() => playback.changeRate(nextPlaybackSpeed(playback.rate))}
      >
        {t('files.speed', { rate: playback.rate })}
      </Button>
      <Button
        variant="ghost"
        size="2xs"
        hitArea="always"
        iconOnly
        icon="action.close"
        aria-label={t('files.closePlayer')}
        title={t('files.closePlayer')}
        onClick={onClose}
      />
    </div>
  )
}

const RETRYABLE: readonly (string | null | undefined)[] = ['failed', 'cancelled', 'blocked']

/** Reads a file again that SARA could not read; absent for every other file. */
function RetryAttachment({ file }: { file: ChatMessageFileView }) {
  const t = useTranslations('chat')
  const tRoot = useTranslations()
  const queryClient = useContext(QueryClientContext)
  const [retrying, setRetrying] = useState(false)
  const [retryError, setRetryError] = useState<string | null>(null)
  const [retried, setRetried] = useState(false)
  useEffect(() => setRetried(false), [file.readiness])
  const retryAttachment = async () => {
    if (!file.messageId || !file.attachmentId || retrying) return
    setRetrying(true)
    setRetryError(null)
    try {
      await retryChatMessageAttachment(file.messageId, file.attachmentId)
      setRetried(true)
      if (file.threadId)
        await queryClient?.invalidateQueries({ queryKey: chatQueryKeys.messages(file.threadId) })
    } catch (error) {
      const normalized =
        error instanceof ChatApiRequestError ? normalizeApiError(error.payload, error.status) : null
      setRetryError(
        normalized && tRoot.has(normalized.messageKey)
          ? tRoot(normalized.messageKey, toTranslationValues(normalized.params))
          : t('files.retryFailed')
      )
    } finally {
      setRetrying(false)
    }
  }
  if (!file.messageId || !file.attachmentId || !RETRYABLE.includes(file.readiness)) return null
  return (
    <>
      <Button {...ROW_ACTION} tone="accent" disabled={retrying || retried} onClick={() => void retryAttachment()}>
        {t(retrying ? 'files.retrying' : retried ? 'files.retryStarted' : 'files.retry')}
      </Button>
      {retryError ? (
        <span role="status" className={styles.error}>
          {retryError}
        </span>
      ) : null}
    </>
  )
}

/** One row of the box. Its own component so the playback hook has a stable place per file. */
function MessageFileRow({
  file,
  presentationJobsByAssetId,
}: {
  file: ChatMessageFileView
  presentationJobsByAssetId?: ReadonlyMap<string, AudioPresentationJob> | null
}) {
  const t = useTranslations('chat')
  const locale = useLocale()
  const presentation = useAudioPresentationChat()
  const sendRequest = useChatAudioRequestSender()
  const isAudio = isAudioUploadMime(file.mime)
  const kind = chatFileKind(file)
  const playback = useAudioPlayback(file.assetId, isAudio ? file.assetId : null)
  const create = useCreatePresentation(file.assetId)
  const [playerOpen, setPlayerOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const job = isAudio
    ? presentationJobsByAssetId === undefined
      ? presentation.latestJobByAssetId.get(file.assetId)
      : (presentationJobsByAssetId?.get(file.assetId) ?? undefined)
    : undefined
  /* One duration, one format (owner item 3): the element's `loadedmetadata` length once it has
     been measured — kept for this chip even after another recording took the page's one element —
     else the length the transcript stated, else nothing rather than a guess. */
  const [measuredSeconds, setMeasuredSeconds] = useState<number | null>(null)
  useEffect(() => {
    if (playback.duration !== null) setMeasuredSeconds(playback.duration)
  }, [playback.duration])
  const transcriptSeconds = job?.transcript?.duration_seconds ?? null
  const durationSeconds = measuredSeconds ?? transcriptSeconds
  const meta = [
    kind.labelKey ? t(`files.${kind.labelKey}`) : kind.label,
    durationSeconds !== null && durationSeconds > 0
      ? t('files.duration', { duration: formatClockTime(durationSeconds), nbsp: NBSP })
      : null,
    formatFileSize(locale, file.sizeBytes),
  ]
    .filter(Boolean)
    .join(' · ')
  const jobRunning = Boolean(job && !isAudioPresentationJobFinished(job))
  const jobHasDeck = Boolean(job && (job.status === 'done' || job.status === 'partial'))
  const startError =
    presentation.actionError?.id === file.assetId ? presentation.actionError.message : null
  const playing = playback.phase === 'playing'
  /* The element's own length while it is the active recording, else the length this chip measured
     or the transcript stated: an unknown length disables the scrubber rather than inventing one. */
  const totalSeconds = playback.duration ?? (durationSeconds !== null ? durationSeconds : 0)
  const gaps = gapMarkers(job ? job.missing_ranges : [], totalSeconds)
  const transcriptAssetId = job?.transcript_asset_id ?? null
  /* A completed job is durable evidence in the conversation. Before a job exists, the server's
     needs_choice response is also authoritative for this exact asset: it only returns when Core
     verified a complete stored transcript. Do not infer readiness from assistant prose or from a
     choice for another recording. */
  const transcriptExists =
    job?.transcript?.status === 'complete' ||
    presentation.transcriptChoice?.result.asset_id === file.assetId
  /* The labels the three prepared requests carry, per entry kind: literal keys, so the catalogue
     stays the only place the words live. */
  const requestWords = {
    summary: { label: t('files.menuSummary'), sub: t('files.menuSummarySub') },
    minutes: { label: t('files.menuMinutes'), sub: t('files.menuMinutesSub') },
    quotes: { label: t('files.menuQuotes'), sub: t('files.menuQuotesSub') },
  } as const

  /* One player row at a time, because one recording plays at a time: the row another chip took
     over has no clock of its own left to show. */
  const active = playback.isActive
  useEffect(() => {
    if (playerOpen && !active) setPlayerOpen(false)
  }, [playerOpen, active])

  const openPlayer = () => {
    setPlayerOpen(true)
    void playback.toggle()
  }
  const closePlayer = () => {
    setPlayerOpen(false)
    playback.stop()
  }

  return (
    <li className={styles.file} data-file-kind={isAudio ? 'audio' : 'file'} data-file-look={kind.look}>
      <div className={styles.head}>
        {/* The name's link covers the glyph and both lines, so the whole left part opens the file. */}
        <span className={styles.open}>
          {/* Decorative: the line under the name says the kind in words. */}
          <span className={styles.glyph} aria-hidden="true">
            <SaraIcon name={kind.icon} size="lg" decorative />
          </span>
          <span className={styles.body}>
            <Link className={styles.name} href={`/dam?asset=${file.assetId}`} title={file.filename}>
              {file.filename}
            </Link>
            <span className={styles.meta}>{meta}</span>
          </span>
        </span>
        {isAudio ? (
          <>
            <Button
              variant="primary"
              size="sm"
              shape="pill"
              hitArea="always"
              iconOnly
              icon={playing ? 'action.pause' : 'action.play'}
              iconFilled
              disabled={playback.phase === 'loading'}
              disabledLook="dimmed"
              aria-label={
                playing
                  ? t('files.pauseNamed', { name: file.filename })
                  : t('files.playNamed', { name: file.filename })
              }
              title={playing ? t('files.pause') : t('files.play')}
              onClick={openPlayer}
            />
        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              shape="pill"
              hitArea="always"
              iconOnly
              icon="action.more"
              aria-label={t('files.moreNamed', { name: file.filename })}
              title={t('files.moreLabel')}
            />
          </PopoverTrigger>
          <PopoverContent
            align="end"
            sideOffset={6}
            collisionPadding={16}
            width="xs"
            inset="compact"
            aria-label={t('files.moreLabel')}
          >
            <span className={styles.menuLabel}>{t('files.moreLabel')}</span>
            {transcriptAssetId !== null ? (
              <PopoverClose asChild>
                <FileMenuRow
                  as={Link}
                  href={`/dam?asset=${transcriptAssetId}`}
                  icon="field.text"
                  label={t('files.openTranscript')}
                  sub={t('files.openTranscriptSub')}
                />
              </PopoverClose>
            ) : null}
            {/* The three prepared requests (dummy `fileTools`, line 1060): inserted AND sent as
              the reader's own turn with the recording attached by reference. Before the
              transcript exists there is nothing to summarise, so they wait and say why. */}
            {AUDIO_REQUEST_ENTRIES.map((entry) => {
              const enabled = transcriptExists && sendRequest !== null
              const words = requestWords[entry.kind]
              return (
                <FileMenuRow
                  key={entry.kind}
                  icon={entry.icon}
                  label={words.label}
                  sub={enabled ? words.sub : t('files.menuAfterTranscript')}
                  disabled={!enabled}
                  onClick={() => {
                    setMenuOpen(false)
                    sendRequest?.({ messageKey: entry.requestKey, assetId: file.assetId })
                  }}
                />
              )
            })}
            {!jobRunning ? (
              <FileMenuRow
                icon="navigation.proposals"
                label={t('files.createPresentation')}
                sub={t('files.createPresentationSub')}
                disabled={create.starting}
                onClick={() => {
                  setMenuOpen(false)
                  create.request()
                }}
              />
            ) : null}
            <PopoverClose asChild>
              <FileMenuRow
                as={Link}
                href={`/dam?asset=${file.assetId}`}
                icon="navigation.files"
                label={t('files.openInFiles')}
                sub={t('files.openInFilesSub')}
              />
            </PopoverClose>
          </PopoverContent>
        </Popover>
          </>
        ) : null}
      </div>
      {/* Empty for a file with nothing to do or to say; the stylesheet gives it no room then. */}
      <div className={styles.under}>
        <RetryAttachment file={file} />
        {isAudio && playback.failed ? (
          <span className={styles.error} role="alert">
            {t('files.audioNotLoaded')}
          </span>
        ) : null}
        {startError ? (
          <span className={styles.error}>{t('files.presentationNotStarted', { reason: startError })}</span>
        ) : null}
        {/* The action never disappears while a job runs: it becomes the state of this recording's
            presentation, and comes back as the start only once no job exists. */}
        {isAudio ? (
          job && (jobRunning || jobHasDeck) ? (
            <PresentationJobAction job={job} />
          ) : (
            <CreatePresentation state={create} />
          )
        ) : null}
      </div>
      {isAudio && playerOpen ? (
        <AudioPlayer totalSeconds={totalSeconds} gaps={gaps} playback={playback} onClose={closePlayer} />
      ) : null}
    </li>
  )
}

export function MessageFiles({ files, presentationJobsByAssetId }: MessageFilesProps) {
  const t = useTranslations('chat')
  const { pictures, load } = useMessageImages()

  if (files.length === 0) return null

  const images = files.filter(isMessageImage)
  const rows = files.filter((file) => !isMessageImage(file) || pictures.get(file.assetId)?.failed)

  return (
    <div className={styles.files} data-sara-chat-message-files="">
      {images.length > 0 ? (
        <MessageImages
          files={images}
          pictures={pictures}
          load={load}
          renderRetry={(file) => <RetryAttachment file={file} />}
        />
      ) : null}
      {rows.length > 0 ? (
        <ul className={styles.box} aria-label={t('files.label')}>
          {rows.map((file) => (
            <MessageFileRow
              key={file.assetId}
              file={file}
              presentationJobsByAssetId={presentationJobsByAssetId}
            />
          ))}
        </ul>
      ) : null}
    </div>
  )
}
