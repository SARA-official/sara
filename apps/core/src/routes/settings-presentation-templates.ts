/**
 * Presentation template management (Settings → Prozesse → "Audio → Präsentation").
 *
 * Reads need the workspace settings read capability, every change the settings admin capability.
 * The preview renders the fixed six-slide sample deck through the real renderer and answers the PDF.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import {
  requireWorkspaceSettingsAdmin,
  requireWorkspaceSettingsRead,
} from '../middleware/settingsCapabilities'
import {
  getArtifactTemplateService,
  recordOfView,
  type ArtifactTemplateService,
} from '../artifacts/templates/ArtifactTemplateService'
import {
  ArtifactTemplateError,
  applyPresentationTemplatePatch,
  presentationTemplatePatchSchema,
  type ArtifactTemplateErrorCode,
  type PresentationMaster,
} from '../artifacts/templates/presentationTemplate'
import {
  MasterIntakeError,
  masterIntake,
  type MasterIntakeErrorCode,
  type MasterIntakeInput,
} from '../artifacts/templates/masterIntake'
import { renderPresentationTemplatePreview } from '../artifacts/templates/presentationTemplatePreview'
import { nativePptxIntake } from '../artifacts/templates/nativePptxIntake'
import {
  measureRenderHostFonts,
  type RenderHostFonts,
} from '../artifacts/templates/renderHostFonts'
import { PresentationRenderError } from '../artifacts/render/presentationRenderer'
import type { PresentationTheme } from '../artifacts/render/presentationSpec'
import { ArtifactError } from '../artifacts/types'
import { getDatabase } from '../config/database'
import { resolvePreparedObjectMailboxAccess } from '../services/prepared-metadata/PreparedObjectReadService'

const keyParamsSchema = z.object({ key: z.string().min(1).max(120) }).strict()
const versionSchema = z.coerce.number().int().min(1)
const listQuerySchema = z.object({ include_deleted: z.enum(['true', 'false']).optional() })
const getQuerySchema = z.object({ version: versionSchema.optional() })
const createSchema = z.object({ key: z.string().optional(), template: z.unknown() }).strict()
const updateSchema = z
  .object({
    expected_version: z.number().int().min(1),
    changes: presentationTemplatePatchSchema,
  })
  .strict()
const duplicateSchema = z
  .object({ name: z.string().trim().min(1).max(120).optional(), key: z.string().optional() })
  .strict()
const previewSchema = z
  .object({
    version: z.number().int().min(1).optional(),
    /** Unsaved edits to preview; merged over the stored version like a PATCH. */
    draft: presentationTemplatePatchSchema.optional(),
  })
  .strict()
/**
 * Names two files that are ALREADY DAM assets of this tenant and user: the intake reads their bytes
 * through the scoped asset service, so no byte travels in this body and no asset id in it is
 * authority for anything but "which of my own files to read".
 */
const masterIntakeSchema = z
  .object({
    pdf_asset_id: z.string().uuid(),
    pptx_asset_id: z.string().uuid().nullable(),
  })
  .strict()

const ERROR_STATUS: Record<ArtifactTemplateErrorCode, number> = {
  TEMPLATE_INVALID: 400,
  TEMPLATE_KIND_NOT_SUPPORTED: 400,
  TEMPLATE_LOGO_NOT_USABLE: 400,
  TEMPLATE_NOT_FOUND: 404,
  TEMPLATE_AMBIGUOUS: 422,
  TEMPLATE_NOT_DELETED: 404,
  TEMPLATE_KEY_EXISTS: 409,
  TEMPLATE_VERSION_CONFLICT: 409,
  TEMPLATE_BUILTIN_NOT_DELETABLE: 409,
}

/**
 * What an intake refusal answers with. The two "not found" codes are 404 because the named asset is
 * not readable BY THIS USER (the scoped read answers the same for missing and for foreign); the
 * limit refusals are the client's input; a raster failure is 422 like the preview's render failure
 * — the file was understood, the host toolchain could not turn it into pages.
 */
const INTAKE_ERROR_STATUS: Record<MasterIntakeErrorCode, number> = {
  MASTER_PDF_NOT_FOUND: 404,
  MASTER_PPTX_NOT_FOUND: 404,
  MASTER_PDF_TOO_LARGE: 413,
  MASTER_PDF_TOO_MANY_PAGES: 400,
  MASTER_PDF_NOT_READABLE: 400,
  MASTER_PPTX_NOT_READABLE: 400,
  MASTER_PDF_RASTER_FAILED: 422,
}

function authority(request: FastifyRequest, reply: FastifyReply) {
  const userId = request.user?.id
  const tenantId = request.tenantId || request.user?.tenant_id
  if (!userId || !tenantId) {
    reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
    return null
  }
  return { userId, tenantId }
}

function invalid(reply: FastifyReply, error: z.ZodError) {
  return reply.status(400).send({
    error: 'Invalid presentation template request',
    code: 'VALIDATION_ERROR',
    details: error.flatten(),
  })
}

function sendTemplateError(reply: FastifyReply, error: unknown) {
  if (error instanceof ArtifactTemplateError) {
    return reply.status(ERROR_STATUS[error.code]).send({
      error: error.message,
      code: error.code,
      ...(error.details === undefined ? {} : { details: error.details }),
    })
  }
  throw error
}

/**
 * An intake refusal is one plain German sentence plus its stable code: the sentence is what the
 * person who uploaded the file reads, and the code is what the editor switches on. The host detail
 * behind it (a tool's stderr) stays in `details`, never in the sentence.
 */
function sendIntakeError(reply: FastifyReply, error: unknown) {
  if (error instanceof MasterIntakeError) {
    return reply.status(INTAKE_ERROR_STATUS[error.code]).send({
      error: error.message,
      code: error.code,
      ...(error.details === undefined ? {} : { details: error.details }),
    })
  }
  throw error
}

export type PresentationTemplateRouteService = Pick<
  ArtifactTemplateService,
  | 'list'
  | 'get'
  | 'getDetail'
  | 'create'
  | 'update'
  | 'duplicate'
  | 'softDelete'
  | 'restore'
  | 'themeForRecord'
>

export async function settingsPresentationTemplatesRoutes(
  fastify: FastifyInstance,
  options: {
    service?: PresentationTemplateRouteService
    renderPreview?: (input: {
      tenantId: string
      theme: PresentationTheme
      master?: PresentationMaster | null
      userId?: string
    }) => Promise<Buffer>
    measureFonts?: () => Promise<RenderHostFonts>
    /** Reads the uploaded template files; the default is the real intake with the real host tools. */
    intakeMaster?: (input: {
      tenantId: string
      userId: string
      intake: MasterIntakeInput
    }) => Promise<PresentationMaster>
  } = {}
): Promise<void> {
  const service = (): PresentationTemplateRouteService =>
    options.service ?? getArtifactTemplateService()
  const renderPreview = options.renderPreview ?? renderPresentationTemplatePreview
  const intakeMaster =
    options.intakeMaster ??
    (async (input: { tenantId: string; userId: string; intake: MasterIntakeInput }) => {
      const mailboxAccess = await resolvePreparedObjectMailboxAccess(getDatabase(), { use: 'reading',
        tenantId: input.tenantId,
        userId: input.userId,
        humanAssetRead: true,
      })
      return masterIntake(input.tenantId, input.userId, input.intake, { mailboxAccess })
    })

  // The font families the render host has, so the editor offers only fonts the PDF can use.
  // Its own path (not below `/presentation-templates/`): a template may have the key `fonts`.
  fastify.get(
    '/api/settings/presentation-template-fonts',
    { preHandler: [requireAuth, requireWorkspaceSettingsRead] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const fonts = await (options.measureFonts ?? measureRenderHostFonts)()
      // `reason` is a host detail (a binary path, an exit code); the page needs only the state.
      return reply.send({
        state: fonts.state,
        families: fonts.families,
        measured_at: fonts.measured_at,
      })
    }
  )

  fastify.get(
    '/api/settings/presentation-templates',
    { preHandler: [requireAuth, requireWorkspaceSettingsRead] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const query = listQuerySchema.safeParse(request.query)
      if (!query.success) return invalid(reply, query.error)
      return reply.send({
        templates: await service().list(actor.tenantId, {
          includeDeleted: query.data.include_deleted === 'true',
        }),
      })
    }
  )

  fastify.post(
    '/api/settings/presentation-templates',
    { preHandler: [requireAuth, requireWorkspaceSettingsAdmin] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const body = createSchema.safeParse(request.body)
      if (!body.success) return invalid(reply, body.error)
      try {
        const created = await service().create({
          tenantId: actor.tenantId,
          userId: actor.userId,
          ...(body.data.key === undefined ? {} : { key: body.data.key }),
          record: body.data.template,
        })
        return reply.status(201).send(created)
      } catch (error) {
        return sendTemplateError(reply, error)
      }
    }
  )

  fastify.post('/api/settings/presentation-templates/native-intake',
    { preHandler: [requireAuth, requireWorkspaceSettingsAdmin] }, async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const body = z.strictObject({ pptx_asset_id: z.string().uuid() }).safeParse(request.body)
      if (!body.success) return invalid(reply, body.error)
      try {
        const mailboxAccess = await resolvePreparedObjectMailboxAccess(getDatabase(), { use: 'reading',
          tenantId: actor.tenantId, userId: actor.userId, humanAssetRead: true,
        })
        const native = await nativePptxIntake({ ...actor, pptxAssetId: body.data.pptx_asset_id, mailboxAccess })
        return reply.send({ native })
      } catch (error) { return sendTemplateError(reply, error) }
    })

  // Reads an uploaded template PDF (and optionally its matching PPTX) into the record's `master`
  // block. Static segment, so it is registered ahead of the `:key` routes below: a template may be
  // named anything, and this path must never be reachable as a key.
  //
  // A settings CHANGE, not a read: it writes one PNG asset per page into this tenant's DAM. The
  // tenant and the actor come from the verified session (`authority`), never from the body, and the
  // files are read as that actor through the scoped asset service — so a file this user may not see
  // answers "not found" instead of being rasterised.
  fastify.post(
    '/api/settings/presentation-templates/master-intake',
    { preHandler: [requireAuth, requireWorkspaceSettingsAdmin] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const body = masterIntakeSchema.safeParse(request.body)
      if (!body.success) return invalid(reply, body.error)
      try {
        const master = await intakeMaster({
          tenantId: actor.tenantId,
          userId: actor.userId,
          intake: {
            pdfAssetId: body.data.pdf_asset_id,
            pptxAssetId: body.data.pptx_asset_id,
          },
        })
        // Every page comes back `confirmed: false` on purpose: nobody has approved the zones yet,
        // and `masterTemplateProblem` keeps the template off the render path and off the process
        // default until the editor confirms them.
        return reply.send({ master })
      } catch (error) {
        return sendIntakeError(reply, error)
      }
    }
  )

  fastify.get(
    '/api/settings/presentation-templates/:key',
    { preHandler: [requireAuth, requireWorkspaceSettingsRead] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const params = keyParamsSchema.safeParse(request.params)
      const query = getQuerySchema.safeParse(request.query)
      if (!params.success) return invalid(reply, params.error)
      if (!query.success) return invalid(reply, query.error)
      const detail = await service().getDetail(actor.tenantId, params.data.key, query.data.version)
      if (!detail) {
        return reply.status(404).send({
          error: `Presentation template '${params.data.key}' does not exist.`,
          code: 'TEMPLATE_NOT_FOUND',
        })
      }
      return reply.send(detail)
    }
  )

  fastify.patch(
    '/api/settings/presentation-templates/:key',
    { preHandler: [requireAuth, requireWorkspaceSettingsAdmin] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const params = keyParamsSchema.safeParse(request.params)
      const body = updateSchema.safeParse(request.body)
      if (!params.success) return invalid(reply, params.error)
      if (!body.success) return invalid(reply, body.error)
      try {
        return reply.send(
          await service().update({
            tenantId: actor.tenantId,
            userId: actor.userId,
            key: params.data.key,
            expectedVersion: body.data.expected_version,
            patch: body.data.changes,
          })
        )
      } catch (error) {
        return sendTemplateError(reply, error)
      }
    }
  )

  fastify.delete(
    '/api/settings/presentation-templates/:key',
    { preHandler: [requireAuth, requireWorkspaceSettingsAdmin] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const params = keyParamsSchema.safeParse(request.params)
      if (!params.success) return invalid(reply, params.error)
      try {
        return reply.send(
          await service().softDelete({
            tenantId: actor.tenantId,
            userId: actor.userId,
            key: params.data.key,
          })
        )
      } catch (error) {
        return sendTemplateError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/settings/presentation-templates/:key/restore',
    { preHandler: [requireAuth, requireWorkspaceSettingsAdmin] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const params = keyParamsSchema.safeParse(request.params)
      if (!params.success) return invalid(reply, params.error)
      try {
        return reply.send(
          await service().restore({ tenantId: actor.tenantId, key: params.data.key })
        )
      } catch (error) {
        return sendTemplateError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/settings/presentation-templates/:key/duplicate',
    { preHandler: [requireAuth, requireWorkspaceSettingsAdmin] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const params = keyParamsSchema.safeParse(request.params)
      const body = duplicateSchema.safeParse(request.body ?? {})
      if (!params.success) return invalid(reply, params.error)
      if (!body.success) return invalid(reply, body.error)
      try {
        const created = await service().duplicate({
          tenantId: actor.tenantId,
          userId: actor.userId,
          key: params.data.key,
          ...(body.data.name === undefined ? {} : { name: body.data.name }),
          ...(body.data.key === undefined ? {} : { newKey: body.data.key }),
        })
        return reply.status(201).send(created)
      } catch (error) {
        return sendTemplateError(reply, error)
      }
    }
  )

  fastify.post(
    '/api/settings/presentation-templates/:key/preview',
    { preHandler: [requireAuth, requireWorkspaceSettingsRead] },
    async (request, reply) => {
      const actor = authority(request, reply)
      if (!actor) return
      const params = keyParamsSchema.safeParse(request.params)
      const body = previewSchema.safeParse(request.body ?? {})
      if (!params.success) return invalid(reply, params.error)
      if (!body.success) return invalid(reply, body.error)
      try {
        const stored = await service().get(actor.tenantId, params.data.key, body.data.version)
        if (!stored) {
          return reply.status(404).send({
            error: `Presentation template '${params.data.key}' does not exist.`,
            code: 'TEMPLATE_NOT_FOUND',
          })
        }
        // The stored record in FULL (including its optional `fit`/`master` block) is the base: a
        // draft merges over it like a PATCH, so a stored "An den Platz anpassen" reaches the
        // renderer whether or not the draft repeats the block.
        const record =
          body.data.draft === undefined
            ? recordOfView(stored)
            : applyPresentationTemplatePatch(recordOfView(stored), body.data.draft)
        if (record.native) return reply.status(422).send({
          error: 'Die Vorlageneditor-Vorschau benötigt eine ausgefüllte native Präsentation. PDF und Folienbilder werden beim Erzeugen der Präsentation aus ihrer PPTX erstellt.',
          code: 'NATIVE_TEMPLATE_EDITOR_PREVIEW_UNAVAILABLE',
        })
        const theme = await service().themeForRecord(actor.tenantId, record, {
          key: stored.key,
          version: stored.version,
        })
        const pdf = await renderPreview({
          tenantId: actor.tenantId,
          userId: actor.userId,
          theme,
          master: record.master ?? null,
        })
        return reply
          .header('Content-Type', 'application/pdf')
          .header(
            'Content-Disposition',
            `inline; filename="presentation-template-${stored.key}-preview.pdf"`
          )
          .header('Cache-Control', 'no-store')
          .send(pdf)
      } catch (error) {
        if (error instanceof PresentationRenderError || error instanceof ArtifactError) {
          // The renderer's own diagnosis (for example a footer or sample text that does not fit
          // with the chosen font) is the answer; it is not reduced to a generic failure.
          return reply.status(422).send({
            error: error.message,
            code: 'TEMPLATE_PREVIEW_FAILED',
            renderer_code: error.code,
            ...(error.details === undefined ? {} : { details: error.details }),
          })
        }
        return sendTemplateError(reply, error)
      }
    }
  )
}
