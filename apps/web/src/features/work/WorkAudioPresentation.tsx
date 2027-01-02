'use client'

/**
 * "Präsentation erstellen" from a recording — the status line and the template choice, shared by
 * the Work capture chip and the Task attachment row.
 *
 * One line says where the job is (waiting, transcribing, structuring, creating files, finished,
 * partly finished with the missing time ranges, failed with its reason, stopped) and carries the
 * one action that fits the state: stop, try again, or download the files. It is drawn from the
 * server's job (`work-audio-presentation.ts`), so it is the same after a reload.
 *
 * No own look: the caller passes the line class of its surface (the capture card's
 * transcript-state line, the Task drawer's state line).
 */

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useFormatter, useTranslations } from 'next-intl'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
} from '@/design-system'
import { getArtifactRevision } from '@/features/artifacts/data/artifact-revision'
import { downloadArtifactOutput } from '@/features/artifacts/data/artifact-outputs'
import type { ArtifactOutputSlot } from '@/features/artifacts/types'

import { readProviderFailure } from '@/lib/provider-failure'

import {
  audioPresentationIsRunning,
  formatPresentationMissingRanges,
  type AudioPresentationJob,
  type AudioPresentationState,
  type AudioPresentationTemplateChoices,
  useAudioPresentationTemplateChoices,
} from './work-audio-presentation'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type PresentationT = ReturnType<typeof useTranslations<'work.presentation'>>

/** Failure codes with a sentence of their own; any other code shows the server's sentence. */
const FAILURE_REASON_KEYS: Record<string, string> = {
  VOICE_PROVIDER_KEY_ISSUE: 'providerKey',
  VOICE_INPUT_PROVIDER_KEY_MISSING: 'providerKey',
  VOICE_INPUT_MODEL_NOT_CONFIGURED: 'voiceNotConfigured',
  PROVIDER_KEY_ISSUE: 'providerKey',
  VOICE_INPUT_PROVIDER_ERROR: 'transcription',
  VOICE_PROVIDER_BUSY: 'transcription',
  UNSUPPORTED_AUDIO_TYPE: 'audioType',
  AUDIO_TOOLS_UNAVAILABLE: 'preparation',
  AUDIO_PREPARATION_FAILED: 'preparation',
  ASSET_PROCESSING_NOT_AUTHORIZED: 'notAuthorized',
  ASSET_AI_USAGE_DISABLED: 'aiUsageDisabled',
  ASSET_NOT_FOUND: 'recordingGone',
  OUTLINE_INVALID: 'outline',
  OUTLINE_MODEL_TIMEOUT: 'modelTimeout',
  OUTLINE_MODEL_UNAVAILABLE: 'modelUnavailable',
  TRANSCRIPT_TOO_LONG_FOR_MODEL: 'tooLong',
  RENDER_FAILED: 'files',
  RENDER_CANCELLED: 'files',
  STALLED: 'stalled',
  ATTEMPTS_EXHAUSTED: 'interrupted',
  AUDIO_PRESENTATION_FAILED: 'processing',
  SOURCE_INVALID: 'outline',
  OUTLINE_SLIDE_LIMIT: 'slideCount',
}

/** Refusals of the start request. */
const START_ERROR_KEYS: Record<string, string> = {
  ASSET_PROCESSING_NOT_AUTHORIZED: 'notAuthorized',
  ASSET_AI_USAGE_DISABLED: 'aiUsageDisabled',
  ASSET_NOT_READY: 'notReady',
  ASSET_NOT_FOUND: 'notOwner',
  NOT_FOUND: 'notOwner',
  NOT_AUDIO: 'notAudio',
  TEMPLATE_NOT_FOUND: 'templateGone',
  ORIGIN_NOT_ACCESSIBLE: 'originGone',
  CAPTURE_IN_TRASH: 'inTrash',
}

/** Recorded causes may be legacy strings or structured diagnostics; render only text fields. */
function diagnosticCause(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  const cause = value as { name?: unknown; code?: unknown; message?: unknown }
  return [cause.name, cause.code, cause.message]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
}

export function presentationFailureReason(t: PresentationT, job: AudioPresentationJob): string {
  const code = job.error?.code
  const key = code ? FAILURE_REASON_KEYS[code] : undefined
  if (key) return t(`reasons.${key}` as 'reasons.providerKey')
  // Provider diagnostics and internal codes belong behind Details, never on the status face.
  return t('reasons.processing')
}

/**
 * Why this run is only partial — the job's OWN reason, in German.
 *
 * Core names it twice: `error.message_de` is one sentence that already carries every incomplete
 * part of the run, and `incomplete[]` holds those parts separately. Both are read, and when the
 * items are named, ALL of them are named — never only the first, and never a generic sentence in
 * place of the reason the job actually carries. `null` means Core delivered neither, which is the
 * only case the caller's own generic sentence applies to. The English `error.message` is not a
 * fallback here: it would put an English sentence into a German line.
 */
export function presentationPartialReason(job: AudioPresentationJob): string | null {
  const german = job.error?.message_de?.trim()
  if (german) return german
  const items = (job.incomplete ?? [])
    .map((entry) => entry.message.trim() || entry.code.trim())
    .filter((entry) => entry.length > 0)
  return items.length > 0 ? items.join('; ') : null
}

export function presentationStartError(
  t: PresentationT,
  code: string,
  fallback?: string
): string {
  const key = START_ERROR_KEYS[code]
  return key
    ? t(`startErrors.${key}` as 'startErrors.notOwner')
    : fallback?.trim() || t('startErrors.unknown')
}

/** The sentence of a job that is still running. */
function runningLine(
  t: PresentationT,
  job: AudioPresentationJob,
  time: (value: string) => string | null
): string {
  if (job.status === 'queued') {
    const until = job.hold ? time(job.hold.until) : null
    if (job.hold) return until ? t('state.queuedBudget', { time: until }) : t('state.queuedHold')
    return job.waiting_for_slot ? t('state.queuedSlot') : t('state.queued')
  }
  if (job.status === 'transcribing') {
    return job.progress.segments_total > 0
      ? t('state.transcribingProgress', {
          done: job.progress.segments_done,
          total: job.progress.segments_total,
        })
      : t('state.transcribing')
  }
  return job.status === 'outlining' ? t('state.outlining') : t('state.rendering')
}

function finishedLine(t: PresentationT, job: AudioPresentationJob): string {
  if (job.status === 'done') {
    return job.title ? t('state.doneTitled', { title: job.title }) : t('state.done')
  }
  if (job.status === 'partial') {
    const reason = presentationPartialReason(job)
    if (reason) return t('state.partialReason', { reason })
    return job.missing_ranges.length > 0
      ? t('state.partialMissing', {
          ranges: formatPresentationMissingRanges(job.missing_ranges),
        })
      : t('state.partialFiles')
  }
  if (job.status === 'failed') {
    return t('state.failed', { reason: presentationFailureReason(t, job) })
  }
  return t('state.cancelled')
}

/** The files of a finished presentation: one download per file that exists. */
function PresentationDownloads({
  revisionRef,
  outputs,
  t,
}: {
  revisionRef: string
  outputs: readonly string[]
  t: PresentationT
}) {
  const [slots, setSlots] = useState<ArtifactOutputSlot[] | null>(null)
  const [readFailed, setReadFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState<string | null>(null)
  const [downloadFailed, setDownloadFailed] = useState(false)

  useEffect(() => {
    let active = true
    setReadFailed(false)
    getArtifactRevision(revisionRef)
      .then((read) => {
        if (active) setSlots(read.receipt.outputs)
      })
      .catch(() => {
        if (active) setReadFailed(true)
      })
    return () => {
      active = false
    }
  }, [revisionRef, attempt])

  if (readFailed) {
    return (
      <>
        <span>{t('filesUnread')}</span>
        <Button
          variant="ghost"
          appearance="link"
          tone="accent"
          flush
          size="3xs"
          onClick={() => setAttempt(attempt + 1)}
        >
          {t('readAgain')}
        </Button>
      </>
    )
  }
  const ready = (slots ?? []).filter(
    (slot) => (slot.format === 'pdf' || slot.format === 'pptx') &&
      outputs.includes(slot.format) && slot.state === 'ready' && slot.output_ref !== null
  )
  return (
    <>
      {ready.map((slot) => (
        <Button
          variant="ghost"
          appearance="link"
          tone="accent"
          flush
          size="3xs"
          key={slot.format}
          disabled={busy !== null}
          data-work-el="presentation-download"
          data-format={slot.format}
          onClick={() => {
            setBusy(slot.format)
            setDownloadFailed(false)
            downloadArtifactOutput(slot.output_ref!, slot.format)
              .catch(() => setDownloadFailed(true))
              .finally(() => setBusy(null))
          }}
        >
          {t('download', { format: slot.format.toUpperCase() })}
        </Button>
      ))}
      {downloadFailed ? <span role="alert">{t('downloadFailed')}</span> : null}
    </>
  )
}

/**
 * The status line. Absent while nothing is known to show: no job, no refused start, no failed
 * read. `allowActions: false` draws the state without stop / try again (a recording the viewer
 * may look at but not process).
 */
export function WorkAudioPresentationStatus({
  presentation,
  lineClassName,
  allowActions = true,
}: {
  presentation: AudioPresentationState
  lineClassName: string
  allowActions?: boolean
}) {
  const t = useTranslations('work.presentation')
  const providerT = useTranslations('chat.notice')
  const providerFailure = readProviderFailure(presentation.job?.error)
  const retryProviderFailure = readProviderFailure(presentation.job?.retry?.error)
  const formatter = useFormatter()
  const { job, readFailed, pending, actionError, transcriptChoice } = presentation

  const time = (value: string): string | null => {
    const date = new Date(value)
    return Number.isNaN(date.getTime())
      ? null
      : formatDisplayStamp(null, date, undefined, { style: STAMP.clock, plain: true })
  }
  const running = audioPresentationIsRunning(job)
  const finished = job?.status === 'done' || job?.status === 'partial'
  // The template's name for the quiet line; its key stands in until (or if never) it is read.
  const choices = useAudioPresentationTemplateChoices(Boolean(finished && job?.template))
  const templateName =
    choices?.templates.find((template) => template.key === job?.template?.key)?.name ??
    job?.template?.key ??
    null
  if (!presentation.loaded) return null

  const startedAt = job ? new Date(job.started_at ?? job.created_at).getTime() : NaN
  const minutes = Number.isFinite(startedAt) ? Math.floor((Date.now() - startedAt) / 60_000) : 0

  const retryOutputs = job
    ? job.outputs_requested ?? job.outputs.filter(
        (format): format is 'pptx' | 'pdf' => format === 'pptx' || format === 'pdf'
      )
    : undefined

  const stateLine = job ? (
    <p
      className={lineClassName}
      role="status"
      data-work-el="presentation-state"
      data-status={job.status}
    >
      {running ? (
        <Spinner decorative size="xs" />
      ) : null}
      <span>
        {running ? runningLine(t, job, time) : job.status === 'failed' && providerFailure ? providerT('providerFailed', providerFailure) : finishedLine(t, job)}
        {running && minutes >= 1 ? ` · ${t('since', { minutes })}` : ''}
      </span>
      {(job.status === 'done' || job.status === 'partial') && job.artifact ? (
        <PresentationDownloads
          revisionRef={job.artifact.revision_ref}
          outputs={job.outputs}
          t={t}
        />
      ) : null}
      {allowActions && running ? (
        <Button
          variant="ghost"
          appearance="link"
          tone="accent"
          flush
          size="3xs"
          disabled={pending !== null}
          data-work-el="presentation-cancel"
          onClick={() => void presentation.cancel()}
        >
          {t('cancel')}
        </Button>
      ) : null}
      {allowActions && (job.status === 'failed' || job.status === 'partial') ? (
        <Button
          variant="ghost"
          appearance="link"
          tone="accent"
          flush
          size="3xs"
          disabled={pending !== null}
          data-work-el="presentation-retry"
          onClick={() => void presentation.start(
            job.template?.key ?? null, retryOutputs?.length ? retryOutputs : undefined
          )}
        >
          {t('retry')}
        </Button>
      ) : null}
      {allowActions && job.status === 'cancelled' ? (
        <Button
          variant="ghost"
          appearance="link"
          tone="accent"
          flush
          size="3xs"
          disabled={pending !== null}
          data-work-el="presentation-retry"
          onClick={() => void presentation.start(
            job.template?.key ?? null, retryOutputs?.length ? retryOutputs : undefined
          )}
        >
          {t('again')}
        </Button>
      ) : null}
    </p>
  ) : null

  return (
    <>
      {job?.retry ? (
        <p className={lineClassName} role="status" data-work-el="presentation-retry-history">
          {t('retryFailure', { reason: retryProviderFailure ? providerT('providerFailed', retryProviderFailure) : t(`reasons.${FAILURE_REASON_KEYS[job.retry.error.reason_code ?? job.retry.error.code] ?? 'processing'}` as 'reasons.providerKey') })}
          {' '}{t(running ? 'automaticRetrying' : finished ? 'automaticRetried' : job.status === 'cancelled' ? 'automaticRetryCancelled' : 'automaticRetryFailed')}
          {job.retry.strategy === 'condense' ? ` ${t('retryCondensing')}` : ''}
        </p>
      ) : null}
      {stateLine}
      {job && (job.retry || job.status === 'failed') ? (
        <Accordion
          type="single"
          collapsible
          variant="plain"
          data-work-el="presentation-failure-details"
        >
          <AccordionItem value="details">
            <AccordionTrigger>{t('failureDetails')}</AccordionTrigger>
            <AccordionContent>
              {[job.retry?.error, job.status === 'failed' ? job.error : null].filter(Boolean).map((error, index) => (
                <p key={index} className={lineClassName}>{[error?.code, error?.message, error?.details?.message, ...diagnosticCause(error?.details?.cause)]
                  .filter((value) => typeof value === 'string' && value).join(': ')}</p>
              ))}
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      ) : null}
      {job?.output_capability?.reason === 'NATIVE_TEMPLATE_PPTX_ONLY' ? (
        <p className={lineClassName} data-work-el="presentation-native-pptx-only">
          {t('nativePptxOnly')}
        </p>
      ) : null}
      {/* The quiet line the chat card has under a deck: which template, and where the
          transcript is. */}
      {finished && job && (job.template || job.transcript_asset_id) ? (
        <p className={lineClassName} data-work-el="presentation-details">
          {job.template && templateName ? (
            <span>{t('usedTemplate', { name: templateName, version: job.template.version })}</span>
          ) : null}
          {job.transcript_asset_id ? (
            <Button variant="ghost" appearance="link" tone="accent" flush size="3xs" asChild>
              <Link
                href={`/dam?asset=${encodeURIComponent(job.transcript_asset_id)}`}
                data-work-el="presentation-transcript"
              >
                {t('openTranscript')}
              </Link>
            </Button>
          ) : null}
        </p>
      ) : null}
      {job?.effective ? (
        <p className={lineClassName} data-work-el="presentation-transcript-effective">
          {t('effectiveTranscriptDecision', {
            mode: t(`transcriptMode.${job.effective.existing_transcript_mode}`),
            choice: job.effective.transcript_choice
              ? t(`transcriptChoice.${job.effective.transcript_choice}`)
              : t('transcriptChoice.none'),
            check: t(`transcriptCheck.${job.effective.transcript_check_status}`),
          })}
        </p>
      ) : null}
      {job?.transcript_reused_from ? (
        <p className={lineClassName} data-work-el="presentation-transcript-source">
          {t('transcriptSource', {
            name: job.transcript_reused_from.name,
            model: job.transcript_reused_from.model || t('unknownModel'),
            date: job.transcript_reused_from.uploaded_at
              ? formatter.dateTime(new Date(job.transcript_reused_from.uploaded_at), {
                  dateStyle: 'medium',
                })
              : t('unknownDate'),
          })}
        </p>
      ) : null}
      {readFailed ? (
        <p className={lineClassName} role="alert" data-work-el="presentation-read-failed">
          <span>{t('readFailed')}</span>
          {running ? null : (
            <Button
              variant="ghost"
              appearance="link"
              tone="accent"
              flush
              size="3xs"
              onClick={presentation.retryRead}
            >
              {t('readAgain')}
            </Button>
          )}
        </p>
      ) : null}
      {actionError ? (
        <p className={lineClassName} role="alert" data-work-el="presentation-error">
          {presentationStartError(t, actionError)}
        </p>
      ) : null}
      {allowActions && transcriptChoice ? (
        <div className={lineClassName} role="group" data-work-el="presentation-transcript-choice">
          <span>
            {t('existingTranscriptQuestion', {
              name: transcriptChoice.name,
              availableSince: transcriptChoice.available_since
                ? (time(transcriptChoice.available_since) ?? transcriptChoice.available_since)
                : t('unknownDate'),
              model: transcriptChoice.model || t('unknownModel'),
            })}
          </span>
          <Button
            variant="ghost"
            appearance="link"
            tone="accent"
            flush
            size="3xs"
            disabled={pending !== null}
            onClick={() => void presentation.chooseTranscript('reuse')}
          >
            {t('reuseTranscript')}
          </Button>
          <Button
            variant="ghost"
            appearance="link"
            tone="accent"
            flush
            size="3xs"
            disabled={pending !== null}
            onClick={() => void presentation.chooseTranscript('fresh')}
          >
            {t('transcribeAgain')}
          </Button>
        </div>
      ) : null}
    </>
  )
}

/**
 * The template choice of the action. Absent unless the workspace has more than one template to
 * choose from; the workspace default is preselected and applies when nothing is chosen.
 */
export function WorkAudioPresentationTemplate({
  choices,
  value,
  onChange,
  className,
}: {
  choices: AudioPresentationTemplateChoices | null
  value: string | null
  onChange(key: string): void
  className?: string
}) {
  const t = useTranslations('work.presentation')
  if (!choices || choices.templates.length < 2) return null
  const selected =
    value && choices.templates.some((template) => template.key === value)
      ? value
      : choices.templates.some((template) => template.key === choices.default_template)
        ? choices.default_template
        : choices.templates[0]!.key
  return (
    <Select className={className} value={selected} onValueChange={onChange}>
      <SelectTrigger size="sm" aria-label={t('templateLabel')} data-work-el="presentation-template">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {choices.templates.map((template) => (
          <SelectItem key={template.key} value={template.key}>
            {template.key === choices.default_template
              ? t('templateDefault', { name: template.name })
              : template.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
