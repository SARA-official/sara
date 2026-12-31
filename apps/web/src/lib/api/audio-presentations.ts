import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

/**
 * Jobs of the process "Audio → Präsentation" (`apps/core/src/routes/audio-presentations.ts`).
 * The types mirror `AudioPresentationJobView` of
 * `apps/core/src/services/audio-presentation/AudioPresentationService.ts`; only the fields a
 * surface reads are listed.
 */
export type AudioPresentationJobStatus =
  | 'queued'
  | 'transcribing'
  | 'outlining'
  | 'rendering'
  | 'done'
  | 'partial'
  | 'failed'
  | 'cancelled'

export interface AudioPresentationMissingRange {
  from_seconds: number
  to_seconds: number
  reason?: string
}

/**
 * What a running job is doing inside its status (`audioPresentationJob.ts`,
 * `AudioPresentationPhase`). Finer than `status`: the outline stage alone is five of these, and a
 * queued or finished job reports none of them (`phase` is null).
 */
export type AudioPresentationJobPhase =
  | 'preparing'
  | 'transcribing'
  | 'summarising'
  | 'extracting'
  | 'outlining'
  | 'checking'
  | 'fitting'
  | 'rendering'

/** Getting a long recording ready: download, then one pass that finds pauses, then the cut. */
export interface AudioPresentationPreparation {
  step: 'download' | 'analyse' | 'split' | 'ready'
  downloaded_bytes: number | null
  total_bytes: number | null
  /** Milliseconds each finished step took — the only per-step timing the job view carries. */
  elapsed_ms: { download?: number; analyse?: number; split?: number }
}

export interface AudioPresentationJob {
  job_id: string
  asset_id: string | null
  /** Legacy audio projections omit this; pasted text is the only source without an asset id. */
  source_kind?: 'audio' | 'text' | 'document' | null
  status: AudioPresentationJobStatus
  /** What the job is doing inside its status; null when the status says it all. */
  phase?: AudioPresentationJobPhase | null
  /** Progress of getting a long recording ready, before the first piece is transcribed. */
  preparation?: AudioPresentationPreparation | null
  progress: { segments_done: number; segments_total: number; percent: number | null }
  created_at: string
  started_at: string | null
  finished_at: string | null
  updated_at: string
  origin: { kind: string; conversation_id?: string | null; task_id?: string | null }
  recording: { name: string; is_work_capture: boolean }
  title: string | null
  template: { key: string; version: number; pin: string }
  outputs: Array<'pdf' | 'pptx'>
  outputs_requested?: Array<'pdf' | 'pptx'>
  output_capability?: { formats: Array<'pdf' | 'pptx'>; reason: 'NATIVE_TEMPLATE_PPTX_ONLY' }
  artifact_id: string | null
  artifact: { artifact_ref: string; revision_ref: string; operation_ref: string | null } | null
  transcript_asset_id: string | null
  transcript: {
    status: 'complete' | 'partial'
    language: string | null
    duration_seconds: number | null
    reused: boolean
  } | null
  effective?: {
    output_capability?: { formats: Array<'pdf' | 'pptx'>; reason: 'NATIVE_TEMPLATE_PPTX_ONLY' }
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
  missing_ranges: AudioPresentationMissingRange[]
  /** Waiting for the AI budget; the job continues by itself at `until`. */
  hold: { reason: string; since: string; until: string } | null
  waiting_for_slot: boolean
  warnings: Array<{ code: string; message: string }>
  retry?: {
    attempt: 1
    failed_at: string
    strategy: 'unchanged' | 'condense'
    error: { code: string; reason_code?: string; message: string; message_de?: string | null; details?: Record<string, unknown> }
  } | null
  error: { code: string; message: string; message_de?: string | null; details?: Record<string, unknown> | null } | null
  limits?: {
    stalled_after_minutes: number
    max_attempts: number
    max_parallel_jobs_per_worker: number
  }
}

export interface AudioPresentationStartInput {
  asset_id: string
  transcript?: 'reuse' | 'fresh'
  template?: string
  outputs?: Array<'pptx' | 'pdf'>
  title?: string
  language?: string
  focus?: string
  origin:
    | { kind: 'chat'; conversation_id: string }
    | { kind: 'task'; task_id: string }
    | { kind: 'work_capture'; capture_id: string }
    | { kind: 'api' }
}

export interface AudioPresentationStartResult {
  job_id: string
  status: AudioPresentationJobStatus
  already_running: boolean
  job: AudioPresentationJob
}

export interface AudioPresentationNeedsChoiceResult {
  status: 'needs_choice'
  asset_id: string
  transcript: { asset_id: string; name: string; available_since: string; model: string }
  options: Array<{ id: 'reuse' | 'fresh'; label: string }>
  question: string
}

export type AudioPresentationStartResponse =
  | AudioPresentationStartResult
  | AudioPresentationNeedsChoiceResult

export const AUDIO_PRESENTATION_TERMINAL_STATUSES: readonly AudioPresentationJobStatus[] = [
  'done',
  'partial',
  'failed',
  'cancelled',
]

export function isAudioPresentationJobFinished(job: Pick<AudioPresentationJob, 'status'>): boolean {
  return AUDIO_PRESENTATION_TERMINAL_STATUSES.includes(job.status)
}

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

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: { ...(await getAuthHeaders()), ...(init.headers ?? {}) },
  })
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (!response.ok) {
    throw new AudioPresentationApiError(
      typeof body?.error === 'string' ? body.error : `${response.status} ${response.statusText}`,
      response.status,
      typeof body?.code === 'string' ? body.code : null
    )
  }
  return body as T
}

export const audioPresentationsApi = {
  start(input: AudioPresentationStartInput): Promise<AudioPresentationStartResponse> {
    return request('/api/audio-presentations', { method: 'POST', body: JSON.stringify(input) })
  },
  get(jobId: string): Promise<AudioPresentationJob> {
    return request(`/api/audio-presentations/${encodeURIComponent(jobId)}`)
  },
  cancel(jobId: string): Promise<AudioPresentationJob> {
    return request(`/api/audio-presentations/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    })
  },
  /** The caller's jobs for one recording, newest first as Core answers them. */
  listForAsset(assetId: string): Promise<{ jobs: AudioPresentationJob[]; limit: number }> {
    return request(`/api/audio-presentations?asset_id=${encodeURIComponent(assetId)}`)
  },
  /** All presentation jobs started in a conversation, across audio, pasted text and documents. */
  listForConversation(conversationId: string): Promise<{ jobs: AudioPresentationJob[] }> {
    return request(`/api/audio-presentations?conversation_id=${encodeURIComponent(conversationId)}`)
  },
}
