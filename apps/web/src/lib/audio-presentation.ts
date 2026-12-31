'use client'

/**
 * Data binding for "Präsentation erstellen" on a recording that is already an ASSET.
 *
 * One job per recording and person exists on the server (`/api/audio-presentations`); this module
 * starts it, reads it back after a reload (`GET /api/audio-presentations?asset_id=`), follows it
 * while it runs and stops it. Nothing about the job is kept in the browser: the status line is what
 * the server says.
 *
 * The start body is an asset reference plus the ORIGIN the job was started from
 * (`{ assetId, template?, origin }`) — never a Work capture. A surface whose recording is bound to
 * something else (a Work capture slot, which starts through the capture's own `make_presentation`
 * action) wraps this module instead of forking it: `features/work/work-audio-presentation.ts`.
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

/** The job read model of Core (`AudioPresentationJobView`), the fields these surfaces show. */
export interface AudioPresentationJob {
  job_id: string
  asset_id: string
  status:
    | 'queued'
    | 'transcribing'
    | 'outlining'
    | 'rendering'
    | 'done'
    | 'partial'
    | 'failed'
    | 'cancelled'
  progress: { segments_done: number; segments_total: number; percent: number | null }
  created_at: string
  started_at: string | null
  finished_at: string | null
  title: string | null
  template: { key: string; version: number; pin: string } | null
  outputs: string[]
  outputs_requested?: Array<'pptx' | 'pdf'>
  output_capability?: { formats: Array<'pptx' | 'pdf'>; reason: 'NATIVE_TEMPLATE_PPTX_ONLY' }
  artifact: { artifact_ref: string; revision_ref: string; operation_ref: string | null } | null
  /** The transcript as its own file in the DAM, when the run stored one. */
  transcript_asset_id: string | null
  effective?: {
    existing_transcript_mode: 'ask' | 'reuse' | 'fresh'
    transcript_choice: 'reuse' | 'fresh' | null
    transcript_check_status: 'checked' | 'unavailable'
  } | null
  transcript_reused_from?: {
    asset_id: string
    name: string
    uploaded_at: string
    model: string
  } | null
  missing_ranges: { from_seconds: number; to_seconds: number; reason: string }[]
  hold: { reason: string; since: string; until: string } | null
  waiting_for_slot: boolean
  warnings: { code: string; message: string }[]
  /** What the run did not finish, each named by Core in German; absent or empty when nothing is. */
  incomplete?: { code: string; message: string }[]
  /** `message_de` is Core's own German reason, and the more complete of the two sentences. */
  retry?: import('./api/audio-presentations').AudioPresentationJob['retry']
  error: { code: string; message: string; message_de?: string | null; details?: Record<string, unknown> | null } | null
}

export interface AudioPresentationTemplateChoices {
  default_template: string
  templates: {
    key: string
    name: string
    version: number
    keywords?: string[]
    kind?: 'data' | 'master' | 'native'
    outputs?: Array<'pdf' | 'pptx'>
  }[]
}

/** A refused request, with the server's code (`ASSET_PROCESSING_NOT_AUTHORIZED`, …). */
export class AudioPresentationApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null
  ) {
    super(message)
    this.name = 'AudioPresentationApiError'
  }
}

export interface ExistingTranscriptChoice {
  asset_id: string
  name: string
  available_since: string
  model: string
}

export class AudioPresentationNeedsTranscriptChoice extends Error {
  constructor(readonly transcript: ExistingTranscriptChoice) {
    super('An existing transcript needs a choice.')
    this.name = 'AudioPresentationNeedsTranscriptChoice'
  }
}

const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'transcribing',
  'outlining',
  'rendering',
])
const KNOWN_STATUSES: ReadonlySet<string> = new Set([
  ...ACTIVE_STATUSES,
  'done',
  'partial',
  'failed',
  'cancelled',
])

export function audioPresentationIsRunning(job: AudioPresentationJob | null | undefined): boolean {
  return Boolean(job && ACTIVE_STATUSES.has(job.status))
}

/** How often a running job is read again. The job itself reports every 20 s at the latest. */
export const AUDIO_PRESENTATION_POLL_MS = 4_000

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** Reads one job; a shape this build cannot show (no id, unknown status) is `null`, not a guess. */
export function parseAudioPresentationJob(raw: unknown): AudioPresentationJob | null {
  const job = record(raw)
  const id = text(job?.job_id)
  const assetId = text(job?.asset_id)
  const status = text(job?.status)
  if (!job || !id || !assetId || !status || !KNOWN_STATUSES.has(status)) return null
  const progress = record(job.progress)
  const template = record(job.template)
  const artifact = record(job.artifact)
  const hold = record(job.hold)
  const error = record(job.error)
  const retry = record(job.retry)
  const retryError = record(retry?.error)
  const effectiveRaw = record(job.effective)
  const reusedFromRaw = record(job.transcript_reused_from)
  return {
    retry: retry?.attempt === 1 && text(retry.failed_at) && retryError && text(retryError.code)
      ? { attempt: 1, failed_at: text(retry.failed_at)!,
          strategy: retry.strategy === 'condense' ? 'condense' : 'unchanged',
          error: { code: text(retryError.code)!, message: text(retryError.message) ?? '',
            message_de: text(retryError.message_de), details: record(retryError.details) ?? undefined,
            ...(text(retryError.reason_code) ? { reason_code: text(retryError.reason_code)! } : {}) } }
      : null,
    job_id: id,
    asset_id: assetId,
    status: status as AudioPresentationJob['status'],
    progress: {
      segments_done: count(progress?.segments_done),
      segments_total: count(progress?.segments_total),
      percent: typeof progress?.percent === 'number' ? progress.percent : null,
    },
    created_at: text(job.created_at) ?? '',
    started_at: text(job.started_at),
    finished_at: text(job.finished_at),
    title: text(job.title),
    template:
      template && text(template.key)
        ? {
            key: text(template.key)!,
            version: count(template.version),
            pin: text(template.pin) ?? '',
          }
        : null,
    outputs: Array.isArray(job.outputs)
      ? job.outputs.filter((value): value is string => typeof value === 'string')
      : [],
    ...(Array.isArray(job.outputs_requested) ? {
      outputs_requested: job.outputs_requested.filter((value): value is 'pptx' | 'pdf' => value === 'pptx' || value === 'pdf'),
    } : {}),
    ...(record(job.output_capability)?.reason === 'NATIVE_TEMPLATE_PPTX_ONLY' ? {
      output_capability: { formats: ['pptx' as const], reason: 'NATIVE_TEMPLATE_PPTX_ONLY' as const },
    } : {}),
    artifact:
      artifact && text(artifact.artifact_ref) && text(artifact.revision_ref)
        ? {
            artifact_ref: text(artifact.artifact_ref)!,
            revision_ref: text(artifact.revision_ref)!,
            operation_ref: text(artifact.operation_ref),
          }
        : null,
    transcript_asset_id: text(job.transcript_asset_id),
    effective:
      effectiveRaw &&
      ['ask', 'reuse', 'fresh'].includes(String(effectiveRaw.existing_transcript_mode)) &&
      ['checked', 'unavailable'].includes(String(effectiveRaw.transcript_check_status))
        ? {
            existing_transcript_mode: effectiveRaw.existing_transcript_mode as
              | 'ask'
              | 'reuse'
              | 'fresh',
            transcript_choice:
              effectiveRaw.transcript_choice === 'reuse' ||
              effectiveRaw.transcript_choice === 'fresh'
                ? effectiveRaw.transcript_choice
                : null,
            transcript_check_status: effectiveRaw.transcript_check_status as
              | 'checked'
              | 'unavailable',
          }
        : null,
    transcript_reused_from:
      reusedFromRaw && text(reusedFromRaw.asset_id) && text(reusedFromRaw.name)
        ? {
            asset_id: text(reusedFromRaw.asset_id)!,
            name: text(reusedFromRaw.name)!,
            uploaded_at: text(reusedFromRaw.uploaded_at) ?? '',
            model: text(reusedFromRaw.model) ?? '',
          }
        : null,
    missing_ranges: Array.isArray(job.missing_ranges)
      ? job.missing_ranges.flatMap((value) => {
          const range = record(value)
          return range &&
            typeof range.from_seconds === 'number' &&
            typeof range.to_seconds === 'number'
            ? [
                {
                  from_seconds: range.from_seconds,
                  to_seconds: range.to_seconds,
                  reason: text(range.reason) ?? '',
                },
              ]
            : []
        })
      : [],
    hold:
      hold && text(hold.until)
        ? {
            reason: text(hold.reason) ?? '',
            since: text(hold.since) ?? '',
            until: text(hold.until)!,
          }
        : null,
    waiting_for_slot: job.waiting_for_slot === true,
    warnings: Array.isArray(job.warnings)
      ? job.warnings.flatMap((value) => {
          const warning = record(value)
          return warning && text(warning.code)
            ? [{ code: text(warning.code)!, message: text(warning.message) ?? '' }]
            : []
        })
      : [],
    incomplete: Array.isArray(job.incomplete)
      ? job.incomplete.flatMap((value) => {
          const entry = record(value)
          return entry && text(entry.code)
            ? [{ code: text(entry.code)!, message: text(entry.message) ?? '' }]
            : []
        })
      : [],
    error:
      error && text(error.code)
        ? {
            code: text(error.code)!,
            message: text(error.message) ?? '',
            message_de: text(error.message_de), details: record(error.details),
          }
        : null,
  }
}

/** Both error envelopes in use: `{ error, code }` (job routes) and `{ error: { code, message } }`. */
function readFailure(payload: unknown, status: number): AudioPresentationApiError {
  const body = record(payload)
  const nested = record(body?.error)
  const code = text(body?.code) ?? text(nested?.code)
  const message =
    text(nested?.message) ??
    (typeof body?.error === 'string' ? body.error : null) ??
    `Audio presentation request failed (${status}).`
  return new AudioPresentationApiError(message, status, code)
}

/**
 * One authenticated call to the presentation routes, answering the parsed body. Exported for a
 * wrapper that starts through a different endpoint (a Work capture's own action) and must read the
 * job exactly the same way.
 */
export async function audioPresentationRequest(path: string, init?: RequestInit): Promise<unknown> {
  const headers = {
    ...(await getAuthHeaders()),
    ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
  }
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers,
    cache: 'no-store',
  })
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) throw readFailure(payload, response.status)
  return payload
}

/**
 * Where the job was started from. Core stores it in the job and uses it for the notification's
 * link; `dam` is a recording picked in the DAM itself, so its link is the asset.
 */
export type AudioPresentationStartOrigin =
  | { kind: 'chat'; conversationId: string }
  | { kind: 'task'; taskId: string }
  | { kind: 'work_capture'; captureId: string }
  | { kind: 'dam' }
  | { kind: 'api' }

/** The origin as Core's start schema names its fields. */
export function audioPresentationOriginBody(
  origin: AudioPresentationStartOrigin
): Record<string, string> {
  if (origin.kind === 'chat') return { kind: 'chat', conversation_id: origin.conversationId }
  if (origin.kind === 'task') return { kind: 'task', task_id: origin.taskId }
  if (origin.kind === 'work_capture') return { kind: 'work_capture', capture_id: origin.captureId }
  return { kind: origin.kind }
}

export interface AudioPresentationStartBody {
  assetId: string
  template?: string | null
  outputs?: Array<'pptx' | 'pdf'>
  transcript?: 'reuse' | 'fresh'
  origin: AudioPresentationStartOrigin
}

export async function listAudioPresentationJobs(assetId: string): Promise<AudioPresentationJob[]> {
  const payload = record(
    await audioPresentationRequest(
      `/api/audio-presentations?asset_id=${encodeURIComponent(assetId)}`
    )
  )
  const jobs = Array.isArray(payload?.jobs) ? payload.jobs : []
  return jobs.flatMap((raw) => {
    const job = parseAudioPresentationJob(raw)
    return job ? [job] : []
  })
}

export async function getAudioPresentationJob(jobId: string): Promise<AudioPresentationJob> {
  const job = parseAudioPresentationJob(
    await audioPresentationRequest(`/api/audio-presentations/${encodeURIComponent(jobId)}`)
  )
  if (!job) throw new AudioPresentationApiError('The job could not be read.', 502, null)
  return job
}

export async function cancelAudioPresentationJob(jobId: string): Promise<AudioPresentationJob> {
  const job = parseAudioPresentationJob(
    await audioPresentationRequest(`/api/audio-presentations/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
    })
  )
  if (!job) throw new AudioPresentationApiError('The job could not be read.', 502, null)
  return job
}

/**
 * Starts the job for an ASSET through the job endpoint. Nothing but the finished presentation is
 * written anywhere: the origin only says where the job was started from and where its notification
 * leads.
 */
export async function startAudioPresentationJob(
  input: AudioPresentationStartBody
): Promise<AudioPresentationJob> {
  const template = input.template?.trim() || undefined
  const payload = record(
    await audioPresentationRequest('/api/audio-presentations', {
      method: 'POST',
      body: JSON.stringify({
        asset_id: input.assetId,
        ...(template ? { template } : {}),
        ...(input.outputs ? { outputs: input.outputs } : {}),
        ...(input.transcript ? { transcript: input.transcript } : {}),
        origin: audioPresentationOriginBody(input.origin),
      }),
    })
  )
  if (payload?.status === 'needs_choice') {
    const transcript = record(payload.transcript)
    if (text(transcript?.asset_id) && text(transcript?.name)) {
      throw new AudioPresentationNeedsTranscriptChoice({
        asset_id: text(transcript.asset_id)!,
        name: text(transcript.name)!,
        available_since: text(transcript.available_since) ?? '',
        model: text(transcript.model) ?? '',
      })
    }
    throw new AudioPresentationApiError('The transcript choice could not be read.', 502, null)
  }
  const job = parseAudioPresentationJob(payload?.job)
  if (!job) throw new AudioPresentationApiError('The job could not be read.', 502, null)
  return job
}

let templateChoices: Promise<AudioPresentationTemplateChoices> | null = null

/** The templates of this workspace, read once per page; a failed read is asked again. */
export function getAudioPresentationTemplateChoices(): Promise<AudioPresentationTemplateChoices> {
  templateChoices ??= audioPresentationRequest('/api/audio-presentations/templates')
    .then((payload) => {
      const body = record(payload)
      const templates = Array.isArray(body?.templates) ? body.templates : []
      return {
        default_template: text(body?.default_template) ?? '',
        templates: templates.flatMap((value) => {
          const template = record(value)
          const key = text(template?.key)
          return key
            ? [{
                key,
                name: text(template?.name) ?? key,
                version: count(template?.version),
                keywords: Array.isArray(template?.keywords)
                  ? template.keywords.filter((value): value is string => typeof value === 'string')
                  : [],
                ...(template?.kind === 'data' || template?.kind === 'master' || template?.kind === 'native'
                  ? { kind: template.kind } : {}),
                ...(Array.isArray(template?.outputs) ? {
                  outputs: template.outputs.filter((value): value is 'pptx' | 'pdf' => value === 'pptx' || value === 'pdf'),
                } : {}),
              }]
            : []
        }),
      }
    })
    .catch((error) => {
      templateChoices = null
      throw error
    })
  return templateChoices
}

/**
 * Loads the choice only when asked (`enabled`): the list is needed when the action is opened,
 * not for every recording on the page. `null` while unknown; an empty list after a failed read,
 * in which case the workspace default applies and no choice is drawn.
 */
export function useAudioPresentationTemplateChoices(
  enabled: boolean
): AudioPresentationTemplateChoices | null {
  const [choices, setChoices] = useState<AudioPresentationTemplateChoices | null>(null)
  useEffect(() => {
    if (!enabled || choices) return
    let active = true
    getAudioPresentationTemplateChoices()
      .then((value) => {
        if (active) setChoices(value)
      })
      .catch(() => {
        if (active) setChoices({ default_template: '', templates: [] })
      })
    return () => {
      active = false
    }
  }, [enabled, choices])
  return choices
}

export interface AudioPresentationState {
  /** The newest job of this recording that this person started; `null` when there is none. */
  job: AudioPresentationJob | null
  /** The first read has answered (also when it failed). */
  loaded: boolean
  /** The jobs of this recording could not be read; the status is unknown, not "none". */
  readFailed: boolean
  /** A start or cancel request is on its way. */
  pending: 'start' | 'cancel' | null
  /** Code of the last refused start or cancel (`UNKNOWN` when the server named none). */
  actionError: string | null
  transcriptChoice: ExistingTranscriptChoice | null
  start(template?: string | null, outputs?: Array<'pptx' | 'pdf'>): Promise<void>
  chooseTranscript(choice: 'reuse' | 'fresh'): Promise<void>
  cancel(): Promise<void>
  retryRead(): void
}

/**
 * The presentation job of one recording: read, follow while it runs, start and stop. How the job is
 * started is the caller's (`startJob`), so a surface that starts through another endpoint shares
 * this state machine instead of writing a second one. `enabled: false` reads nothing (a recording
 * that cannot have a job, e.g. in the trash view).
 */
export function useAudioPresentationJob(
  assetId: string,
  startJob: (
    template?: string | null,
    transcript?: 'reuse' | 'fresh',
    outputs?: Array<'pptx' | 'pdf'>
  ) => Promise<AudioPresentationJob>,
  enabled = true
): AudioPresentationState {
  const [job, setJob] = useState<AudioPresentationJob | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [readFailed, setReadFailed] = useState(false)
  const [pending, setPending] = useState<'start' | 'cancel' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [transcriptChoice, setTranscriptChoice] = useState<ExistingTranscriptChoice | null>(null)
  const [transcriptChoiceAssetId, setTranscriptChoiceAssetId] = useState<string | null>(null)
  const templateRef = useRef<string | null>(null)
  const outputsRef = useRef<Array<'pptx' | 'pdf'> | undefined>(undefined)
  const [attempt, setAttempt] = useState(0)
  const startRef = useRef(startJob)
  startRef.current = startJob
  const assetIdRef = useRef(assetId)
  assetIdRef.current = assetId
  const actionSequenceRef = useRef(0)

  useEffect(() => {
    actionSequenceRef.current += 1
    templateRef.current = null
    outputsRef.current = undefined
    setPending(null)
    setActionError(null)
    setTranscriptChoice(null)
    setTranscriptChoiceAssetId(null)
  }, [assetId])

  useEffect(() => {
    if (!enabled) return
    let active = true
    setReadFailed(false)
    listAudioPresentationJobs(assetId)
      .then((jobs) => {
        if (!active) return
        setJob(jobs[0] ?? null)
        setLoaded(true)
      })
      .catch(() => {
        if (!active) return
        setReadFailed(true)
        setLoaded(true)
      })
    return () => {
      active = false
    }
  }, [assetId, enabled, attempt])

  const running = audioPresentationIsRunning(job)
  const jobId = job?.job_id ?? null
  useEffect(() => {
    if (!running || !jobId) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = () => {
      timer = setTimeout(() => {
        getAudioPresentationJob(jobId)
          .then((next) => {
            if (!active) return
            setReadFailed(false)
            setJob(next)
            if (audioPresentationIsRunning(next)) tick()
          })
          .catch(() => {
            // A missed read is not an outcome: keep the last known state and ask again.
            if (!active) return
            setReadFailed(true)
            tick()
          })
      }, AUDIO_PRESENTATION_POLL_MS)
    }
    tick()
    return () => {
      active = false
      if (timer) clearTimeout(timer)
    }
  }, [running, jobId])

  const startWithChoice = useCallback(
    async (template?: string | null, transcript?: 'reuse' | 'fresh', outputs?: Array<'pptx' | 'pdf'>) => {
      const requestAssetId = assetIdRef.current
      const actionSequence = ++actionSequenceRef.current
      setPending('start')
      setActionError(null)
      setTranscriptChoice(null)
      setTranscriptChoiceAssetId(null)
      templateRef.current = template ?? null
      outputsRef.current = outputs
      try {
        const nextJob = await startRef.current(template, transcript, outputs)
        if (assetIdRef.current !== requestAssetId || actionSequenceRef.current !== actionSequence)
          return
        setJob(nextJob)
        setReadFailed(false)
        setLoaded(true)
      } catch (cause) {
        if (assetIdRef.current !== requestAssetId || actionSequenceRef.current !== actionSequence)
          return
        if (cause instanceof AudioPresentationNeedsTranscriptChoice) {
          setTranscriptChoice(cause.transcript)
          setTranscriptChoiceAssetId(requestAssetId)
        } else {
          setActionError(
            cause instanceof AudioPresentationApiError ? (cause.code ?? 'UNKNOWN') : 'UNKNOWN'
          )
        }
      } finally {
        if (assetIdRef.current === requestAssetId && actionSequenceRef.current === actionSequence) {
          setPending(null)
        }
      }
    },
    []
  )

  const start = useCallback(
    (template?: string | null, outputs?: Array<'pptx' | 'pdf'>) => startWithChoice(template, undefined, outputs),
    [startWithChoice]
  )
  const chooseTranscript = useCallback(
    (choice: 'reuse' | 'fresh') => startWithChoice(templateRef.current, choice, outputsRef.current),
    [startWithChoice]
  )

  const cancel = useCallback(async () => {
    if (!jobId) return
    setPending('cancel')
    setActionError(null)
    try {
      setJob(await cancelAudioPresentationJob(jobId))
    } catch (cause) {
      setActionError(
        cause instanceof AudioPresentationApiError ? (cause.code ?? 'UNKNOWN') : 'UNKNOWN'
      )
    } finally {
      setPending(null)
    }
  }, [jobId])

  const retryRead = useCallback(() => setAttempt((value) => value + 1), [])

  return {
    job,
    loaded,
    readFailed,
    pending,
    actionError,
    transcriptChoice: transcriptChoiceAssetId === assetId ? transcriptChoice : null,
    start,
    chooseTranscript,
    cancel,
    retryRead,
  }
}

/** The presentation job of one recording, started through the job endpoint with this origin. */
export function useAudioPresentation(
  assetId: string,
  origin: AudioPresentationStartOrigin,
  enabled = true
): AudioPresentationState {
  const originRef = useRef(origin)
  originRef.current = origin
  const startJob = useCallback(
    (template?: string | null, transcript?: 'reuse' | 'fresh', outputs?: Array<'pptx' | 'pdf'>) =>
      startAudioPresentationJob({ assetId, template, transcript, outputs, origin: originRef.current }),
    [assetId]
  )
  return useAudioPresentationJob(assetId, startJob, enabled)
}

/** `01:05` below an hour, `1:01:05` from an hour on. */
export function formatPresentationTimeMark(totalSeconds: number): string {
  const whole = Math.max(0, Math.floor(totalSeconds))
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor((whole % 3600) / 60)
  const seconds = whole % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

export function formatPresentationMissingRanges(
  ranges: AudioPresentationJob['missing_ranges']
): string {
  return ranges
    .map(
      (range) =>
        `${formatPresentationTimeMark(range.from_seconds)}–${formatPresentationTimeMark(range.to_seconds)}`
    )
    .join(', ')
}
