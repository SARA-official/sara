import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../services/AssetService', () => ({
  assetService: { readPersistedVersion: vi.fn(async () => null) },
}))

import { canonicalArtifactService } from '../service'
import type { ArtifactInstanceView, ArtifactOutputSlot, RenderInput } from '../ports'
import { ArtifactError } from '../types'
import { inspectDocxStructure } from './docxRenderer'
import { figureRefKey } from './documentSpec'
import { prepareArtifactRenderer, registerArtifactRenderers } from './index'
import { clearRendererRegistry, getRenderer } from './registry'
import { readPptxEntries } from './presentationRenderer'
import { PRESENTATION_THEME } from './presentationSpec'
import { getArtifactTemplateService } from '../templates/ArtifactTemplateService'

const TENANT = '10000000-0000-4000-8000-000000000001'
const OWNER = '20000000-0000-4000-8000-000000000002'
const PIN_A = '30000000-0000-4000-8000-000000000003'
const HEAD_B = '40000000-0000-4000-8000-000000000004'
const SLOT_A = '70000000-0000-4000-8000-000000000007'
const SLOT_B = '80000000-0000-4000-8000-000000000008'
// Same real, off-network PNG fixture used by docxRenderer.test.ts.
const PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

function view(
  artifactRef: string,
  revisionRef: string,
  state: ArtifactOutputSlot['state'] = 'ready',
  format: ArtifactOutputSlot['format'] = 'png'
): ArtifactInstanceView {
  return {
    id: '50000000-0000-4000-8000-000000000005',
    public_id: artifactRef,
    artifact_type: 'diagram',
    title: 'Figure',
    summary: null,
    current_revision: {
      id: revisionRef,
      public_id: revisionRef,
      revision_number: revisionRef === PIN_A ? '1' : '2',
      source_kind: 'agent_created',
      source_schema_version: 1,
      source_json: {},
      outputs: [
        {
          id: revisionRef === PIN_A ? SLOT_A : SLOT_B,
          format,
          role: 'primary',
          state,
          asset_version_id: state === 'ready' ? '90000000-0000-4000-8000-000000000009' : null,
          byte_sha256: state === 'ready' ? createHash('sha256').update(PNG_A).digest('hex') : null,
          mime: state === 'ready' ? (format === 'png' ? 'image/png' : 'image/svg+xml') : null,
          size_bytes: state === 'ready' ? PNG_A.length : null,
        },
      ],
    },
  }
}

describe('registered artifact renderer figure wiring', () => {
  beforeEach(() => {
    clearRendererRegistry()
    registerArtifactRenderers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearRendererRegistry()
  })

  it('stages the authored pin before rendering and preserves unavailable-figure placeholders', async () => {
    const refs = [
      'art_aaaaaaaaaaaaaaaaaaaaaa',
      'art_bbbbbbbbbbbbbbbbbbbbbb',
      'art_cccccccccccccccccccccc',
      'art_dddddddddddddddddddddd',
      'art_eeeeeeeeeeeeeeeeeeeeee',
      'art_ffffffffffffffffffffff',
    ]
    const [pinned, mismatch, pending, wrongFormat, missing, inaccessible] = refs
    const figures = refs.map((artifact_ref) => ({
      block: 'figure' as const,
      artifact_ref,
      revision_ref: PIN_A,
      format: 'png' as const,
    }))
    // Stub only the read-port responses; canonical authorization itself is covered in service.test.ts.
    // A is still available after B becomes the head. Omitting the pin selects B.
    const resolve = vi
      .spyOn(canonicalArtifactService, 'resolve')
      .mockImplementation(async (ref, _ctx, pin) => {
        if (ref === missing || ref === inaccessible) {
          throw new ArtifactError(
            'REFERENCE_NOT_ACCESSIBLE',
            'Artifact reference is not accessible'
          )
        }
        if (ref === mismatch) return view(ref, HEAD_B)
        if (ref === pending) return view(ref, PIN_A, 'pending')
        if (ref === wrongFormat) return view(ref, PIN_A, 'ready', 'svg')
        return view(ref, pin === PIN_A ? PIN_A : HEAD_B)
      })
    const servedPng = Buffer.from(PNG_A)
    const load = vi.spyOn(canonicalArtifactService, 'loadOutputBytes').mockResolvedValue({
      bytes: servedPng,
      mime: 'image/png',
      size_bytes: PNG_A.length,
    })
    const input: RenderInput = {
      tenantId: TENANT,
      owner_user_id: OWNER,
      artifactType: 'document',
      sourceJson: { schema: 'document.v1', title: 'Pinned figures', blocks: figures },
      format: 'docx',
      role: 'primary',
      revisionRef: '60000000-0000-4000-8000-000000000006',
    }
    const renderer = getRenderer('document', 'docx')!
    const prepared = await prepareArtifactRenderer(input, renderer)
    const ctx = { tenant_id: TENANT, owner_user_id: OWNER }
    expect(resolve.mock.calls).toEqual(refs.map((ref) => [ref, ctx, PIN_A]))
    expect(load.mock.calls).toEqual([[SLOT_A, ctx]])
    // Neither later service changes nor mutation of its returned buffer can change the snapshot.
    servedPng.fill(0)
    const refuseLiveRead = () => {
      throw new Error('service read after renderer handoff')
    }
    resolve.mockImplementation(refuseLiveRead)
    load.mockImplementation(refuseLiveRead)
    const result = await prepared.render(input)
    const { entries, documentXml } = inspectDocxStructure(result.buffer)
    const media = Object.entries(entries).filter(([name]) => /^word\/media\/.+/.test(name))
    expect(media).toHaveLength(1)
    expect(Buffer.from(media[0]![1])).toEqual(PNG_A)
    expect(result.evidence?.missing_figure_refs).toEqual(figures.slice(1).map(figureRefKey))
    expect(documentXml).toContain(missing)
    expect(documentXml).toContain(inaccessible)
    expect(resolve.mock.calls).toEqual(refs.map((ref) => [ref, ctx, PIN_A]))
    expect(load.mock.calls).toEqual([[SLOT_A, ctx]])

    // A prepared snapshot is still bound to its original job owner, with no live-reader fallback.
    const withoutOwner = await prepared.render({
      ...input,
      owner_user_id: null,
      sourceJson: { schema: 'document.v1', title: 'Owner required', blocks: [figures[0]] },
    })
    expect(resolve.mock.calls).toEqual(refs.map((ref) => [ref, ctx, PIN_A]))
    expect(withoutOwner.evidence?.missing_figure_refs).toEqual([figureRefKey(figures[0]!)])
    expect(load).toHaveBeenCalledTimes(1)
    const denied = inspectDocxStructure(withoutOwner.buffer)
    expect(Object.keys(denied.entries).filter((name) => /^word\/media\/.+/.test(name))).toEqual([])
    expect(denied.documentXml).toContain(pinned)
  })

  it('stages the pinned template once and renders the deck from that snapshot', async () => {
    const theme = {
      ...PRESENTATION_THEME,
      template: 'acme',
      templateVersion: 3,
      palette: { ...PRESENTATION_THEME.palette, title: '#7A1F5C' },
      footerText: 'ACME',
    }
    const resolveTheme = vi
      .spyOn(getArtifactTemplateService(), 'resolveTheme')
      .mockResolvedValue(theme)
    const input: RenderInput = {
      tenantId: TENANT,
      owner_user_id: OWNER,
      artifactType: 'presentation',
      sourceJson: {
        schema: 'presentation.v1',
        template: 'acme',
        slides: [{ layout: 'title', title: 'Pinned' }],
      },
      format: 'pptx',
      role: 'primary',
      revisionRef: '60000000-0000-4000-8000-000000000006',
      templatePin: 'acme@3',
    }
    const prepared = await prepareArtifactRenderer(input, getRenderer('presentation', 'pptx')!)
    expect(resolveTheme.mock.calls).toEqual([
      [{ tenantId: TENANT, templatePin: 'acme@3', template: 'acme', templateVersion: null }],
    ])
    // The template is read before the handoff; an edit afterwards cannot change this render.
    resolveTheme.mockImplementation(() => {
      throw new Error('template read after renderer handoff')
    })
    const result = await prepared.render(input)
    expect(result.evidence?.template).toBe('acme@3')
    const slide = readPptxEntries(result.buffer)['ppt/slides/slide1.xml']
    expect(slide).toContain('7A1F5C')
    expect(slide).toContain('name="template-footer"')
    expect(resolveTheme).toHaveBeenCalledTimes(1)
  })

  it('renders a deck without pin and template with the built-in theme and no template read', async () => {
    const input: RenderInput = {
      tenantId: TENANT,
      owner_user_id: OWNER,
      artifactType: 'presentation',
      sourceJson: { schema: 'presentation.v1', slides: [{ layout: 'title', title: 'Old deck' }] },
      format: 'pptx',
      role: 'primary',
      revisionRef: '60000000-0000-4000-8000-000000000006',
    }
    // getDatabase is an empty object here: any template table read would throw.
    const prepared = await prepareArtifactRenderer(input, getRenderer('presentation', 'pptx')!)
    const result = await prepared.render(input)
    expect(result.evidence?.template).toBe('business@1')
    expect(result.evidence).not.toHaveProperty('template_fallback_from')
  })
})
