import { getApiBaseUrl, getSupabaseUrl, rewriteStorageUrl } from '../api-config'
import { getAuthHeaders, getAuthenticatedSession } from '../auth-utils'
import { extractApiErrorMessage } from '../api-error'

export type AssetTypeFilter = 'image' | 'document' | 'audio' | 'video' | 'other'

export interface AssetTag {
  id: string
  name: string
}

export interface AssetFolder {
  id: string
  name: string
  parent_id?: string | null
}

export interface AssetEntityLink {
  entity_type: string
  entity_id: string
  /** Display name of a linked contact, company, project, initiative or task; null once deleted. */
  label?: string | null
}

/** Record types a file can be linked to ("Verknüpfen mit …"). */
export const LINKABLE_ENTITY_TYPES = ['contact', 'company', 'project', 'initiative', 'task'] as const
export type LinkableEntityType = (typeof LINKABLE_ENTITY_TYPES)[number]
export const isLinkableEntityType = (value: string): value is LinkableEntityType =>
  (LINKABLE_ENTITY_TYPES as readonly string[]).includes(value)

/** One hit of the record search for pickers (Z-211 contract: GET /api/search/records). */
export interface LinkTarget {
  type: LinkableEntityType
  id: string
  name: string
  /** A distinguishing extra, e.g. the company or e-mail of a contact. */
  extra: string | null
}

export interface AssetHistoryEntry {
  id: string
  action: string
  actor_type: 'user' | 'system'
  actor_id: string | null
  created_at: string
  link: { entity_type: string; entity_id: string; operation: 'link' | 'unlink'; label: string | null } | null
  fields: string[]
}

export interface AssetVersionSummary {
  checksum?: string | null
  metadata?: {
    capture_media?: { kind?: string; duration_seconds?: number | null }
    duration_seconds?: number | null
  }

  id: string
  version_number: number
  filename: string
  mime: string
  size_bytes: number | string | null
  status: string
  created_at: string
}

export interface DeletedMailSource {
  email_message_id: string
  mailbox_account_id: string
  subject: string | null
  deleted_at: string
}

export interface AssetListItem {
  /** Core returns only source mailboxes readable by the acting user. */
  deleted_mail_sources?: DeletedMailSource[]

  media_transcript?: {
    asset_version_id: string
    provenance: 'voice_input.transcription'
    coverage: 'complete'
    empty: boolean
    /** Model that produced the stored transcript; absent on an older Core. */
    model_used?: string | null
    /** True when the fallback model produced it because the selected one did not deliver. */
    fallback_used?: boolean
    /** Compare mode: every model's stored result, texts included. Absent/empty = single transcript. */
    variants?: Array<{
      model: string
      provider?: string
      status: 'ok' | 'failed'
      text: string | null
      language?: string | null
      latency_ms?: number | null
      created_at?: string
      failure?: { code: string; reason: string | null; provider_message?: string | null } | null
    }>
  } | null
  work_capture_slot_id?: string | null

  work_capture_id?: string | null
  work_capture_derived_from_asset_id?: string | null
  /** Core-computed safe list marker; does not expose the asset version metadata. */
  is_audio_derived?: boolean
  processing_authorized_at?: string | null

  id: string
  owner_id: string
  title: string | null
  description: string | null
  original_filename: string
  mime: string
  size_bytes: number | string | null
  original_image_url?: string | null
  thumbnail_image_url?: string | null
  current_version: number
  status: string
  created_at: string
  updated_at: string
  type: AssetTypeFilter | 'other'
  tags: AssetTag[]
  folders: AssetFolder[]
  entity_links: AssetEntityLink[]
  current_version_info: AssetVersionSummary | null
}

export interface AssetVersionDetail extends AssetVersionSummary {
  asset_id: string
  storage_bucket: string
  storage_path: string
  checksum: string | null
  metadata: Record<string, any>
  created_by: string
  deleted_at: string | null
  updated_at: string
}

export interface AssetExtractedText {
  coverage_status: string
  metadata_json: Record<string, unknown>
  asset_version_id: string
  text_plain: string
  text_source: string
  confidence: number | null
  normalized_char_count: number
  created_at: string
  updated_at: string
}

export interface AssetExtractionAttempt {
  id: string
  asset_id: string
  asset_version_id: string
  asset_processing_job_id: string | null
  source: string
  status: string
  quality_state: string
  char_count: number
  normalized_char_count: number
  page_count: number | null
  confidence: number | null
  warnings_json: unknown[]
  errors_json: unknown[]
  metadata: Record<string, unknown> | null
  started_at: string
  finished_at: string
  created_at: string
}

export interface AssetDetail extends Omit<AssetListItem, 'current_version_info'> {
  read_only: boolean
  no_ai_usage: boolean
  deleted_at: string | null
  versions: AssetVersionDetail[]
  text: AssetExtractedText[]
  current_text: AssetExtractedText | null
  extraction_attempts: AssetExtractionAttempt[]
  derivatives: Array<{
    id: string
    asset_version_id: string
    variant: string
    status: string
    mime: string | null
    size_bytes: number | string | null
    created_at: string
    updated_at: string
  }>
  chat_upload?: {
    id: string
    status: 'ready' | 'preparing' | 'blocked' | 'unsupported' | 'cancelled' | 'failed'
    readiness:
      | 'ready'
      | 'ready_partial'
      | 'queued_runnable'
      | 'running'
      | 'blocked'
      | 'unsupported'
      | 'cancelled'
      | 'failed'
    asset_id: string
    asset_version_id: string
    original_filename: string
    mime: string
    size_bytes: number
    checksum: string
    coverage_status: string | null
    text_char_count: number | null
    error: Record<string, unknown> | null
    expires_at: string
    folder_id: string
    dedup_reused: boolean
    duplicate_check_status?: 'checked' | 'unavailable'
    duplicate_of?: AssetDuplicateReference | null
  } | null
  /** Core's exact server-side comparison after storing the upload. */
  duplicate_check_status?: 'checked' | 'unavailable'
  duplicate_of?: AssetDuplicateReference | null
}

export interface AssetDuplicateReference {
  asset_id: string
  name: string
  uploaded_at: string
}

export interface AssetDuplicateMatch extends AssetDuplicateReference {
  mime: string | null
  size_bytes: number
  confidence: 'exact' | 'probable'
}

export interface AssetDuplicateCheckResult {
  status: 'checked' | 'unavailable'
  /** Complete newest-first result set; Core does not cap this list. */
  matches: AssetDuplicateMatch[]
  matches_count: number
  /** Local-only key for remembering an explicit choice during this browser session. */
  candidate_fingerprint?: string
}

export const ASSET_DUPLICATE_FULL_SHA256_MAX_BYTES = 64 * 1024 * 1024
export const ASSET_DUPLICATE_HEAD_TAIL_BYTES = 4 * 1024 * 1024

function sha256Hex(bytes: Uint8Array): Promise<string> {
  return globalThis.crypto.subtle
    .digest('SHA-256', bytes)
    .then((digest) =>
      Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
    )
}

/** Browser candidate for Core's pre-upload hint. The uploaded bytes remain Core's authority. */
export async function checkAssetDuplicates(file: File): Promise<AssetDuplicateCheckResult> {
  let candidate_sha256: string | undefined
  let candidate_fingerprint_kind: 'full_sha256' | 'head_tail_sha256_v1' | undefined
  if (globalThis.crypto?.subtle) {
    try {
      if (file.size <= ASSET_DUPLICATE_FULL_SHA256_MAX_BYTES) {
        candidate_sha256 = await sha256Hex(new Uint8Array(await file.arrayBuffer()))
        candidate_fingerprint_kind = 'full_sha256'
      } else {
        const edge = ASSET_DUPLICATE_HEAD_TAIL_BYTES
        const first = new Uint8Array(await file.slice(0, edge).arrayBuffer())
        const last = new Uint8Array(await file.slice(Math.max(0, file.size - edge)).arrayBuffer())
        const candidate = new Uint8Array(first.length + last.length + 8)
        candidate.set(first, 0)
        candidate.set(last, first.length)
        new DataView(candidate.buffer).setBigUint64(candidate.length - 8, BigInt(file.size), false)
        candidate_sha256 = await sha256Hex(candidate)
        candidate_fingerprint_kind = 'head_tail_sha256_v1'
      }
    } catch {
      /* Name and size still allow Core's explicitly probable fallback. */
    }
  }
  const result = await assetsAPI.checkDuplicates({
    filename: file.name,
    size_bytes: file.size,
    ...(file.type ? { mime: file.type } : {}),
    ...(candidate_sha256 ? { candidate_sha256, candidate_fingerprint_kind } : {}),
  })
  return {
    ...result,
    ...(candidate_sha256 && candidate_fingerprint_kind
      ? { candidate_fingerprint: `${candidate_fingerprint_kind}:${candidate_sha256}` }
      : {}),
  }
}

export interface ListAssetsFilters {
  work_capture_id?: string

  cursor?: string
  limit?: number
  type?: AssetTypeFilter
  tag?: string
  folder_id?: string
  entity_type?: string
  entity_id?: string
  uploader?: string
  date_from?: string
  date_to?: string
  size_min?: number
  size_max?: number
  search?: string
}
export interface AssetRequestScope {
  tenantId: string
  userId: string
}

export interface ListAssetsResponse {
  items: AssetListItem[]
  next_cursor: string | null
  /** Task lists only: how many shared attachments the reader can open and how many no longer. */
  attachment_access?: { available_count: number; unavailable_count: number }
}

export interface InitUploadInput {
  work_capture_slot_id?: string
  capture_duration_seconds?: number

  work_capture_id?: string

  filename: string
  mime: string
  size: number
  title?: string
  description?: string
  entity_links?: AssetEntityLink[]
  read_only?: boolean
  no_ai_usage?: boolean
}

export interface InitUploadResponse {
  already_uploaded?: boolean
  reused_upload?: boolean

  asset_id: string
  asset_version_id: string
  version_number: number
  bucket: string
  storage_path: string
  signed_upload_url: string
  signed_upload_token?: string
  max_size_bytes: number
  resumable_recommended: boolean
}

export interface FinalizeUploadInput {
  asset_id: string
  asset_version_id: string
  actual_size: number
  checksum?: string
  detected_mime?: string
}

export interface CreateVersionInput {
  filename: string
  mime: string
  size: number
}

export interface UpdateAssetInput {
  title?: string | null
  description?: string | null
  read_only?: boolean
  no_ai_usage?: boolean
  tags?: string[]
  folder_ids?: string[]
  entity_links?: AssetEntityLink[]
}

/** Real transfer state of one upload request: bytes the browser has sent so far. */
export interface DirectUploadProgress {
  loadedBytes: number
  totalBytes: number
}

/**
 * How long an upload request may stay silent — no sent bytes reported and no answer — before it is
 * ended. A slow upload is not silent; this only ends a request nobody answers.
 */
export const UPLOAD_SILENCE_TIMEOUT_MS = 120_000
/**
 * How long the server may take to answer once every byte has been sent. It stores and verifies the
 * whole file in that time, which for a recording of several hundred MB takes far longer than a
 * pause between two progress reports.
 */
export const UPLOAD_ANSWER_TIMEOUT_MS = 600_000

/** The request was ended because nothing was sent and nothing was answered for the time above. */
export class UploadSilentError extends Error {
  constructor(readonly silentForMs: number) {
    super('The upload got no answer.')
    this.name = 'UploadSilentError'
  }
}

/** The connection failed or was closed before an answer arrived. */
export class UploadConnectionError extends Error {
  constructor() {
    super('The upload connection was interrupted.')
    this.name = 'UploadConnectionError'
  }
}

export interface DirectUploadOptions {
  /** Called with real sent bytes. Passing it sends the request through XMLHttpRequest. */
  onProgress?: (progress: DirectUploadProgress) => void
  /** Every byte of the request has left the browser; what follows is the server storing the file. */
  onSent?: () => void
  /** Aborts the request. The upload is one request: an aborted or dropped upload starts again from zero. */
  signal?: AbortSignal
}

export interface SignedUploadOptions extends DirectUploadOptions {
  /** The MIME accepted during initialization, including archive types browsers do not identify. */
  contentType?: string
}

export interface DirectUploadInput {
  title?: string
  description?: string
  entity_links?: AssetEntityLink[]
  read_only?: boolean
  no_ai_usage?: boolean
  usage?: 'chat' | 'dam'
  thread_id?: string
}

export interface CreateFolderInput {
  name: string
  parent_id?: string | null
}

export interface AssetFile {
  blob: Blob
  filename: string
  mime: string
}

/**
 * An asset API failure with the server's stable reason code. The message is unchanged, so callers
 * that only read `error.message` behave as before; callers that need to tell reasons apart read
 * `code` (for example `UPLOAD_RESOURCE_QUOTA_EXCEEDED`, `ASSET_FILE_NOT_READY`).
 */
export class AssetApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    /** Structured, non-secret facts the server attached to the failure (e.g. quota numbers). */
    readonly details: Record<string, unknown> | null = null
  ) {
    super(message)
    this.name = 'AssetApiError'
  }
}

function readErrorCode(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null
  const record = data as { code?: unknown; error?: unknown }
  if (typeof record.code === 'string') return record.code
  if (typeof record.error === 'object' && record.error !== null) {
    const nested = (record.error as { code?: unknown }).code
    if (typeof nested === 'string') return nested
  }
  return null
}

async function parseResponse<T>(response: Response): Promise<T> {
  if (response.ok) {
    return response.json()
  }

  let message = `${response.status} ${response.statusText}`
  let code: string | null = null
  let details: Record<string, unknown> | null = null
  try {
    const data = await response.json()
    message = extractApiErrorMessage(data, message)
    code = readErrorCode(data)
    details = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : null
  } catch {
    // Keep fallback message
  }

  throw new AssetApiError(message, response.status, code, details)
}

/**
 * One multipart request with upload progress. `fetch` reports no sent bytes, so this path uses
 * XMLHttpRequest and hands the answer back as a `Response` for the shared parser.
 */
function sendUploadWithProgress(
  url: string,
  headers: Headers,
  body: FormData,
  options: DirectUploadOptions
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const abortError = () => new DOMException('The upload was cancelled.', 'AbortError')
    if (options.signal?.aborted) {
      reject(abortError())
      return
    }
    const request = new XMLHttpRequest()
    request.open('POST', url)
    headers.forEach((value, name) => request.setRequestHeader(name, value))

    /* Ended when the request is silent for too long, so a chip can never wait for ever. The timer
       is re-armed by every progress report: a large file on a slow line is never cut off. */
    let silent = false
    let silenceTimer: ReturnType<typeof setTimeout> | null = null
    let silenceLimitMs = UPLOAD_SILENCE_TIMEOUT_MS
    const armSilenceTimer = (limitMs = silenceLimitMs) => {
      silenceLimitMs = limitMs
      if (silenceTimer) clearTimeout(silenceTimer)
      silenceTimer = setTimeout(() => {
        silent = true
        request.abort()
      }, limitMs)
    }
    const onAbort = () => request.abort()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const done = () => {
      if (silenceTimer) clearTimeout(silenceTimer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    request.upload.onprogress = (event) => {
      armSilenceTimer()
      if (event.lengthComputable) {
        options.onProgress?.({ loadedBytes: event.loaded, totalBytes: event.total })
      }
    }
    request.upload.onload = () => {
      armSilenceTimer(UPLOAD_ANSWER_TIMEOUT_MS)
      options.onSent?.()
    }
    request.onload = () => {
      done()
      /* A Response may not carry a body with these statuses. */
      const bodyless = request.status === 204 || request.status === 205 || request.status === 304
      resolve(
        new Response(bodyless ? null : request.responseText, {
          status: request.status,
          statusText: request.statusText,
          headers: {
            'Content-Type': request.getResponseHeader('Content-Type') ?? 'application/json',
          },
        })
      )
    }
    request.onerror = () => {
      done()
      reject(new UploadConnectionError())
    }
    request.ontimeout = () => {
      done()
      reject(new UploadSilentError(silenceLimitMs))
    }
    request.onabort = () => {
      done()
      reject(silent ? new UploadSilentError(silenceLimitMs) : abortError())
    }
    armSilenceTimer()
    request.send(body)
  })
}

export class AssetsAPIClient {
  private resolveBaseUrl(): string {
    return getApiBaseUrl()
  }

  async checkDuplicates(input: {
    filename: string
    size_bytes: number
    mime?: string
    candidate_sha256?: string
    candidate_fingerprint_kind?: 'full_sha256' | 'head_tail_sha256_v1'
  }): Promise<AssetDuplicateCheckResult> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/assets/duplicate-check`, {
      method: 'POST',
      headers: await this.getRequestHeaders(),
      body: JSON.stringify(input),
      cache: 'no-store',
    })
    return parseResponse<AssetDuplicateCheckResult>(response)
  }
  private async getRequestHeaders(scope?: AssetRequestScope): Promise<HeadersInit> {
    if (!scope) return getAuthHeaders()
    const session = await getAuthenticatedSession()
    if (!session?.access_token || session.user.id !== scope.userId) {
      throw new Error('The authenticated user no longer matches the DAM query scope.')
    }
    const headers = new Headers(await getAuthHeaders({ session: async () => session }))
    headers.set('X-SARA-Tenant-ID', scope.tenantId)
    return headers
  }

  async listAssets(
    filters: ListAssetsFilters = {},
    scope?: AssetRequestScope
  ): Promise<ListAssetsResponse> {
    const query = new URLSearchParams()

    if (filters.work_capture_id) query.set('work_capture_id', filters.work_capture_id)
    if (filters.cursor) query.set('cursor', filters.cursor)
    if (filters.limit) query.set('limit', String(filters.limit))
    if (filters.type) query.set('type', filters.type)
    if (filters.tag) query.set('tag', filters.tag)
    if (filters.folder_id) query.set('folder_id', filters.folder_id)
    if (filters.entity_type) query.set('entity_type', filters.entity_type)
    if (filters.entity_id) query.set('entity_id', filters.entity_id)
    if (filters.uploader) query.set('uploader', filters.uploader)
    if (filters.date_from) query.set('date_from', filters.date_from)
    if (filters.date_to) query.set('date_to', filters.date_to)
    if (typeof filters.size_min === 'number') query.set('size_min', String(filters.size_min))
    if (typeof filters.size_max === 'number') query.set('size_max', String(filters.size_max))
    if (filters.search) query.set('search', filters.search)

    const response = await fetch(`${this.resolveBaseUrl()}/api/assets?${query.toString()}`, {
      headers: await this.getRequestHeaders(scope),
      cache: 'no-store',
    })

    return parseResponse<ListAssetsResponse>(response)
  }

  async getAsset(assetId: string, scope?: AssetRequestScope): Promise<AssetDetail> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/assets/${assetId}`, {
      headers: await this.getRequestHeaders(scope),
      cache: 'no-store',
    })

    return parseResponse<AssetDetail>(response)
  }

  async listFolders(scope?: AssetRequestScope): Promise<{ items: AssetFolder[] }> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/assets/folders`, {
      headers: await this.getRequestHeaders(scope),
      cache: 'no-store',
    })

    return parseResponse<{ items: AssetFolder[] }>(response)
  }

  async createFolder(input: CreateFolderInput, scope?: AssetRequestScope): Promise<AssetFolder> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/assets/folders`, {
      method: 'POST',
      headers: await this.getRequestHeaders(scope),
      body: JSON.stringify(input),
    })

    return parseResponse<AssetFolder>(response)
  }

  async initUpload(input: InitUploadInput): Promise<InitUploadResponse> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/assets/init-upload`, {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
    })

    return parseResponse<InitUploadResponse>(response)
  }

  /**
   * Upload an initialized asset. Keep `init` when retrying so TUS resumes the same object;
   * a different asset version has a different fingerprint, even for the same selected file.
   */
  async uploadSigned(
    file: File,
    init: InitUploadResponse,
    options: SignedUploadOptions = {}
  ): Promise<AssetDetail> {
    const abortError = () => new DOMException('The upload was cancelled.', 'AbortError')
    if (options.signal?.aborted) throw abortError()
    // Retain the initiating actor/workspace for finalization if the UI switches scope meanwhile.
    const headers = await getAuthHeaders()
    const contentType = options.contentType || file.type || 'application/octet-stream'
    const configuredStorage = new URL(getSupabaseUrl())
    const signedUrl = new URL(init.signed_upload_url, configuredStorage)
    signedUrl.protocol = configuredStorage.protocol
    signedUrl.host = configuredStorage.host
    const requestUrl = rewriteStorageUrl(signedUrl.toString()) || signedUrl.toString()
    if (!init.already_uploaded) {
      if (file.size > 6 * 1024 * 1024 || init.resumable_recommended) {
        if (!init.signed_upload_token) throw new Error('The resumable upload signature is missing.')
        const { Upload } = await import('tus-js-client')
        if (options.signal?.aborted) throw abortError()
        const endpoint = new URL('/storage/v1/upload/resumable/sign', requestUrl).toString()
        await new Promise<void>((resolve, reject) => {
          let settled = false
          const finish = (error?: Error) => {
            if (settled) return
            settled = true
            options.signal?.removeEventListener('abort', abort)
            if (error) reject(error)
            else resolve()
          }
          const upload = new Upload(file, {
            endpoint,
            headers: { 'x-signature': init.signed_upload_token! },
            chunkSize: 6 * 1024 * 1024,
            retryDelays: [0, 3000, 5000, 10000, 20000],
            uploadDataDuringCreation: true,
            removeFingerprintOnSuccess: true,
            fingerprint: async () => `sara-asset:${init.asset_version_id}:${file.size}:${file.lastModified}`,
            metadata: {
              bucketName: init.bucket,
              objectName: init.storage_path,
              contentType,
            },
            // Stored resume URLs must never send the signature outside this Storage origin/path.
            onBeforeRequest: (request) => {
              const url = new URL(request.getURL())
              if (url.origin !== new URL(endpoint).origin ||
                  !url.pathname.startsWith('/storage/v1/upload/resumable/')) {
                throw new Error('The resumable upload URL does not match this storage endpoint.')
              }
            },
            onProgress: (loadedBytes, totalBytes) => options.onProgress?.({ loadedBytes, totalBytes }),
            onError: (error) => finish(error),
            onSuccess: () => finish(),
          })
          const abort = () => {
            void upload.abort().then(() => finish(abortError()), (error: Error) => finish(error))
          }
          options.signal?.addEventListener('abort', abort, { once: true })
          void upload.findPreviousUploads().then((previous) => {
            if (settled || options.signal?.aborted) return finish(abortError())
            const sameObject = previous.find((candidate) =>
              candidate.size === file.size && candidate.metadata.bucketName === init.bucket &&
              candidate.metadata.objectName === init.storage_path
            )
            if (sameObject) upload.resumeFromPreviousUpload(sameObject)
            upload.start()
          }).catch((error: Error) => finish(error))
        })
      } else {
        await new Promise<void>((resolve, reject) => {
          const request = new XMLHttpRequest()
          const abort = () => request.abort()
          const finish = (error?: Error) => {
            options.signal?.removeEventListener('abort', abort)
            if (error) reject(error)
            else resolve()
          }
          request.open('PUT', requestUrl)
          request.setRequestHeader('Content-Type', contentType)
          request.upload.onprogress = (event) => options.onProgress?.({
            loadedBytes: event.loaded, totalBytes: event.lengthComputable ? event.total : file.size,
          })
          request.onload = () => request.status >= 200 && request.status < 300
            ? finish() : finish(new AssetApiError(
              `Upload failed: ${request.status} ${request.statusText}`, request.status, 'SIGNED_UPLOAD_FAILED'
            ))
          request.onerror = () => finish(new UploadConnectionError())
          request.onabort = () => finish(abortError())
          options.signal?.addEventListener('abort', abort, { once: true })
          if (options.signal?.aborted) return finish(abortError())
          request.send(file)
        })
      }
    }
    // Finalization can fail independently; a retry must not re-upload an already stored object.
    init.already_uploaded = true
    if (options.signal?.aborted) throw abortError()
    options.onSent?.()
    const response = await fetch(`${this.resolveBaseUrl()}/api/assets/finalize-upload`, {
      method: 'POST', headers, signal: options.signal,
      body: JSON.stringify({
        asset_id: init.asset_id,
        asset_version_id: init.asset_version_id,
        actual_size: file.size,
      } satisfies FinalizeUploadInput),
    })
    return parseResponse<AssetDetail>(response)
  }

  async uploadDirect(
    file: File,
    input: DirectUploadInput = {},
    options: DirectUploadOptions = {}
  ): Promise<AssetDetail> {
    const headers = new Headers(await getAuthHeaders())
    headers.delete('Content-Type')
    headers.set('X-Upload-Size', String(file.size))
    headers.set('X-Upload-Idempotency-Key', crypto.randomUUID())

    const formData = new FormData()
    if (input.title) formData.append('title', input.title)
    if (input.description) formData.append('description', input.description)
    if (input.entity_links?.length) {
      formData.append('entity_links_json', JSON.stringify(input.entity_links))
    }
    if (typeof input.read_only === 'boolean') formData.append('read_only', String(input.read_only))
    if (typeof input.no_ai_usage === 'boolean') {
      formData.append('no_ai_usage', String(input.no_ai_usage))
    }
    if (input.usage) formData.append('usage', input.usage)
    if (input.thread_id) formData.append('thread_id', input.thread_id)
    formData.append('size_bytes', String(file.size))
    formData.append('file', file, file.name)

    const url = `${this.resolveBaseUrl()}/api/assets/upload`
    if (options.onProgress || options.signal) {
      return parseResponse<AssetDetail>(
        await sendUploadWithProgress(url, headers, formData, options)
      )
    }

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: formData,
    })

    return parseResponse<AssetDetail>(response)
  }

  async cancelChatUploadDraft(draftId: string): Promise<void> {
    const headers = new Headers(await getAuthHeaders())
    headers.delete('Content-Type')

    const response = await fetch(
      `${this.resolveBaseUrl()}/api/assets/chat-upload-drafts/${draftId}`,
      {
        method: 'DELETE',
        headers,
      }
    )
    if (!response.ok) {
      await parseResponse(response)
    }
  }

  async revokeWorkCaptureProcessing(assetId: string): Promise<AssetDetail> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/assets/${encodeURIComponent(assetId)}/revoke-processing`,
      { method: 'POST', headers: await getAuthHeaders() }
    )
    return parseResponse<AssetDetail>(response)
  }

  async authorizeWorkCaptureProcessing(assetId: string): Promise<AssetDetail> {
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/assets/${assetId}/authorize-processing`,
      {
        method: 'POST',
        headers: await getAuthHeaders(),
      }
    )
    return parseResponse<AssetDetail>(response)
  }

  async finalizeUpload(input: FinalizeUploadInput): Promise<AssetDetail> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/assets/finalize-upload`, {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
    })

    return parseResponse<AssetDetail>(response)
  }

  async updateAsset(
    assetId: string,
    input: UpdateAssetInput,
    scope?: AssetRequestScope
  ): Promise<AssetDetail> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/assets/${assetId}`, {
      method: 'PATCH',
      headers: await this.getRequestHeaders(scope),
      body: JSON.stringify(input),
    })

    return parseResponse<AssetDetail>(response)
  }

  /** Add one link; the file's other links stay. */
  async addEntityLink(
    assetId: string,
    link: { entity_type: LinkableEntityType; entity_id: string },
    scope?: AssetRequestScope
  ): Promise<AssetDetail> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/assets/${assetId}/links`, {
      method: 'POST',
      headers: await this.getRequestHeaders(scope),
      body: JSON.stringify(link),
    })
    return parseResponse<AssetDetail>(response)
  }

  /** Remove exactly this one link. */
  async removeEntityLink(
    assetId: string,
    link: { entity_type: LinkableEntityType; entity_id: string },
    scope?: AssetRequestScope
  ): Promise<AssetDetail> {
    const headers = new Headers(await this.getRequestHeaders(scope))
    headers.delete('Content-Type')
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/assets/${assetId}/links/${encodeURIComponent(link.entity_type)}/${encodeURIComponent(link.entity_id)}`,
      { method: 'DELETE', headers }
    )
    return parseResponse<AssetDetail>(response)
  }

  /** The tenant's stored bytes against its storage quota; null when Core cannot answer. */
  async getStorageUsage(): Promise<{ stored_bytes: number; stored_objects: number; limit_bytes: number } | null> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/assets/storage-usage`, {
      headers: await this.getRequestHeaders(),
      cache: 'no-store',
    })
    if (response.status === 404) return null
    return parseResponse<{ stored_bytes: number; stored_objects: number; limit_bytes: number }>(response)
  }

  async getHistory(assetId: string, scope?: AssetRequestScope): Promise<{ items: AssetHistoryEntry[] }> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/assets/${assetId}/history`, {
      headers: await this.getRequestHeaders(scope),
      cache: 'no-store',
    })
    return parseResponse<{ items: AssetHistoryEntry[] }>(response)
  }

  /** Contacts, companies, projects, initiatives and tasks matching a name (max 20, visibility-scoped). */
  async searchLinkTargets(query: string, options: { signal?: AbortSignal } = {}): Promise<LinkTarget[]> {
    const params = new URLSearchParams({ q: query, types: LINKABLE_ENTITY_TYPES.join(','), limit: '20' })
    const response = await fetch(`${this.resolveBaseUrl()}/api/search/records?${params.toString()}`, {
      headers: await this.getRequestHeaders(),
      cache: 'no-store',
      signal: options.signal,
    })
    const payload = await parseResponse<{ items?: unknown[] }>(response)
    return (payload.items ?? []).flatMap((item) => {
      const hit = item as Partial<LinkTarget> & { title?: string; detail?: string | null }
      const name = typeof hit.name === 'string' ? hit.name : typeof hit.title === 'string' ? hit.title : ''
      return typeof hit.type === 'string' && isLinkableEntityType(hit.type) && typeof hit.id === 'string' && name
        ? [{ type: hit.type, id: hit.id, name, extra: typeof hit.extra === 'string' ? hit.extra : hit.detail ?? null }]
        : []
    })
  }

  /**
   * One page of the same record search with its paging answer kept. The chat composer's context
   * picker filters by type on the server, so a type filter never hides rows behind a page of other
   * types, and it loads further pages through `next_offset`. An empty query is valid: Core then
   * returns the first visible records ordered by name.
   */
  async searchRecordPage(
    query: string,
    options: { types?: readonly LinkableEntityType[]; offset?: number; signal?: AbortSignal } = {}
  ): Promise<{ items: LinkTarget[]; hasMore: boolean; nextOffset: number | null }> {
    const types = options.types && options.types.length > 0 ? options.types : LINKABLE_ENTITY_TYPES
    const params = new URLSearchParams({ q: query, types: types.join(','), limit: '20' })
    if (options.offset) params.set('offset', String(options.offset))
    const response = await fetch(`${this.resolveBaseUrl()}/api/search/records?${params.toString()}`, {
      headers: await this.getRequestHeaders(),
      cache: 'no-store',
      signal: options.signal,
    })
    const payload = await parseResponse<{ items?: unknown[]; has_more?: boolean; next_offset?: number | null }>(response)
    const items = (payload.items ?? []).flatMap((item) => {
      const hit = item as Partial<LinkTarget> & { title?: string; detail?: string | null }
      const name = typeof hit.name === 'string' ? hit.name : typeof hit.title === 'string' ? hit.title : ''
      return typeof hit.type === 'string' && isLinkableEntityType(hit.type) && typeof hit.id === 'string' && name
        ? [{ type: hit.type, id: hit.id, name, extra: typeof hit.extra === 'string' ? hit.extra : hit.detail ?? null }]
        : []
    })
    return {
      items,
      hasMore: payload.has_more === true,
      nextOffset: typeof payload.next_offset === 'number' ? payload.next_offset : null,
    }
  }

  async createVersion(assetId: string, input: CreateVersionInput): Promise<InitUploadResponse> {
    const response = await fetch(`${this.resolveBaseUrl()}/api/assets/${assetId}/version`, {
      method: 'POST',
      headers: await getAuthHeaders(),
      body: JSON.stringify(input),
    })

    return parseResponse<InitUploadResponse>(response)
  }

  async deleteAsset(assetId: string): Promise<void> {
    const headers = new Headers(await getAuthHeaders())
    headers.delete('Content-Type')
    const response = await fetch(`${this.resolveBaseUrl()}/api/assets/${assetId}`, {
      method: 'DELETE',
      headers,
    })

    if (!response.ok) {
      await parseResponse(response)
    }
  }

  async deleteVersion(assetId: string, version: number): Promise<AssetDetail> {
    const headers = new Headers(await getAuthHeaders())
    headers.delete('Content-Type')
    const response = await fetch(
      `${this.resolveBaseUrl()}/api/assets/${assetId}/version/${version}`,
      {
        method: 'DELETE',
        headers,
      }
    )

    return parseResponse<AssetDetail>(response)
  }

  async createDownloadUrl(
    assetId: string,
    options?: { version?: number; ttl_seconds?: number; preview?: boolean }
  ): Promise<{
    url: string
    expires_in: number
    requires_auth?: boolean
    asset_id: string
    version_number: number
    filename: string
  }> {
    const params = new URLSearchParams()
    if (options?.version) params.set('version', String(options.version))
    if (options?.ttl_seconds) params.set('ttl_seconds', String(options.ttl_seconds))
    // A picture for the screen instead of the original; Core makes one for every image it can read.
    if (options?.preview) params.set('variant', 'preview')

    const response = await fetch(
      `${this.resolveBaseUrl()}/api/assets/${assetId}/download${params.toString() ? `?${params.toString()}` : ''}`,
      {
        headers: await getAuthHeaders(),
      }
    )

    return parseResponse(response)
  }

  async fetchAssetFile(
    assetId: string,
    options?: { version?: number; preview?: boolean; signal?: AbortSignal }
  ): Promise<AssetFile> {
    const download = await this.createDownloadUrl(assetId, options)
    const response = await fetch(download.url, {
      signal: options?.signal,
      cache: 'no-store',
      headers: await getAuthHeaders(),
    })
    if (!response.ok) {
      await parseResponse(response)
    }

    const mime =
      response.headers.get('Content-Type')?.split(';', 1)[0]?.trim() || 'application/octet-stream'
    if (mime === 'application/json') {
      throw new Error('The asset file is unavailable.')
    }

    return {
      blob: await response.blob(),
      filename: download.filename,
      mime,
    }
  }
}

export const assetsAPI = new AssetsAPIClient()
