/**
 * The way into the master editor (Demo QA, Q9): the upload action on the "Vorlagen" list, and what
 * it opens.
 *
 * The master block used to render only for a stored record of kind 'master', and the only creation
 * path in the UI created kind 'data' — so the intake's two file inputs were in no user's DOM and
 * the owner could not find them. What is proved here: the list carries the upload action next to
 * "Neue Vorlage" (and only for a workspace admin), it opens the master editor with its PDF and PPTX
 * inputs, the intake call is what reads the pages, the save creates the record as kind 'master'
 * carrying that block, and a data template's editor is untouched by all of it.
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import deSettings from '@/../messages/de/settings.json'

import { PresentationTemplatesSection } from '../PresentationTemplates'
import { assetsAPI } from '@/lib/api/assets'
import {
  PresentationTemplateApiError,
  presentationTemplatesApi,
  type PresentationMaster,
  type PresentationTemplate,
  type PresentationTemplateDetail,
} from '@/lib/api/presentation-templates'

// The DAM client is reached by the intake (the files go up as assets) and by the page backgrounds
// (an authorized download jsdom cannot serve).
vi.mock('@/lib/api/assets', () => ({
  assetsAPI: { fetchAssetFile: vi.fn(), uploadDirect: vi.fn() },
}))

// The real module keeps every constant and rule the components read; only the network is replaced.
vi.mock('@/lib/api/presentation-templates', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/presentation-templates')>()
  return {
    ...actual,
    getRenderHostFonts: vi.fn(async () => ({
      state: 'unknown',
      families: null,
      measured_at: null,
    })),
    presentationTemplatesApi: {
      list: vi.fn(),
      get: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      restore: vi.fn(),
      duplicate: vi.fn(),
      preview: vi.fn(),
      masterIntake: vi.fn(),
    },
  }
})

const UPLOAD_ACTION = 'Vorlage hochladen (PDF, optional PowerPoint)'
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

const COLOURS = {
  background: '#FFFFFF',
  title: '#1B2A41',
  body: '#22303F',
  accent: '#2F6FED',
  muted: '#6B7785',
  figureFrameBorder: '#D5DBE3',
}

const HINTS = {
  title: { use: 'allow', hint: '' },
  bullets: { use: 'prefer', hint: '' },
  figure: { use: 'allow', hint: '' },
  split: { use: 'allow', hint: '' },
  table: { use: 'allow', hint: '' },
  metrics: { use: 'avoid', hint: '' },
} as const

function record(overrides: Partial<PresentationTemplate> = {}): PresentationTemplate {
  return {
    key: 'business',
    version: 1,
    pin: 'business@1',
    origin: 'builtin',
    is_builtin_key: true,
    is_active: true,
    created_at: null,
    created_by_user_id: null,
    deleted_at: null,
    deleted_by: null,
    purge_at: null,
    kind: 'data',
    name: 'Business',
    description: '',
    colours: { ...COLOURS },
    heading_font: 'Segoe UI',
    body_font: 'Segoe UI',
    logo_asset_id: null,
    footer_text: null,
    slide_size: '16:9',
    layout_hints: { ...HINTS },
    outline_instruction: 'Gliedere den Vortrag.',
    ...overrides,
  }
}

function detailOf(template: PresentationTemplate): PresentationTemplateDetail {
  return {
    ...template,
    versions: [{ version: template.version, origin: template.origin, is_active: true }],
  }
}

/**
 * What the intake answers: one page, serving the bullets layout, one usable zone. `confirmed` is
 * false — confirming the page is the person's own step ("Übernehmen"), and the save stays open
 * until it happened only in the sense the editor itself defines.
 */
const INTAKE: PresentationMaster = {
  pdf_asset_id: 'pdf-asset',
  pptx_asset_id: null,
  slide_size: { w_in: 13.333, h_in: 7.5 },
  raster_dpi: 150,
  theme: null,
  pages: [
    {
      page_index: 0,
      page_asset_id: 'page-asset',
      roles: ['bullets'],
      confirmed: false,
      zones: [{ id: 'zone-1', role: 'body', fit_role: 'body', x_in: 1, y_in: 1, w_in: 4, h_in: 1 }],
    },
  ],
}

function renderSection(canEdit = true) {
  return render(
    <NextIntlClientProvider locale="de" messages={{ settings: deSettings }}>
      <PresentationTemplatesSection
        templates={[record()]}
        state="ready"
        canEdit={canEdit}
        defaultTemplateKey="business"
        onReload={vi.fn(async () => undefined)}
      />
    </NextIntlClientProvider>
  )
}

/** The list action of the defect, and the panel it has to open. */
async function openUpload() {
  const { container } = renderSection()
  fireEvent.click(screen.getByRole('button', { name: UPLOAD_ACTION }))
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'PDF wählen' })).toBeInTheDocument()
  )
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
  // Version 1 of `business` is the built-in the new template starts from; any other key is read as
  // the record the save just created.
  vi.mocked(presentationTemplatesApi.get).mockImplementation(async (key: string) =>
    detailOf(
      key === 'business'
        ? record()
        : record({
            key,
            kind: 'master',
            origin: 'tenant',
            is_builtin_key: false,
            name: 'Hochgeladene Vorlage',
            master: { ...INTAKE, pages: [{ ...INTAKE.pages[0], confirmed: true }] },
          })
    )
  )
  vi.mocked(assetsAPI.fetchAssetFile).mockRejectedValue(new Error('no download in jsdom'))
  vi.mocked(assetsAPI.uploadDirect).mockResolvedValue({
    id: 'pdf-asset',
  } as Awaited<ReturnType<typeof assetsAPI.uploadDirect>>)
  vi.mocked(presentationTemplatesApi.masterIntake).mockResolvedValue({ master: INTAKE })
  vi.mocked(presentationTemplatesApi.create).mockResolvedValue(
    record({ key: 'uploaded', kind: 'master', origin: 'tenant', is_builtin_key: false })
  )
})

describe('the upload action on the Vorlagen list', () => {
  it('sits next to "Neue Vorlage" and opens the master editor with its two file inputs', async () => {
    const { container } = renderSection()
    const upload = screen.getByRole('button', { name: UPLOAD_ACTION })
    // "Next to" is the point of the fix: same action row as the data-template action, on the list,
    // not inside an editor a user could never reach.
    expect(screen.getByRole('button', { name: 'Neue Vorlage' }).parentElement).toBe(
      upload.parentElement
    )
    // The list itself carries no file input; the intake's two appear only in the panel.
    expect(container.querySelectorAll('input[type="file"]')).toHaveLength(0)

    fireEvent.click(upload)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'PDF wählen' })).toBeInTheDocument()
    )
    expect(screen.getByRole('button', { name: 'PPTX wählen (optional)' })).toBeInTheDocument()
    const files = container.querySelectorAll('input[type="file"]')
    expect(files).toHaveLength(2)
    expect(files[0]).toHaveAttribute('accept', 'application/pdf')
    expect(files[1]).toHaveAttribute('accept', PPTX_MIME)
  })

  it('is an admin action like every other change here, and is absent without the right', () => {
    renderSection(false)
    expect(screen.queryByRole('button', { name: UPLOAD_ACTION })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Neue Vorlage' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Ansehen' })).toBeInTheDocument()
  })
})

describe('the intake the panel leads into', () => {
  it('reads the pages through the intake call, then creates the record as kind "master"', async () => {
    const container = await openUpload()

    // Before a file is read there is nothing to store: the save stays closed.
    expect(screen.getByRole('button', { name: 'Speichern' })).toBeDisabled()

    const pdf = container.querySelector('#master-pdf-file') as HTMLInputElement
    fireEvent.change(pdf, {
      target: { files: [new File(['%PDF-1.7'], 'vorlage.pdf', { type: 'application/pdf' })] },
    })
    expect(screen.getByText('PDF: vorlage.pdf')).toBeInTheDocument()
    expect(presentationTemplatesApi.masterIntake).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Datei lesen' }))
    await waitFor(() =>
      expect(presentationTemplatesApi.masterIntake).toHaveBeenCalledWith({
        pdf_asset_id: 'pdf-asset',
        pptx_asset_id: null,
      })
    )

    // The page row with its raster background and the zone overlay on it.
    await waitFor(() => expect(container.querySelector('[data-master-page="0"]')).not.toBeNull())
    expect(container.querySelector('[data-master-zone="zone-1"]')).not.toBeNull()
    expect(screen.getByText('Seite 1')).toBeInTheDocument()

    // Per-page "Übernehmen": what was approved is what gets stored.
    expect(container.querySelector('[data-master-unconfirmed="0"]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Übernehmen' }))
    await waitFor(() => expect(container.querySelector('[data-master-unconfirmed="0"]')).toBeNull())

    // Ordinary zone edits must survive the confirmation reset, both in the form and saved record.
    const width = container.querySelector('#master-zone-0-zone-1-w_in') as HTMLInputElement
    fireEvent.change(width, { target: { value: '5' } })
    expect(width.value).toBe('5')
    expect(container.querySelector('[data-master-unconfirmed="0"]')).not.toBeNull()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
    const role = container.querySelector('#master-zone-role-0-zone-1') as HTMLButtonElement
    fireEvent.keyDown(role, { key: 'ArrowDown' })
    fireEvent.keyDown(await screen.findByRole('option', { name: 'Tabelle' }), { key: 'Enter' })
    expect(role).toHaveTextContent('Tabelle')
    fireEvent.click(screen.getByRole('button', { name: 'Übernehmen' }))

    fireEvent.click(screen.getByRole('button', { name: 'Speichern' }))
    await waitFor(() => expect(presentationTemplatesApi.create).toHaveBeenCalledTimes(1))
    const sent = vi.mocked(presentationTemplatesApi.create).mock.calls[0][0]
    expect(sent.kind).toBe('master')
    expect(sent.name).toBe('Hochgeladene Vorlage')
    expect(sent.master?.pages[0].confirmed).toBe(true)
    expect(sent.master?.pages[0].zones[0]).toMatchObject({ role: 'table', w_in: 5 })
    // The original intake and its immutable zone coordinates are never edited in place.
    expect(INTAKE.pages[0].zones[0]).toMatchObject({ role: 'body', w_in: 4 })
    expect(sent.master?.pdf_asset_id).toBe('pdf-asset')
    // The fields the panel does not show come from the built-in template, valid as they are.
    expect(sent.outline_instruction).toBe('Gliedere den Vortrag.')
  })

  it('says the intake failed instead of showing pages it never read', async () => {
    vi.mocked(presentationTemplatesApi.masterIntake).mockRejectedValue(
      new PresentationTemplateApiError(
        'Die PDF-Vorlage wurde nicht gefunden oder darf von Ihnen nicht gelesen werden.',
        'MASTER_PDF_NOT_FOUND',
        404
      )
    )
    const container = await openUpload()
    const pdf = container.querySelector('#master-pdf-file') as HTMLInputElement
    fireEvent.change(pdf, {
      target: { files: [new File(['x'], 'kaputt.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Datei lesen' }))

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Die PDF-Vorlage wurde nicht gefunden oder darf von Ihnen nicht gelesen werden.'
      )
    )
    expect(container.querySelector('[data-master-page="0"]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Speichern' })).toBeDisabled()
    expect(presentationTemplatesApi.create).not.toHaveBeenCalled()
  })
})

describe("a data template's editor", () => {
  it('is unchanged: no master block, and the one file input it has is the logo', async () => {
    const { container } = renderSection()
    fireEvent.click(screen.getByRole('button', { name: 'Bearbeiten' }))
    await waitFor(() =>
      expect(container.querySelector('[data-template-editor="business"]')).not.toBeNull()
    )

    expect(container.querySelector('[data-template-master]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'PDF wählen' })).not.toBeInTheDocument()
    const files = container.querySelectorAll('input[type="file"]')
    expect(files).toHaveLength(1)
    expect(files[0]).toHaveAttribute('accept', 'image/png,image/jpeg')
  })
})
