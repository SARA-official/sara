import { withProviderBudgetSource } from '../ai-runtime/usage/budget/ProviderBudgetSourceContext'
import { MAIL_SOURCE_PROVIDERS } from '../services/contacts/read/scope/AuthorizedContactScope'
import { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { isTenantAdmin, requireAuth } from '../middleware/auth'
import { requireServiceRoleKey } from '../security/serviceRoleKey'
import {
  assetService,
  AssetNotFoundError,
  LINKABLE_ASSET_ENTITY_TYPES,
  AssetFileNotReadyError,
  StreamedAssetLimitError,
  type DuplicateAssetLookupInput,
  type InitUploadResult,
} from '../services/AssetService'
import { getDatabase } from '../config/database'
import { withIndependentDatabaseConnectionScope } from '../config/database-connection-scope'
import { WorkCaptureService } from '../services/WorkCaptureService'
import { env } from '../config/env'
import { withRequestRunTestProvenance } from './runTestProvenance'
import { getPublicAppUrl, isOwnPublicOrigin } from '../utils/publicUrls'
import {
  mailAttachmentAssetAccessPredicate,
  resolvePreparedObjectMailboxAccess,
  type PreparedObjectMailboxAccess,
} from '../services/prepared-metadata/PreparedObjectReadService'
import { chatUploadService, isChatVisionImageMime } from '../services/ChatUploadService'
import { resolveAssetTextExtractionSupport } from '../services/assetTextExtraction'
import { chatUploadLimitsService } from '../settings/upload-limits'
import {
  UploadResourceQuotaError,
  chatActiveDraftBytesMaximum,
  uploadResourceLifecycleService,
} from '../services/UploadResourceLifecycleService'
import { CHAT_UPLOAD_HARD_MAX_FILE_BYTES, isAudioUploadMime } from '@sara/contracts'
import {
  AUDIO_PRESENTATION_SETTINGS_LOCATION,
  audioPresentationSettingsService,
  audioUploadLimitMessage,
} from '../services/AudioPresentationSettingsService'

// Work capture uploads are browser requests. Keep server-to-server upload responses unchanged.
function captureUploadResponse(result: InitUploadResult, publicOrigin: string | null): InitUploadResult {
  const { superseded_asset_version_id: _superseded, ...response } = result
  if (!publicOrigin || !response.signed_upload_url) return response
  const signed = new URL(response.signed_upload_url)
  return {
    ...response,
    signed_upload_url: new URL(`${signed.pathname}${signed.search}`, publicOrigin).toString(),
  }
}

const LinkableEntityLinkSchema = z.object({
  entity_type: z.enum(LINKABLE_ASSET_ENTITY_TYPES),
  entity_id: z.string().uuid(),
})

const EntityLinkSchema = z.object({
  entity_type: z.string().min(1),
  entity_id: z.string().uuid(),
})

const InitUploadSchema = z.object({
  work_capture_slot_id: z.string().uuid().optional(),
  capture_duration_seconds: z.number().finite().nonnegative().optional(),
  work_capture_id: z.string().uuid().optional(),
  tenant_id: z.string().uuid().optional(),
  filename: z.string().min(1),
  mime: z.string().min(1),
  size: z.number().int().positive(),
  title: z.string().optional(),
  description: z.string().optional(),
  entity_links: z.array(EntityLinkSchema).optional(),
  read_only: z.boolean().optional(),
  no_ai_usage: z.boolean().optional(),
})

const DirectUploadUsageSchema = z.enum(['chat', 'dam']).optional()

const CHAT_UPLOAD_EXTENSIONS = new Set([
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

const CHAT_UPLOAD_RASTER_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp'])

const FinalizeUploadSchema = z.object({
  asset_id: z.string().uuid(),
  asset_version_id: z.string().uuid(),
  actual_size: z.number().int().positive(),
  checksum: z.string().optional(),
  detected_mime: z.string().optional(),
})

const InitIngestSchema = z.object({
  tenant_id: z.string().uuid(),
  owner_id: z.string().uuid(),
  filename: z.string().min(1),
  mime: z.string().min(1),
  size: z.number().int().positive().nullable().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  entity_links: z.array(EntityLinkSchema).optional(),
  source: z
    .object({
      source_provider: z.enum([...MAIL_SOURCE_PROVIDERS, 'sara']),
      source_account_id: z.string().uuid().nullable().optional(),
      source_object_id: z.string().min(1),
      source_parent_type: z.string().optional(),
      source_parent_id: z.string().uuid().optional(),
    })
    .optional(),
})

const FinalizeIngestSchema = z.object({
  tenant_id: z.string().uuid(),
  asset_id: z.string().uuid(),
  asset_version_id: z.string().uuid(),
  actual_size: z.number().int().positive(),
  checksum: z.string().optional(),
  detected_mime: z.string().optional(),
})

const ListAssetsSchema = z.object({
  work_capture_id: z.string().uuid().optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().positive().max(100).optional(),
  type: z.enum(['image', 'document', 'audio', 'video', 'other']).optional(),
  tag: z.string().optional(),
  folder_id: z.string().uuid().optional(),
  entity_type: z.string().optional(),
  entity_id: z.string().uuid().optional(),
  uploader: z.string().uuid().optional(),
  date_from: z.coerce.date().optional(),
  date_to: z.coerce.date().optional(),
  size_min: z.coerce.number().int().nonnegative().optional(),
  size_max: z.coerce.number().int().nonnegative().optional(),
  search: z.string().optional(),
})

const UpdateAssetSchema = z.object({
  title: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  read_only: z.boolean().optional(),
  no_ai_usage: z.boolean().optional(),
  tags: z.array(z.string().min(1)).optional(),
  folder_ids: z.array(z.string().uuid()).optional(),
  entity_links: z.array(EntityLinkSchema).optional(),
})

const CreateVersionSchema = z.object({
  filename: z.string().min(1),
  mime: z.string().min(1),
  size: z.number().int().positive(),
})

const DownloadQuerySchema = z.object({
  version: z.coerce.number().int().positive().optional(),
  ttl_seconds: z.coerce.number().int().min(30).max(3600).optional(),
  variant: z.enum(['thumb_256', 'preview']).optional(),
})

const DownloadFileQuerySchema = z.object({
  token: z.string().min(1),
})

const ChatUploadDraftParamsSchema = z.object({
  draftId: z.string().uuid(),
})

const ProcessJobsSchema = z.object({
  worker_id: z.string().min(1).optional(),
  limit: z.number().int().positive().max(100).optional(),
})

const ProcessingJobParamsSchema = z.object({
  id: z.string().uuid(),
})

const CreateFolderSchema = z.object({
  name: z.string().min(1),
  parent_id: z.string().uuid().nullable().optional(),
})

const DuplicateCheckSchema = z
  .object({
    filename: z.string().min(1).max(512),
    size_bytes: z.number().int().nonnegative(),
    mime: z.string().max(255).nullable().optional(),
    candidate_sha256: z.string().regex(/^[a-f0-9]{64}$/i).nullable().optional(),
    candidate_fingerprint_kind: z.enum(['full_sha256', 'head_tail_sha256_v1']).optional(),
  })
  .strict()

function headerValue(value: string | string[] | undefined): string | null {
  if (!value) return null
  if (Array.isArray(value)) return value[0] || null
  return value
}

function contentDispositionFilename(filename: string): string {
  return filename.replace(/["\\\r\n]/g, '_') || 'download'
}

function extensionFor(filename: string): string {
  const basename = filename.split(/[\\/]/).pop() || filename
  const index = basename.lastIndexOf('.')
  return index >= 0 ? basename.slice(index + 1).toLowerCase() : ''
}

export function isChatRasterUploadCandidate(filename: string, mimeValue: string): boolean {
  const extension = extensionFor(filename)
  const mime = mimeValue.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return (
    CHAT_UPLOAD_RASTER_IMAGE_EXTENSIONS.has(extension) &&
    (isChatVisionImageMime(mime) || mime === 'application/octet-stream')
  )
}

function multipartFieldString(
  fields: Record<string, unknown> | undefined,
  name: string
): string | null {
  const field = fields?.[name] as { value?: unknown } | undefined
  return typeof field?.value === 'string' ? field.value : null
}

function multipartFieldBoolean(
  fields: Record<string, unknown> | undefined,
  name: string
): boolean | undefined {
  const value = multipartFieldString(fields, name)
  if (value === null) return undefined
  return value === 'true' || value === '1'
}

function declaredUploadSize(
  request: FastifyRequest,
  fields: Record<string, unknown> | undefined
): number | null {
  const raw =
    multipartFieldString(fields, 'size_bytes') || headerValue(request.headers['x-upload-size'])
  if (!raw) return null
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    const error = new Error('Declared upload size must be a positive integer.')
    Object.assign(error, { code: 'UPLOAD_DECLARED_SIZE_INVALID' })
    throw error
  }
  return parsed
}

/** Takes the text of a chat upload right away. It has its own connection: the request is over. */
async function readUploadNow(upload: { tenantId: string; assetVersionId: string }) {
  try {
    await withIndependentDatabaseConnectionScope(() => assetService.runUploadTextJobNow(upload))
  } catch (error) {
    // The job stays, and the background pass takes it.
    console.warn('[assets] The text of an upload was not taken at once', { ...upload, error: error instanceof Error ? error.name : 'unknown' })
  }
}

function parseOptionalJsonField<T>(
  fields: Record<string, unknown> | undefined,
  name: string,
  schema: z.ZodType<T>
): T | undefined {
  const value = multipartFieldString(fields, name)
  if (!value) return undefined
  return schema.parse(JSON.parse(value))
}

/**
 * The requesting user's mailbox scope for a DAM route that reads or changes an existing asset
 *. `request.user.id` is the authenticated user; an asset ingested from an email attachment
 * then resolves for the owner or an explicit reader on GET reads. Mutations remain owner-only
 * and are checked before service/storage work; an unauthorized attachment answers 404.
 * Service-role routes do not use it.
 */
async function requestMailboxAccess(
  request: FastifyRequest,
  tenantId: string
): Promise<PreparedObjectMailboxAccess> {
  const db = getDatabase()
  const allowReadGrants = request.method === 'GET'
  const access = await resolvePreparedObjectMailboxAccess(db, { use: 'reading',
    tenantId,
    userId: request.user?.id,
    humanAssetRead: true,
    allowReadGrants,
  })
  if (!allowReadGrants) {
    // Reject a granted reader before AssetService, upload lifecycle or storage can perform work.
    // Bodies/params name only the target; tenant and actor authority remain the authenticated context.
    const params = request.params as { id?: string } | undefined
    const body = request.body as { asset_id?: string } | undefined
    const assetId = params?.id ?? body?.asset_id
    if (assetId) {
      const target = await db
        .selectFrom('assets')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', assetId)
        .where('deleted_at', 'is', null)
        .where(
          mailAttachmentAssetAccessPredicate(
            { tenantId: 'assets.tenant_id', assetId: 'assets.id' },
            access
          )
        )
        .executeTakeFirst()
      if (!target) throw new AssetNotFoundError()
    }
  }
  return access
}

export async function assetRoutes(fastify: FastifyInstance) {
  fastify.post(
    '/api/assets/duplicate-check',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const parsed = DuplicateCheckSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Invalid duplicate-check request',
          code: 'VALIDATION_ERROR',
          details: parsed.error.flatten(),
        })
      }
      const { filename, size_bytes, mime, candidate_sha256, candidate_fingerprint_kind } =
        parsed.data
      const lookup: DuplicateAssetLookupInput = {
        tenant_id: request.tenantId!,
        actor_id: request.user!.id,
        name: filename,
        size_bytes,
        mime,
        fingerprint: candidate_sha256,
        fingerprint_kind: candidate_fingerprint_kind,
        fingerprint_authority: 'candidate',
        mailbox_access: await requestMailboxAccess(request, request.tenantId!),
      }
      const result = await assetService.findDuplicateAsset(lookup)
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/assets/processing-jobs/:id/cancel',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const { id } = ProcessingJobParamsSchema.parse(request.params)
      const result = await assetService.cancelTextExtractionJob({
        tenantId: request.tenantId!,
        jobId: id,
        actorId: request.user!.id,
        allowTenantAdmin:
          isTenantAdmin(request.user) ||
          request.isPlatformAdmin === true ||
          request.tenantRole === 'admin',
      })

      if (result.status === 'not_found') {
        return reply.status(404).send({ error: 'Processing job not found' })
      }
      if (result.status === 'not_cancellable') {
        return reply.status(409).send({ error: 'Processing job is no longer active' })
      }

      return reply.send({ id, status: 'failed', cancelled: true })
    }
  )

  fastify.delete(
    '/api/assets/chat-upload-drafts/:draftId',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const params = ChatUploadDraftParamsSchema.parse(request.params)
      const result = await chatUploadService.cancelDraft({
        tenant_id: request.tenantId!,
        user_id: request.user!.id,
        draft_id: params.draftId,
      })
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/assets/init-upload',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const userId = request.user!.id
      const tenantId = request.tenantId!
      const body = InitUploadSchema.parse(request.body)

      if (body.tenant_id && body.tenant_id !== tenantId) {
        return reply.status(403).send({ error: 'Tenant mismatch' })
      }
      // The signed-URL path carries the same configurable audio limit as the multipart path.
      if (isAudioUploadMime(body.mime)) {
        const audioLimit = await audioPresentationSettingsService.getMaxAudioUpload(tenantId)
        if (body.size > audioLimit.bytes) {
          return reply.status(413).send({
            error: audioUploadLimitMessage(audioLimit.mb),
            code: 'AUDIO_UPLOAD_FILE_SIZE_EXCEEDED',
            limit_bytes: audioLimit.bytes,
            limit_mb: audioLimit.mb,
            setting: 'audio_presentation.max_audio_upload_mb',
            settings_location: AUDIO_PRESENTATION_SETTINGS_LOCATION,
          })
        }
      }
      let capturePublicOrigin: string | null = null
      if (body.work_capture_id) {
        try {
          // The configured origin or an exact Demo site selected by the trusted ingress.
          const configured = new URL(getPublicAppUrl())
          if (
            configured.protocol !== 'https:' || !isOwnPublicOrigin(configured) ||
            configured.hostname === 'localhost' || configured.hostname === '127.0.0.1'
          ) throw new Error()
          capturePublicOrigin = configured.origin
        } catch {
          return reply.status(503).send({
            error: 'Capture upload public origin is not configured',
            code: 'UPLOAD_PUBLIC_ORIGIN_UNAVAILABLE',
          })
        }
      }
      const uploadInput = {
        tenant_id: tenantId,
        owner_id: userId,
        filename: body.filename,
        mime: body.mime,
        size: body.size,
        title: body.title,
        description: body.description,
        entity_links: body.entity_links,
        read_only: body.read_only,
        no_ai_usage: body.no_ai_usage,
        work_capture_id: body.work_capture_id,
        work_capture_slot_id: body.work_capture_slot_id,
        capture_duration_seconds: body.capture_duration_seconds,
      }
      const resumed = await assetService.resumeWorkCaptureUpload(uploadInput)
      if (resumed) {
        try {
          if (resumed.superseded_asset_version_id) {
            const previous = await uploadResourceLifecycleService.getReservationForAsset({
              tenantId, assetId: resumed.asset_id,
              assetVersionId: resumed.superseded_asset_version_id,
            })
            if (previous) await uploadResourceLifecycleService.release({
              reservationId: previous.id, tenantId, reasonCode: 'capture_upload_superseded',
            })
          }
          await uploadResourceLifecycleService.ensureWorkCaptureReservation({
            tenantId, userId, assetId: resumed.asset_id,
            assetVersionId: resumed.asset_version_id, requestId: request.id,
          })
        } catch (error) {
          if (error instanceof UploadResourceQuotaError) return reply.status(429).send({
            error: error.message, code: error.code, limit_key: error.limitKey,
            effective_value: error.effectiveValue,
            current_or_reserved_value: error.currentOrReservedValue, unit: error.unit,
            current: error.currentValue, maximum: error.effectiveValue,
          })
          throw error
        }
        return reply.status(200).send(captureUploadResponse(resumed, capturePublicOrigin))
      }
      if (body.work_capture_id) {
        // Validate the server-owned capture boundary before persisting even parentless quota metadata.
        const capture = await new WorkCaptureService().getById(
          { tenantId, ownerUserId: userId },
          body.work_capture_id
        )
        if (
          capture.state !== 'in_box' || capture.source_kind !== 'media' ||
          !capture.media_manifest.some((slot) => slot.slot_id === body.work_capture_slot_id)
        ) {
          return reply.status(409).send({ error: 'Owner capture slot unavailable' })
        }
      }
      let reservation: Awaited<ReturnType<typeof uploadResourceLifecycleService.reserve>> | null =
        null
      try {
        reservation = await uploadResourceLifecycleService.reserve({
          tenantId,
          userId,
          captureOwnerUserId: body.work_capture_id ? userId : undefined,
          requestId: request.id,
          idempotencyKey:
            headerValue(request.headers['x-upload-idempotency-key']) || `signed:${request.id}`,
          bytes: body.size,
          drafts: 0,
          expiresInMs: body.work_capture_id ? 15 * 60 * 1000 : 60 * 60 * 1000,
        })
        const result = await assetService.initUpload({
          tenant_id: tenantId,
          owner_id: userId,
          work_capture_id: body.work_capture_id,
          work_capture_slot_id: body.work_capture_slot_id,
          capture_duration_seconds: body.capture_duration_seconds,
          filename: body.filename,
          mime: body.mime,
          size: body.size,
          title: body.title,
          description: body.description,
          entity_links: body.entity_links,
          read_only: body.read_only,
          no_ai_usage: body.no_ai_usage,
        })
        if (result.reused_upload) {
          await uploadResourceLifecycleService.release({
            reservationId: reservation.id,
            tenantId,
            reasonCode: 'work_capture_upload_reused',
          })
          if (result.superseded_asset_version_id) {
            const previous = await uploadResourceLifecycleService.getReservationForAsset({
              tenantId, assetId: result.asset_id,
              assetVersionId: result.superseded_asset_version_id,
            })
            if (previous) await uploadResourceLifecycleService.release({
              reservationId: previous.id, tenantId, reasonCode: 'capture_upload_superseded',
            })
          }
          await uploadResourceLifecycleService.ensureWorkCaptureReservation({
            tenantId, userId, assetId: result.asset_id,
            assetVersionId: result.asset_version_id, requestId: request.id,
          })
          return reply.status(200).send(captureUploadResponse(result, capturePublicOrigin))
        }
        await uploadResourceLifecycleService.bindPending({
          reservationId: reservation.id,
          tenantId,
          assetId: result.asset_id,
          assetVersionId: result.asset_version_id,
        })
        return reply.status(201).send(captureUploadResponse(result, capturePublicOrigin))
      } catch (error) {
        if (reservation) {
          await uploadResourceLifecycleService.release({
            reservationId: reservation.id,
            tenantId,
            reasonCode: 'signed_upload_init_failed',
          })
        }
        if (error instanceof UploadResourceQuotaError) {
          return reply.status(429).send({
            error: error.message,
            code: error.code,
            limit_key: error.limitKey,
            effective_value: error.effectiveValue,
            current_or_reserved_value: error.currentOrReservedValue,
            current: error.currentValue,
            maximum: error.effectiveValue,
            unit: error.unit,
          })
        }
        const code =
          error && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code)
            : null
        if (
          code === 'UPLOAD_REQUEST_ALREADY_IN_PROGRESS' ||
          code === 'UPLOAD_IDEMPOTENCY_CONFLICT'
        ) {
          return reply.status(409).send({
            error: error instanceof Error ? error.message : 'Upload idempotency conflict',
            code,
          })
        }
        throw error
      }
    }
  )

  fastify.post(
    '/api/assets/upload',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => withRequestRunTestProvenance(request, async () => {
      const userId = request.user!.id
      const tenantId = request.tenantId!
      // The workspace's audio upload limit (Settings → Prozesse → "Audio → Präsentation") is read
      // before the first byte. The multipart parser's own ceiling is raised to it for this route
      // only; the limit that applies to this file is `effectiveMaxBytes`, enforced on the stream.
      const audioLimit = await audioPresentationSettingsService.getMaxAudioUpload(tenantId)
      const file = await request.file({
        limits: { fileSize: Math.max(audioLimit.bytes, CHAT_UPLOAD_HARD_MAX_FILE_BYTES) },
      })

      if (!file) {
        return reply.status(400).send({ error: 'No file uploaded' })
      }

      // The canonical client sends metadata before the file part so authorization and quota
      // reservation happen before accepting the complete stream.
      const fields = file.fields as Record<string, unknown> | undefined
      const usage = DirectUploadUsageSchema.parse(
        multipartFieldString(fields, 'usage') || undefined
      )
      const chatThreadId =
        usage === 'chat' ? z.string().uuid().parse(multipartFieldString(fields, 'thread_id')) : null
      const filename = file.filename || multipartFieldString(fields, 'filename') || 'upload'
      const mime =
        file.mimetype || multipartFieldString(fields, 'mime') || 'application/octet-stream'
      const declaredSize = declaredUploadSize(request, fields)
      // Audio (a meeting recording) has its own, configurable limit; every other type keeps the
      // general one.
      const audioUpload = isAudioUploadMime(mime)
      let effectiveMaxBytes = audioUpload ? audioLimit.bytes : CHAT_UPLOAD_HARD_MAX_FILE_BYTES
      const audioLimitRefusal = {
        error: audioUploadLimitMessage(audioLimit.mb),
        code: 'AUDIO_UPLOAD_FILE_SIZE_EXCEEDED',
        limit_bytes: audioLimit.bytes,
        limit_mb: audioLimit.mb,
        setting: 'audio_presentation.max_audio_upload_mb',
        settings_location: AUDIO_PRESENTATION_SETTINGS_LOCATION,
      }
      // Every refusal below is decided while the file part is still unread. An unread body keeps
      // the request open behind the proxy and the answer never arrives, so the part is discarded
      // first (nothing is stored).
      const discardFilePart = () => {
        file.file.on('error', () => undefined)
        file.file.resume()
      }
      if (usage !== 'chat' && declaredSize && declaredSize > effectiveMaxBytes) {
        discardFilePart()
        return reply.status(413).send(
          audioUpload
            ? audioLimitRefusal
            : {
                error: `This upload must be ${effectiveMaxBytes} bytes or smaller.`,
                code: 'UPLOAD_FILE_SIZE_EXCEEDED',
                limit_bytes: effectiveMaxBytes,
              }
        )
      }

      if (usage === 'chat') {
        const limits = await chatUploadLimitsService.getTenantPolicy({
          tenantId,
          editable: false,
        })
        // A recording attached in chat is checked against the workspace's audio limit
        // (Settings → Prozesse → "Audio → Präsentation"), not against the chat file policy.
        effectiveMaxBytes = audioUpload ? audioLimit.bytes : limits.effective.maxFileBytes
        if (declaredSize && declaredSize > effectiveMaxBytes) {
          // The refusal is decided from the declared size while the file part is still unread.
          // Behind the proxy an unread body keeps the request open and the 413 never reaches the
          // browser (measured on Demo: the upload hung at 5 %). Discard the rest of the part —
          // nothing is stored — so the request ends and the answer is delivered.
          file.file.on('error', () => undefined)
          file.file.resume()
          return reply.status(413).send(
            audioUpload
              ? audioLimitRefusal
              : {
                  error: `Each chat upload must be ${effectiveMaxBytes} bytes or smaller.`,
                  code: 'CHAT_UPLOAD_FILE_SIZE_EXCEEDED',
                  limit_bytes: effectiveMaxBytes,
                }
          )
        }
        await chatUploadService.assertThreadAccess({
          tenant_id: tenantId,
          user_id: userId,
          thread_id: chatThreadId!,
        })

        const extension = extensionFor(filename)
        const rasterImage = isChatRasterUploadCandidate(filename, mime)
        if (!rasterImage && !audioUpload && /^(image|audio|video)\//i.test(mime)) {
          discardFilePart()
          return reply.status(400).send({
            error:
              'Only PNG, JPEG, GIF, and WebP images and the audio types SARA can transcribe are supported; video is not.',
            code: 'CHAT_UPLOAD_TYPE_UNSUPPORTED',
          })
        }

        if (!rasterImage && !audioUpload && !CHAT_UPLOAD_EXTENSIONS.has(extension)) {
          discardFilePart()
          return reply.status(400).send({
            error: 'This file type is not supported for chat uploads yet.',
          })
        }
        // A recording has no text preparation path; it is transcribed when a presentation is asked for.
        if (!rasterImage && !audioUpload) {
          const extractionSupport = resolveAssetTextExtractionSupport({ mime, filename })
          if (!extractionSupport.supported) {
            discardFilePart()
            return reply.status(400).send({
              error:
                extractionSupport.reason || 'This file does not have a safe text preparation path.',
            })
          }
        }
      }

      const entityLinks = parseOptionalJsonField(
        fields,
        'entity_links_json',
        z.array(EntityLinkSchema)
      )

      const reservedBytes = declaredSize ?? effectiveMaxBytes
      const idempotencyKey =
        headerValue(request.headers['x-upload-idempotency-key']) || `request:${request.id}`
      let reservation: Awaited<ReturnType<typeof uploadResourceLifecycleService.reserve>> | null =
        null
      let result: Awaited<ReturnType<typeof assetService.createGeneratedAssetFromStream>> | null =
        null
      let settled = false
      try {
        reservation = await uploadResourceLifecycleService.reserve({
          tenantId,
          userId,
          requestId: request.id,
          idempotencyKey,
          bytes: reservedBytes,
          drafts: usage === 'chat' ? 1 : 0,
          // Files waiting in chat composers share one allowance per workspace. It follows the
          // audio limit so that one recording of the allowed size never fills it alone.
          activeDraftBytesMaximum: chatActiveDraftBytesMaximum(audioLimit.bytes),
        })
        const mailboxAccess = await requestMailboxAccess(request, tenantId)
        const upload = () => assetService.createGeneratedAssetFromStream({
          tenant_id: tenantId,
          owner_id: userId,
          actor_id: userId,
          actor_type: 'user',
          filename,
          mime,
          stream: file.file,
          max_bytes: effectiveMaxBytes,
          declared_size: declaredSize,
          title: multipartFieldString(fields, 'title') || filename,
          description: multipartFieldString(fields, 'description'),
          read_only: multipartFieldBoolean(fields, 'read_only'),
          no_ai_usage: multipartFieldBoolean(fields, 'no_ai_usage'),
          entity_links: entityLinks,
          audit_source: usage === 'chat' ? 'chat_upload' : 'direct_upload',
          mailbox_access: mailboxAccess,
        })
        result = chatThreadId ? await withProviderBudgetSource({ tenantId, threadId: chatThreadId }, upload) : await upload()
        await uploadResourceLifecycleService.settle({
          reservationId: reservation.id,
          tenantId,
          userId,
          assetId: result.asset_id,
          assetVersionId: result.asset_version_id,
          bucket: result.storage_bucket,
          path: result.storage_path,
          observedBytes: result.size_bytes,
          checksum: result.checksum,
          observedMime: result.mime,
          retentionUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
        })
        settled = true

        let chatUpload = null
        if (usage === 'chat' && chatThreadId) {
          const placement = await assetService.placeChatUpload({
            tenant_id: tenantId,
            actor_id: userId,
            asset_id: result.asset_id,
            thread_id: chatThreadId,
          })
          const draft = await chatUploadService.createDraft({
            tenant_id: tenantId,
            user_id: userId,
            thread_id: chatThreadId,
            asset_id: result.asset_id,
            asset_version_id: result.asset_version_id,
            original_filename: filename,
            mime_snapshot: result.mime,
            size_bytes: result.size_bytes,
            checksum: result.checksum,
          })
          await uploadResourceLifecycleService.linkDraft({
            reservationId: reservation.id,
            tenantId,
            draftId: draft.id,
            retentionUntil: draft.expires_at,
          })
          chatUpload = {
            ...draft,
            folder_id: placement.folder_id,
            dedup_reused: result.dedup_reused,
          }
        }

        const asset = await assetService.getById(tenantId, result.asset_id)
        reply.status(201).send({
          ...asset,
          duplicate_check_status: result.duplicate_check_status,
          duplicate_of: result.duplicate_of,
          chat_upload: chatUpload
            ? {
                ...chatUpload,
                duplicate_check_status: result.duplicate_check_status,
                duplicate_of: result.duplicate_of,
              }
            : null,
        })
        // The answer is out. Until the question is written the text is there, or the reason why there is none.
        if (usage === 'chat') void readUploadNow({ tenantId, assetVersionId: result.asset_version_id })
        return reply
      } catch (error) {
        if (reservation) {
          if (settled) {
            await uploadResourceLifecycleService.markReservationTerminal({
              reservationId: reservation.id,
              tenantId,
              state: 'cancelled',
            })
            await uploadResourceLifecycleService.reclaimTerminal({
              tenantIds: [tenantId],
              limit: 1,
            })
          } else {
            await uploadResourceLifecycleService.release({
              reservationId: reservation.id,
              tenantId,
              reasonCode: 'upload_request_failed',
            })
            if (result) {
              await assetService.compensateStreamedAsset({
                tenant_id: tenantId,
                asset_id: result.asset_id,
                asset_version_id: result.asset_version_id,
                storage_bucket: result.storage_bucket,
                storage_path: result.storage_path,
              })
            }
          }
        }
        if (error instanceof UploadResourceQuotaError) {
          return reply.status(429).send({
            error: error.message,
            code: error.code,
            limit_key: error.limitKey,
            effective_value: error.effectiveValue,
            current_or_reserved_value: error.currentOrReservedValue,
            unit: error.unit,
          })
        }
        const code =
          error && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code)
            : null
        if (
          code === 'UPLOAD_REQUEST_ALREADY_IN_PROGRESS' ||
          code === 'UPLOAD_IDEMPOTENCY_CONFLICT'
        ) {
          return reply.status(409).send({
            error: error instanceof Error ? error.message : 'Upload idempotency conflict',
            code,
          })
        }
        if (error instanceof StreamedAssetLimitError && audioUpload) {
          return reply.status(413).send(audioLimitRefusal)
        }
        if (error instanceof StreamedAssetLimitError) {
          return reply.status(413).send({
            error: error.message,
            code: error.code,
            limit_bytes: error.limitBytes,
          })
        }
        throw error
      }
    })
  )

  fastify.post(
    '/api/assets/finalize-upload',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const userId = request.user!.id
      const tenantId = request.tenantId!
      const body = FinalizeUploadSchema.parse(request.body)
      let privateReservation: Awaited<
        ReturnType<typeof uploadResourceLifecycleService.ensureWorkCaptureReservation>
      > | null = null
      try {
        const mailboxAccess = await requestMailboxAccess(request, tenantId)
        privateReservation = await uploadResourceLifecycleService.ensureWorkCaptureReservation({
          tenantId, userId, assetId: body.asset_id,
          assetVersionId: body.asset_version_id, requestId: request.id,
        })
        const observed = await assetService.observeUploadForFinalize({
          tenant_id: tenantId,
          asset_id: body.asset_id,
          asset_version_id: body.asset_version_id,
          mailbox_access: mailboxAccess,
        })
        // Reject mismatched/empty bytes before lifecycle's positive-byte settlement constraint.
        assetService.validateUploadObservation(body, observed)
        if (privateReservation) {
          await uploadResourceLifecycleService.settle({
            reservationId: privateReservation.id, tenantId, userId,
            assetId: body.asset_id, assetVersionId: body.asset_version_id,
            bucket: observed.storage_bucket, path: observed.storage_path,
            observedBytes: observed.size_bytes, checksum: observed.checksum_sha256,
            observedMime: observed.mime, retentionUntil: new Date('2100-01-01T00:00:00.000Z'),
          })
        }
        const result = await assetService.finalizeUpload({
          tenant_id: tenantId,
          actor_id: userId,
          mailbox_access: mailboxAccess,
          asset_id: body.asset_id,
          asset_version_id: body.asset_version_id,
          actual_size: body.actual_size,
          checksum: body.checksum,
          detected_mime: body.detected_mime,
          authoritative_storage: observed,
        })
        const reservation = await uploadResourceLifecycleService.getReservationForAsset({
          tenantId,
          assetId: body.asset_id,
          assetVersionId: body.asset_version_id,
        })
        if (reservation) {
          await uploadResourceLifecycleService.settle({
            reservationId: reservation.id,
            tenantId,
            userId,
            assetId: body.asset_id,
            assetVersionId: body.asset_version_id,
            bucket: observed.storage_bucket,
            path: observed.storage_path,
            observedBytes: observed.size_bytes,
            checksum: observed.checksum_sha256,
            observedMime: observed.mime,
            retentionUntil: new Date('2100-01-01T00:00:00.000Z'),
          })
        }
        return reply.send(result)
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code)
            : null
        if (
          privateReservation &&
          (code?.startsWith('UPLOAD_FINALIZE_') || code?.startsWith('UPLOAD_STORAGE_'))
        ) {
          // Keep the immutable capture bytes and slot; only release this failed attempt's quota
          // reservation. The canonical retry path re-admits the preserved version before finalize.
          await uploadResourceLifecycleService.release({
            reservationId: privateReservation.id,
            tenantId,
            reasonCode: 'capture_upload_finalize_failed',
          })
        }
        if (error instanceof UploadResourceQuotaError) return reply.status(429).send({
          error: error.message, code: error.code, limit_key: error.limitKey,
          effective_value: error.effectiveValue,
          current_or_reserved_value: error.currentOrReservedValue, unit: error.unit,
          current: error.currentValue, maximum: error.effectiveValue,
        })
        if (code === 'ASSET_NOT_FOUND') return reply.status(404).send({ error: 'Asset file not found', code })
        if (code?.startsWith('UPLOAD_FINALIZE_') || code?.startsWith('UPLOAD_STORAGE_') ||
          code === 'UPLOAD_RESERVATION_INACTIVE') {
          return reply.status(409).send({
            error: error instanceof Error ? error.message : 'Upload finalization failed',
            code,
          })
        }
        throw error
      }
    }
  )

  fastify.get(
    '/api/assets',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const query = ListAssetsSchema.parse(request.query)

      const result = await assetService.list({
        tenant_id: tenantId,
        ...query,
        mailbox_access: await requestMailboxAccess(request, tenantId),
        allow_human_attachment_read: true,
      })

      return reply.send(result)
    }
  )

  fastify.get(
    '/api/assets/folders',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const result = await assetService.listFolders(tenantId)
      return reply.send({ items: result })
    }
  )

  fastify.post(
    '/api/assets/folders',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const userId = request.user!.id
      const body = CreateFolderSchema.parse(request.body)

      const folder = await assetService.createFolder({
        tenant_id: tenantId,
        actor_id: userId,
        name: body.name,
        parent_id: body.parent_id || null,
      })
      return reply.status(201).send(folder)
    }
  )

  fastify.post(
    '/api/assets/:id/authorize-processing',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params)
      const result = await assetService.authorizeWorkCaptureProcessing({
        tenantId: request.tenantId!,
        userId: request.user!.id,
        assetId: id,
      })
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/assets/:id/revoke-processing',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params)
      return reply.send(
        await assetService.revokeWorkCaptureProcessing({
          tenantId: request.tenantId!,
          userId: request.user!.id,
          assetId: id,
        })
      )
    }
  )

  fastify.get(
    '/api/assets/:id',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const { id } = request.params as { id: string }

      const result = await assetService.getById(tenantId, id, {
        mailbox_access: await requestMailboxAccess(request, tenantId),
        allow_human_attachment_read: true,
      })
      return reply.send(result)
    }
  )

  fastify.get(
    '/api/assets/:id/download',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const userId = request.user!.id
      const { id } = request.params as { id: string }
      const query = DownloadQuerySchema.parse(request.query)
      try {
        const result = await assetService.createDownloadUrl({
          tenant_id: tenantId,
          actor_id: userId,
          asset_id: id,
          version: query.version,
          ttl_seconds: query.ttl_seconds,
          variant: query.variant,
          mailbox_access: await requestMailboxAccess(request, tenantId),
          allow_human_attachment_read: true,
        })

        return reply.send(result)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to create download URL'
        if (/asset not found|asset version not found|object not found/i.test(message)) {
          return reply.status(404).send({
            error: 'Asset file not found',
            code: 'ASSET_NOT_FOUND',
          })
        }
        throw error
      }
    }
  )

  fastify.get(
    '/api/assets/:id/file',
    {
      preHandler: [
        async (request, reply) => {
          if (request.headers.authorization) await requireAuth(request, reply)
        },
      ],
    },
    async (request, reply) => {
      const { id } = request.params as { id: string }
      const query = DownloadFileQuerySchema.parse(request.query)
      try {
        const file = await assetService.getDownloadFileByToken({
          asset_id: id,
          token: query.token,
          user_id: request.user?.id,
          tenant_id: request.tenantId,
          allow_human_attachment_read: true,
        })
        const filename = contentDispositionFilename(file.filename)
        reply
          .header('Content-Type', file.mime || 'application/octet-stream')
          .header(
            'Content-Disposition',
            `${file.is_thumbnail ? 'inline' : 'attachment'}; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`
          )
          .header('Cache-Control', 'private, no-store')

        reply.header('Content-Length', String(file.bytes.byteLength))

        return reply.send(file.bytes)
      } catch (error) {
        if (error instanceof AssetFileNotReadyError) {
          return reply.status(409).send({ error: error.message, code: error.code })
        }
        const message = error instanceof Error ? error.message : 'Failed to download asset file'
        if (/invalid download token|expired download token/i.test(message)) {
          return reply.status(401).send({ error: 'Invalid or expired download link' })
        }
        if (/asset file not found|asset not found|object not found/i.test(message)) {
          return reply.status(404).send({ error: 'Asset file not found' })
        }
        throw error
      }
    }
  )

  fastify.patch(
    '/api/assets/:id',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const userId = request.user!.id
      const { id } = request.params as { id: string }
      const body = UpdateAssetSchema.parse(request.body)

      const result = await assetService.updateAsset({
        tenant_id: tenantId,
        actor_id: userId,
        asset_id: id,
        ...body,
        mailbox_access: await requestMailboxAccess(request, tenantId),
      })

      return reply.send(result)
    }
  )

  /** Add one link (never replaces the others). */
  fastify.post(
    '/api/assets/:id/links',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const userId = request.user!.id
      const { id } = request.params as { id: string }
      const body = LinkableEntityLinkSchema.parse(request.body)
      const mailboxAccess = await requestMailboxAccess(request, tenantId)
      const result = await assetService.setAssetEntityLink({
        tenant_id: tenantId,
        actor_id: userId,
        asset_id: id,
        entity_type: body.entity_type,
        entity_id: body.entity_id,
        operation: 'link',
        mailbox_access: mailboxAccess,
      })
      const asset = await assetService.getById(tenantId, id, { mailbox_access: mailboxAccess })
      return reply.status(result.changed ? 201 : 200).send(asset)
    }
  )

  /** Remove exactly this one link. */
  fastify.delete(
    '/api/assets/:id/links/:entityType/:entityId',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const userId = request.user!.id
      const params = z
        .object({ id: z.string().uuid(), entityType: z.enum(LINKABLE_ASSET_ENTITY_TYPES), entityId: z.string().uuid() })
        .parse(request.params)
      const mailboxAccess = await requestMailboxAccess(request, tenantId)
      await assetService.setAssetEntityLink({
        tenant_id: tenantId,
        actor_id: userId,
        asset_id: params.id,
        entity_type: params.entityType,
        entity_id: params.entityId,
        operation: 'unlink',
        mailbox_access: mailboxAccess,
      })
      const asset = await assetService.getById(tenantId, params.id, { mailbox_access: mailboxAccess })
      return reply.send(asset)
    }
  )

  /** Stored bytes of the tenant against its storage quota (the DAM rail's "Speicher"). */
  fastify.get(
    '/api/assets/storage-usage',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const usage = await assetService.getStorageUsage(request.tenantId!)
      if (!usage) return reply.status(404).send({ error: 'Storage usage unavailable' })
      return reply.send(usage)
    }
  )

  /** The file history: uploads, edits, every link and every unlink. */
  fastify.get(
    '/api/assets/:id/history',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const { id } = request.params as { id: string }
      const result = await assetService.getAssetHistory(tenantId, id, {
        mailbox_access: await requestMailboxAccess(request, tenantId),
      })
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/assets/:id/version',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const userId = request.user!.id
      const { id } = request.params as { id: string }
      const body = CreateVersionSchema.parse(request.body)

      const result = await assetService.createVersionUpload({
        tenant_id: tenantId,
        actor_id: userId,
        asset_id: id,
        filename: body.filename,
        mime: body.mime,
        size: body.size,
        mailbox_access: await requestMailboxAccess(request, tenantId),
      })

      return reply.status(201).send(result)
    }
  )

  fastify.delete(
    '/api/assets/:id',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const userId = request.user!.id
      const { id } = request.params as { id: string }

      await assetService.softDeleteAsset({
        tenant_id: tenantId,
        actor_id: userId,
        asset_id: id,
        mailbox_access: await requestMailboxAccess(request, tenantId),
      })

      return reply.status(204).send()
    }
  )

  fastify.delete(
    '/api/assets/:id/version/:version',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId!
      const userId = request.user!.id
      const { id, version } = request.params as { id: string; version: string }

      const result = await assetService.softDeleteVersion({
        tenant_id: tenantId,
        actor_id: userId,
        asset_id: id,
        version_number: Number(version),
        mailbox_access: await requestMailboxAccess(request, tenantId),
      })

      return reply.send(result)
    }
  )

  fastify.post(
    '/api/assets/init-ingest',
    {
      preHandler: [requireServiceRoleKey],
    },
    async (request, reply) => {
      const body = InitIngestSchema.parse(request.body)
      const result = await assetService.initIngest(body)
      return reply.status(201).send(result)
    }
  )

  fastify.post(
    '/api/assets/finalize-ingest',
    {
      preHandler: [requireServiceRoleKey],
    },
    async (request, reply) => {
      const body = FinalizeIngestSchema.parse(request.body)
      const result = await assetService.finalizeIngest(body)
      return reply.send(result)
    }
  )

  fastify.post(
    '/api/assets/jobs/process',
    {
      preHandler: [requireServiceRoleKey],
    },
    async (request, reply) => {
      if (env.SARA_CORE_API_ONLY) {
        return reply.status(403).send({ error: 'Asset job processing is owned by the worker.' })
      }

      const body = ProcessJobsSchema.parse((request.body || {}) as Record<string, any>)

      const result = await assetService.processPendingJobs(
        body.worker_id || `api-${process.pid}`,
        body.limit || 10
      )

      return reply.send(result)
    }
  )
}
