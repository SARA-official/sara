import {
  AUDIO_UPLOAD_MIME_TYPES,
  CHAT_UPLOAD_HARD_MAX_FILE_BYTES,
  isAudioUploadMime,
} from '@sara/contracts'

import {
  AssetApiError,
  UploadConnectionError,
  UploadSilentError,
  assetsAPI,
  type DirectUploadProgress,
} from '@/lib/api/assets'
import type { ChatUploadAttachment } from '@/lib/chat-queries'

/** Where the audio upload limit is shown and changed (Settings → Prozesse → "Audio → Präsentation"). */
export const CHAT_AUDIO_LIMIT_SETTINGS_HREF = '/automations?process=audio.presentation'

const BYTES_PER_MB = 1024 * 1024

/**
 * Why a file was not accepted, as a catalogue key plus its numbers. Every refusal that has a limit
 * names it; `settingsHref` is set when the limit is a workspace setting someone can change.
 */
export interface ChatUploadRejection {
  messageKey: string
  params?: Record<string, string | number>
  settingsHref?: string
}

export class ChatUploadError extends Error {
  constructor(readonly rejection: ChatUploadRejection) {
    super(rejection.messageKey)
    this.name = 'ChatUploadError'
  }
}

export interface ChatUploadLimits {
  /** `max_audio_upload_mb` of `GET /api/settings/audio-presentation`; null while it is not known. */
  maxAudioUploadMb: number | null
  /**
   * The workspace's limit for one chat file that is not a recording
   * (`GET /api/settings/limits/chat-upload`, `effective.maxFileBytes`). Absent or null — a member
   * may not read that policy — falls back to the product ceiling, which a policy can only lower;
   * Core then still refuses against the lower number and names it.
   */
  maxFileBytes?: number | null
}

/** The limit one non-audio chat file is checked against before anything is sent. */
export function chatFileLimitBytes(limits: ChatUploadLimits): number {
  return typeof limits.maxFileBytes === 'number' && limits.maxFileBytes > 0
    ? Math.min(limits.maxFileBytes, CHAT_UPLOAD_HARD_MAX_FILE_BYTES)
    : CHAT_UPLOAD_HARD_MAX_FILE_BYTES
}

/** True for a recording SARA can transcribe — the shared list, not a copy of it. */
export function isChatAudioFile(file: Pick<File, 'type'>): boolean {
  return isAudioUploadMime(file.type)
}

/**
 * The accepted recording formats as the reader knows them, read from the shared list. `audio/mp4`
 * is the audio-only MP4 container; it is named "m4a (MP4-Audio)" and never as plain "mp4", because
 * an `.mp4` video is refused. `mpeg` and `mp3` are the same format and are named once.
 */
export function audioFormatNames(): string {
  const names = AUDIO_UPLOAD_MIME_TYPES.map((mime) => {
    const name = mime.replace(/^audio\/(x-)?/, '')
    if (name === 'mpeg') return 'mp3'
    if (name === 'mp4' || name === 'm4a') return 'm4a (MP4-Audio)'
    return name
  })
  return Array.from(new Set(names)).join(', ')
}

/** Whole MB, rounded up, so a file just over a limit never reads as equal to it. */
function megabytes(bytes: number): number {
  return Math.max(1, Math.ceil(bytes / BYTES_PER_MB))
}

const ALLOWED_EXTENSIONS = new Set([
  'csv',
  'tsv',
  'txt',
  'pdf',
  'docx',
  'xlsx',
  'md',
  'markdown',
  'json',
  'jsonl',
  'xml',
  'yaml',
  'yml',
  'rtf',
  'log',
  'html',
  'htm',
])

export const CHAT_UPLOAD_ACCEPT = [...ALLOWED_EXTENSIONS]
  .map((extension) => `.${extension}`)
  .concat(['.png', '.jpg', '.jpeg', '.gif', '.webp', ...AUDIO_UPLOAD_MIME_TYPES])
  .join(',')

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp'])
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

function extensionFor(filename: string): string {
  const basename = filename.split(/[\\/]/).pop() || filename
  const index = basename.lastIndexOf('.')
  return index >= 0 ? basename.slice(index + 1).toLowerCase() : ''
}

export function validateChatUploadFile(
  file: File,
  limits: ChatUploadLimits = { maxAudioUploadMb: null }
): ChatUploadRejection | null {
  const extension = extensionFor(file.name)
  const mime = (file.type || '').toLowerCase()

  /* Every other type is checked against the chat file limit before a single byte is sent. */
  const tooLarge = (): ChatUploadRejection | null => {
    const limitBytes = chatFileLimitBytes(limits)
    return file.size > limitBytes
      ? {
          messageKey: 'chat.uploads.rejected.fileTooLarge',
          params: { sizeMb: megabytes(file.size), limitMb: Math.floor(limitBytes / BYTES_PER_MB) },
        }
      : null
  }

  if (mime.startsWith('image/')) {
    if (!IMAGE_EXTENSIONS.has(extension) || !IMAGE_MIMES.has(mime)) {
      return { messageKey: 'chat.uploads.rejected.imageType' }
    }
    return tooLarge()
  }

  if (isChatAudioFile(file)) {
    /* Checked here only when the limit is known; Core checks it in every case and its refusal is
       mapped onto the same sentence. */
    if (limits.maxAudioUploadMb !== null && file.size > limits.maxAudioUploadMb * BYTES_PER_MB) {
      return {
        messageKey: 'chat.uploads.rejected.audioTooLarge',
        params: { sizeMb: megabytes(file.size), limitMb: limits.maxAudioUploadMb },
        settingsHref: CHAT_AUDIO_LIMIT_SETTINGS_HREF,
      }
    }
    return null
  }

  if (mime.startsWith('audio/')) {
    return {
      messageKey: 'chat.uploads.rejected.audioType',
      params: { formats: audioFormatNames() },
    }
  }
  if (mime.startsWith('video/')) return { messageKey: 'chat.uploads.rejected.video' }

  if (IMAGE_EXTENSIONS.has(extension) && (!mime || mime === 'application/octet-stream')) {
    return tooLarge()
  }

  if (ALLOWED_EXTENSIONS.has(extension)) {
    return tooLarge()
  }

  return { messageKey: 'chat.uploads.rejected.fileType' }
}

function detailNumber(details: Record<string, unknown> | null, name: string): number | null {
  const value = details?.[name]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Core's refusal as the sentence the person reads. Unknown refusals keep Core's own text. */
export function chatUploadRejectionFromError(error: unknown, file: File): ChatUploadRejection {
  if (error instanceof ChatUploadError) return error.rejection
  if (error instanceof DOMException && error.name === 'AbortError') {
    return { messageKey: 'chat.uploads.rejected.cancelled' }
  }
  if (error instanceof AssetApiError) {
    const limitMb = detailNumber(error.details, 'limit_mb')
    const limitBytes = detailNumber(error.details, 'limit_bytes')
    if (error.code === 'AUDIO_UPLOAD_FILE_SIZE_EXCEEDED' && limitMb !== null) {
      return {
        messageKey: 'chat.uploads.rejected.audioTooLarge',
        params: { sizeMb: megabytes(file.size), limitMb },
        settingsHref: CHAT_AUDIO_LIMIT_SETTINGS_HREF,
      }
    }
    if (
      (error.code === 'CHAT_UPLOAD_FILE_SIZE_EXCEEDED' ||
        error.code === 'UPLOAD_STREAM_LIMIT_EXCEEDED') &&
      limitBytes !== null
    ) {
      return {
        messageKey: 'chat.uploads.rejected.fileTooLarge',
        params: { sizeMb: megabytes(file.size), limitMb: Math.floor(limitBytes / BYTES_PER_MB) },
      }
    }
    if (error.code === 'UPLOAD_RESOURCE_QUOTA_EXCEEDED') {
      const limit = detailNumber(error.details, 'effective_value')
      const limitKey = typeof error.details?.limit_key === 'string' ? error.details.limit_key : ''
      if (limit !== null && limitKey === 'chat.upload.active_draft_bytes') {
        return {
          messageKey: 'chat.uploads.rejected.waitingBytes',
          params: { limitMb: Math.floor(limit / BYTES_PER_MB) },
          settingsHref: CHAT_AUDIO_LIMIT_SETTINGS_HREF,
        }
      }
      if (limit !== null && limitKey === 'chat.upload.active_draft_count') {
        return { messageKey: 'chat.uploads.rejected.waitingCount', params: { limit } }
      }
      if (limit !== null && error.details?.unit === 'bytes') {
        return {
          messageKey: 'chat.uploads.rejected.workspaceBytes',
          params: { limitMb: Math.floor(limit / BYTES_PER_MB) },
        }
      }
    }
    return { messageKey: 'chat.uploads.rejected.server', params: { reason: error.message } }
  }
  if (error instanceof UploadSilentError) {
    return {
      messageKey: 'chat.uploads.rejected.noAnswer',
      params: { minutes: Math.round(error.silentForMs / 60_000) },
    }
  }
  if (error instanceof UploadConnectionError || error instanceof TypeError) {
    return { messageKey: 'chat.uploads.rejected.connection' }
  }
  return {
    messageKey: 'chat.uploads.rejected.server',
    params: { reason: error instanceof Error ? error.message : String(error) },
  }
}

export async function uploadChatFile(input: {
  file: File
  threadId: string
  limits?: ChatUploadLimits
  /** Real sent bytes of the one upload request. There is no resume: a dropped upload starts again. */
  onProgress?: (progress: DirectUploadProgress) => void
  /** Every byte has been sent; the server is storing the file. */
  onSent?: () => void
  signal?: AbortSignal
}): Promise<ChatUploadAttachment> {
  const rejection = validateChatUploadFile(input.file, input.limits)
  if (rejection) {
    throw new ChatUploadError(rejection)
  }

  const uploadedAt = new Date().toISOString()
  const mime = input.file.type || 'application/octet-stream'
  const description = `Uploaded from chat ${input.threadId} at ${uploadedAt}.`
  const entityLinks = [{ entity_type: 'chat_thread', entity_id: input.threadId }]

  const asset = await assetsAPI.uploadDirect(
    input.file,
    {
      title: input.file.name,
      description,
      entity_links: entityLinks,
      usage: 'chat',
      thread_id: input.threadId,
    },
    { onProgress: input.onProgress, onSent: input.onSent, signal: input.signal }
  )

  const chatUpload = asset.chat_upload
  if (!chatUpload) {
    throw new Error('Upload succeeded, but no chat upload draft was created.')
  }
  const version =
    asset.versions.find((candidate) => candidate.id === chatUpload.asset_version_id) ||
    asset.versions.find((candidate) => candidate.version_number === asset.current_version) ||
    asset.versions[0]
  if (!version?.id) {
    throw new Error('Upload succeeded, but the uploaded asset version could not be resolved.')
  }

  return {
    upload_draft_id: chatUpload.id,
    asset_id: asset.id,
    asset_version_id: version.id,
    filename: input.file.name,
    title: input.file.name,
    mime,
    size_bytes: input.file.size,
    uploaded_at: uploadedAt,
    folder_id: chatUpload.folder_id,
    href: `/dam?asset=${asset.id}`,
    readiness: chatUpload.readiness,
    coverage_status: chatUpload.coverage_status,
    text_char_count: chatUpload.text_char_count,
    error: chatUpload.error,
    dedup_reused: chatUpload.dedup_reused,
    duplicate_check_status:
      chatUpload.duplicate_check_status ?? asset.duplicate_check_status ?? 'unavailable',
    duplicate_of: chatUpload.duplicate_of ?? asset.duplicate_of ?? null,
  }
}

export async function cancelChatUpload(uploadDraftId: string): Promise<void> {
  await assetsAPI.cancelChatUploadDraft(uploadDraftId)
}
