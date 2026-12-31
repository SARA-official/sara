import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tenantA = '10000000-0000-4000-8000-000000000001'
const tenantB = '10000000-0000-4000-8000-000000000002'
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
    request.tenantRole = request.headers['x-test-admin'] === '1' ? 'admin' : 'user'
    request.user = {
      id: userId,
      tenant_id: tenantA,
      tenant_role: request.tenantRole,
      role: request.tenantRole,
    } as FastifyRequest['user']
  },
}))

vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceSettingsRead: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-read'] === '0') {
      return reply.status(403).send({ error: 'Workspace capability required' })
    }
  },
  requireWorkspaceSettingsAdmin: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.tenantRole !== 'admin') {
      return reply.status(403).send({ error: 'Workspace capability required' })
    }
  },
}))

import { PresentationRenderError } from '../artifacts/render/presentationRenderer'
import { PRESENTATION_THEME, type PresentationTheme } from '../artifacts/render/presentationSpec'
import {
  ArtifactTemplateError,
  builtinPresentationTemplate,
  type PresentationMaster,
} from '../artifacts/templates/presentationTemplate'
import { MasterIntakeError } from '../artifacts/templates/masterIntake'
import type { PresentationTemplateView } from '../artifacts/templates/ArtifactTemplateService'
import type { RenderHostFonts } from '../artifacts/templates/renderHostFonts'
import {
  settingsPresentationTemplatesRoutes,
  type PresentationTemplateRouteService,
} from './settings-presentation-templates'

const record = builtinPresentationTemplate('business').record
const view: PresentationTemplateView = {
  ...record,
  key: 'demo',
  version: 2,
  pin: 'demo@2',
  origin: 'tenant',
  is_builtin_key: false,
  is_active: true,
  created_at: '2026-10-09T08:00:00.000Z',
  created_by_user_id: userId,
  deleted_at: null,
  deleted_by: null,
  purge_at: null,
}
const admin = { 'x-test-user': '1', 'x-test-admin': '1' }
const reader = { 'x-test-user': '1' }
const base = '/api/settings/presentation-templates'
const PDF_ASSET = '30000000-0000-4000-8000-000000000001'
const PPTX_ASSET = '30000000-0000-4000-8000-000000000002'

/**
 * What the intake answers with: one page per PDF page, its rasterised asset, and the zones — every
 * page unconfirmed, because a person approves them in the editor and nothing renders before that.
 */
const MASTER: PresentationMaster = {
  pdf_asset_id: PDF_ASSET,
  pptx_asset_id: PPTX_ASSET,
  slide_size: { w_in: 13.333, h_in: 7.5 },
  raster_dpi: 150,
  theme: null,
  pages: [
    {
      page_index: 0,
      page_asset_id: '30000000-0000-4000-8000-000000000003',
      roles: ['title'],
      confirmed: false,
      zones: [
        { id: 'p1-z1', role: 'title', fit_role: 'title', x_in: 1, y_in: 2, w_in: 11, h_in: 1.5 },
      ],
    },
    {
      page_index: 1,
      page_asset_id: '30000000-0000-4000-8000-000000000004',
      roles: ['bullets'],
      confirmed: false,
      zones: [
        {
          id: 'p2-z1',
          role: 'body',
          fit_role: 'body',
          x_in: 0.8,
          y_in: 1.6,
          w_in: 11.7,
          h_in: 4.4,
        },
      ],
    },
  ],
}

describe('settingsPresentationTemplatesRoutes', () => {
  let app = Fastify()
  const service = {
    list: vi.fn(async () => [view]),
    get: vi.fn(async () => view as PresentationTemplateView | null),
    getDetail: vi.fn(async () => ({
      ...view,
      versions: [{ version: 2, origin: 'tenant' as const, is_active: true }],
    })),
    create: vi.fn(async () => view),
    update: vi.fn(async () => view),
    duplicate: vi.fn(async () => view),
    softDelete: vi.fn(async () => ({ ...view, deleted_at: '2026-10-09T10:00:00.000Z' })),
    restore: vi.fn(async () => view),
    themeForRecord: vi.fn(
      async (): Promise<PresentationTheme> => ({ ...PRESENTATION_THEME, template: 'demo' })
    ),
  }
  const renderPreview = vi.fn(async () => Buffer.from('%PDF-preview'))
  const intakeMaster = vi.fn(async () => MASTER)
  const measureFonts = vi.fn(
    async (): Promise<RenderHostFonts> => ({
      state: 'measured',
      families: ['DejaVu Sans', 'Liberation Sans'],
      measured_at: '2026-10-09T12:00:00.000Z',
    })
  )

  beforeEach(async () => {
    vi.clearAllMocks()
    app = Fastify()
    await app.register(settingsPresentationTemplatesRoutes, {
      service: service as unknown as PresentationTemplateRouteService,
      renderPreview,
      measureFonts,
      intakeMaster,
    })
  })

  afterEach(async () => {
    await app.close()
  })

  it('refuses every route without a session and every change without the admin capability', async () => {
    const routes = [
      ['GET', base],
      ['POST', base],
      ['POST', `${base}/master-intake`],
      ['GET', `${base}/demo`],
      ['PATCH', `${base}/demo`],
      ['DELETE', `${base}/demo`],
      ['POST', `${base}/demo/restore`],
      ['POST', `${base}/demo/duplicate`],
      ['POST', `${base}/demo/preview`],
    ] as const
    for (const [method, url] of routes) {
      expect((await app.inject({ method, url })).statusCode).toBe(401)
    }
    for (const [method, url] of routes.filter(
      ([method, url]) => method !== 'GET' && !url.endsWith('/preview')
    )) {
      expect((await app.inject({ method, url, headers: reader, payload: {} })).statusCode).toBe(403)
    }
    for (const [method, url] of routes.filter(
      ([method, url]) => method === 'GET' || url.endsWith('/preview')
    )) {
      expect(
        (await app.inject({ method, url, headers: { ...reader, 'x-test-read': '0' } })).statusCode
      ).toBe(403)
    }
    for (const call of Object.values(service)) expect(call).not.toHaveBeenCalled()
  })

  it('answers the fonts of the render host to a reader, and unknown without a host detail', async () => {
    const url = '/api/settings/presentation-template-fonts'
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401)
    expect(
      (await app.inject({ method: 'GET', url, headers: { ...reader, 'x-test-read': '0' } }))
        .statusCode
    ).toBe(403)
    const measured = await app.inject({ method: 'GET', url, headers: reader })
    expect(measured.json()).toEqual({
      state: 'measured',
      families: ['DejaVu Sans', 'Liberation Sans'],
      measured_at: '2026-10-09T12:00:00.000Z',
    })
    measureFonts.mockResolvedValueOnce({
      state: 'unknown',
      families: null,
      measured_at: null,
      reason: 'spawn /opt/x/fc-list ENOENT',
    })
    const unknown = await app.inject({ method: 'GET', url, headers: reader })
    expect(unknown.json()).toEqual({ state: 'unknown', families: null, measured_at: null })
  })

  it('lists templates for the session tenant, with the trash on request', async () => {
    const listed = await app.inject({ method: 'GET', url: base, headers: reader })
    expect(listed.statusCode).toBe(200)
    expect(listed.json()).toEqual({ templates: [view] })
    expect(service.list).toHaveBeenLastCalledWith(tenantA, { includeDeleted: false })
    await app.inject({ method: 'GET', url: `${base}?include_deleted=true`, headers: reader })
    expect(service.list).toHaveBeenLastCalledWith(tenantA, { includeDeleted: true })
  })

  it('reads one template, optionally an exact version, and answers 404 for an unknown key', async () => {
    const got = await app.inject({ method: 'GET', url: `${base}/demo?version=1`, headers: reader })
    expect(got.statusCode).toBe(200)
    expect(got.json().versions).toEqual([{ version: 2, origin: 'tenant', is_active: true }])
    expect(service.getDetail).toHaveBeenLastCalledWith(tenantA, 'demo', 1)
    service.getDetail.mockResolvedValueOnce(null as never)
    const missing = await app.inject({ method: 'GET', url: `${base}/gone`, headers: reader })
    expect(missing.statusCode).toBe(404)
    expect(missing.json().code).toBe('TEMPLATE_NOT_FOUND')
    expect(
      (await app.inject({ method: 'GET', url: `${base}/demo?version=0`, headers: reader }))
        .statusCode
    ).toBe(400)
  })

  it('creates a template and maps record errors to their status', async () => {
    const created = await app.inject({
      method: 'POST',
      url: base,
      headers: admin,
      payload: { key: 'demo', template: record },
    })
    expect(created.statusCode).toBe(201)
    expect(service.create).toHaveBeenLastCalledWith({
      tenantId: tenantA,
      userId,
      key: 'demo',
      record,
    })
    for (const [code, status] of [
      ['TEMPLATE_INVALID', 400],
      ['TEMPLATE_KIND_NOT_SUPPORTED', 400],
      ['TEMPLATE_LOGO_NOT_USABLE', 400],
      ['TEMPLATE_KEY_EXISTS', 409],
    ] as const) {
      service.create.mockRejectedValueOnce(new ArtifactTemplateError(code, `no: ${code}`, { a: 1 }))
      const failed = await app.inject({
        method: 'POST',
        url: base,
        headers: admin,
        payload: { template: record },
      })
      expect(failed.statusCode).toBe(status)
      expect(failed.json()).toEqual({ error: `no: ${code}`, code, details: { a: 1 } })
    }
    expect(
      (await app.inject({ method: 'POST', url: base, headers: admin, payload: { extra: 1 } }))
        .statusCode
    ).toBe(400)
  })

  it('edits with the expected version and answers 409 for a conflict', async () => {
    const patched = await app.inject({
      method: 'PATCH',
      url: `${base}/demo`,
      headers: admin,
      payload: { expected_version: 2, changes: { colours: { accent: '#FF0000' } } },
    })
    expect(patched.statusCode).toBe(200)
    expect(service.update).toHaveBeenLastCalledWith({
      tenantId: tenantA,
      userId,
      key: 'demo',
      expectedVersion: 2,
      patch: { colours: { accent: '#FF0000' } },
    })
    service.update.mockRejectedValueOnce(
      new ArtifactTemplateError('TEMPLATE_VERSION_CONFLICT', 'changed')
    )
    const conflict = await app.inject({
      method: 'PATCH',
      url: `${base}/demo`,
      headers: admin,
      payload: { expected_version: 1, changes: {} },
    })
    expect(conflict.statusCode).toBe(409)
    expect(conflict.json()).toEqual({ error: 'changed', code: 'TEMPLATE_VERSION_CONFLICT' })
    for (const payload of [{ changes: {} }, { expected_version: 2, changes: { unknown: 1 } }]) {
      expect(
        (await app.inject({ method: 'PATCH', url: `${base}/demo`, headers: admin, payload }))
          .statusCode
      ).toBe(400)
    }
  })

  it('soft-deletes, restores and duplicates through the service', async () => {
    const deleted = await app.inject({ method: 'DELETE', url: `${base}/demo`, headers: admin })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json().deleted_at).toBe('2026-10-09T10:00:00.000Z')
    expect(service.softDelete).toHaveBeenLastCalledWith({ tenantId: tenantA, userId, key: 'demo' })
    service.softDelete.mockRejectedValueOnce(
      new ArtifactTemplateError('TEMPLATE_BUILTIN_NOT_DELETABLE', 'built-in')
    )
    expect(
      (await app.inject({ method: 'DELETE', url: `${base}/business`, headers: admin })).statusCode
    ).toBe(409)

    const restored = await app.inject({
      method: 'POST',
      url: `${base}/demo/restore`,
      headers: admin,
    })
    expect(restored.statusCode).toBe(200)
    expect(service.restore).toHaveBeenLastCalledWith({ tenantId: tenantA, key: 'demo' })
    service.restore.mockRejectedValueOnce(new ArtifactTemplateError('TEMPLATE_NOT_DELETED', 'no'))
    expect(
      (await app.inject({ method: 'POST', url: `${base}/demo/restore`, headers: admin })).statusCode
    ).toBe(404)

    const copy = await app.inject({
      method: 'POST',
      url: `${base}/demo/duplicate`,
      headers: admin,
      payload: { name: 'Messe', key: 'messe' },
    })
    expect(copy.statusCode).toBe(201)
    expect(service.duplicate).toHaveBeenLastCalledWith({
      tenantId: tenantA,
      userId,
      key: 'demo',
      name: 'Messe',
      newKey: 'messe',
    })
    await app.inject({ method: 'POST', url: `${base}/demo/duplicate`, headers: admin })
    expect(service.duplicate).toHaveBeenLastCalledWith({ tenantId: tenantA, userId, key: 'demo' })
  })

  it('previews the stored version or an unsaved draft as PDF through the renderer', async () => {
    const stored = await app.inject({
      method: 'POST',
      url: `${base}/demo/preview`,
      headers: reader,
    })
    expect(stored.statusCode).toBe(200)
    expect(stored.headers['content-type']).toBe('application/pdf')
    expect(stored.headers['cache-control']).toBe('no-store')
    expect(stored.rawPayload.toString('latin1')).toBe('%PDF-preview')
    expect(service.get).toHaveBeenLastCalledWith(tenantA, 'demo', undefined)
    expect(service.themeForRecord).toHaveBeenLastCalledWith(tenantA, record, {
      key: 'demo',
      version: 2,
    })
    expect(renderPreview).toHaveBeenLastCalledWith({
      tenantId: tenantA,
      userId,
      theme: { ...PRESENTATION_THEME, template: 'demo' },
      master: null,
    })

    await app.inject({
      method: 'POST',
      url: `${base}/demo/preview`,
      headers: reader,
      payload: { version: 1, draft: { colours: { accent: '#ff0000' }, footer_text: 'ACME' } },
    })
    expect(service.get).toHaveBeenLastCalledWith(tenantA, 'demo', 1)
    expect(service.themeForRecord).toHaveBeenLastCalledWith(
      tenantA,
      { ...record, colours: { ...record.colours, accent: '#FF0000' }, footer_text: 'ACME' },
      { key: 'demo', version: 2 }
    )
  })

  it('previews the stored master or complete draft with the authenticated actor', async () => {
    const master: PresentationMaster = {
      ...MASTER,
      pages: MASTER.pages.map((page) => ({
        ...page,
        confirmed: true,
        zones: page.roles.includes('title')
          ? [...page.zones, { ...MASTER.pages[1].zones[0], id: 'subtitle' }]
          : page.zones,
      })),
    }
    service.get.mockResolvedValueOnce({ ...view, kind: 'master', master })
    const stored = await app.inject({
      method: 'POST',
      url: `${base}/demo/preview`,
      headers: reader,
      payload: { version: 1 },
    })
    expect(stored.statusCode).toBe(200)
    expect(service.get).toHaveBeenLastCalledWith(tenantA, 'demo', 1)
    expect(renderPreview).toHaveBeenLastCalledWith({
      tenantId: tenantA,
      userId,
      theme: { ...PRESENTATION_THEME, template: 'demo' },
      master,
    })
    const draft = {
      ...master,
      pages: master.pages.map((page) => ({
        ...page,
        zones: page.zones.map((zone) => ({ ...zone, w_in: 5 })),
      })),
    }
    service.get.mockResolvedValueOnce({ ...view, kind: 'master', master })
    const unsaved = await app.inject({
      method: 'POST',
      url: `${base}/demo/preview`,
      headers: reader,
      payload: { version: 1, draft: { master: draft } },
    })
    expect(unsaved.statusCode).toBe(200)
    expect(renderPreview).toHaveBeenLastCalledWith({
      tenantId: tenantA,
      userId,
      theme: { ...PRESENTATION_THEME, template: 'demo' },
      master: draft,
    })
    expect(master.pages[0].zones[0].w_in).toBe(11)
  })

  it('answers the preview with the validation or renderer diagnosis instead of a PDF', async () => {
    const invalid = await app.inject({
      method: 'POST',
      url: `${base}/demo/preview`,
      headers: reader,
      payload: { draft: { colours: { accent: 'red' } } },
    })
    expect(invalid.statusCode).toBe(400)
    expect(invalid.json().code).toBe('TEMPLATE_INVALID')
    expect(renderPreview).not.toHaveBeenCalled()

    renderPreview.mockRejectedValueOnce(
      new PresentationRenderError('VALIDATION_FAILED', 'Slides 1 exceed the slide bounds.', {
        overflowing_slide_numbers: [1],
      })
    )
    const unfit = await app.inject({ method: 'POST', url: `${base}/demo/preview`, headers: reader })
    expect(unfit.statusCode).toBe(422)
    expect(unfit.json()).toEqual({
      error: 'Slides 1 exceed the slide bounds.',
      code: 'TEMPLATE_PREVIEW_FAILED',
      renderer_code: 'VALIDATION_FAILED',
      details: { overflowing_slide_numbers: [1] },
    })

    service.get.mockResolvedValueOnce(null)
    expect(
      (await app.inject({ method: 'POST', url: `${base}/gone/preview`, headers: reader }))
        .statusCode
    ).toBe(404)
  })

  /* The stage-2 entry point the Vorlagen list calls after it uploaded the files to the DAM: it
     names two assets and gets the record's `master` block back. What it must never do is take the
     tenant or the actor from the body (PLG-003) or answer with a host detail instead of a sentence
     the person who uploaded the file can act on. */
  describe('master intake', () => {
    const url = `${base}/master-intake`
    const payload = { pdf_asset_id: PDF_ASSET, pptx_asset_id: PPTX_ASSET }

    it('answers the master block, scoped to the session tenant and actor', async () => {
      const answered = await app.inject({ method: 'POST', url, headers: admin, payload })
      expect(answered.statusCode).toBe(200)
      expect(answered.json()).toEqual({ master: MASTER })
      expect(intakeMaster).toHaveBeenLastCalledWith({
        tenantId: tenantA,
        userId,
        intake: { pdfAssetId: PDF_ASSET, pptxAssetId: PPTX_ASSET },
      })
      // The pages come back as intake produced them: nobody confirmed the zones yet, so the
      // template cannot render and cannot become the process default.
      expect(answered.json().master.pages.every((page: { confirmed: boolean }) => !page.confirmed))
      expect(answered.json().master.pages).toHaveLength(2)
    })

    it('takes no PPTX, and no authority from the body', async () => {
      const answered = await app.inject({
        method: 'POST',
        url,
        headers: admin,
        payload: { pdf_asset_id: PDF_ASSET, pptx_asset_id: null },
      })
      expect(answered.statusCode).toBe(200)
      expect(intakeMaster).toHaveBeenLastCalledWith({
        tenantId: tenantA,
        userId,
        intake: { pdfAssetId: PDF_ASSET, pptxAssetId: null },
      })
      // A tenant or a user in the body is not authority: it is an unknown key and is refused.
      for (const extra of [{ tenant_id: tenantB }, { user_id: userId }]) {
        const refused = await app.inject({
          method: 'POST',
          url,
          headers: admin,
          payload: { ...payload, ...extra },
        })
        expect(refused.statusCode).toBe(400)
        expect(refused.json().code).toBe('VALIDATION_ERROR')
      }
      expect(intakeMaster).toHaveBeenCalledTimes(1)
    })

    it('refuses a body that names no readable asset id', async () => {
      for (const body of [
        {},
        { pdf_asset_id: 'not-a-uuid', pptx_asset_id: null },
        { pptx_asset_id: PPTX_ASSET },
        { pdf_asset_id: PDF_ASSET },
      ]) {
        const refused = await app.inject({ method: 'POST', url, headers: admin, payload: body })
        expect(refused.statusCode).toBe(400)
        expect(refused.json().code).toBe('VALIDATION_ERROR')
      }
      expect(intakeMaster).not.toHaveBeenCalled()
    })

    it('answers every intake refusal with its status, code and plain German sentence', async () => {
      const cases = [
        [
          'MASTER_PDF_NOT_FOUND',
          404,
          'Die PDF-Vorlage wurde nicht gefunden oder darf von Ihnen nicht gelesen werden.',
        ],
        [
          'MASTER_PPTX_NOT_FOUND',
          404,
          'Die PPTX-Datei wurde nicht gefunden oder darf von Ihnen nicht gelesen werden.',
        ],
        [
          'MASTER_PDF_TOO_LARGE',
          413,
          'Die PDF-Vorlage ist größer als 50 MB und wurde nicht übernommen.',
        ],
        [
          'MASTER_PDF_TOO_MANY_PAGES',
          400,
          'Die PDF-Vorlage hat 31 Seiten; erlaubt sind höchstens 30.',
        ],
        [
          'MASTER_PDF_NOT_READABLE',
          400,
          'Die Datei ist kein lesbares PDF (beschädigt, verschlüsselt oder kein PDF).',
        ],
        [
          'MASTER_PPTX_NOT_READABLE',
          400,
          'Die PPTX-Datei konnte nicht gelesen werden; laden Sie sie erneut hoch, oder lassen Sie die Zonen aus dem PDF bestimmen.',
        ],
        [
          'MASTER_PDF_RASTER_FAILED',
          422,
          'Das PDF konnte nicht in Seitenbilder umgewandelt werden.',
        ],
      ] as const
      for (const [code, status, message] of cases) {
        intakeMaster.mockRejectedValueOnce(
          new MasterIntakeError(code, message, { bytes: 1, stderr: '/usr/bin/pdftoppm: exit 1' })
        )
        const refused = await app.inject({ method: 'POST', url, headers: admin, payload })
        expect(refused.statusCode).toBe(status)
        expect(refused.json()).toEqual({
          error: message,
          code,
          details: { bytes: 1, stderr: '/usr/bin/pdftoppm: exit 1' },
        })
      }
    })

    it('keeps the intake path out of the template key namespace', async () => {
      // `master-intake` is a static POST segment, registered ahead of `:key`: a template may be
      // named anything, so the same path under another method must still reach the KEY route and
      // never the intake. (The fake service answers every key, so what is asserted here is which
      // handler ran, not what it answered.)
      const asKey = await app.inject({ method: 'GET', url, headers: reader })
      expect(asKey.statusCode).toBe(200)
      expect(service.getDetail).toHaveBeenLastCalledWith(tenantA, 'master-intake', undefined)
      expect(intakeMaster).not.toHaveBeenCalled()
    })
  })
})
