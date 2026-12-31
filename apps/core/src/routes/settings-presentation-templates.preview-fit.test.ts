/**
 * Demo QA D3 — the template preview of a template whose "Textanpassung" is "An den Platz anpassen"
 * (`fit`) answered HTTP 500. These cases drive the REAL renderer through the route (no
 * `renderPreview` stub, no `themeForRecord` stub), because the stubbed suite next to this file
 * cannot see a failure inside the render path.
 *
 * The `fit` block below is byte-for-byte what the web editor sends: `FIT_DEFAULTS` of
 * `apps/web/src/components/processes/PresentationTemplates.tsx`, carried by `patchOf(draft)` as
 * `draft.fit ?? null` inside `{ version, draft }`.
 */
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tenantA = '10000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000003'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../services/AssetService', () => ({
  assetService: { readPersistedVersion: vi.fn(async () => null) },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-user'] !== '1')
      return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = tenantA
    request.user = {
      id: userId,
      tenant_id: tenantA,
      tenant_role: 'user',
      role: 'user',
    } as FastifyRequest['user']
  },
}))

vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceSettingsRead: async () => undefined,
  requireWorkspaceSettingsAdmin: async () => undefined,
}))

import { renderPresentationTemplatePreview } from '../artifacts/templates/presentationTemplatePreview'
import {
  builtinPresentationTemplate,
  presentationThemeFromTemplate,
  type PresentationTemplateRecord,
} from '../artifacts/templates/presentationTemplate'
import type { PresentationTemplateView } from '../artifacts/templates/ArtifactTemplateService'
import type { PresentationTheme } from '../artifacts/render/presentationSpec'
import {
  settingsPresentationTemplatesRoutes,
  type PresentationTemplateRouteService,
} from './settings-presentation-templates'

/** `FIT_DEFAULTS` of the web editor — the block a template carries once "An den Platz anpassen" is on. */
const WEB_FIT_DEFAULTS = {
  mode: 'fit',
  vertical_align: 'top',
  roles: {
    title: { min_font_pt: 24, max_font_pt: 40, min_line_spacing: 1, max_line_spacing: 1.6 },
    body: { min_font_pt: 14, max_font_pt: 24, min_line_spacing: 1, max_line_spacing: 1.6 },
    table_cell: { min_font_pt: 10, max_font_pt: 18, min_line_spacing: 1, max_line_spacing: 1.6 },
    metric_value: { min_font_pt: 24, max_font_pt: 44, min_line_spacing: 1, max_line_spacing: 1.6 },
    metric_label: { min_font_pt: 10, max_font_pt: 16, min_line_spacing: 1, max_line_spacing: 1.6 },
  },
} as const

const fitRecord: PresentationTemplateRecord = {
  ...builtinPresentationTemplate('business').record,
  name: 'Neue Vorlage',
  fit: structuredClone(WEB_FIT_DEFAULTS),
}

const storedFitView: PresentationTemplateView = {
  ...fitRecord,
  key: 'neu',
  version: 1,
  pin: 'neu@1',
  origin: 'tenant',
  is_builtin_key: false,
  is_active: true,
  created_at: '2026-10-10T08:00:00.000Z',
  created_by_user_id: userId,
  deleted_at: null,
  deleted_by: null,
  purge_at: null,
}

/** The draft the editor sends: `patchOf(draft)` — every editable field plus the whole `fit` block. */
const editorDraft = {
  name: fitRecord.name,
  description: fitRecord.description,
  colours: { ...fitRecord.colours },
  heading_font: fitRecord.heading_font,
  body_font: fitRecord.body_font,
  logo_asset_id: fitRecord.logo_asset_id,
  footer_text: fitRecord.footer_text,
  slide_size: fitRecord.slide_size,
  layout_hints: structuredClone(fitRecord.layout_hints),
  outline_instruction: fitRecord.outline_instruction,
  fit: structuredClone(WEB_FIT_DEFAULTS),
}

const reader = { 'x-test-user': '1' }
const base = '/api/settings/presentation-templates'

describe('presentation template preview with a fit block (Demo QA D3)', () => {
  let app = Fastify()
  /** `themeForRecord` as the real service does it, minus the DAM logo lookup (no logo here). */
  const themeForRecord = vi.fn(
    async (
      _tenantId: string,
      record: PresentationTemplateRecord,
      pin: { key: string; version: number }
    ): Promise<PresentationTheme> => presentationThemeFromTemplate(record, pin, null)
  )
  const service = {
    list: vi.fn(async () => [storedFitView]),
    get: vi.fn(async () => storedFitView as PresentationTemplateView | null),
    getDetail: vi.fn(async () => ({ ...storedFitView, versions: [] })),
    create: vi.fn(async () => storedFitView),
    update: vi.fn(async () => storedFitView),
    duplicate: vi.fn(async () => storedFitView),
    softDelete: vi.fn(async () => storedFitView),
    restore: vi.fn(async () => storedFitView),
    themeForRecord,
  }

  beforeEach(async () => {
    vi.clearAllMocks()
    app = Fastify()
    // No `renderPreview`: the route renders through the real renderer, as it does on Demo.
    await app.register(settingsPresentationTemplatesRoutes, {
      service: service as unknown as PresentationTemplateRouteService,
    })
  })

  afterEach(async () => {
    await app.close()
  })

  it('[PV] renders the sample deck of a fit template through the real renderer', async () => {
    let captured: unknown = null
    let pdf: Buffer | null = null
    try {
      pdf = await renderPresentationTemplatePreview({
        tenantId: tenantA,
        theme: presentationThemeFromTemplate(fitRecord, { key: 'neu', version: 1 }, null),
      })
    } catch (error) {
      captured = error
      console.error('[PV] renderer threw:', error)
    }
    expect(captured).toBe(null)
    expect(pdf?.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  })

  it('[PV] answers the preview of an unsaved fit draft with a PDF, not 500', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `${base}/neu/preview`,
      headers: reader,
      payload: { version: 1, draft: editorDraft },
    })
    if (response.statusCode !== 200) console.error('[PV] route body:', response.body)
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toBe('application/pdf')
    expect(response.rawPayload.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    // The draft's fit block reached the theme the renderer drew with.
    expect(themeForRecord.mock.calls[0]?.[1].fit).toEqual(WEB_FIT_DEFAULTS)
    expect(themeForRecord.mock.calls[0]?.[2]).toEqual({ key: 'neu', version: 1 })
  })

  it('[PV] answers the preview of the STORED fit version with a PDF, not 500', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `${base}/neu/preview`,
      headers: reader,
      payload: {},
    })
    if (response.statusCode !== 200) console.error('[PV] route body:', response.body)
    expect(response.statusCode).toBe(200)
    expect(response.rawPayload.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    // No draft: the stored block itself has to reach the renderer.
    expect(themeForRecord.mock.calls[0]?.[1].fit).toEqual(WEB_FIT_DEFAULTS)
  })
})
