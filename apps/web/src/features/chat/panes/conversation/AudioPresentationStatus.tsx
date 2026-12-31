'use client'

/**
 * What "Audio → Präsentation" is doing for a recording of this conversation.
 *
 * One card per job under the recording's chip: SARA's portrait, the sentence that names what the
 * run is doing, the clock it is measured on, and the run's own five steps as a strip
 * (`design-system/primitives/Stepper`) — Vorbereitung, Transkription, Kernaussagen, Gliederung,
 * Folien, the steps Core's `phase` field names one by one (`model/audio-presentation-steps.ts`).
 * Behind "Details" the card opens onto what the run itself reports: every step with its state and
 * the numbers the job carries, the recording's length and size, the template it was pinned to, what
 * it left out and why it failed. It replaces itself as the job moves on and disappears when the
 * deck's card has taken its place (`done`). It is never a dialog and never blocks the composer —
 * the reader can keep writing or leave; the job runs on the server and this card is read again from
 * it after a reload.
 *
 * The face says what a person needs to keep working: one natural sentence, one natural clock line,
 * the strip, and the one action a running run has. Everything measured but internal — the seconds
 * of the preparation, the piece count, the model that answered — lives behind "Details", which is
 * the card's only disclosure: the list of facts no slide states opens inside it, not behind a
 * second button of its own.
 *
 * Every number is the job's own. A count that is not known yet is left out of the sentence; it is
 * never shown as 0, and no step is marked that Core did not report. A datum the job view does not
 * carry — the transcription model, a per-piece timing — is left out rather than invented.
 *
 * A finished job's card is a notice, not furniture: the reader can close it, it closes itself 24 h
 * after the job finished, and only a `failed` job is worth the warning colour — a `partial` job
 * that has a deck made a deck, and says so in the neutral treatment with its gap named in one
 * sentence.
 */

import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'

import { Button, Stepper } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate, formatDisplayTime } from '@/i18n/formats'
import type { AudioPresentationJob } from '@/lib/api/audio-presentations'
import { readProviderFailure } from '@/lib/provider-failure'

import {
  useAudioPresentationChat,
  type AudioPresentationChatState,
} from '../../data/audio-presentation-jobs'
import { formatClockRange, formatClockTime, formatFileSize } from '@/lib/file-size'
import {
  jobFactsNotInPresentation,
  type AudioPresentationFacts,
} from '../../model/audio-presentation-facts'
import {
  AUDIO_PRESENTATION_STEP_KEYS,
  audioPresentationElapsed,
  audioPresentationPreparationSeconds,
  audioPresentationStepStates,
  audioPresentationTranscriptionEstimate,
} from '../../model/audio-presentation-steps'
import styles from './AudioPresentationStatus.module.css'

/** Failure codes that have a plain sentence of their own. Anything else shows Core's own reason. */
const FAILURE_KEYS: Readonly<Record<string, string>> = {
  PROVIDER_KEY_ISSUE: 'providerKey',
  VOICE_PROVIDER_KEY_ISSUE: 'providerKey',
  VOICE_INPUT_PROVIDER_KEY_MISSING: 'providerKeyMissing',
  VOICE_INPUT_MODEL_NOT_CONFIGURED: 'modelNotConfigured',
  OUTLINE_INVALID: 'outlineInvalid',
  OUTLINE_MODEL_TIMEOUT: 'modelTimeout',
  OUTLINE_MODEL_UNAVAILABLE: 'modelUnavailable',
  TRANSCRIPT_TOO_LONG_FOR_MODEL: 'transcriptTooLong',
  STALLED: 'stalled',
  ATTEMPTS_EXHAUSTED: 'attemptsExhausted',
  AUDIO_TOOLS_UNAVAILABLE: 'audioTools',
  AUDIO_PREPARATION_FAILED: 'audioPreparation',
  RENDER_FAILED: 'renderFailed',
  SOURCE_INVALID: 'sourceInvalid',
  OUTLINE_SLIDE_LIMIT: 'slideCount',
  AUDIO_PRESENTATION_FAILED: 'unexpected',
}

/** Failure codes whose remedy is in the AI settings (a provider key or the transcription model). */
const AI_SETTINGS_FAILURE_KEYS: ReadonlySet<string> = new Set([
  'providerKey',
  'providerKeyMissing',
  'modelNotConfigured',
])

/** Hold reasons with a plain sentence. Any other reason is shown as Core named it. */
const HOLD_KEYS: Readonly<Record<string, string>> = {
  AI_BUDGET_EXHAUSTED: 'waitingBudget',
}

/** `partial` codes that are about the files rather than about the transcript. */
const PARTIAL_KEYS: Readonly<Record<string, string>> = {
  RENDER_PARTIAL: 'partialFiles',
}

/**
 * Core's own reason, in the language this line is written in.
 *
 * Core names every failure twice (`AudioPresentationJobView.error`): `message` in English and
 * `message_de` in German, and the German one is the more complete of the two — it already names
 * every incomplete part of the run, not only the first. This line is German, so it reads the
 * German sentence. The English one is deliberately *not* a fallback: a German line that ends in an
 * English sentence is a line the reader was not told about, so a code Core has no German text for
 * is answered with this line's own German sentence and nothing else.
 * `lib/api/audio-presentations.ts` declares `message` alone; the view is widened here rather than
 * in that shared type, and the payload reaches this component unnarrowed (`request<T>` returns the
 * body as it came), so the field is really there.
 */
type JobErrorView = {
  code: string
  message: string
  message_de?: string | null
  details?: {
    message?: string
    cause?: string | { name?: string; code?: string; message?: string }
    render_error?: { code?: string; message?: string }
    provider_failure?: { provider: string; reason: string }
    failed_formats?: string[]
  } | null
}

/** Recorded causes may be legacy strings or structured diagnostics; render only text fields. */
function diagnosticCause(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  const cause = value as { name?: unknown; code?: unknown; message?: unknown }
  return [cause.name, cause.code, cause.message]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
}

function renderDiagnostic(error: JobErrorView | null | undefined) {
  const nested = error?.details?.render_error
  if (nested?.message) return { code: nested.code ?? null, message: nested.message }
  const match = error?.message_de?.match(/\(([^)]+)\):\s*(.+)$/u)
  return match ? { code: match[1]!, message: match[2]!.replace(/[.\s]+$/u, '') } : null
}

const RENDER_FAILURE_KEYS: Readonly<Record<string, string>> = {
  PresentationRenderError: 'outputInvalid',
  VALIDATION_FAILED: 'outputInvalid',
  RENDER_FAILED: 'renderFailed',
  MASTER_PAGE_UNAVAILABLE: 'masterPageUnavailable',
  CONTENT_OVERFLOW: 'contentOverflow',
  RENDER_STATE_CONFLICT: 'stateConflict',
  RENDER_CONTRACT_INVALID: 'contractInvalid',
  RENDERER_MISSING: 'rendererMissing',
  SOURCE_INVALID: 'sourceInvalid',
  PAYLOAD_LIMIT: 'payloadLimit',
  OUTPUT_INVALID: 'outputInvalid',
  RENDER_ATTEMPTS_EXHAUSTED: 'attemptsExhausted',
}

const MISSING_SLIDE_ZONE =
  /master template page (\d+) has no ['"]([^'"]+)['"] zone for a ['"]([^'"]+)['"] slide/iu

/** One entry of `AudioPresentationJobView.incomplete`, the same shape as `error`. */
type JobIncompleteEntry = {
  code: string
  reason_code?: string
  message: string
  message_de?: string | null
  message_en?: string | null
}

/**
 * The outline's own record of itself (`AudioPresentationJobView.outline`, the outline's `info`):
 * which model answered and whether it was the fallback. Absent until the outline stage has run,
 * and read for exactly those two fields — nothing else of it reaches a sentence.
 */
type JobOutlineView = { model?: unknown; fallback_used?: unknown } | null

type JobView = Omit<AudioPresentationJob, 'error' | 'warnings'> & {
  warnings: JobIncompleteEntry[]
  error: JobErrorView | null
  incomplete?: JobIncompleteEntry[] | null
  outline?: JobOutlineView
}

/** The German reason of a job error, else nothing to say. The English one never reaches the line. */
function germanReason(error: JobErrorView | null | undefined): string | null {
  const german = error?.message_de?.trim()
  return german ? german : null
}

/**
 * Core's fallback German sentence ends in its own error code in parentheses
 * (`AudioPresentationService.ts`, the `message_de ??` fallback), and a code is an internal id: it
 * names a branch of Core, not anything the reader did. Wherever the German reason is shown, that
 * parenthesised tail is cut off; the sentence keeps its full stop.
 */
function withoutInternalCode(reason: string): string {
  return reason.replace(/\s*\([A-Z0-9_]{3,}\)\s*$/u, '').replace(/[.\s]+$/u, '.')
}

/** The model that answered the outline, when the job says so. Never a guess, never a profile key. */
function outlineModel(job: JobView): string | null {
  const model = job.outline?.model
  return typeof model === 'string' && model.trim().length > 0 ? model.trim() : null
}

/** Whether the outline's answer came from the fallback model, when the job says so. */
function outlineFallbackUsed(job: JobView): boolean {
  return job.outline?.fallback_used === true
}

/**
 * The clock the elapsed time is read from, named in the line that shows it: the run's own start
 * when it has one, the moment the job was created while it waits.
 */
const ELAPSED_KEYS = { running: 'elapsedRunning', waiting: 'elapsedWaiting' } as const

/**
 * Where a dismissal is remembered: the reader's own browser, keyed by the job.
 *
 * Per job, so closing one recording's line leaves every other job's line standing; and in
 * `localStorage`, so it survives a reload — the job is read from the server again on every mount
 * and would otherwise bring its closed notice back with it. Nothing is written to Core: the job
 * keeps running either way, and this line is only the reader's view of it.
 */
const DISMISSAL_KEY_PREFIX = 'sara.chat.audioPresentation.dismissed.'

/** A finished job's line goes away on its own after this long; the deck's card is the record. */
const NOTICE_LIFETIME_MS = 24 * 60 * 60 * 1000

function dismissalKey(jobId: string): string {
  return `${DISMISSAL_KEY_PREFIX}${jobId}`
}

function readDismissed(jobId: string): boolean {
  try {
    return globalThis.localStorage?.getItem(dismissalKey(jobId)) !== null
  } catch {
    /* Storage a browser refuses (private mode, a blocked origin) costs the dismissal, not the
       notice: a line that cannot be closed is better than one that silently never appears. */
    return false
  }
}

function writeDismissed(jobId: string): void {
  try {
    globalThis.localStorage?.setItem(dismissalKey(jobId), String(Date.now()))
  } catch {
    /* The line is gone for this mount either way; only the reload loses it. */
  }
}

/** True once a finished job's notice has outlived its 24 h. A running job never expires. */
function noticeExpired(job: JobView): boolean {
  if (!job.finished_at) return false
  const finished = Date.parse(job.finished_at)
  return Number.isFinite(finished) && Date.now() - finished > NOTICE_LIFETIME_MS
}

export function AudioPresentationStatus({
  onlyJobIds = null,
  onlyTranscriptChoice = false,
}: {
  /**
   * Mounts a subset of the visible jobs. The pane puts each job's card under the turn that started
   * it (chat-media-tools 2026-10-09 §4); omitted, the component draws every visible job as one
   * stack, which is what its tests and any stand-alone mount expect.
   */
  onlyJobIds?: readonly string[] | null
  /** Mounts the pending choice on its own timeline line, without requiring a job row. */
  onlyTranscriptChoice?: boolean
} = {}) {
  const presentation = useAudioPresentationChat()
  const t = useTranslations('chat.audioPresentation')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const jobs = onlyTranscriptChoice
    ? []
    : onlyJobIds === null
      ? presentation.visibleJobs
      : presentation.visibleJobs.filter((job) => onlyJobIds.includes(job.job_id))
  const transcriptChoice = onlyTranscriptChoice
    ? presentation.transcriptChoice
    : onlyJobIds === null
      ? presentation.transcriptChoice
      : null
  const transcriptChoiceRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!transcriptChoice) return
    const choice = transcriptChoiceRef.current
    const owner = choice?.closest<HTMLElement>('[data-sara-scroll-owner]')
    /* A new prompt belongs at the tail. Do not pull someone out of older messages when a
       background request finishes while they are reading history. */
    if (!choice || owner?.getAttribute('data-primary-scroll-direction') === 'up') return
    choice.scrollIntoView?.({ block: 'end', inline: 'nearest' })
  }, [transcriptChoice?.requestedAt, transcriptChoice?.result.asset_id])

  if (jobs.length === 0 && !transcriptChoice) return null

  return (
    <div className={styles.stack}>
      {transcriptChoice ? (
        <section
          ref={transcriptChoiceRef}
          className={`${styles.banner} ${styles.transcriptChoice}`}
          aria-live="polite"
          data-audio-transcript-choice={transcriptChoice.result.asset_id}
        >
          <div className={styles.topRow}>
            <div className={styles.bannerCopy}>
              <p className={styles.statusLine}>
                {t('existingTranscriptQuestion', {
                  name: transcriptChoice.result.transcript.name,
                  availableSince: transcriptChoice.result.transcript.available_since
                    ? formatDisplayDate(locale, transcriptChoice.result.transcript.available_since)
                    : t('unknownDate'),
                  model: transcriptChoice.result.transcript.model || t('unknownModel'),
                })}
              </p>
              <time className={styles.subLine} dateTime={transcriptChoice.requestedAt}>
                {formatDisplayDate(locale, transcriptChoice.requestedAt)} ·{' '}
                {formatDisplayTime(locale, transcriptChoice.requestedAt)}
              </time>
              <div className={styles.metaRow}>
                <div className={styles.topActions}>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => presentation.chooseTranscript('reuse')}
                    disabled={presentation.pendingId !== null}
                  >
                    {t('reuseTranscript')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => presentation.chooseTranscript('fresh')}
                    disabled={presentation.pendingId !== null}
                  >
                    {t('transcribeAgain')}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </section>
      ) : null}
      {jobs.map((job) => (
        <JobBanner key={job.job_id} job={job} presentation={presentation} />
      ))}
    </div>
  )
}

interface JobBannerProps {
  job: JobView
  presentation: AudioPresentationChatState
}

function JobBanner({ job, presentation }: JobBannerProps) {
  const t = useTranslations('chat.audioPresentation')
  const providerT = useTranslations('chat.notice')
  const providerFailure = readProviderFailure(job.error)
  const retryProviderFailure = readProviderFailure(job.retry?.error)
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE

  // Dismissing a running card must not hide a newly failed attempt or its final retry outcome.
  const noticeIdentity = job.retry
    ? `${job.job_id}:${job.retry.failed_at}:${['done', 'partial', 'failed', 'cancelled'].includes(job.status) ? job.status : 'retrying'}`
    : job.job_id
  const [dismissedIdentity, setDismissedIdentity] = useState<string | null>(() =>
    readDismissed(noticeIdentity) ? noticeIdentity : null
  )
  const dismissed = dismissedIdentity === noticeIdentity
  const [detailsOpen, setDetailsOpen] = useState(false)
  const detailsRef = useRef<HTMLDivElement | null>(null)

  /* The panel grows the card downwards, and on a phone that growth lands below the fold of the
     conversation's own scroll — an expansion nobody sees is the expansion nobody asked for. So
     opening it aligns Details to the primary scroller's existing start padding, above the sticky
     composer; a renderer without scrolling (jsdom, server) has no `scrollIntoView` to call. */
  useEffect(() => {
    if (!detailsOpen) return
    detailsRef.current?.scrollIntoView?.({ block: 'start' })
  }, [detailsOpen])

  const running = !['done', 'partial', 'failed', 'cancelled'].includes(job.status)
  const hasAudioSource = job.source_kind !== 'text' && job.source_kind !== 'document'
  const cancelling = presentation.pendingId === job.job_id
  const restarting = presentation.pendingId === job.asset_id
  const retryAssetId = hasAudioSource && job.asset_id ? job.asset_id : null
  const actionError =
    presentation.actionError &&
    (presentation.actionError.id === job.job_id || presentation.actionError.id === job.asset_id)
      ? presentation.actionError.message
      : null

  /**
   * The facts no slide states, when this job's gap is exactly that.
   *
   * Dispatched on `error.code`, a contract field — never on the sentence. The sentence is only
   * taken apart for its numbers, and when it is not the one Core writes for this code there is no
   * list and no disclosure: the card then says less rather than guessing.
   */
  const facts: AudioPresentationFacts | null = job.error ? jobFactsNotInPresentation(job) : null
  const detailsId = `audio-presentation-details-${job.job_id}`

  /** The failure's own sentence key — and, through it, the step the run broke in. */
  const failureKey = job.error ? FAILURE_KEYS[job.error.code] : undefined
  const renderError = renderDiagnostic(job.error)
  const renderFailureKey = renderError?.code ? RENDER_FAILURE_KEYS[renderError.code] : undefined
  const failedFormats = (job.error?.details?.failed_formats ?? [])
    .filter((format) => typeof format === 'string' && format.length > 0)
    .map((format) => format.toUpperCase())

  /**
   * The run's five steps, from Core's own `phase` and `status` (`model/audio-presentation-steps.ts`).
   *
   * A step is marked only where Core reported one: a failure nobody can place leaves the strip open
   * instead of pointing at a step this card inferred, and the German reason line says what happened.
   */
  const stepStates = audioPresentationStepStates({
    status: job.status,
    phase: job.phase,
    preparation: job.preparation,
    transcript: job.transcript,
    artifact: job.artifact,
    failureKey,
  })
  const steps = AUDIO_PRESENTATION_STEP_KEYS.map((key, index) => {
    const state = stepStates[index] ?? 'pending'
    return { label: t(`steps.${key}`), state, stateLabel: t(`steps.state.${state}`) }
  })
  const genericSteps = [
    {
      label: t('steps.short.sourceReady'),
      state: 'done' as const,
      stateLabel: t('steps.state.done'),
    },
    ...([2, 3, 4] as const).map((index) => {
      const state = stepStates[index] ?? 'pending'
      return {
        label: t(`steps.short.${AUDIO_PRESENTATION_STEP_KEYS[index]}`),
        state,
        stateLabel: t(`steps.state.${state}`),
      }
    }),
  ]

  /** How long the run has been going, in one natural line. A finished job has no clock. */
  const elapsed = running ? audioPresentationElapsed(job) : null
  /**
   * How long the rest of the transcription will take — only when the job's own rate can say. A
   * forecast is not a measurement, so it does not stand on the face next to the clock; it sits
   * behind "Details", on the step it forecasts.
   */
  const estimate = running ? audioPresentationTranscriptionEstimate(job) : null

  const sentenceFor = (): string[] => {
    const parts: string[] = []

    switch (job.status) {
      case 'queued':
        parts.push(t('waiting'))
        if (job.hold) {
          const holdKey = HOLD_KEYS[job.hold.reason]
          parts.push(holdKey ? t(holdKey) : t('waitingOther', { reason: job.hold.reason }))
          if (Number.isFinite(Date.parse(job.hold.until))) {
            parts.push(t('continuesAt', { time: formatDisplayTime(locale, job.hold.until) }))
          }
        } else if (job.waiting_for_slot) {
          parts.push(
            job.limits
              ? t('waitingSlotCount', { count: job.limits.max_parallel_jobs_per_worker })
              : t('waitingSlot')
          )
        } else {
          parts.push(t('waitingStart'))
        }
        break
      case 'transcribing':
        /* The piece count is the run's own bookkeeping; it lives behind "Details", on the step it
           belongs to. The face keeps the one sentence a reader needs. */
        parts.push(t('running'))
        break
      case 'outlining':
        parts.push(t('running'), t('outlining'))
        break
      case 'rendering':
        parts.push(t('running'), t('rendering'))
        break
      case 'partial':
        if (facts) {
          parts.push(
            t(hasAudioSource ? 'factsNotCovered' : 'factsNotCoveredContent', {
              count: facts.count,
            })
          )
        } else {
          parts.push(t('partial'))
        }
        if (hasAudioSource && job.missing_ranges.length > 0) {
          parts.push(
            t('missingRanges', {
              ranges: job.missing_ranges
                .map((range) => formatClockRange(range.from_seconds, range.to_seconds))
                .join(', '),
            })
          )
        }
        if (failedFormats.length > 0) {
          parts.push(t('failedFormats', { formats: failedFormats.join(', ') }))
        } else if (!facts && job.missing_ranges.length === 0 && job.error) {
          if (PARTIAL_KEYS[job.error.code]) {
            parts.push(t(PARTIAL_KEYS[job.error.code]))
          } else {
            const reason = germanReason(job.error)
            if (recordedNotices.length) parts.push(...recordedNotices)
            else if (reason)
              parts.push(
                t('reason', {
                  reason: noticeSentences({ code: job.error!.code, message: reason }).join(' '),
                })
              )
          }
        }
        break
      case 'failed': {
        if (providerFailure) {
          parts.push(providerT('providerFailed', providerFailure))
          break
        }
        if (job.error?.code === 'RENDER_FAILED' && renderError) {
          const missingZone = renderError.message.match(MISSING_SLIDE_ZONE)
          if (
            missingZone &&
            (renderError.code === 'OUTPUT_INVALID' ||
              renderError.code === 'PresentationRenderError' ||
              renderError.code === 'VALIDATION_FAILED')
          ) {
            parts.push(t('notices.templateText'))
          } else if (renderFailureKey) {
            parts.push(t(`renderFailure.${renderFailureKey}`))
          } else {
            parts.push(t('renderFailure.unknown'))
          }
          break
        }
        parts.push(t('failed'))
        if (failureKey) {
          parts.push(t(`failure.${failureKey}`))
        } else {
          parts.push(t('failure.unexpected'))
        }
        break
      }
      case 'cancelled':
        parts.push(t('cancelled'))
        break
      case 'done':
        parts.push(t('retryCompleted'))
        break
      default:
        break
    }
    return parts
  }

  // These are recorded job notices, not a generated Chat reply. Only the known diagnostic
  // envelopes are reduced here; model-authored topic sentences retain their own wording.
  const noticeSentences = (notice: JobIncompleteEntry): string[] => {
    const message = withoutInternalCode(
      (locale.startsWith('de') ? notice.message_de : notice.message_en) || notice.message
    )
    const fieldLabel = (field: string) => {
      const [kind, row, column] = field.split('.')
      const key = ['bullets', 'rows', 'headers', 'metrics', 'body', 'title'].includes(kind!)
        ? kind!
        : 'text'
      return t(`notices.field.${key}`, {
        index: Number(row ?? 0) + 1,
        column: Number(column ?? 0) + 1,
      })
    }
    // The producer's flat JSON dictionaries contain JSON strings, including escaped quotes.
    const dictionary = String.raw`\{(?:[^"{}]|"(?:\\.|[^"\\])*")*\}`
    const repair = new RegExp(
      String.raw`Slide (\d+), accepted repair shortened fields (.+?)\. Complete original visible content: ${dictionary}\. Complete replacement visible content: ${dictionary}\.`,
      'gu'
    )
    let readable = message.replace(repair, (_record, slide: string, fields: string) =>
      t('notices.shortened', {
        slide: Number(slide),
        fields: fields.split(', ').map(fieldLabel).join(', '),
      })
    )
    const jsonString = String.raw`"(?:\\.|[^"\\])*"`
    const excerpt = new RegExp(
      String.raw`(?:Slide|Folie) (\d+), (?:field|Feld) ([\w.]+): (?:shortened from|von) \d+ (?:to|auf) \d+ [^.]+\. (?:Complete original content|Vollständiger ursprünglicher Inhalt): ${jsonString}`,
      'gu'
    )
    readable = readable.replace(excerpt, (_record, slide: string, field: string) =>
      t('notices.shortened', { slide: Number(slide), fields: fieldLabel(field) })
    )
    // Never feed an unrecognised dump or internal code to the visible card. The durable job
    // and run bundle keep the complete notice, and the card still names its limitation.
    if (
      /[{}]|(?:Complete (?:original|replacement|final)|accepted repair|\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\b)/u.test(
        readable
      )
    ) {
      return [
        t(
          notice.code === 'CONTENT_CONDENSED_FOR_SLIDE_COUNT' ||
            notice.code === 'PRESENTATION_FIELD_SHORTENED'
            ? 'notices.condensed'
            : 'notices.unresolved'
        ),
      ]
    }
    return [readable]
  }
  const recordedNotices = [...(job.incomplete ?? []), ...job.warnings].flatMap(noticeSentences)

  if (dismissed || noticeExpired(job)) return null

  const close = () => {
    writeDismissed(noticeIdentity)
    setDismissedIdentity(noticeIdentity)
  }

  /**
   * The rows behind "Details": the run's own report, step by step, then what it was given and what
   * it left out.
   *
   * Every value is the job's own — the seconds Core measured for the preparation, the pieces it has
   * transcribed, the model that answered the outline and whether it was the fallback, the length
   * and the size of the recording, the template it was pinned to, the ranges nobody transcribed and
   * the facts no slide states. A part the job does not report is left out of the row rather than
   * filled in: there is no transcription model in the view, so no transcription model is named, and
   * recorded limitations are rendered as readable notices; complete diagnostics stay in job data.
   */
  const details = (): Array<{ label: string; value: string }> => {
    const rows: Array<{ label: string; value: string }> = []
    const preparationSeconds = audioPresentationPreparationSeconds(job.preparation?.elapsed_ms)
    const model = outlineModel(job)

    const effective = job.effective
    const transcriptReuseCompleted =
      job.transcript?.status === 'complete' && job.transcript.reused === true
    if (hasAudioSource && (job.transcript_reused_from || transcriptReuseCompleted)) {
      rows.push({ label: t('details.transcriptOutcome'), value: t('details.reused') })
    } else if (hasAudioSource && effective) {
      const mode = t(`details.transcriptMode.${effective.existing_transcript_mode}`)
      const check = t(`details.transcriptCheck.${effective.transcript_check_status}`)
      const choice = effective.transcript_choice
        ? t(`details.transcriptChoice.${effective.transcript_choice}`)
        : null
      rows.push({
        label: t('details.transcriptDecision'),
        value: [mode, ...(choice ? [choice] : []), check].join(' · '),
      })
    }
    if (hasAudioSource && job.transcript_reused_from) {
      rows.push({
        label: t('details.transcriptSource'),
        value: t('details.transcriptSourceValue', {
          name: job.transcript_reused_from.name,
          model: job.transcript_reused_from.model,
          date: job.transcript_reused_from.uploaded_at
            ? formatDisplayDate(locale, job.transcript_reused_from.uploaded_at)
            : t('unknownDate'),
        }),
      })
    }

    const detailSteps = hasAudioSource
      ? AUDIO_PRESENTATION_STEP_KEYS.map((key, index) => ({ key, index }))
      : ([2, 3, 4] as const).map((index) => ({
          key: AUDIO_PRESENTATION_STEP_KEYS[index],
          index,
        }))
    if (!hasAudioSource) {
      rows.push({ label: t('steps.sourceReady'), value: t('steps.state.done') })
    }
    detailSteps.forEach(({ key, index }) => {
      const state = stepStates[index] ?? 'pending'
      const notes: string[] = []
      if (key === 'prepare' && preparationSeconds !== null) {
        notes.push(t('details.seconds', { seconds: preparationSeconds }))
      }
      if (hasAudioSource && key === 'transcribe') {
        if (job.progress.segments_total > 0) {
          notes.push(
            t('details.pieces', {
              done: job.progress.segments_done,
              total: job.progress.segments_total,
            })
          )
        }
        /* The forecast of the rest, labelled "etwa", on the step it forecasts. */
        if (estimate) notes.push(t('estimate', { count: estimate.minutes }))
        if (job.transcript?.reused && !job.transcript_reused_from) {
          notes.push(t('details.reused'))
        }
      }
      if (key === 'outline') {
        if (model) notes.push(t('details.model', { model }))
        if (outlineFallbackUsed(job)) notes.push(t('details.fallback'))
      }
      rows.push({
        label: t(`steps.${key}`),
        value: [t(`steps.state.${state}`), ...notes].join(' · '),
      })
    })

    const duration = hasAudioSource ? job.transcript?.duration_seconds : null
    const hasDuration = typeof duration === 'number' && Number.isFinite(duration)
    const size = hasAudioSource
      ? formatFileSize(locale, job.preparation?.total_bytes ?? null)
      : null
    if (hasDuration || size) {
      const recording =
        hasDuration && size
          ? t('details.scopeBoth', { duration: formatClockTime(duration), size })
          : hasDuration
            ? t('details.scopeRecording', { duration: formatClockTime(duration) })
            : t('details.scopeSize', { size: size ?? '' })
      rows.push({
        label: t('details.scope'),
        value:
          job.outputs.length > 0
            ? [
                recording,
                t('details.scopeOutputs', {
                  formats: job.outputs.map((format) => format.toUpperCase()).join(' + '),
                }),
              ].join(' · ')
            : recording,
      })
    }

    if (job.output_capability?.reason === 'NATIVE_TEMPLATE_PPTX_ONLY') {
      rows.push({ label: t('details.scope'), value: t('nativePptxOnly') })
    }

    rows.push({
      label: t('details.template'),
      value: t('details.templateRow', {
        name: presentation.templateName(job.template.key) ?? job.template.key,
        version: job.template.version,
      }),
    })

    /* What is missing can only be said once the run has ended; a running run has lost nothing yet. */
    if (job.status === 'done' || job.status === 'partial') {
      const dropped: string[] = []
      if (hasAudioSource && job.missing_ranges.length > 0) {
        dropped.push(
          t('missingRanges', {
            ranges: job.missing_ranges
              .map((range) => formatClockRange(range.from_seconds, range.to_seconds))
              .join(', '),
          })
        )
      }
      if (facts) {
        dropped.push(
          t(hasAudioSource ? 'factsDropped' : 'factsDroppedContent', { count: facts.count })
        )
      }
      if (failedFormats.length > 0) {
        dropped.push(t('failedFormats', { formats: failedFormats.join(', ') }))
      } else if (job.status === 'partial' && dropped.length === 0) {
        const reason = germanReason(job.error)
        if (reason && recordedNotices.length === 0)
          dropped.push(...noticeSentences({ code: job.error!.code, message: reason }))
      }
      dropped.push(...recordedNotices)
      rows.push({
        label: t('details.dropped'),
        value: dropped.length > 0 ? dropped.join(' · ') : t('details.droppedNone'),
      })
    }

    if (job.status === 'failed' && renderError?.message) {
      const diagnosticCode = renderError.code ?? job.error?.code ?? null
      const missingZone = renderError.message.match(MISSING_SLIDE_ZONE)
      const messageKey = diagnosticCode
        ? (RENDER_FAILURE_KEYS[diagnosticCode] ?? 'renderFailed')
        : 'renderFailed'
      rows.push({
        label: t('details.reason'),
        value: missingZone ? t('notices.templateText') : t(`renderFailure.${messageKey}`),
      })
    } else if (job.status === 'failed') {
      const reason = germanReason(job.error)
      if (reason)
        rows.push({
          label: t('details.reason'),
          value: noticeSentences({ code: job.error!.code, message: reason }).join(' '),
        })
    }

    if (job.retry) rows.push({ label: t('retryDetails'), value: [job.retry.error.code, job.retry.error.message,
      job.retry.error.details?.message, ...diagnosticCause(job.retry.error.details?.cause)].filter((value) => typeof value === 'string' && value).join(': ') })
    if (job.status === 'failed' && job.error) rows.push({ label: t('diagnosticDetails'), value: [job.error.code, job.error.message,
      job.error.details?.message, ...diagnosticCause(job.error.details?.cause)].filter((value) => typeof value === 'string' && value).join(': ') })
    return rows
  }

  const actions = [
    running ? (
      <Button
        variant="ghost"
        appearance="link"
        tone="accent"
        size="xs"
        flush
        key="cancel"
        onClick={() => presentation.cancel(job.job_id)}
        disabled={cancelling}
      >
        {cancelling ? t('cancelling') : t('cancel')}
      </Button>
    ) : null,
    retryAssetId && (job.status === 'failed' || job.status === 'cancelled') ? (
      <Button
        variant="ghost"
        appearance="link"
        tone="accent"
        size="xs"
        flush
        key="retry"
        onClick={() => presentation.start(retryAssetId, job.template.key, job.outputs_requested ?? job.outputs)}
        disabled={restarting}
      >
        {restarting ? t('retrying') : t('retry')}
      </Button>
    ) : null,
    retryAssetId && job.status === 'partial' && job.missing_ranges.length > 0 ? (
      <Button
        variant="ghost"
        appearance="link"
        tone="accent"
        size="xs"
        flush
        key="retryMissing"
        onClick={() => presentation.start(retryAssetId, job.template.key, job.outputs_requested ?? job.outputs)}
        disabled={restarting}
      >
        {restarting ? t('retrying') : t('retryMissing')}
      </Button>
    ) : null,
    /* Both pages are for workspace admins; a member reads the reason without a link
       into a refusal. */
    presentation.canOpenProcessSettings &&
    job.status === 'failed' &&
    job.error &&
    AI_SETTINGS_FAILURE_KEYS.has(failureKey ?? '') ? (
      <Button asChild variant="ghost" appearance="link" tone="accent" size="xs" flush key="aiSettings">
        <Link href="/settings/integrations#ai-models">{t('openAiSettings')}</Link>
      </Button>
    ) : null,
    presentation.canOpenProcessSettings && job.status === 'queued' && job.hold ? (
      <Button asChild variant="ghost" appearance="link" tone="accent" size="xs" flush key="costLimit">
        <Link href="/automations">{t('openCostLimit')}</Link>
      </Button>
    ) : null,
  ].filter((action): action is React.ReactElement => action !== null)

  return (
    <section
      /* A `failed` job is the only warning here. A `partial` job that has a deck made a deck with
         a gap in it, and a job that is still running is neither: both read in the neutral
         treatment, so the yellow stays a signal instead of furniture. */
      className={job.status === 'failed' ? `${styles.banner} ${styles.warning}` : styles.banner}
      aria-live="polite"
      data-audio-presentation-job={job.job_id}
      data-audio-presentation-status={job.status}
    >
      <div className={styles.headingRow}>
        <p className={styles.recordingName}>{job.recording.name}</p>
        <div className={styles.topActions}>
          <Button variant="ghost" size="2xs" hitArea="always" iconOnly icon="action.close" aria-label={t('dismiss')} onClick={close} />
        </div>
      </div>
      <div className={styles.bannerCopy}>
        {job.retry ? (
          <p className={styles.statusLine} data-audio-presentation-retry="">
            {t('retryFailure', { reason: retryProviderFailure ? providerT('providerFailed', retryProviderFailure) : t(`failure.${FAILURE_KEYS[job.retry.error.reason_code ?? job.retry.error.code] ?? 'unexpected'}`) })}
            {' '}{t(running ? 'automaticRetrying' : job.status === 'done' || job.status === 'partial' ? 'automaticRetried' : job.status === 'cancelled' ? 'automaticRetryCancelled' : 'automaticRetryFailed')}
            {job.retry.strategy === 'condense' ? ` ${t('retryCondensing')}` : ''}
          </p>
        ) : null}
        <p className={styles.statusLine}>{sentenceFor().join(' · ')}</p>
        {/* The clock and the actions share one row: on a phone the card has no room for a line
              that only holds "Abbrechen". */}
        <div className={styles.metaRow}>
          <time className={styles.subLine} dateTime={job.created_at}>
            {formatDisplayDate(locale, job.created_at)} ·{' '}
            {formatDisplayTime(locale, job.created_at)}
          </time>
          {elapsed ? (
            <p className={styles.subLine}>
              {t(ELAPSED_KEYS[elapsed.kind], { count: elapsed.minutes })}
            </p>
          ) : null}
          {actions.length > 0 ? <div className={styles.bannerLine}>{actions}</div> : null}
        </div>
      </div>
      {actionError ? (
        <p className={styles.note}>{t('actionFailed', { reason: actionError })}</p>
      ) : null}
      <div className={styles.stepStrip}>
        <Stepper
          label={t('steps.label')}
          steps={
            hasAudioSource
              ? steps.map((step, index) => ({
                  ...step,
                  label: t(`steps.short.${AUDIO_PRESENTATION_STEP_KEYS[index]}`),
                }))
              : genericSteps
          }
          className={styles.steps}
        />
      </div>
      <div className={styles.detailsControl}>
        <Button
          variant="ghost"
          appearance="link"
          tone="accent"
          size="2xs"
          trailingIcon={detailsOpen ? 'navigation.chevronUp' : 'action.expand'}
          aria-expanded={detailsOpen}
          aria-controls={detailsId}
          onClick={() => setDetailsOpen((open) => !open)}
        >
          {t('details.toggle')}
        </Button>
      </div>
      {detailsOpen ? (
        <div className={styles.details} id={detailsId} ref={detailsRef}>
          <dl className={styles.detailsList}>
            {details().map((row) => (
              <div className={styles.detailsRow} key={row.label}>
                <dt className={styles.detailsKey}>{row.label}</dt>
                <dd className={styles.detailsValue}>{row.value}</dd>
              </div>
            ))}
          </dl>
          {/* The one disclosure of this card: the facts no slide states, listed inside the panel
              the reader just opened — not behind a second button of their own. */}
          {facts && facts.items.length > 0 ? (
            <ul className={styles.factList}>
              {facts.items.map((item, index) => (
                <li key={`${index}:${item}`}>{item}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
