/**
 * Template preview: a fixed six-slide sample deck, one slide per layout, rendered through the
 * REAL presentation renderer with the template's theme — the preview is what a deck will look
 * like, not an imitation of it.
 */
import { PUBLIC_ID_ALPHABET, PUBLIC_ID_BODY_LENGTH } from '../public-id'
import {
  createPresentationAdapters,
  PRESENTATION_PDF_RENDERER_KEY,
  type PresentationMasterRenderInput,
  PresentationRenderError,
} from '../render/presentationRenderer'
import type { PresentationMaster } from './presentationTemplate'
import {
  PRESENTATION_SLIDE_LAYOUTS,
  parsePresentationSpec,
  type PresentationSpec,
  type PresentationTheme,
} from '../render/presentationSpec'

const SAMPLE_FIGURE = {
  artifact_ref: `art_${PUBLIC_ID_ALPHABET[0].repeat(PUBLIC_ID_BODY_LENGTH)}`,
  revision_ref: '00000000-0000-4000-8000-000000000000',
  format: 'svg' as const,
}

/** A neutral bar chart in the template's own colours, standing in for a chart artifact. */
function sampleFigureSvg(theme: PresentationTheme): string {
  const bars = [120, 180, 150, 230]
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 280" width="640" height="280">',
    `<rect width="640" height="280" fill="${theme.palette.background}"/>`,
    `<line x1="60" y1="250" x2="600" y2="250" stroke="${theme.palette.figureFrameBorder}" stroke-width="2"/>`,
    ...bars.map(
      (height, index) =>
        `<rect x="${90 + index * 130}" y="${250 - height}" width="80" height="${height}" fill="${index === bars.length - 1 ? theme.palette.accent : theme.palette.muted}"/>`
    ),
    '</svg>',
  ].join('')
}

/** One slide per layout, in `PRESENTATION_SLIDE_LAYOUTS` order. */
export const PRESENTATION_TEMPLATE_PREVIEW_SPEC: PresentationSpec = parsePresentationSpec({
  schema: 'presentation.v1',
  title: 'Vorlagen-Vorschau',
  slides: [
    { layout: 'title', title: 'Titel der Präsentation', body: 'Anlass · Datum' },
    {
      layout: 'bullets',
      title: 'Die Kernaussage steht im Titel',
      body: 'Ein einleitender Satz ordnet die Punkte ein.',
      bullets: ['Erster Punkt', 'Zweiter Punkt', 'Dritter Punkt'],
    },
    {
      layout: 'figure',
      title: 'Eine Grafik mit Bildunterschrift',
      figure: SAMPLE_FIGURE,
      body: 'Bildunterschrift zur Grafik',
    },
    {
      layout: 'split',
      title: 'Zwei Seiten einer Frage',
      body: 'Heute\nManuell\nUnübersichtlich',
      bullets: ['Morgen', 'Automatisch', 'Nachvollziehbar'],
    },
    {
      layout: 'table',
      title: 'Aufgaben und Zuständigkeiten',
      headers: ['Aufgabe', 'Zuständig', 'Termin'],
      rows: [
        ['Angebot abstimmen', 'Vertrieb', '15.11.'],
        ['Vorlage freigeben', 'Marketing', '22.11.'],
      ],
    },
    {
      layout: 'metrics',
      title: 'Kennzahlen',
      metrics: [
        { label: 'Umsatz', value: '1,2 Mio. €' },
        { label: 'Neukunden', value: '48' },
        { label: 'Zufriedenheit', value: '94 %' },
        { label: 'Offene Punkte', value: '3' },
      ],
    },
  ],
})

if (
  PRESENTATION_TEMPLATE_PREVIEW_SPEC.slides.map((slide) => slide.layout).join() !==
  PRESENTATION_SLIDE_LAYOUTS.join()
) {
  throw new Error('the template preview deck must show every presentation layout exactly once')
}

/** Renders the sample deck as PDF with the given theme; renderer errors propagate unchanged. */
export async function renderPresentationTemplatePreview(input: {
  tenantId: string
  theme: PresentationTheme
  master?: PresentationMaster | null
  userId?: string
}): Promise<Buffer> {
  if (input.master) {
    if (!input.userId) {
      throw new PresentationRenderError(
        'MASTER_PAGE_UNAVAILABLE',
        'The template preview requires an authenticated actor.'
      )
    }
    // A draft can name new files. Check every reference through the same actor-scoped asset read
    // used by intake before the worker's infrastructure loader is allowed to download a raster.
    const [{ assetService }, { getDatabase }, { resolvePreparedObjectMailboxAccess }] =
      await Promise.all([
        import('../../services/AssetService'),
        import('../../config/database'),
        import('../../services/prepared-metadata/PreparedObjectReadService'),
      ])
    const mailboxAccess = await resolvePreparedObjectMailboxAccess(getDatabase(), { use: 'reading',
      tenantId: input.tenantId,
      userId: input.userId,
      humanAssetRead: true,
    })
    const assetIds = new Set([
      input.master.pdf_asset_id,
      ...(input.master.pptx_asset_id ? [input.master.pptx_asset_id] : []),
      ...input.master.pages.map((page) => page.page_asset_id),
    ])
    for (const assetId of assetIds) {
      try {
        const asset = await assetService.getById(input.tenantId, assetId, {
          mailbox_access: mailboxAccess,
          allow_human_attachment_read: true,
        })
        if (
          !asset?.versions?.some(
            (version: { version_number: number }) =>
              version.version_number === asset.current_version
          )
        ) {
          throw new Error('Current template file version is unavailable')
        }
      } catch {
        throw new PresentationRenderError(
          'MASTER_PAGE_UNAVAILABLE',
          'A template file is unavailable or cannot be read by this actor.'
        )
      }
    }
  }
  // Reuse the worker's tenant-scoped template infrastructure reader. Built-in previews do not
  // import the registry or touch storage; an uploaded master must resolve its real page rasters.
  const loadTemplatePage = input.master
    ? (await import('../render/index')).loadTemplatePage
    : undefined
  const adapter = createPresentationAdapters({
    loadFigure: async () => ({
      bytes: Buffer.from(sampleFigureSvg(input.theme), 'utf8'),
      mime: 'image/svg+xml',
    }),
    resolveTheme: async () => input.theme,
    loadTemplatePage,
    contextFor: () => ({ tenant_id: input.tenantId, owner_user_id: input.userId ?? null }),
  }).find((candidate) => candidate.key === PRESENTATION_PDF_RENDERER_KEY)!
  const renderInput: PresentationMasterRenderInput = {
    tenantId: input.tenantId,
    artifactType: 'presentation',
    sourceJson: PRESENTATION_TEMPLATE_PREVIEW_SPEC,
    format: 'pdf',
    role: 'preview',
    revisionRef: SAMPLE_FIGURE.revision_ref,
    owner_user_id: input.userId ?? null,
    master: input.master ?? null,
  }
  const rendered = await adapter.render(renderInput)
  return rendered.buffer
}
