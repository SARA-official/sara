'use client'

import {
  Component,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'

import {
  Button,
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
  SaraIcon,
  Skeleton,
  Spinner,
} from '@/design-system'
import {
  AssetApiError,
  assetsAPI,
  type AssetDetail,
  type AssetListItem,
  type AssetVersionSummary,
} from '@/lib/api/assets'
import { getVoiceInputStatus, transcribeCaptureAudio, VoiceInputError } from '@/lib/api/voice-input'

import { WorkAudioPresentationStatus, WorkAudioPresentationTemplate } from './WorkAudioPresentation'
import {
  audioPresentationIsRunning,
  useAudioPresentation,
  useAudioPresentationTemplateChoices,
} from './work-audio-presentation'
import ui from './WorkUi.module.css'
import styles from './WorkCaptureMedia.module.css'

export interface CaptureMediaDraft {
  slotId: string
  file: File
  kind: 'file' | 'image' | 'voice'
  durationSeconds?: number
}
export interface CaptureMediaManifestSlot {
  slot_id: string
  kind: 'file' | 'image' | 'voice'
}
type CaptureAssetListItem = AssetListItem & {
  work_capture_slot_id?: string | null
  processing_authorized_at?: string | null
  media_transcript?: {
    asset_version_id: string
    provenance: 'voice_input.transcription'
    coverage: 'complete'
    empty: boolean
  } | null
  current_version_info:
    | (AssetVersionSummary & {
        metadata?: { capture_media?: { kind?: string; duration_seconds?: number | null } }
      })
    | null
}
type CaptureTextRow = {
  asset_version_id: string
  text_plain: string
  coverage_status?: string
  metadata_json?: Record<string, unknown> | null
}

const LEVEL_BARS = 14

function isCaptureVoiceMime(mime: string) {
  return mime.startsWith('audio/') || mime === 'video/webm' || mime === 'video/mp4'
}

/** 72 -> "1:12". Recording lengths are whole seconds; nothing is rounded up. */
export function formatClock(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`
}

/** Keeps both ends of a long file name so the extension stays readable. */
export function truncateMiddle(name: string, max = 30): string {
  if (name.length <= max) return name
  const tail = Math.min(10, Math.floor(max / 3))
  return `${name.slice(0, max - tail - 1)}…${name.slice(-tail)}`
}

export function createCaptureMediaDrafts(files: FileList | File[]): CaptureMediaDraft[] {
  return Array.from(files).map((file) => ({
    slotId: crypto.randomUUID(),
    file,
    kind: file.type.startsWith('image/')
      ? 'image'
      : isCaptureVoiceMime(file.type)
        ? 'voice'
        : 'file',
  }))
}

export type CaptureUploadState =
  | { state: 'uploading'; progress: number }
  | { state: 'done' }
  | { state: 'failed'; code: string | null; limitMb?: number | null }

/** The refusal of an audio file above the workspace's configured limit (Settings → Prozesse). */
export const AUDIO_UPLOAD_LIMIT_CODE = 'AUDIO_UPLOAD_FILE_SIZE_EXCEEDED'

/** The limit in MB the server named with that refusal; `null` when it named none. */
export function assetAudioLimitMb(cause: unknown): number | null {
  if (!(cause instanceof AssetApiError) || cause.code !== AUDIO_UPLOAD_LIMIT_CODE) return null
  const limit = cause.details?.limit_mb
  return typeof limit === 'number' && Number.isFinite(limit) ? limit : null
}

/** The limit of the upload that was refused for its size, among a capture's upload states. */
export function refusedAudioLimitMb(uploads: Record<string, CaptureUploadState>): number | null {
  for (const upload of Object.values(uploads)) {
    if (upload.state === 'failed' && upload.code === AUDIO_UPLOAD_LIMIT_CODE) {
      return upload.limitMb ?? null
    }
  }
  return null
}

/** "Audio files can be at most N MB …"; an unnamed limit reads "?", never a guessed number. */
export function audioLimitLine(t: WorkT, limitMb: number | null | undefined): string {
  return t('media.codes.audioTooLarge', {
    limit: typeof limitMb === 'number' ? String(limitMb) : '?',
  })
}

/** The stable reason code of a failed asset call, or `null` when the server named none. */
export function assetErrorCode(cause: unknown): string | null {
  return cause instanceof AssetApiError ? cause.code : null
}

/** "x of y uploads are running", when the server attached the numbers to its refusal. */
export function assetQuotaNumbers(cause: unknown): { current: number; maximum: number } | null {
  if (!(cause instanceof AssetApiError) || !cause.details) return null
  const candidates: unknown[] = [
    cause.details,
    cause.details.details,
    (cause.details.error as { details?: unknown } | undefined)?.details,
    cause.details.error,
  ]
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null) continue
    const { current, maximum } = candidate as { current?: unknown; maximum?: unknown }
    const { unit } = candidate as { unit?: unknown }
    // Only the concurrent-uploads limit reads as "x of y uploads are running".
    if (unit !== undefined && unit !== 'requests') continue
    if (typeof current === 'number' && typeof maximum === 'number') return { current, maximum }
  }
  return null
}

type MediaT = (key: string) => string

/** One calm line per reason class; unknown codes fall back to the neutral line. */
export function assetFailureLine(t: MediaT, code: string | null): string {
  if (code === 'UPLOAD_RESOURCE_QUOTA_EXCEEDED') return t('media.codes.quota')
  if (code === 'ASSET_FILE_NOT_READY') return t('media.codes.notReady')
  if (code === 'UPLOAD_PUBLIC_ORIGIN_UNAVAILABLE' || code?.startsWith('UPLOAD_STORAGE_')) {
    return t('media.codes.storage')
  }
  if (code?.startsWith('UPLOAD_FINALIZE_')) return t('media.codes.finalize')
  return t('media.failed')
}

/** PUT with real byte progress. Resolves on any outcome: finalize decides whether it arrived. */
function putWithProgress(url: string, file: File, onProgress: (fraction: number) => void) {
  return new Promise<void>((resolve) => {
    const request = new XMLHttpRequest()
    request.open('PUT', url)
    request.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
    request.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total)
    }
    request.onloadend = () => resolve()
    request.send(file)
  })
}

/**
 * Called only by the host's explicit Save action after its immutable manifest is persisted.
 * The bytes stay with the caller: a failed slot is retried with the same draft and slot id.
 */
export async function uploadWorkCaptureFiles(
  captureId: string,
  drafts: CaptureMediaDraft[],
  onProgress?: (slotId: string, state: CaptureUploadState) => void
) {
  const receipts: { slotId: string; asset: AssetDetail }[] = []
  const failures: {
    slotId: string
    file: File
    code: string | null
    quota: { current: number; maximum: number } | null
    limitMb: number | null
  }[] = []
  for (const draft of drafts) {
    onProgress?.(draft.slotId, { state: 'uploading', progress: 0 })
    try {
      const upload = await assetsAPI.initUpload({
        work_capture_id: captureId,
        work_capture_slot_id: draft.slotId,
        capture_duration_seconds: draft.durationSeconds,
        filename: draft.file.name,
        mime: draft.file.type || 'application/octet-stream',
        size: draft.file.size,
      })
      if (!upload.already_uploaded) {
        // The PUT can finish in storage even if its response is lost. Finalize checks the
        // authoritative object size and checksum, so its result decides whether upload succeeded.
        await putWithProgress(upload.signed_upload_url, draft.file, (progress) =>
          onProgress?.(draft.slotId, { state: 'uploading', progress })
        )
      }
      const asset = upload.already_uploaded
        ? await assetsAPI.getAsset(upload.asset_id)
        : await assetsAPI.finalizeUpload({
            asset_id: upload.asset_id,
            asset_version_id: upload.asset_version_id,
            actual_size: draft.file.size,
          })
      receipts.push({ slotId: draft.slotId, asset })
      onProgress?.(draft.slotId, { state: 'done' })
    } catch (cause) {
      const code = assetErrorCode(cause)
      const limitMb = assetAudioLimitMb(cause)
      failures.push({
        slotId: draft.slotId,
        file: draft.file,
        code,
        quota: assetQuotaNumbers(cause),
        limitMb,
      })
      onProgress?.(draft.slotId, { state: 'failed', code, limitMb })
      // A refused admission (quota) will refuse the next slot too; do not burn further attempts.
      if (code === 'UPLOAD_RESOURCE_QUOTA_EXCEEDED') break
    }
  }
  return {
    receipts,
    failures,
    complete: failures.length === 0 && receipts.length === drafts.length,
  }
}

/* Transcription of a recording the owner just made ------------------------------------------
 *
 * The voice contract transcribes a STORED capture asset only, so the earliest possible moment is
 * right after Save. The state lives outside React so the card that renders the saved recording
 * can show "being transcribed" although the request was started by the composer.
 */

/** One model's transcript retained by a live response or a historical comparison record. */
export interface TranscriptVariant {
  model: string
  status: 'ok' | 'failed'
  text: string
  latencyMs: number | null
  failureReason: string | null
}

/** Tolerant reader: unknown shapes and missing fields yield no variants, never an exception. */
export function readTranscriptVariants(value: unknown): TranscriptVariant[] {
  if (!Array.isArray(value)) return []
  const variants: TranscriptVariant[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const row = entry as Record<string, unknown>
    if (typeof row.model !== 'string' || !row.model) continue
    const failure =
      typeof row.failure === 'object' && row.failure !== null
        ? (row.failure as { reason?: unknown; code?: unknown })
        : null
    variants.push({
      model: row.model,
      status: row.status === 'failed' ? 'failed' : 'ok',
      text: typeof row.text === 'string' ? row.text : '',
      latencyMs: typeof row.latency_ms === 'number' ? row.latency_ms : null,
      failureReason:
        typeof failure?.reason === 'string'
          ? failure.reason
          : typeof failure?.code === 'string'
            ? failure.code
            : typeof row.failure_reason === 'string'
              ? row.failure_reason
              : null,
    })
  }
  return variants
}

/** "gemini-3.8-flash" -> "Gemini 3.8 Flash". */
export function modelLabel(model: string): string {
  return model
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/** Keeps one useful transcript from retired comparison records without deleting stored variants. */
export function selectDisplayedTranscriptVariant(
  variants: readonly TranscriptVariant[]
): TranscriptVariant | null {
  return (
    variants.find((variant) => variant.model === 'gemini-3.5-flash' && variant.status === 'ok') ??
    variants.find((variant) => variant.status === 'ok') ??
    variants[0] ??
    null
  )
}

type TranscriptionState =
  | { state: 'pending' }
  | {
      state: 'done'
      text: string
      saved: boolean
      model: string | null
      fallback: boolean
      variants: TranscriptVariant[]
    }
  | { state: 'unconfigured' }
  | { state: 'failed'; code: string | null; retryable: boolean; variants: TranscriptVariant[] }

const transcriptions = new Map<string, TranscriptionState>()
const transcriptionListeners = new Set<() => void>()

function setTranscription(assetId: string, next: TranscriptionState) {
  transcriptions.set(assetId, next)
  transcriptionListeners.forEach((listener) => listener())
}

function clearTranscription(assetId: string) {
  transcriptions.delete(assetId)
  transcriptionListeners.forEach((listener) => listener())
}

function subscribeTranscriptions(listener: () => void) {
  transcriptionListeners.add(listener)
  return () => {
    transcriptionListeners.delete(listener)
  }
}

let transcriptionVersion = 0
transcriptionListeners.add(() => {
  transcriptionVersion += 1
})

/** Changes whenever any transcription state changes; lets a list re-derive from the store. */
function useTranscriptionVersion(): number {
  return useSyncExternalStore(
    subscribeTranscriptions,
    () => transcriptionVersion,
    () => 0
  )
}

function useTranscription(assetId: string): TranscriptionState | undefined {
  return useSyncExternalStore(
    subscribeTranscriptions,
    () => transcriptions.get(assetId),
    () => undefined
  )
}

/**
 * Transcribes one stored recording with the workspace's voice-input model. One paid provider call
 * per invocation; it is never retried automatically.
 */
export async function transcribeStoredRecording(
  assetId: string,
  options: { authorize: boolean }
): Promise<void> {
  if (transcriptions.get(assetId)?.state === 'pending') return
  setTranscription(assetId, { state: 'pending' })
  try {
    const status = await getVoiceInputStatus()
    if (!status.ready) {
      setTranscription(assetId, { state: 'unconfigured' })
      return
    }
    if (options.authorize) await assetsAPI.authorizeWorkCaptureProcessing(assetId)
    setTranscription(assetId, { state: 'pending' })
    const result = await transcribeCaptureAudio(assetId)
    setTranscription(assetId, {
      state: 'done',
      text: result.text,
      saved: result.persisted?.coverage === 'complete',
      model: (result as { model_used?: string | null }).model_used ?? result.model ?? null,
      fallback: (result as { fallback_used?: boolean }).fallback_used === true,
      variants: readTranscriptVariants((result as { transcripts?: unknown }).transcripts),
    })
  } catch (cause) {
    if (cause instanceof VoiceInputError && cause.code === 'VOICE_INPUT_TRANSCRIPT_NOT_PERSISTED') {
      const recovered = cause.details?.transcription
      const text =
        recovered &&
        typeof recovered === 'object' &&
        'text' in recovered &&
        typeof recovered.text === 'string'
          ? recovered.text
          : null
      if (text !== null) {
        setTranscription(assetId, {
          state: 'done',
          text,
          saved: false,
          model: null,
          fallback: false,
          variants: [],
        })
        return
      }
    }
    const reason = cause instanceof VoiceInputError ? cause.details?.reason : undefined
    setTranscription(assetId, {
      state: 'failed',
      code: cause instanceof VoiceInputError ? cause.code : null,
      // Core names the two outcomes a second attempt cannot change.
      retryable: reason !== 'PROVIDER_REJECTED_REQUEST' && reason !== 'PROVIDER_EGRESS_REFUSED',
      // Core keeps per-model failures in older comparison responses.
      variants:
        cause instanceof VoiceInputError ? readTranscriptVariants(cause.details?.transcripts) : [],
    })
  }
}

/** Starts transcription for the recordings of one saved capture. Uploaded files are left alone. */
export function transcribeSavedRecordings(
  drafts: readonly CaptureMediaDraft[],
  receipts: readonly { slotId: string; asset: AssetDetail }[]
) {
  for (const draft of drafts) {
    if (draft.kind !== 'voice' || draft.durationSeconds === undefined) continue
    const receipt = receipts.find((entry) => entry.slotId === draft.slotId)
    if (receipt) void transcribeStoredRecording(receipt.asset.id, { authorize: true })
  }
}

type WorkT = ReturnType<typeof useTranslations<'work'>>

/** The reason one model did not deliver, as one calm sentence. Unknown reasons read generic. */
function variantFailure(t: WorkT, reason: string | null): string {
  switch (reason) {
    case 'PROVIDER_QUOTA_EXHAUSTED':
    case 'PROVIDER_BILLING_REQUIRED':
    case 'AI_BUDGET_EXCEEDED':
      return t('media.variantReasons.quota')
    case 'PROVIDER_RATE_LIMITED':
      return t('media.variantReasons.rateLimited')
    case 'PROVIDER_BUSY':
    case 'VOICE_PROVIDER_BUSY':
      return t('media.variantReasons.busy')
    case 'PROVIDER_TIMEOUT':
      return t('media.variantReasons.timeout')
    case 'PROVIDER_REJECTED_REQUEST':
      return t('media.variantReasons.rejected')
    case 'PROVIDER_CREDENTIAL_INVALID':
      return t('media.variantReasons.credential')
    default:
      return t('media.variantReasons.other')
  }
}

function transcriptionFailure(t: WorkT, code: string | null): string {
  switch (code) {
    case 'ASSET_AI_USAGE_DISABLED':
      return t('media.errors.ASSET_AI_USAGE_DISABLED')
    case 'ASSET_PROCESSING_NOT_AUTHORIZED':
      return t('media.errors.ASSET_PROCESSING_NOT_AUTHORIZED')
    case 'VOICE_INPUT_MODEL_NOT_CONFIGURED':
    case 'VOICE_INPUT_PROVIDER_KEY_MISSING':
      return t('media.voiceNotConfigured')
    case 'UNSUPPORTED_AUDIO_TYPE':
      return t('media.errors.UNSUPPORTED_AUDIO_TYPE')
    case 'AI_BUDGET_EXCEEDED':
      return t('media.errors.AI_BUDGET_EXCEEDED')
    case 'VOICE_INPUT_TRANSCRIPT_INCOMPLETE':
      return t('media.errors.VOICE_INPUT_TRANSCRIPT_INCOMPLETE')
    case 'ASSET_NOT_READY':
      return t('media.errors.ASSET_NOT_READY')
    case 'VOICE_PROVIDER_BUSY':
      return t('media.errors.VOICE_PROVIDER_BUSY')
    case 'VOICE_INPUT_PROVIDER_ERROR':
      return t('media.errors.VOICE_INPUT_PROVIDER_ERROR')
    default:
      return t('media.transcriptionFailed')
  }
}

/* A compact player: round play/pause, label, duration, a thin progress line. ---------------- */

function usePlayer(knownSeconds: number | undefined) {
  const audio = useRef<HTMLAudioElement | null>(null)
  const [playing, setPlaying] = useState(false)
  const [progress, setProgress] = useState(0)
  const [seconds, setSeconds] = useState<number | undefined>(knownSeconds)

  useEffect(() => setSeconds(knownSeconds), [knownSeconds])
  useEffect(
    () => () => {
      audio.current?.pause()
      audio.current = null
    },
    []
  )

  const attach = useCallback(
    (url: string) => {
      const element = new Audio(url)
      element.preload = 'metadata'
      element.onloadedmetadata = () => {
        if (knownSeconds === undefined && Number.isFinite(element.duration)) {
          setSeconds(Math.floor(element.duration))
        }
      }
      element.ontimeupdate = () => {
        const total = Number.isFinite(element.duration) ? element.duration : (knownSeconds ?? 0)
        setProgress(total > 0 ? Math.min(1, element.currentTime / total) : 0)
      }
      element.onended = () => {
        setPlaying(false)
        setProgress(0)
      }
      element.onpause = () => setPlaying(false)
      element.onplay = () => setPlaying(true)
      audio.current = element
      return element
    },
    [knownSeconds]
  )

  return { audio, attach, playing, progress, seconds }
}

function VoiceChip({
  label,
  seconds,
  playing,
  progress,
  busy,
  playLabel,
  pauseLabel,
  onToggle,
  trailing,
}: {
  label: string
  seconds: number | undefined
  playing: boolean
  progress: number
  busy?: boolean
  playLabel: string
  pauseLabel: string
  onToggle(): void
  trailing?: ReactNode
}) {
  return (
    <span className={styles.chip} data-kind="voice" data-work-el="voice-chip">
      <Button
        variant="neutral"
        size="2xs"
        shape="pill"
        iconOnly
        icon={playing ? 'status.paused' : 'action.present'}
        aria-label={playing ? pauseLabel : playLabel}
        title={playing ? pauseLabel : playLabel}
        loading={busy}
        onClick={onToggle}
      />
      <span className={styles.chipLabel}>{label}</span>
      {seconds !== undefined ? (
        <span className={styles.chipDuration}>{formatClock(seconds)}</span>
      ) : null}
      {trailing}
      <span className={styles.chipProgress} aria-hidden="true">
        <span style={{ width: `${Math.round(progress * 100)}%` }} />
      </span>
    </span>
  )
}

function DraftChip({
  draft,
  remove,
  disabled,
  upload,
  t,
}: {
  draft: CaptureMediaDraft
  remove(): void
  disabled?: boolean
  upload?: CaptureUploadState
  t: WorkT
}) {
  const isVoice = isCaptureVoiceMime(draft.file.type) && !draft.file.type.startsWith('video/mp4')
  const player = usePlayer(draft.durationSeconds)
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    if (!isVoice) return
    const next = URL.createObjectURL(draft.file)
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [draft.file, isVoice])

  const readableName =
    draft.kind === 'voice' && draft.durationSeconds !== undefined
      ? t('media.voiceNoteLabel')
      : draft.file.name
  // While the bytes travel the chip shows it; a failed upload keeps the draft for a retry.
  const uploadLine =
    upload?.state === 'uploading' ? (
      <span className={styles.chipProgress} data-upload="true" aria-hidden="true">
        <span style={{ width: `${Math.round(upload.progress * 100)}%` }} />
      </span>
    ) : null
  const removeButton =
    upload?.state === 'uploading' ? (
      <span
        className={styles.chipState}
        role="status"
        aria-label={t('media.uploading', { name: readableName })}
        title={t('media.uploading', { name: readableName })}
      >
        <Spinner decorative size="xs" />
      </span>
    ) : upload?.state === 'done' ? (
      <span
        className={styles.chipState}
        data-tone="done"
        role="status"
        aria-label={t('media.uploaded', { name: readableName })}
        title={t('media.uploaded', { name: readableName })}
      >
        <SaraIcon name="action.approve" size="xs" decorative />
      </span>
    ) : (
      <>
        {upload?.state === 'failed' ? (
          <span
            className={styles.chipFailed}
            role="alert"
            title={
              upload.code === AUDIO_UPLOAD_LIMIT_CODE
                ? audioLimitLine(t, upload.limitMb)
                : assetFailureLine(t as unknown as MediaT, upload.code)
            }
          >
            {t('media.uploadFailed')}
          </span>
        ) : null}
        <Button
          variant="ghost"
          size="3xs"
          iconOnly
          icon="action.close"
          disabled={disabled}
          onClick={remove}
          aria-label={t('media.remove', { name: readableName })}
          title={t('media.remove', { name: readableName })}
        />
      </>
    )

  if (isVoice) {
    return (
      <li>
        <VoiceChip
          label={
            draft.durationSeconds !== undefined
              ? t('media.voiceNoteLabel')
              : truncateMiddle(draft.file.name)
          }
          seconds={player.seconds}
          playing={player.playing}
          progress={player.progress}
          playLabel={t('media.play')}
          pauseLabel={t('media.pause')}
          onToggle={() => {
            if (!url) return
            const element = player.audio.current ?? player.attach(url)
            if (element.paused) void element.play().catch(() => undefined)
            else element.pause()
          }}
          trailing={
            <>
              {removeButton}
              {uploadLine}
            </>
          }
        />
      </li>
    )
  }
  return (
    <li>
      <span
        className={styles.chip}
        data-kind={draft.kind}
        data-failed={upload?.state === 'failed' || undefined}
        title={draft.file.name}
      >
        <span className={styles.chipIcon}>
          <SaraIcon
            name={draft.kind === 'image' ? 'entity.image' : 'entity.file'}
            size="sm"
            decorative
          />
        </span>
        <span className={styles.chipLabel}>{truncateMiddle(draft.file.name)}</span>
        {removeButton}
        {uploadLine}
      </span>
    </li>
  )
}

/**
 * The composer's shell: the prompt (children), attached drafts as chips, and ONE bottom row —
 * attach / image / microphone, the hint, the save actions. Recording replaces the hint in place,
 * so neither the card height nor the right-hand buttons move.
 */
export function WorkCaptureMedia({
  files,
  onFilesChange,
  disabled,
  children,
  hint,
  actions,
  uploads,
  onActivityPendingChange,
}: {
  files: CaptureMediaDraft[]
  onFilesChange(files: CaptureMediaDraft[]): void
  /** Upload state per slot while a save is running or after it failed. */
  uploads?: Record<string, CaptureUploadState>
  disabled?: boolean
  children?: ReactNode
  hint?: ReactNode
  actions?: ReactNode
  onActivityPendingChange?(pending: boolean): void
}) {
  const t = useTranslations('work')
  const picker = useRef<HTMLInputElement>(null)
  const images = useRef<HTMLInputElement>(null)
  const recorder = useRef<MediaRecorder | null>(null)
  const stream = useRef<MediaStream | null>(null)
  const chunks = useRef<Blob[]>([])
  const discard = useRef(false)
  const started = useRef(0)
  const callback = useRef(onFilesChange)
  const currentFiles = useRef(files)
  callback.current = onFilesChange
  currentFiles.current = files
  const mounted = useRef(true)
  const requesting = useRef(false)
  const disabledRef = useRef(Boolean(disabled))
  disabledRef.current = Boolean(disabled)
  const audioContext = useRef<AudioContext | null>(null)
  const meterFrame = useRef<number | null>(null)
  const meterBars = useRef<(HTMLSpanElement | null)[]>([])
  const [permissionPending, setPermissionPending] = useState(false)
  const [recording, setRecording] = useState(false)
  const [seconds, setSeconds] = useState(0)
  const [micProblem, setMicProblem] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const [dragging, setDragging] = useState(false)

  const stopMeter = useCallback(() => {
    if (meterFrame.current !== null) cancelAnimationFrame(meterFrame.current)
    meterFrame.current = null
    void audioContext.current?.close().catch(() => undefined)
    audioContext.current = null
  }, [])

  const releaseStream = useCallback(() => {
    stream.current?.getTracks().forEach((track) => track.stop())
    stream.current = null
    stopMeter()
  }, [stopMeter])

  useEffect(() => {
    if (!recording) return
    const timer = setInterval(
      () => setSeconds(Math.floor((Date.now() - started.current) / 1000)),
      250
    )
    return () => clearInterval(timer)
  }, [recording])

  useEffect(() => {
    if (!disabled) return
    discard.current = true
    if (recorder.current?.state === 'recording') recorder.current.stop()
    releaseStream()
  }, [disabled, releaseStream])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      discard.current = true
      if (recorder.current?.state === 'recording') recorder.current.stop()
      releaseStream()
      onActivityPendingChange?.(false)
    }
    // Only on unmount: the latest callbacks are read through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** Draws the real input level, so the owner sees that sound arrives. */
  const startMeter = (source: MediaStream) => {
    const Context =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Context) return
    try {
      const context = new Context()
      const analyser = context.createAnalyser()
      analyser.fftSize = 256
      context.createMediaStreamSource(source).connect(analyser)
      audioContext.current = context
      const samples = new Uint8Array(analyser.fftSize)
      const history = new Array<number>(LEVEL_BARS).fill(0)
      let last = 0
      const draw = (now: number) => {
        meterFrame.current = requestAnimationFrame(draw)
        if (now - last < 70) return
        last = now
        analyser.getByteTimeDomainData(samples)
        let sum = 0
        for (const sample of samples) {
          const centred = (sample - 128) / 128
          sum += centred * centred
        }
        history.push(Math.min(1, Math.sqrt(sum / samples.length) * 3.2))
        history.shift()
        history.forEach((level, index) => {
          const bar = meterBars.current[index]
          if (bar) bar.style.height = `${Math.round(2 + level * 14)}px`
        })
      }
      meterFrame.current = requestAnimationFrame(draw)
    } catch {
      // The meter is an aid; recording continues without it.
    }
  }

  function add(selected: FileList | File[]) {
    if (disabled) return
    onFilesChange([...files, ...createCaptureMediaDrafts(selected)])
  }

  async function start() {
    if (disabled || recording || requesting.current) return
    setMicProblem(null)
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setMicProblem(t('media.recordingUnavailable'))
      return
    }
    requesting.current = true
    setPermissionPending(true)
    onActivityPendingChange?.(true)
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!mounted.current || disabledRef.current) {
        releaseStream()
        onActivityPendingChange?.(false)
        return
      }
      const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((value) =>
        MediaRecorder.isTypeSupported(value)
      )
      const next = new MediaRecorder(stream.current, mime ? { mimeType: mime } : undefined)
      recorder.current = next
      chunks.current = []
      discard.current = false
      started.current = Date.now()
      setSeconds(0)
      next.ondataavailable = (event) => {
        if (event.data.size) chunks.current.push(event.data)
      }
      next.onerror = () => {
        discard.current = true
        setMicProblem(t('media.recordingFailed'))
        releaseStream()
        setRecording(false)
        onActivityPendingChange?.(false)
      }
      next.onstop = () => {
        const duration = Math.floor((Date.now() - started.current) / 1000)
        releaseStream()
        if (!mounted.current) return
        setRecording(false)
        setAnnouncement(t('media.recordingEnded'))
        onActivityPendingChange?.(false)
        if (discard.current) return
        const blob = new Blob(chunks.current, { type: next.mimeType || 'audio/webm' })
        if (!blob.size) {
          setMicProblem(t('media.recordingFailed'))
          return
        }
        const extension = blob.type.includes('mp4')
          ? 'm4a'
          : blob.type.includes('ogg')
            ? 'ogg'
            : 'webm'
        const file = new File([blob], `voice-${crypto.randomUUID()}.${extension}`, {
          type: blob.type,
        })
        callback.current([
          ...currentFiles.current,
          { slotId: crypto.randomUUID(), file, kind: 'voice', durationSeconds: duration },
        ])
        chunks.current = []
      }
      next.start()
      startMeter(stream.current)
      setRecording(true)
      setAnnouncement(t('media.recordingLive'))
    } catch (cause) {
      releaseStream()
      if (mounted.current) {
        const name = cause instanceof DOMException ? cause.name : ''
        setMicProblem(
          name === 'NotAllowedError' || name === 'SecurityError'
            ? t('media.micDenied')
            : name === 'NotFoundError' || name === 'OverconstrainedError'
              ? t('media.micMissing')
              : t('media.recordingFailed')
        )
        onActivityPendingChange?.(false)
      }
    } finally {
      requesting.current = false
      if (mounted.current) setPermissionPending(false)
    }
  }

  function stop(remove: boolean) {
    discard.current = remove
    if (recorder.current?.state === 'recording') recorder.current.stop()
  }

  const toolsDisabled = disabled || recording || permissionPending

  return (
    <div
      className={styles.media}
      data-dragging={dragging || undefined}
      onDragOver={(event) => {
        if (disabled) return
        event.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        setDragging(false)
      }}
      onDrop={(event) => {
        setDragging(false)
        if (disabled) return
        event.preventDefault()
        add(event.dataTransfer.files)
      }}
      onPaste={(event) => {
        if (event.clipboardData.files.length) {
          event.preventDefault()
          add(event.clipboardData.files)
        }
      }}
    >
      {children}
      {files.length ? (
        <ul className={styles.chips} data-work-el="composer-chips">
          {files.map((draft) => (
            <DraftChip
              key={draft.slotId}
              draft={draft}
              t={t}
              disabled={disabled}
              upload={uploads?.[draft.slotId]}
              remove={() => onFilesChange(files.filter((file) => file.slotId !== draft.slotId))}
            />
          ))}
        </ul>
      ) : null}
      <input
        ref={picker}
        type="file"
        multiple
        className={styles.fileInput}
        tabIndex={-1}
        aria-hidden="true"
        disabled={disabled}
        onChange={(event) => {
          if (event.currentTarget.files) add(event.currentTarget.files)
          event.currentTarget.value = ''
        }}
      />
      <input
        ref={images}
        type="file"
        multiple
        accept="image/*"
        className={styles.fileInput}
        tabIndex={-1}
        aria-hidden="true"
        disabled={disabled}
        onChange={(event) => {
          if (event.currentTarget.files) add(event.currentTarget.files)
          event.currentTarget.value = ''
        }}
      />
      <div className={styles.toolRow} data-work-el="composer-tools">
        <div className={styles.tools}>
          <Button
            variant="ghost"
            appearance="toolbar"
            iconOnly
            icon="entity.attachment"
            aria-label={t('media.attachFiles')}
            title={t('media.attachFiles')}
            disabled={toolsDisabled}
            onClick={() => picker.current?.click()}
          />
          <Button
            variant="ghost"
            appearance="toolbar"
            iconOnly
            icon="editor.image"
            aria-label={t('media.attachImages')}
            title={t('media.attachImages')}
            disabled={toolsDisabled}
            onClick={() => images.current?.click()}
          />
          <Popover
            open={micProblem !== null}
            onOpenChange={(open) => {
              if (!open) setMicProblem(null)
            }}
            modal={false}
          >
            <PopoverAnchor asChild>
              <Button
                variant={recording ? 'danger' : 'ghost'}
                appearance={recording ? undefined : 'toolbar'}
                size="compact"
                iconOnly
                icon={recording ? 'action.stop' : 'action.record'}
                data-recording={recording || undefined}
                aria-label={recording ? t('media.recordingLive') : t('media.record')}
                title={recording ? t('media.recordingLive') : t('media.record')}
                aria-pressed={recording}
                disabled={disabled || permissionPending}
                onClick={() => {
                  if (recording) stop(false)
                  else void start()
                }}
              />
            </PopoverAnchor>
            <PopoverContent align="start" sideOffset={8} width="2xl" role="alert">
              <p className={ui.popoverText}>{micProblem}</p>
            </PopoverContent>
          </Popover>
        </div>
        {recording ? (
          <div className={styles.recording} data-work-el="composer-recording">
            <span className={styles.recTimer} role="timer" aria-live="off">
              {formatClock(seconds)}
            </span>
            <span className={styles.meter} role="img" aria-label={t('media.level')}>
              {Array.from({ length: LEVEL_BARS }, (_, index) => (
                <span
                  key={index}
                  ref={(element) => {
                    meterBars.current[index] = element
                  }}
                />
              ))}
            </span>
            <Button size="xs" leadingIcon="action.stop" onClick={() => stop(false)}>
              {t('media.stopShort')}
            </Button>
            <Button
              variant="ghost"
              size="xs"
              leadingIcon="action.close"
              onClick={() => stop(true)}
            >
              {t('media.discardShort')}
            </Button>
          </div>
        ) : (
          <div className={styles.hint} data-work-el="composer-hint">
            {hint}
          </div>
        )}
        <div className={styles.actions}>{actions}</div>
      </div>
      <span className={ui.srOnly} aria-live="assertive">
        {announcement}
      </span>
    </div>
  )
}

/** A slot whose bytes never arrived: named, visibly not playable, no action that would fail. */
function UnstoredChip({ asset, t }: { asset: CaptureAssetListItem; t: WorkT }) {
  const isVoice = isCaptureVoiceMime(asset.mime) && !asset.mime.startsWith('video/mp4')
  const seconds = asset.current_version_info?.metadata?.capture_media?.duration_seconds
  return (
    <li className={styles.savedItem}>
      {isVoice ? (
        // Keeps the transcript line's place while the upload is still being finalised.
        <p className={styles.transcribing} aria-hidden="true" />
      ) : null}
      <span
        className={styles.chip}
        data-kind={isVoice ? 'file' : asset.mime.startsWith('image/') ? 'image' : 'file'}
        data-loading="true"
        title={t('media.notStored')}
        data-work-el="unstored-chip"
      >
        <span className={styles.chipIcon}>
          <SaraIcon
            name={
              isVoice
                ? 'action.record'
                : asset.mime.startsWith('image/')
                  ? 'entity.image'
                  : 'entity.file'
            }
            size="sm"
            decorative
          />
        </span>
        <span className={styles.chipLabel}>
          {isVoice && typeof seconds === 'number'
            ? t('media.voiceNoteLabel')
            : truncateMiddle(asset.original_filename)}
        </span>
        {isVoice && typeof seconds === 'number' ? (
          <span className={styles.chipDuration}>{formatClock(seconds)}</span>
        ) : null}
      </span>
    </li>
  )
}

/**
 * The image itself in the chip's icon slot: a fixed 24 px box, so neither the chip nor the card
 * changes size when it arrives. Loaded through the authorised file route once the chip is on
 * screen; the image glyph stays while loading and when the browser cannot draw the format.
 */
function ChipThumbnail({ assetId }: { assetId: string }) {
  const box = useRef<HTMLSpanElement>(null)
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const element = box.current
    if (!element) return
    let active = true
    let created: string | undefined
    const load = () => {
      assetsAPI
        .fetchAssetFile(assetId)
        .then((file) => {
          if (!active) return
          created = URL.createObjectURL(file.blob)
          setUrl(created)
        })
        .catch(() => {
          if (active) setFailed(true)
        })
    }
    if (typeof IntersectionObserver === 'undefined') {
      load()
      return () => {
        active = false
        if (created) URL.revokeObjectURL(created)
      }
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      load()
    })
    observer.observe(element)
    return () => {
      active = false
      observer.disconnect()
      if (created) URL.revokeObjectURL(created)
    }
  }, [assetId])
  return (
    <span ref={box} className={styles.chipThumb} data-work-el="chip-thumbnail">
      {url && !failed ? (
        // A blob URL of the owner's own file; next/image cannot optimise it.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="" loading="lazy" onError={() => setFailed(true)} />
      ) : (
        <SaraIcon name="entity.image" size="sm" decorative />
      )}
    </span>
  )
}

function SavedChip({
  asset,
  captureId,
  processingControls,
  onConsentChanged,
  t,
}: {
  asset: CaptureAssetListItem
  captureId: string
  processingControls: boolean
  /** The list re-reads its assets so consent-dependent state above the chip stays true. */
  onConsentChanged?(authorized: boolean): void
  t: WorkT
}) {
  const isVoice = isCaptureVoiceMime(asset.mime) && !asset.mime.startsWith('video/mp4')
  const isImage = asset.mime.startsWith('image/')
  const recordedSeconds =
    asset.current_version_info?.metadata?.capture_media?.kind === 'voice'
      ? (asset.current_version_info.metadata.capture_media.duration_seconds ?? undefined)
      : undefined
  const player = usePlayer(recordedSeconds)
  const live = useTranscription(asset.id)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [storedTranscript, setStoredTranscript] = useState<string>()
  const [voiceStatus, setVoiceStatus] = useState<'loading' | 'ready' | 'unconfigured' | 'unknown'>(
    'loading'
  )
  const [voiceStatusAttempt, setVoiceStatusAttempt] = useState(0)
  const [paidCallBlocked, setPaidCallBlocked] = useState(false)
  const [processingAuthorized, setProcessingAuthorized] = useState(
    Boolean(asset.processing_authorized_at)
  )
  const [menuOpen, setMenuOpen] = useState(false)
  const [transcriptWithdrawn, setTranscriptWithdrawn] = useState(false)
  const objectUrl = useRef<string | null>(null)
  // "Präsentation erstellen": the job of this recording, read back after a reload. Nothing is
  // read for a file that is not a recording, and nothing in the trash.
  const presentation = useAudioPresentation(
    asset.id,
    { kind: 'work_capture', captureId },
    isVoice && processingControls
  )
  const presentationRunning = audioPresentationIsRunning(presentation.job)
  const templateChoices = useAudioPresentationTemplateChoices(
    isVoice && processingControls && menuOpen
  )
  const [presentationTemplate, setPresentationTemplate] = useState<string | null>(null)

  useEffect(() => {
    if (!isVoice || !menuOpen) return
    let active = true
    setVoiceStatus('loading')
    getVoiceInputStatus()
      .then((status) => {
        if (active) setVoiceStatus(status.ready ? 'ready' : 'unconfigured')
      })
      .catch(() => {
        if (active) setVoiceStatus('unknown')
      })
    return () => {
      active = false
    }
  }, [isVoice, menuOpen, voiceStatusAttempt])
  useEffect(() => {
    setProcessingAuthorized(Boolean(asset.processing_authorized_at))
  }, [asset.processing_authorized_at])
  useEffect(() => {
    if (live?.state === 'done' && !live.saved) setPaidCallBlocked(true)
  }, [live])
  useEffect(() => {
    const receipt = asset.media_transcript
    if (!receipt || receipt.coverage !== 'complete') return
    let active = true
    assetsAPI
      .getAsset(asset.id)
      .then((detail) => {
        const storedText = (detail.text as CaptureTextRow[]).find(
          (row) =>
            row.asset_version_id === receipt.asset_version_id &&
            row.coverage_status === 'complete_for_request' &&
            row.metadata_json?.provenance === 'voice_input.transcription'
        )
        if (active && storedText) setStoredTranscript(storedText.text_plain)
      })
      .catch(() => {
        if (active) setError(t('media.coverageUnknown'))
      })
    return () => {
      active = false
    }
  }, [asset.id, asset.media_transcript, t])
  useEffect(
    () => () => {
      if (objectUrl.current) URL.revokeObjectURL(objectUrl.current)
    },
    []
  )

  async function togglePlay() {
    setError(null)
    if (player.audio.current) {
      if (player.audio.current.paused) void player.audio.current.play().catch(() => undefined)
      else player.audio.current.pause()
      return
    }
    setBusy(true)
    try {
      const file = await assetsAPI.fetchAssetFile(asset.id)
      objectUrl.current = URL.createObjectURL(file.blob)
      await player
        .attach(objectUrl.current)
        .play()
        .catch(() => undefined)
    } catch (cause) {
      setError(assetFailureLine(t as unknown as MediaT, assetErrorCode(cause)))
    } finally {
      setBusy(false)
    }
  }

  async function download() {
    setBusy(true)
    setError(null)
    try {
      const file = await assetsAPI.fetchAssetFile(asset.id)
      const next = URL.createObjectURL(file.blob)
      const anchor = document.createElement('a')
      anchor.href = next
      anchor.download = file.filename
      anchor.click()
      setTimeout(() => URL.revokeObjectURL(next), 1000)
    } catch (cause) {
      setError(assetFailureLine(t as unknown as MediaT, assetErrorCode(cause)))
    } finally {
      setBusy(false)
    }
  }

  async function setConsent(next: boolean) {
    setBusy(true)
    setError(null)
    try {
      if (next) await assetsAPI.authorizeWorkCaptureProcessing(asset.id)
      else await assetsAPI.revokeWorkCaptureProcessing(asset.id)
      setProcessingAuthorized(next)
      onConsentChanged?.(next)
      if (!next) {
        // Withdrawn consent takes every transcript of this recording off the card at once.
        clearTranscription(asset.id)
        setStoredTranscript(undefined)
        setTranscriptWithdrawn(true)
      }
    } catch (cause) {
      setError(assetFailureLine(t as unknown as MediaT, assetErrorCode(cause)))
    } finally {
      setBusy(false)
    }
  }

  const readableName =
    isVoice && recordedSeconds !== undefined ? t('media.voiceNoteLabel') : asset.original_filename
  const storedReceipt = asset.media_transcript as
    | { model_used?: string | null; fallback_used?: boolean; variants?: unknown }
    | null
    | undefined
  const liveVariants = live?.state === 'done' || live?.state === 'failed' ? live.variants : []
  const storedVariants = readTranscriptVariants(storedReceipt?.variants)
  // Old comparison records remain stored, but each voice asset displays one selected transcript.
  // Without consent nothing transcribed is shown, whatever the read model still carries.
  const readable = processingAuthorized && !transcriptWithdrawn
  const storedTranscriptValue = !readable
    ? undefined
    : live?.state === 'done'
      ? live.text
      : storedTranscript !== undefined
        ? storedTranscript
        : undefined
  const sourceVariants =
    live?.state === 'pending'
      ? []
      : live?.state === 'done'
        ? liveVariants
        : liveVariants.length > 0
          ? liveVariants
          : storedVariants
  const selectedVariant = readable ? selectDisplayedTranscriptVariant(sourceVariants) : null
  const selectedVariantFailed = selectedVariant?.status === 'failed'
  const transcript =
    selectedVariant
      ? selectedVariant.status === 'ok'
        ? selectedVariant.text
        : undefined
      : storedTranscriptValue
  const transcribeBlockedReason = !processingControls
    ? t('media.transcribeInTrash')
    : !processingAuthorized
      ? t('media.errors.ASSET_PROCESSING_NOT_AUTHORIZED')
      : voiceStatus === 'unconfigured'
        ? t('media.voiceNotConfigured')
        : voiceStatus === 'unknown'
          ? t('media.transcriptionStatusUnavailable')
          : paidCallBlocked
            ? t('media.transcriptionNotSaved')
            : null

  const menu = (
    <Popover open={menuOpen} onOpenChange={setMenuOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="3xs"
          iconOnly
          icon="action.more"
          aria-label={t('media.more', { name: readableName })}
          title={t('media.more', { name: readableName })}
        />
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} width="xl">
        <div className={ui.popoverBody}>
        <p className={ui.popoverText} data-quiet="true">
          {processingAuthorized ? t('media.authorized') : t('media.unread')}
        </p>
        <div className={styles.menuActions}>
          {processingControls ? (
            <Button
              variant="neutral"
              size="xs"
              disabled={busy}
              onClick={() => void setConsent(!processingAuthorized)}
            >
              {processingAuthorized ? t('media.revoke') : t('media.authorize')}
            </Button>
          ) : null}
          <Button variant="neutral" size="xs" disabled={busy} onClick={() => void download()}>
            {t('media.download')}
          </Button>
          {isVoice ? (
            <Button
              variant="neutral"
              size="xs"
              disabled={
                busy ||
                live?.state === 'pending' ||
                voiceStatus === 'loading' ||
                transcribeBlockedReason !== null
              }
              onClick={() => {
                setMenuOpen(false)
                void transcribeStoredRecording(asset.id, { authorize: false })
              }}
            >
              {t('media.transcribe')}
            </Button>
          ) : null}
          {isVoice && processingControls ? (
            <Button
              variant="neutral"
              size="xs"
              data-work-el="presentation-create"
              disabled={
                busy ||
                presentation.pending !== null ||
                presentationRunning ||
                !processingAuthorized ||
                voiceStatus === 'loading' ||
                voiceStatus === 'unconfigured'
              }
              title={presentationRunning ? t('presentation.running') : undefined}
              onClick={() => {
                setMenuOpen(false)
                void presentation.start(presentationTemplate)
              }}
            >
              {t('presentation.create')}
            </Button>
          ) : null}
        </div>
        {isVoice && processingControls && templateChoices && templateChoices.templates.length > 1 ? (
          <div className={styles.menuField}>
            <span className={ui.popoverText} data-quiet="true">
              {t('presentation.templateLabel')}
            </span>
            <WorkAudioPresentationTemplate
              choices={templateChoices}
              value={presentationTemplate}
              onChange={setPresentationTemplate}
            />
          </div>
        ) : null}
        {isVoice && transcribeBlockedReason ? (
          <p className={ui.popoverText} data-quiet="true">
            {transcribeBlockedReason}{' '}
            {voiceStatus === 'unconfigured' ? (
              <Button variant="ghost" appearance="link" tone="accent" flush size="3xs" asChild>
                <Link href="/settings/ai">{t('media.configureVoice')}</Link>
              </Button>
            ) : voiceStatus === 'unknown' ? (
              <Button
                variant="ghost"
                appearance="link"
                tone="accent"
                flush
                size="3xs"
                onClick={() => setVoiceStatusAttempt((value) => value + 1)}
              >
                {t('media.retry')}
              </Button>
            ) : null}
          </p>
        ) : null}
        </div>
      </PopoverContent>
    </Popover>
  )

  return (
    <li className={styles.savedItem}>
      {!isVoice ? null : live?.state === 'pending' ? (
        <p className={styles.transcribing} role="status" data-work-el="transcribing">
          <Spinner decorative size="xs" />
          {t('media.transcribing')}
        </p>
      ) : selectedVariantFailed ? (
        <p className={styles.transcribing} role="status" data-work-el="transcript-state">
          {variantFailure(t, selectedVariant?.failureReason ?? null)}
        </p>
      ) : transcript !== undefined ? (
        <p className={styles.transcript} data-work-el="transcript">
          {transcript || t('media.noSpeech')}
          {live?.state === 'done' && !live.saved ? (
            <span className={styles.transcriptNote}> {t('media.transcriptionNotSaved')}</span>
          ) : null}
        </p>
      ) : live?.state === 'failed' || live?.state === 'unconfigured' ? (
        <p className={styles.transcribing} role="alert" data-work-el="transcript-state">
          <span>
            {live.state === 'unconfigured'
              ? t('media.voiceNotConfigured')
              : transcriptionFailure(t, live.code)}
          </span>
          {live.state === 'unconfigured' ? (
            <Button variant="ghost" appearance="link" tone="accent" flush size="3xs" asChild>
              <Link href="/settings/ai">{t('media.configureVoice')}</Link>
            </Button>
          ) : live.retryable ? (
            <Button
              variant="ghost"
              appearance="link"
              tone="accent"
              flush
              size="3xs"
              onClick={() => void transcribeStoredRecording(asset.id, { authorize: false })}
            >
              {t('media.retry')}
            </Button>
          ) : null}
        </p>
      ) : asset.media_transcript && readable ? (
        <p className={styles.transcribing} role="status" data-work-el="transcript-state">
          <span className={styles.lineSkeleton} aria-hidden="true">
            <Skeleton size="xs" />
          </span>
          <span className={ui.srOnly}>{t('media.transcriptLoading')}</span>
        </p>
      ) : (
        // No transcript yet: the state and its one action stay on the card across reloads.
        <p className={styles.transcribing} data-work-el="transcript-state">
          <span>{t('media.noTranscriptYet')}</span>
          {!processingControls ? null : processingAuthorized ? (
            <Button
              variant="ghost"
              appearance="link"
              tone="accent"
              flush
              size="3xs"
              disabled={busy}
              onClick={() => void transcribeStoredRecording(asset.id, { authorize: false })}
            >
              {t('media.transcribe')}
            </Button>
          ) : (
            <Button
              variant="ghost"
              appearance="link"
              tone="accent"
              flush
              size="3xs"
              disabled={busy}
              onClick={() => void setConsent(true)}
            >
              {t('media.authorize')}
            </Button>
          )}
        </p>
      )}
      {isVoice ? (
        <VoiceChip
          label={
            recordedSeconds !== undefined
              ? t('media.voiceNoteLabel')
              : truncateMiddle(asset.original_filename)
          }
          seconds={player.seconds}
          playing={player.playing}
          progress={player.progress}
          busy={busy}
          playLabel={t('media.play')}
          pauseLabel={t('media.pause')}
          onToggle={() => void togglePlay()}
          trailing={menu}
        />
      ) : (
        <span className={styles.chip} data-kind={isImage ? 'image' : 'file'}>
          <Button
            variant="ghost"
            appearance="link"
            flush
            size="2xs"
            leadingAvatar={
              isImage ? (
                <ChipThumbnail assetId={asset.id} />
              ) : (
                <span className={styles.chipIcon}>
                  <SaraIcon name="entity.file" size="sm" decorative />
                </span>
              )
            }
            title={`${asset.original_filename} · ${t('media.download')}`}
            disabled={busy}
            onClick={() => void download()}
          >
            {truncateMiddle(asset.original_filename)}
          </Button>
          {menu}
        </span>
      )}
      {isVoice && processingControls ? (
        <WorkAudioPresentationStatus
          presentation={presentation}
          lineClassName={styles.transcribing}
        />
      ) : null}
      {error ? (
        <p className={styles.chipError} role="alert">
          {error}
        </p>
      ) : null}
    </li>
  )
}

/**
 * One failing attachment read must never take the page down: the chip area keeps its place and
 * says what happened.
 */
class AttachmentBoundary extends Component<
  { children: ReactNode; message: string; retryLabel: string },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <p className={styles.chipError} role="alert" data-work-el="capture-attachments">
        <span>{this.props.message}</span>
        <Button
          variant="ghost"
          appearance="link"
          tone="accent"
          flush
          size="3xs"
          onClick={() => this.setState({ failed: false })}
        >
          {this.props.retryLabel}
        </Button>
      </p>
    )
  }
}

/**
 * Server-computed readiness of a capture's attachments (WORK-UI-HOOK "capture media readiness").
 * Optional: until Core sends it, readiness is derived from the asset list.
 */
export interface CaptureMediaUpload {
  state: 'not_applicable' | 'pending' | 'complete' | 'attention_required'
  slots: {
    slot_id: string
    kind: 'file' | 'image' | 'voice'
    state: 'pending' | 'complete' | 'attention_required'
    reason:
      | 'asset_missing'
      | 'upload_pending'
      | 'upload_failed'
      | 'processing_failed'
      | 'asset_deleted'
      | 'version_unavailable'
      | 'slot_mismatch'
      | null
  }[]
}

/** The readiness object if the response carries one; `undefined` on a Core that does not yet. */
export function readCaptureMediaUpload(capture: unknown): CaptureMediaUpload | undefined {
  if (typeof capture !== 'object' || capture === null || !('media_upload' in capture))
    return undefined
  const value = (capture as { media_upload?: unknown }).media_upload
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Partial<CaptureMediaUpload>
  return typeof candidate.state === 'string' && Array.isArray(candidate.slots)
    ? (candidate as CaptureMediaUpload)
    : undefined
}

export function WorkCaptureAttachments(props: {
  captureId: string
  manifest?: CaptureMediaManifestSlot[]
  mediaUpload?: CaptureMediaUpload
  refreshKey?: number
  processingControls?: boolean
  /** The composer is still uploading this capture's attachments; an open slot is not a failure yet. */
  uploadInFlight?: boolean
  /**
   * Reports whether a released, stored transcript exists for this capture's recordings — the
   * content Core uses when a capture without typed text becomes a note or a todo.
   */
  onTranscriptReady?(ready: boolean): void
  /** Model labels for the transcripts currently displayed from this capture's voice assets. */
  onTranscriptModels?(models: string[]): void
}) {
  const t = useTranslations('work')
  return (
    <AttachmentBoundary message={t('media.failed')} retryLabel={t('media.retry')}>
      <CaptureAttachmentList {...props} />
    </AttachmentBoundary>
  )
}

/** Existing canonical keyset paging preserves the complete owner-private attachment list. */
function CaptureAttachmentList({
  captureId,
  manifest,
  mediaUpload,
  refreshKey,
  processingControls = true,
  uploadInFlight = false,
  onTranscriptReady,
  onTranscriptModels,
}: {
  onTranscriptReady?(ready: boolean): void
  onTranscriptModels?(models: string[]): void
  captureId: string
  manifest?: CaptureMediaManifestSlot[]
  mediaUpload?: CaptureMediaUpload
  refreshKey?: number
  processingControls?: boolean
  uploadInFlight?: boolean
}) {
  const t = useTranslations('work')
  const [page, setPage] = useState<{
    items: CaptureAssetListItem[]
    next_cursor: string | null
  }>()
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined])
  const [index, setIndex] = useState(0)
  const [retry, setRetry] = useState(0)
  const [error, setError] = useState(false)
  const [allAssets, setAllAssets] = useState<CaptureAssetListItem[] | null>(null)
  const [coverageError, setCoverageError] = useState(false)
  const [withdrawnTranscriptAssets, setWithdrawnTranscriptAssets] = useState<Set<string>>(
    () => new Set()
  )
  /** A re-selected audio file was above the workspace limit: `{ limitMb }` names it. */
  const [audioLimit, setAudioLimit] = useState<{ limitMb: number | null } | null>(null)
  useEffect(() => {
    let active = true
    setError(false)
    assetsAPI
      .listAssets({ work_capture_id: captureId, cursor: cursors[index] })
      .then((result) => {
        if (active) setPage(result as { items: CaptureAssetListItem[]; next_cursor: string | null })
      })
      .catch(() => {
        if (active) setError(true)
      })
    return () => {
      active = false
    }
  }, [captureId, cursors, index, retry, refreshKey])
  useEffect(() => {
    let active = true
    setCoverageError(false)
    async function loadEveryAttachment() {
      try {
        const items: CaptureAssetListItem[] = []
        let cursor: string | undefined
        const seenCursors = new Set<string>()
        do {
          if (!active) return
          const result = await assetsAPI.listAssets({ work_capture_id: captureId, cursor })
          if (!active) return
          items.push(...(result.items as CaptureAssetListItem[]))
          const nextCursor = result.next_cursor ?? undefined
          if (nextCursor && (nextCursor === cursor || seenCursors.has(nextCursor))) {
            throw new Error('Asset pagination did not advance')
          }
          if (cursor) seenCursors.add(cursor)
          cursor = nextCursor
        } while (cursor)
        if (active) setAllAssets(items)
      } catch {
        if (active) setCoverageError(true)
      }
    }
    void loadEveryAttachment()
    return () => {
      active = false
    }
  }, [captureId, retry, refreshKey])
  const finalizedUploadStates = new Set(['uploaded', 'processing', 'ready'])
  const attachedSlotIds = new Set(
    (allAssets ?? [])
      .filter(
        (asset) =>
          finalizedUploadStates.has(asset.status) &&
          asset.current_version_info !== null &&
          finalizedUploadStates.has(asset.current_version_info.status)
      )
      .map((asset) => asset.work_capture_slot_id)
      .filter((slotId): slotId is string => typeof slotId === 'string')
  )
  // The server's verdict wins where it exists; otherwise the asset list decides.
  const serverOpen = mediaUpload?.slots.filter((slot) => slot.state !== 'complete')
  const missing = serverOpen ?? manifest?.filter((slot) => !attachedSlotIds.has(slot.slot_id)) ?? []
  const serverReason = serverOpen?.find((slot) => slot.reason)?.reason ?? null
  const manifestIds = new Set(manifest?.map((slot) => slot.slot_id) ?? [])
  const unexpectedAssets = (allAssets ?? []).filter(
    (asset) => !asset.work_capture_slot_id || !manifestIds.has(asset.work_capture_slot_id)
  )
  const storeVersion = useTranscriptionVersion()
  const transcriptReady = (allAssets ?? []).some((asset) => {
    if (!isCaptureVoiceMime(asset.mime) || !asset.processing_authorized_at) return false
    const live = transcriptions.get(asset.id)
    return Boolean(asset.media_transcript) || (live?.state === 'done' && live.saved)
  })
  const reportReady = useRef(onTranscriptReady)
  reportReady.current = onTranscriptReady
  useEffect(() => {
    reportReady.current?.(transcriptReady)
  }, [transcriptReady, storeVersion])
  const transcriptModels = Array.from(
    new Set(
      (allAssets ?? [])
        .filter(
          (asset) =>
            isCaptureVoiceMime(asset.mime) && !withdrawnTranscriptAssets.has(asset.id)
        )
        .flatMap((asset) => {
          const live = transcriptions.get(asset.id)
          const liveVariants =
            live?.state === 'done' || live?.state === 'failed' ? live.variants : []
          const receipt = asset.media_transcript as
            | { model_used?: string | null; variants?: unknown }
            | null
            | undefined
          if (!asset.processing_authorized_at || live?.state === 'pending') return []
          const variants = readTranscriptVariants(receipt?.variants)
          const sourceVariants =
            live?.state === 'done'
              ? liveVariants
              : liveVariants.length > 0
                ? liveVariants
                : variants
          const selected = selectDisplayedTranscriptVariant(sourceVariants)
          const model =
            live?.state === 'done'
              ? sourceVariants.length
                ? selected?.status === 'ok'
                  ? selected.model
                  : null
                : live.model
              : sourceVariants.length
                ? selected?.status === 'ok'
                  ? selected.model
                  : null
                : receipt?.model_used ?? null
          return model ? [modelLabel(model)] : []
        })
    )
  )
  const reportModels = useRef(onTranscriptModels)
  reportModels.current = onTranscriptModels
  const transcriptModelKey = transcriptModels.join('\u0000')
  useEffect(() => {
    reportModels.current?.(transcriptModels)
  }, [transcriptModelKey, storeVersion])
  const coverageComplete =
    manifest !== undefined &&
    allAssets !== null &&
    !coverageError &&
    missing.length === 0 &&
    unexpectedAssets.length === 0 &&
    allAssets.length === manifest.length &&
    attachedSlotIds.size === manifest.length
  const coverageUnknown =
    manifest === undefined ||
    coverageError ||
    (allAssets !== null && !coverageComplete && missing.length === 0)
  const fileInputs = useRef<Record<string, HTMLInputElement | null>>({})
  async function retrySlot(slot: CaptureMediaManifestSlot, file: File) {
    setError(false)
    setAudioLimit(null)
    const result = await uploadWorkCaptureFiles(captureId, [
      { slotId: slot.slot_id, kind: slot.kind, file },
    ])
    const refused = result.failures.find((failure) => failure.code === AUDIO_UPLOAD_LIMIT_CODE)
    if (refused) setAudioLimit({ limitMb: refused.limitMb })
    else if (!result.complete) setError(true)
    setRetry((value) => value + 1)
  }

  // The slots are known from the manifest before the asset list answers, so the chip row keeps
  // its height while loading instead of pushing the card's action row down afterwards.
  const placeholders = !page && manifest?.length ? manifest : []

  return (
    <div className={styles.attachments} data-work-el="capture-attachments">
      {error && !(page && missing.length) ? (
        <p className={styles.chipNote} role="alert">
          <span>{t('media.listFailed')}</span>
          <Button variant="neutral" size="2xs" onClick={() => setRetry(retry + 1)}>
            {t('media.retry')}
          </Button>
        </p>
      ) : null}
      <ul className={styles.chips}>
        {page
          ? page.items.map((asset) =>
              finalizedUploadStates.has(asset.status) &&
              asset.current_version_info !== null &&
              finalizedUploadStates.has(asset.current_version_info.status) ? (
                <SavedChip
                  key={asset.id}
                  asset={asset}
                  captureId={captureId}
                  onConsentChanged={(authorized) => {
                    setWithdrawnTranscriptAssets((current) => {
                      const next = new Set(current)
                      if (authorized) next.delete(asset.id)
                      else next.add(asset.id)
                      return next
                    })
                    setRetry((value) => value + 1)
                  }}
                  t={t}
                  processingControls={processingControls}
                />
              ) : (
                <UnstoredChip key={asset.id} asset={asset} t={t} />
              )
            )
          : placeholders.map((slot) => (
              <li key={slot.slot_id} className={styles.savedItem}>
                {slot.kind === 'voice' ? (
                  // Reserves the transcript line so the card does not grow when the list arrives.
                  <p className={styles.transcribing} aria-hidden="true" />
                ) : null}
                <span
                  className={styles.chip}
                  data-kind={slot.kind}
                  data-loading="true"
                  role="status"
                  aria-label={t('media.loading')}
                >
                  <span className={styles.chipIcon}>
                    <SaraIcon
                      name={
                        slot.kind === 'voice'
                          ? 'action.record'
                          : slot.kind === 'image'
                            ? 'entity.image'
                            : 'entity.file'
                      }
                      size="sm"
                      decorative
                    />
                  </span>
                  <span className={styles.chipSkeleton}>
                    <Skeleton size="xs" />
                  </span>
                </span>
              </li>
            ))}
      </ul>
      {page && missing.length && !uploadInFlight ? (
        <p className={styles.chipNote} role="status" data-work-el="missing-slots">
          <span>
            {t('media.missingSlots', { count: missing.length })}
            {serverReason ? ` ${t(`media.reasons.${serverReason}`)}` : ''}
          </span>
          {missing.map((slot, slotIndex) => (
            <span key={slot.slot_id}>
              <input
                ref={(element) => {
                  fileInputs.current[slot.slot_id] = element
                }}
                type="file"
                className={styles.fileInput}
                tabIndex={-1}
                aria-hidden="true"
                accept={
                  slot.kind === 'image'
                    ? 'image/*'
                    : slot.kind === 'voice'
                      ? 'audio/*,video/webm,video/mp4'
                      : undefined
                }
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0]
                  event.currentTarget.value = ''
                  if (file) void retrySlot(slot, file)
                }}
              />
              <Button
                variant="neutral"
                size="2xs"
                onClick={() => fileInputs.current[slot.slot_id]?.click()}
              >
                {missing.length === 1
                  ? t('media.retrySlotSingle')
                  : t('media.retrySlot', { number: String(slotIndex + 1) })}
              </Button>
            </span>
          ))}
        </p>
      ) : null}
      {audioLimit ? (
        <p className={styles.chipError} role="alert" data-work-el="audio-upload-limit">
          {audioLimitLine(t, audioLimit.limitMb)}
        </p>
      ) : null}
      {page && coverageUnknown && !error && !uploadInFlight ? (
        <p className={styles.chipNote} role={coverageError ? 'alert' : 'status'}>
          {t('media.coverageUnknown')}
        </p>
      ) : null}
      {page && (index > 0 || page.next_cursor) ? (
        <div className={styles.attachmentPaging}>
          <Button
            variant="ghost"
            appearance="link"
            tone="accent"
            flush
            size="3xs"
            disabled={index === 0}
            onClick={() => setIndex(index - 1)}
          >
            {t('media.previous')}
          </Button>
          <Button
            variant="ghost"
            appearance="link"
            tone="accent"
            flush
            size="3xs"
            disabled={!page.next_cursor}
            onClick={() => {
              if (!page.next_cursor) return
              setCursors([...cursors.slice(0, index + 1), page.next_cursor])
              setIndex(index + 1)
            }}
          >
            {t('media.next')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
