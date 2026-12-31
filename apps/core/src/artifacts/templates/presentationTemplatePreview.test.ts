import { describe, expect, it, vi } from 'vitest'

const { loadTemplatePage } = vi.hoisted(() => ({ loadTemplatePage: vi.fn() }))
vi.mock('../render/index', () => ({ loadTemplatePage }))

vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../services/AssetService', () => ({
  assetService: {
    readPersistedVersion: vi.fn(async () => null),
    getById: vi.fn(async () => ({ current_version: 1, versions: [{ version_number: 1 }] })),
  },
}))
vi.mock('../../services/prepared-metadata/PreparedObjectReadService', () => ({
  resolvePreparedObjectMailboxAccess: vi.fn(async (_db, input) => ({
    tenantId: input.tenantId,
    mailboxOwnerUserId: input.userId,
  })),
}))
import { assetService } from '../../services/AssetService'

import { inspectPdfPageCount } from '../render/presentationRenderer'
import { PRESENTATION_SLIDE_LAYOUTS } from '../render/presentationSpec'
import {
  builtinPresentationTemplate,
  presentationThemeFromTemplate,
  type PresentationMaster,
} from './presentationTemplate'
import {
  PRESENTATION_TEMPLATE_PREVIEW_SPEC,
  renderPresentationTemplatePreview,
} from './presentationTemplatePreview'

describe('presentation template preview', () => {
  it('shows every layout exactly once, in layout order', () => {
    expect(PRESENTATION_TEMPLATE_PREVIEW_SPEC.slides.map((slide) => slide.layout)).toEqual([
      ...PRESENTATION_SLIDE_LAYOUTS,
    ])
  })

  it.each(['business', 'minutes', 'pitch'])(
    'renders the six-slide sample deck of %s through the real PDF renderer',
    async (key) => {
      const builtin = builtinPresentationTemplate(key)
      const pdf = await renderPresentationTemplatePreview({
        tenantId: 'tenant-1',
        theme: presentationThemeFromTemplate(builtin.record, builtin, null),
      })
      expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
      const pages = inspectPdfPageCount(pdf)
      if (pages.method !== 'precheck_only') expect(pages.observedPageCount).toBe(6)
    }
  )

  it('renders a confirmed uploaded master with scoped page bytes and refuses unavailable rasters', async () => {
    // Same valid PNG used by presentationMaster.test.ts; the real PDF adapter embeds it.
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64'
    )
    const master: PresentationMaster = {
      pdf_asset_id: 'aaaaaaaa-0000-4000-8000-000000000001',
      pptx_asset_id: 'aaaaaaaa-0000-4000-8000-000000000003',
      slide_size: { w_in: 13.333, h_in: 7.5 },
      raster_dpi: 150,
      theme: null,
      pages: [
        {
          page_index: 0,
          page_asset_id: 'aaaaaaaa-0000-4000-8000-000000000002',
          roles: [...PRESENTATION_SLIDE_LAYOUTS],
          confirmed: true,
          zones: [
            {
              id: 'title',
              role: 'title',
              fit_role: 'title',
              x_in: 0.5,
              y_in: 0.5,
              w_in: 12,
              h_in: 1,
            },
            {
              id: 'body',
              role: 'body',
              fit_role: 'body',
              x_in: 0.5,
              y_in: 1.75,
              w_in: 12,
              h_in: 5,
            },
            {
              id: 'table',
              role: 'table',
              fit_role: 'table_cell',
              x_in: 0.5,
              y_in: 1.75,
              w_in: 12,
              h_in: 5,
            },
            {
              id: 'metrics',
              role: 'metrics',
              fit_role: 'metric_value',
              x_in: 0.5,
              y_in: 1.75,
              w_in: 12,
              h_in: 5,
            },
          ],
        },
      ],
    }
    const builtin = builtinPresentationTemplate('business')
    const input = {
      tenantId: 'template-tenant',
      userId: 'template-admin',
      master,
      theme: presentationThemeFromTemplate(builtin.record, builtin, null),
    }
    loadTemplatePage.mockResolvedValue({ bytes: new Uint8Array(png), mime: 'image/png' })
    const pdf = await renderPresentationTemplatePreview(input)
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(loadTemplatePage).toHaveBeenCalledWith(master.pages[0].page_asset_id, {
      tenant_id: 'template-tenant',
      owner_user_id: 'template-admin',
    })
    for (const assetId of [
      master.pdf_asset_id,
      master.pptx_asset_id,
      master.pages[0].page_asset_id,
    ]) {
      expect(assetService.getById).toHaveBeenCalledWith('template-tenant', assetId, {
        mailbox_access: { tenantId: 'template-tenant', mailboxOwnerUserId: 'template-admin' },
        allow_human_attachment_read: true,
      })
    }
    const pages = inspectPdfPageCount(pdf)
    if (pages.method !== 'precheck_only') expect(pages.observedPageCount).toBe(6)

    // The canonical loader returns null for foreign-tenant, deleted or unreadable page assets.
    // That refusal must reach the preview; a data-theme PDF would falsely imply success.
    loadTemplatePage.mockResolvedValue(null)
    await expect(renderPresentationTemplatePreview(input)).rejects.toMatchObject({
      code: 'MASTER_PAGE_UNAVAILABLE',
    })
    await expect(
      renderPresentationTemplatePreview({
        ...input,
        master: { ...master, pages: [{ ...master.pages[0], confirmed: false }] },
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED', details: { page_index: 0 } })

    // A canonical permission denial must stop before any bytes are requested, for source files
    // as well as page rasters, including a same-tenant draft pointing at another actor's capture.
    for (const deniedId of [
      master.pdf_asset_id,
      master.pptx_asset_id,
      master.pages[0].page_asset_id,
    ]) {
      loadTemplatePage.mockClear()
      vi.mocked(assetService.getById).mockImplementation(async (_tenantId, assetId) => {
        if (assetId === deniedId) throw new Error('not found in actor scope')
        return { current_version: 1, versions: [{ version_number: 1 }] }
      })
      await expect(renderPresentationTemplatePreview(input)).rejects.toMatchObject({
        code: 'MASTER_PAGE_UNAVAILABLE',
      })
      expect(loadTemplatePage).not.toHaveBeenCalled()
    }
    vi.mocked(assetService.getById).mockResolvedValue({
      current_version: 1,
      versions: [{ version_number: 1 }],
    })
    for (const unavailable of [null, { current_version: 2, versions: [{ version_number: 1 }] }]) {
      loadTemplatePage.mockClear()
      vi.mocked(assetService.getById).mockResolvedValueOnce(unavailable)
      await expect(renderPresentationTemplatePreview(input)).rejects.toMatchObject({
        code: 'MASTER_PAGE_UNAVAILABLE',
      })
      expect(loadTemplatePage).not.toHaveBeenCalled()
    }
  })
})
