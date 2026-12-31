/**
 * ArtifactCard coverage (PPW-104), for the card the owner ruled on 2026-10-10.
 *
 * The card is OPEN by default. ONE `<header>` carries the persisted title (a `<p>`, never a
 * heading), a state word ONLY when the effective state is not simply `ready`, and the single
 * collapse chevron; the "show preview"/"hide preview" pair and the `controls` seam are gone. The
 * deck tabs, the viewer, the message sentence and the footer live in the chevron's controlled
 * content region, and collapsing leaves exactly that header. The reader's choice is remembered per
 * artifact in localStorage, so a reload restores it and a second card is untouched by it.
 *
 * The deck cases run the REAL ChartViewer against the shape Core actually persists — twelve
 * `artifact_output` rows: the `pdf` and `pptx` files plus ten `slide-page-<nnn>` rasters — so the
 * single-visible-image stage, the collapsed technical block and the aggregated slide-image line are
 * measured rather than assumed. One case feeds the same deck with every `role` stripped (the
 * pre-fix projection) to pin the degradation: no role means no page image and one honest line per
 * slot, never a silently dropped raster.
 */

import type { ComponentProps } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ArtifactCard } from '../ArtifactCard'
import {
  ARTIFACT_RECEIPT_STATES,
  parseArtifactRevisionRead,
  type ArtifactOutputSlot,
  type ArtifactReceiptState,
  type ArtifactRevisionRead,
} from '../types'
import {
  VALID_ARTIFACT_REF,
  VALID_REVISION_REF,
  artifactParams,
  artifactTestMessages,
  renderWithIntl,
} from './harness'

const revisionQuery = vi.hoisted(() => ({
  data: null as unknown,
  refs: [] as (string | null)[],
  reads: {} as Record<string, unknown>,
}))

const documentOutput = vi.hoisted(() => ({
  actualViewer: false,
  downloads: [] as { ref: string; format: string }[],
}))

const outputTransport = vi.hoisted(() => ({ authFetch: vi.fn() }))

vi.mock('../data/artifact-outputs', async () => ({
  ...(await vi.importActual<typeof import('../data/artifact-outputs')>('../data/artifact-outputs')),
  downloadArtifactOutput: async (ref: string, format: string) => {
    documentOutput.downloads.push({ ref, format })
  },
}))

/* The sealed-bytes seam. `data/artifact-outputs` keeps its real implementation above — including
   `useCachedOutputBlob`, which reads the bounded slide prefetch window — and that implementation imports
   `authFetch` from here, so controlling this module is what makes a page raster resolve. Same
   approach as `chart-viewer.test.tsx`; `downloadArtifactOutput` stays stubbed above so the
   download assertions keep measuring the ref and format the card handed over, not a real save. */
vi.mock('@/lib/auth-utils', async () => ({
  ...(await vi.importActual<typeof import('@/lib/auth-utils')>('@/lib/auth-utils')),
  authFetch: outputTransport.authFetch,
}))

vi.mock('../data/artifact-revision', () => ({
  useArtifactRevision: (revisionRef: string | null) => {
    revisionQuery.refs.push(revisionRef)
    return { data: revisionRef === null ? undefined : revisionQuery.reads[revisionRef] ?? revisionQuery.data }
  },
}))

/* The viewer receives the exact persisted read already used to name the card. */
vi.mock('../ChartViewer', async () => {
  const actual = await vi.importActual<typeof import('../ChartViewer')>('../ChartViewer')
  return {
    ChartViewer: (props: ComponentProps<typeof actual.ChartViewer>) =>
      documentOutput.actualViewer ? (
        <actual.ChartViewer {...props} />
      ) : (
        <div
          data-testid="chart-viewer"
          data-artifact-revision={props.params.revision_ref}
          data-artifact-title={props.read?.instance.title}
        >
          {props.controls}
          {props.deckActions}
        </div>
      ),
    // The card asks the real viewer whether a source is a renderable deck; the mock above only
    // replaces the viewer component, so this stays the real projection.
    deckSlidesOf: actual.deckSlidesOf,
  }
})

/* jsdom implements neither half of the object-URL pair, and a deck's sealed page reads need both.
   The stub belongs to one test and is removed again, so no case inherits a fake URL factory. */
const objectUrlSlots = {
  createObjectURL: Object.getOwnPropertyDescriptor(URL, 'createObjectURL'),
  revokeObjectURL: Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL'),
}

function restoreObjectUrl(
  property: 'createObjectURL' | 'revokeObjectURL',
  descriptor: PropertyDescriptor | undefined
) {
  if (descriptor) Object.defineProperty(URL, property, descriptor)
  else Reflect.deleteProperty(URL, property)
}

afterEach(() => {
  restoreObjectUrl('createObjectURL', objectUrlSlots.createObjectURL)
  restoreObjectUrl('revokeObjectURL', objectUrlSlots.revokeObjectURL)
})

/** A distinct object URL per sealed read, so a repeated page cannot pass for a fresh one. */
function stubSealedObjectUrls() {
  let created = 0
  const createObjectURL = vi.fn((_blob: Blob) => `blob:sealed-page-${(created += 1)}`)
  const revokeObjectURL = vi.fn()
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })
  return { createObjectURL, revokeObjectURL }
}

/** The answer Core gives for one sealed page raster, and the refs it was asked for, in order. */
function resolveSealedPages() {
  const requested: string[] = []
  outputTransport.authFetch.mockImplementation(async (url: string) => {
    requested.push(url)
    const isPdf = url.endsWith(`/${DECK_PDF_REF}/content`)
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-disposition': `attachment; filename="${isPdf ? 'document.pdf' : 'slide.png'}"` }),
      blob: async () => new Blob([isPdf ? '%PDF-1.7' : 'png'], { type: isPdf ? 'application/pdf' : 'image/png' }),
    } as Response
  })
  return requested
}

const EN = artifactTestMessages.en.chat.artifact
const TITLE = 'PPW L01 Demo chart'
const TITLE_READ = {
  receipt: {
    artifact_ref: VALID_ARTIFACT_REF,
    revision_ref: VALID_REVISION_REF,
    operation_ref: null,
    state: 'ready',
    outputs: [],
    warnings: [],
  },
  source_json: {},
  instance: { title: TITLE },
} satisfies ArtifactRevisionRead

/* The collapse choice is stored per artifact, under a key the card does not export — so the key is
   restated here as the contract it is: presence means collapsed, absence means open. */
const COLLAPSE_KEY_PREFIX = 'sara.chat.artifactCard.collapsed.'
const collapseKey = (artifactId: string) => `${COLLAPSE_KEY_PREFIX}${artifactId}`

const OTHER_ARTIFACT_REF = `art_${'z'.repeat(22)}`
const OTHER_REVISION_REF = '4c3d8b21-0d5e-4f6a-9b7c-2e3d4f5a6b7c'

/* A rendered deck's stored rows: two files and one page raster per slide. The slot refs are
   plausible uuids; only their distinctness matters to a reader. */
const DECK_TITLE = 'Persisted deck'
const DECK_SLIDE_COUNT = 10
const DECK_SLIDE_TITLES = Array.from(
  { length: DECK_SLIDE_COUNT },
  (_, index) => `Slide ${index + 1}`
)
const DECK_PDF_REF = 'b1a2c3d4-0000-4000-8000-000000000d01'
const DECK_PPTX_REF = 'b1a2c3d4-0000-4000-8000-000000000d02'
const deckPageRef = (page: number) =>
  `b1a2c3d4-0000-4000-8000-${String(256 + page).padStart(12, '0')}`
const DECK_PAGE_REFS = Array.from({ length: DECK_SLIDE_COUNT }, (_, index) =>
  deckPageRef(index + 1)
)

/* The reader-facing copy the catalogue yields for these facts. Format names are owner-language and
   locale-invariant (`ARTIFACT_FORMAT_LABEL`); only the sentence around them is translated. */
const DECK_BODY = { en: 'The deck, as asked.', de: 'Die Präsentation, wie gewünscht.' } as const
const SLIDE_IMAGE_LINE = { en: '10 slide images', de: '10 Folienbilder' } as const
const DOWNLOAD_LABEL = {
  en: { pdf: 'Download PDF', pptx: 'Download PowerPoint' },
  de: { pdf: 'Herunterladen (PDF)', pptx: 'Herunterladen (PowerPoint)' },
} as const
const DOWNLOAD_MENU_LABEL = { en: 'Download', de: 'Herunterladen' } as const

/* The deck's projected receipt slots, in the shape Core sends them. `roles: false` strips the
   `role` field from every slot — the pre-fix projection `{ format, state, output_ref }` — and the
   role is the only thing that tells a viewer which png is a page image. */
function deckFileSlot(
  format: 'pdf' | 'pptx',
  output_ref: string,
  size_bytes: number,
  roles: boolean
): ArtifactOutputSlot {
  return roles
    ? { format, state: 'ready', output_ref, size_bytes }
    : { format, state: 'ready', output_ref }
}

function deckPageSlot(page: number, roles: boolean): ArtifactOutputSlot {
  const output_ref = deckPageRef(page)
  return roles
    ? {
        format: 'png',
        state: 'ready',
        output_ref,
        role: `slide-page-${String(page).padStart(3, '0')}`,
        size_bytes: 184_320 + page * 1024,
      }
    : { format: 'png', state: 'ready', output_ref }
}

function deckRead(roles: boolean): ArtifactRevisionRead {
  return {
    receipt: {
      artifact_ref: VALID_ARTIFACT_REF,
      revision_ref: VALID_REVISION_REF,
      operation_ref: null,
      state: 'ready',
      outputs: [
        deckFileSlot('pdf', DECK_PDF_REF, 1_284_512, roles),
        deckFileSlot('pptx', DECK_PPTX_REF, 2_411_776, roles),
        ...Array.from({ length: DECK_SLIDE_COUNT }, (_, index) => deckPageSlot(index + 1, roles)),
      ],
      warnings: [],
    },
    source_json: {
      schema: 'presentation.v1',
      spec: { title: DECK_TITLE, slides: DECK_SLIDE_TITLES.map((title) => ({ title })) },
    },
    instance: { title: DECK_TITLE },
    revision: { template_pin: 'business@1', created_at: '2026-10-10T08:02:00.000Z' },
  } satisfies ArtifactRevisionRead
}

/* The collapse target's id comes from `useId`, so it is fresh per mount by design (owner,
   2026-10-10). A reload claim is therefore about everything else, byte for byte. */
function withoutMountIds(html: string): string {
  return html.replace(/(id|aria-controls)=":r[^"]*"/gu, '$1=":mount-id:"')
}

beforeEach(() => {
  revisionQuery.data = TITLE_READ
  revisionQuery.refs = []
  revisionQuery.reads = {}
  documentOutput.actualViewer = false
  documentOutput.downloads = []
  // The card reads a stored collapse choice, so every case starts with none: open by default.
  localStorage.clear()
  // An unexpected sealed-bytes read must fail loudly rather than pass as a broken image.
  outputTransport.authFetch.mockReset().mockRejectedValue(new Error('Unexpected output read'))
})

function renderCard(state: ArtifactReceiptState) {
  return renderWithIntl(
    <ArtifactCard params={artifactParams({ state })} body={<p>Two-month totals, as asked.</p>} />
  )
}

/* The header uses live render state, except ready files cannot erase a partial delivery.
   A cancelled artifact gets no read at all: the card never
   asks for one, so its params are the only source. */
function withReadState(state: ArtifactReceiptState) {
  revisionQuery.data =
    state === 'cancelled' ? undefined : { ...TITLE_READ, receipt: { ...TITLE_READ.receipt, state } }
}

function renderCardAtState(state: ArtifactReceiptState) {
  withReadState(state)
  return renderCard(state)
}

describe('ArtifactCard', () => {
  it('shows one document state while queued and ready, and opens the full sealed PDF from its first page', async () => {
    documentOutput.actualViewer = true
    const { createObjectURL } = stubSealedObjectUrls()
    const requested = resolveSealedPages()
    const title = 'Document first page'
    const base: ArtifactRevisionRead = {
      ...TITLE_READ,
      instance: { title, artifact_type: 'document' },
      source_json: { schema: 'document.v1', spec: { title, blocks: [] } },
    }
    revisionQuery.data = {
      ...base,
      receipt: { ...base.receipt, state: 'queued', outputs: [
        { format: 'pdf', role: 'primary', state: 'queued', output_ref: DECK_PDF_REF },
      ] },
    }
    const card = () => <NextIntlClientProvider locale="en" messages={artifactTestMessages.en}>
      <ArtifactCard params={artifactParams({ state: 'queued' })} body={null} />
    </NextIntlClientProvider>
    const view = render(card())
    expect(screen.getAllByText('Queued')).toHaveLength(1)
    expect(screen.queryByRole('link')).toBeNull()
    expect(requested).toHaveLength(0)
    revisionQuery.data = { ...base, receipt: { ...base.receipt, state: 'ready', outputs: [
      { format: 'pdf', role: 'primary', state: 'ready', output_ref: DECK_PDF_REF },
      deckPageSlot(1, true),
    ] } }
    view.rerender(card())
    const link = await screen.findByRole('link', { name: `${title} · Open full PDF` })
    const image = screen.getByRole('img', { name: `First page of ${title}` })
    expect(link).toContainElement(image)
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(link.getAttribute('href')).toMatch(/^blob:/)
    expect(image.getAttribute('src')).not.toBe(link.getAttribute('href'))
    expect(requested).toEqual(expect.arrayContaining([
      expect.stringContaining(`/api/artifact-outputs/${DECK_PDF_REF}/content`),
      expect.stringContaining(`/api/artifact-outputs/${deckPageRef(1)}/content`),
    ]))
    expect(createObjectURL.mock.calls.some(([blob]) => (blob as Blob).type === 'application/pdf')).toBe(true)
    expect(createObjectURL.mock.calls.some(([blob]) => (blob as Blob).type === 'image/png')).toBe(true)
    expect(screen.getAllByText('Ready')).toHaveLength(1)
    expect(screen.queryByText('Queued')).toBeNull()
  })

  it('uses each immutable revision title with valid fallback and preserves nonpresentation names', () => {
    const oldTitle = 'Immobilien und Steuern: Strategische Vorteile'
    const newTitle = 'Immobilien und Steuern — zehn Folien'
    const oldRead = { ...TITLE_READ, instance: { artifact_type: 'presentation' as const, title: TITLE },
      source_json: { schema: 'presentation.v1', spec: { title: oldTitle } } }
    const currentRead = { ...oldRead, receipt: { ...oldRead.receipt, revision_ref: OTHER_REVISION_REF },
      source_json: { schema: 'presentation.v1', spec: { title: newTitle } } }
    const oldSource = structuredClone(oldRead.source_json)
    revisionQuery.reads = { [VALID_REVISION_REF]: oldRead, [OTHER_REVISION_REF]: currentRead }
    const pair = renderWithIntl(<>
      <ArtifactCard params={artifactParams()} body="Old revision" />
      <ArtifactCard params={artifactParams({ revision_ref: OTHER_REVISION_REF })} body="Current revision" />
    </>)
    const headers = pair.container.querySelectorAll('header')
    expect(headers).toHaveLength(2)
    expect(within(headers[0]!).getByText(oldTitle)).toBeInTheDocument()
    expect(within(headers[1]!).getByText(newTitle)).toBeInTheDocument()
    expect(revisionQuery.refs).toContain(VALID_REVISION_REF)
    expect(revisionQuery.refs).toContain(OTHER_REVISION_REF)
    expect(oldRead.source_json).toEqual(oldSource)
    expect(oldRead.instance.title).toBe(TITLE)
    pair.unmount()
    revisionQuery.reads = {}
    for (const source_json of [{}, { spec: null }, { spec: [] }, { spec: { title: 42 } },
      { spec: { title: '' } }, { spec: { title: '   ' } }]) {
      revisionQuery.data = { ...oldRead, source_json }
      const fallback = renderCard('ready')
      expect(within(fallback.container.querySelector('header')!).getByText(TITLE)).toBeInTheDocument()
      fallback.unmount()
    }
    for (const artifact_type of ['chart', 'diagram', 'document', 'page', undefined]) {
      revisionQuery.data = { ...currentRead, instance: { artifact_type, title: TITLE } }
      const other = renderCard('ready')
      expect(within(other.container.querySelector('header')!).getByText(TITLE)).toBeInTheDocument()
      other.unmount()
    }
  })

  it('keeps legacy reads usable when their additive type and revision number are absent', () => {
    const read = parseArtifactRevisionRead({
      receipt: { artifact_ref: VALID_ARTIFACT_REF, revision_ref: VALID_REVISION_REF, operation_ref: null, state: 'ready', outputs: [], warnings: [] },
      source_json: {},
      instance: { title: 'Legacy artifact' },
      revision: { template_pin: null, created_at: null },
    })
    expect(read.instance.title).toBe('Legacy artifact')
    expect(read.instance.artifact_type).toBeUndefined()
    expect(read.revision?.revision_number).toBeUndefined()
  })

  it.each([
    ['presentation', true],
    ['chart', false],
    ['missing legacy type', false],
  ] as const)('exposes presentation actions only for canonical type %s', (artifactType, allowed) => {
    revisionQuery.data = {
      ...TITLE_READ,
      instance: {
        ...TITLE_READ.instance,
        ...(artifactType === 'missing legacy type' ? {} : { artifact_type: artifactType }),
      },
      revision: { revision_number: '3', template_pin: null, created_at: null },
    }
    const messages = {
      chat: {
        artifact: {
          card: { label: 'Artifact', open: 'Open {title}', close: 'Close {title}', revisionVersion: 'Version {number}' },
          state: {},
        },
      },
    }
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ArtifactCard
          params={artifactParams()}
          body={<p>Card body</p>}
          actions={(read) =>
            read?.instance.artifact_type === 'presentation' ? <button>Vorlage ändern</button> : undefined
          }
        />
      </NextIntlClientProvider>
    )
    expect(screen.queryByRole('button', { name: 'Vorlage ändern' }) !== null).toBe(allowed)
    expect(screen.getByText('Card body')).toBeTruthy()
    if (allowed) expect(container.textContent).toContain('Version 3')
    else expect(container.textContent).not.toContain('Version 3')
  })

  it.each(['failed', 'queued'] as const)(
    'PPW-405-T02 keeps ready DOCX downloadable when the same document revision PDF is %s',
    async (pdfState) => {
      documentOutput.actualViewer = true
      const title = 'Mixed-output document'
      const docxRef = 'b1a2c3d4-0000-4000-8000-000000000001'
      const pdfRef = 'b1a2c3d4-0000-4000-8000-000000000002'
      revisionQuery.data = {
        ...TITLE_READ,
        receipt: {
          ...TITLE_READ.receipt,
          state: pdfState,
          outputs: [
            { format: 'docx', state: 'ready', output_ref: docxRef },
            { format: 'pdf', state: pdfState, output_ref: pdfRef },
          ],
        },
        source_json: { schema: 'document.v1', spec: { title, blocks: [] } },
        instance: { title },
      } satisfies ArtifactRevisionRead
      // No open click any more: the card is open by default (decided 2026-10-10), so the mixed
      // receipt is on screen from the first frame.
      renderWithIntl(
        <ArtifactCard params={artifactParams({ state: pdfState })} body={<p>{title}</p>} />
      )
      const card = screen.getByRole('region', { name: title })
      expect(card).toHaveAttribute('data-artifact-state', pdfState)
      expect(card).toHaveAttribute('data-artifact-revision', VALID_REVISION_REF)
      expect(documentOutput.downloads).toEqual([])

      const document = within(card).getByRole('figure')
      expect(document).toHaveAttribute('data-artifact-kind', 'document')
      expect(document).toHaveAttribute('data-artifact-revision', VALID_REVISION_REF)
      // Owner-language format names: a reader is never shown the internal lowercase token.
      const docx = within(card).getByText('Word').closest('li')!
      const pdf = within(card).getByText('PDF').closest('li')!
      expect(within(docx).getByText(EN.state.ready)).toBeInTheDocument()
      // The header owns this matching aggregate state; differing per-file states remain visible.
      expect(within(pdf).queryByText(EN.state[pdfState])).toBeNull()
      expect(card.querySelector('[data-artifact-header-state]')).toHaveTextContent(EN.state[pdfState])
      expect(within(pdf).queryByRole('button')).toBeNull()
      expect(within(card).queryByRole('button', { name: 'Download PDF' })).toBeNull()
      // Only DOCX's slot is ready; neither the card nor the overall receipt claims ready.
      expect(card.querySelectorAll('[data-artifact-state="ready"]')).toHaveLength(0)
      expect(card.querySelectorAll('[data-output-state="ready"]')).toHaveLength(1)
      expect(card.querySelector('[data-artifact-header-state]')).toHaveAttribute(
        'data-artifact-header-state',
        pdfState
      )
      fireEvent.click(within(docx).getByRole('button', { name: 'Download Word' }))
      await waitFor(() =>
        expect(documentOutput.downloads).toEqual([{ ref: docxRef, format: 'docx' }])
      )
      expect(card).toHaveAccessibleName(title)
      expect(card).toHaveAttribute('data-artifact-revision', VALID_REVISION_REF)
      expect(revisionQuery.refs).toContain(VALID_REVISION_REF)
      // The opened viewer shares the card's read and disables its duplicate query with null.
      expect(revisionQuery.refs).toContain(null)
      expect([...new Set(revisionQuery.refs.filter((ref) => ref !== null))]).toEqual([
        VALID_REVISION_REF,
      ])
      expect(within(pdf).queryByRole('button')).toBeNull()
    }
  )

  it('renders a sentence that belongs to the backend, never a reconstructed one', () => {
    renderCard('ready')
    expect(screen.getByText('Two-month totals, as asked.')).toBeInTheDocument()
  })

  it('shows a failed artifact reason and retry without rendering its normal slide preview', () => {
    revisionQuery.data = {
      ...TITLE_READ,
      receipt: { ...TITLE_READ.receipt, state: 'failed' },
    } satisfies ArtifactRevisionRead
    renderWithIntl(
      <ArtifactCard
        params={artifactParams({ state: 'failed' })}
        body={<p>Original message body</p>}
        failureContent={
          <>
            <p>Die Vorlage kann diese Folie nicht darstellen.</p>
            <button type="button">Erneut versuchen</button>
          </>
        }
      />
    )

    const card = screen.getByRole('region', { name: TITLE })
    expect(within(card).getByText('Die Vorlage kann diese Folie nicht darstellen.')).toBeVisible()
    expect(within(card).getByRole('button', { name: 'Erneut versuchen' })).toBeVisible()
    expect(within(card).queryByTestId('chart-viewer')).toBeNull()
    expect(within(card).queryByText('Original message body')).toBeNull()

    fireEvent.click(within(card).getByRole('button', { expanded: true }))
    expect(within(card).getByText('Die Vorlage kann diese Folie nicht darstellen.')).toBeVisible()
    expect(within(card).getByRole('button', { name: 'Erneut versuchen' })).toBeVisible()
    expect(within(card).queryByTestId('chart-viewer')).toBeNull()
  })

  it.each(ARTIFACT_RECEIPT_STATES)(
    'names the %s state exactly once in the header, and never a ready artifact',
    (state) => {
      renderCardAtState(state)
      const card = screen.getByRole('region', {
        name: state === 'cancelled' ? EN.card.label : TITLE,
      })
      expect(card).toHaveAttribute('data-artifact-state', state)
      const chip = card.querySelector('[data-artifact-header-state]')
      if (state === 'ready') {
        // "Bereit" is the debugging chip the owner moved behind the details chevron (2026-10-10):
        // a ready artifact carries no state word at all.
        expect(chip).toBeNull()
        expect(within(card).queryByText(EN.state.ready)).toBeNull()
        return
      }
      // Progress and failure stay on the card face — as ONE word, in the header, nowhere else. The
      // stubbed viewer renders no receipt of its own, so the header is the only place it can be.
      expect(chip).toHaveAttribute('data-artifact-header-state', state)
      expect(chip).toHaveTextContent(EN.state[state])
      expect(chip?.closest('header')).not.toBeNull()
      expect(within(card).getAllByText(EN.state[state])).toHaveLength(1)
    }
  )

  it('uses the persisted title without a heading or revision UUID', () => {
    renderCard('ready')
    const card = screen.getByRole('region', { name: TITLE })
    expect(card).toHaveTextContent(TITLE)
    expect(screen.queryByRole('heading', { name: TITLE })).toBeNull()
    expect(card.textContent).not.toContain(VALID_REVISION_REF)
    expect(card).toHaveAttribute('data-artifact-revision', VALID_REVISION_REF)
    // Open by default (decided 2026-10-10): the chevron is there and already expanded, and there is
    // no separate control to click first.
    expect(screen.getByRole('button', { name: `Close ${TITLE}` })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    // The title is a `<p>` in the header and the viewer repeats nothing, so it appears exactly once.
    expect(within(card).getAllByText(TITLE)).toHaveLength(1)
    expect(revisionQuery.refs).toContain(VALID_REVISION_REF)
  })

  it('opens by default and collapses to just its header from the one chevron', () => {
    revisionQuery.data = {
      ...TITLE_READ,
      source_json: { mermaid: 'graph TD\n  A-->B' },
    }
    const { container } = renderCard('ready')
    const card = screen.getByRole('region', { name: TITLE })
    const chevron = screen.getByRole('button', { name: `Close ${TITLE}` })
    const viewer = screen.getByTestId('chart-viewer')

    expect(chevron).toHaveAttribute('aria-expanded', 'true')
    expect(chevron.querySelector('svg.lucide-chevron-up')).not.toBeNull()
    expect(chevron.closest('header')).not.toBeNull()
    expect(chevron).not.toHaveTextContent(TITLE)
    expect(viewer).toHaveAttribute('data-artifact-revision', VALID_REVISION_REF)
    // The title is a `<p>`, and the viewer gets `titleInCard`, so no heading is rendered at all.
    expect(container.querySelector('h3')).toBeNull()
    // The chevron sits above the region it controls, and that region really is the content.
    const content = card.querySelector(':scope > [class*="content"]')
    expect(content).not.toBeNull()
    expect(document.getElementById(chevron.getAttribute('aria-controls')!)).toBe(content)
    expect(chevron.compareDocumentPosition(viewer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(
      viewer.compareDocumentPosition(screen.getByText('Two-month totals, as asked.')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    // Collapsing leaves exactly the header: no content region, no viewer, no message sentence.
    fireEvent.click(chevron)
    expect(card.querySelector(':scope > [class*="content"]')).toBeNull()
    expect(document.getElementById(chevron.getAttribute('aria-controls')!)).toBeNull()
    expect(screen.queryByTestId('chart-viewer')).toBeNull()
    expect(screen.queryByText('Two-month totals, as asked.')).toBeNull()
    expect(within(card).getByText(TITLE)).toBeInTheDocument()
    const collapsed = screen.getByRole('button', { name: `Open ${TITLE}` })
    expect(collapsed).toHaveAttribute('aria-expanded', 'false')
    expect(collapsed.querySelector('svg.lucide-chevron-down')).not.toBeNull()
    // and the reader's choice is stored for this artifact alone
    expect(localStorage.getItem(collapseKey(VALID_ARTIFACT_REF))).not.toBeNull()

    // Clicking the same control reopens the identical content.
    fireEvent.click(collapsed)
    expect(screen.getByTestId('chart-viewer')).toHaveAttribute(
      'data-artifact-revision',
      VALID_REVISION_REF
    )
    expect(screen.getByRole('button', { name: `Close ${TITLE}` })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(screen.getByText('Two-month totals, as asked.')).toBeInTheDocument()
    expect(localStorage.getItem(collapseKey(VALID_ARTIFACT_REF))).toBeNull()
  })

  it('has exactly one collapse control, and it is never a preview toggle', () => {
    renderCard('ready')
    const card = screen.getByRole('region', { name: TITLE })
    // ONE chevron owns both directions (decided 2026-10-10): the "show/hide preview" pair is gone,
    // so no button in the card may offer a preview by name or by copy.
    expect(within(card).getAllByRole('button')).toHaveLength(1)
    expect(within(card).queryAllByRole('button', { name: /preview|vorschau/iu })).toEqual([])
    expect(card.textContent).not.toMatch(/preview|vorschau/iu)
    expect(screen.getByTestId('chart-viewer')).toHaveAttribute('data-artifact-title', TITLE)

    fireEvent.click(within(card).getByRole('button', { name: `Close ${TITLE}` }))
    expect(screen.queryByTestId('chart-viewer')).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: `Open ${TITLE}` }))
    expect(screen.getByTestId('chart-viewer')).toHaveAttribute(
      'data-artifact-revision',
      VALID_REVISION_REF
    )
    expect(screen.getByTestId('chart-viewer')).toHaveAttribute('data-artifact-title', TITLE)
  })

  it('uses title-aware chevron labels in German', () => {
    renderWithIntl(
      <ArtifactCard params={artifactParams({ state: 'ready' })} body={<p>Umsatz.</p>} />,
      'de'
    )
    // Open by default, so the German label a reader meets first is the one that closes it.
    expect(screen.getByRole('button', { name: `${TITLE} schließen` })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    fireEvent.click(screen.getByRole('button', { name: `${TITLE} schließen` }))
    expect(screen.getByRole('button', { name: `${TITLE} öffnen` })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('offers no viewer or revision read for a cancelled artifact — its bytes are retired', () => {
    renderCard('cancelled')
    const card = screen.getByRole('region', { name: EN.card.label })
    // No chevron either: nothing to open, so nothing that promises a read Core refuses.
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByTestId('chart-viewer')).toBeNull()
    expect(card.querySelector(':scope > [class*="content"]')).toBeNull()
    // The header still names the artifact and its state — a retired card is not an empty card.
    expect(within(card).getByText(EN.card.label)).toBeInTheDocument()
    expect(card.querySelector('[data-artifact-header-state="cancelled"]')).toHaveTextContent(
      EN.state.cancelled
    )
    expect(revisionQuery.refs).toContain(null)
    expect(revisionQuery.refs).not.toContain(VALID_REVISION_REF)
  })

  it('uses the generic label while title is unavailable, never the revision UUID', () => {
    revisionQuery.data = undefined
    renderCard('ready')
    const card = screen.getByRole('region', { name: EN.card.label })
    expect(card.textContent).not.toContain(VALID_REVISION_REF)
    expect(within(card).getByText(EN.card.label)).toBeInTheDocument()
    // The one control names the generic label too, and never falls back to the UUID.
    const chevron = within(card).getByRole('button', { name: `Close ${EN.card.label}` })
    expect(chevron).toHaveAttribute('aria-expanded', 'true')
    expect(chevron.getAttribute('aria-label')).not.toContain(VALID_REVISION_REF)
  })

  it('reloads to an identical card from identical persisted props', () => {
    const first = renderCardAtState('rendering')
    const html = withoutMountIds(first.container.innerHTML)
    first.unmount()
    // The card now reads a stored collapse choice, so a reload starts from no stored choice.
    localStorage.clear()
    const second = renderCardAtState('rendering')
    expect(withoutMountIds(second.container.innerHTML)).toBe(html)
  })

  it.each(['en', 'de'] as const)('shows the partial state word once in the %s header', (locale) => {
    withReadState('partial')
    renderWithIntl(
      <ArtifactCard params={artifactParams({ state: 'partial' })} body={<p>x</p>} />,
      locale
    )
    const labels = artifactTestMessages[locale].chat.artifact
    const card = screen.getByRole('region', { name: TITLE })
    expect(card).toHaveAttribute('data-artifact-state', 'partial')
    const chip = card.querySelector('[data-artifact-header-state="partial"]')
    expect(chip).toHaveTextContent(labels.state.partial)
    expect(chip?.closest('header')).not.toBeNull()
    expect(within(card).getAllByText(labels.state.partial)).toHaveLength(1)
  })

  it.each(['ready', 'failed', 'cancelled'] as const)('preserves partial delivery with ready files, but retains live %s render authority', (renderState) => {
    revisionQuery.data = { ...TITLE_READ, receipt: { ...TITLE_READ.receipt, state: renderState } }
    renderWithIntl(<ArtifactCard params={artifactParams({ state: 'partial' })} body={<p>x</p>} />)
    const effectiveState = renderState === 'ready' ? 'partial' : renderState
    const card = screen.getByRole('region', { name: TITLE })
    expect(card.querySelector(`[data-artifact-header-state="${effectiveState}"]`)).not.toBeNull()
  })

  it('restores a stored collapse choice for that artifact alone', async () => {
    localStorage.setItem(collapseKey(VALID_ARTIFACT_REF), String(Date.now()))
    const { container } = renderWithIntl(
      <>
        <ArtifactCard params={artifactParams({ state: 'ready' })} body={<p>{DECK_BODY.en}</p>} />
        <ArtifactCard
          params={artifactParams({
            state: 'ready',
            artifact_ref: OTHER_ARTIFACT_REF,
            revision_ref: OTHER_REVISION_REF,
          })}
          body={<p>{DECK_BODY.en}</p>}
        />
      </>
    )
    const [stored, other] = Array.from(container.querySelectorAll('section'))
    // The stored choice is read in an effect, not in the initializer: the first frame is open and
    // the stored one applies on the next tick.
    await waitFor(() => expect(stored.querySelector(':scope > [class*="content"]')).toBeNull())
    expect(within(stored).getByRole('button')).toHaveAttribute('aria-expanded', 'false')
    expect(within(stored).queryByText(DECK_BODY.en)).toBeNull()
    // Collapsed still names the artifact: the header is the whole card, not nothing.
    expect(within(stored).getByText(TITLE)).toBeInTheDocument()
    // Both effects have now run, so the second card's open state is measured, not a race: the
    // choice is per artifact, so a different `artifact_ref` is untouched by it.
    expect(other.querySelector(':scope > [class*="content"]')).not.toBeNull()
    expect(within(other).getByRole('button')).toHaveAttribute('aria-expanded', 'true')
    expect(within(other).getByText(DECK_BODY.en)).toBeInTheDocument()
    expect(localStorage.getItem(collapseKey(OTHER_ARTIFACT_REF))).toBeNull()
  })

  it.each(['en', 'de'] as const)(
    'renders the stored twelve-row deck as ONE slide image, three output lines and no PNG rows (%s)',
    async (locale) => {
      documentOutput.actualViewer = true
      revisionQuery.data = deckRead(true)
      const labels = artifactTestMessages[locale].chat.artifact
      const { createObjectURL, revokeObjectURL } = stubSealedObjectUrls()
      const requested = resolveSealedPages()

      renderWithIntl(
        <ArtifactCard
          params={artifactParams({ state: 'ready' })}
          body={<p>{DECK_BODY[locale]}</p>}
        />,
        locale
      )
      const card = screen.getByRole('region', { name: DECK_TITLE })
      const technical = card.querySelector<HTMLElement>('[data-artifact-technical]')!

      // The stage shows exactly one page raster — the selected slide's own sealed bytes — and the
      // card names the deck exactly once, in its header.
      const firstImage = await screen.findByRole('img', { name: DECK_SLIDE_TITLES[0] })
      expect(card.querySelectorAll('img')).toHaveLength(1)
      expect(firstImage).toHaveAttribute('src', 'blob:sealed-page-1')
      expect(card.querySelector('[data-slide-image-state]')).toHaveAttribute(
        'data-slide-image-state',
        'ready'
      )
      expect(within(card).getAllByText(DECK_TITLE)).toHaveLength(1)
      expect(within(card).getByRole('button', { name: labels.deck.present })).toBeInTheDocument()

      // While an image carries the slide its text stays behind a CLOSED disclosure.
      const disclosure = within(card).getByText(labels.deck.textPreview).closest('details')!
      expect(disclosure.open).toBe(false)
      expect(disclosure.querySelector('article')).toBeInTheDocument()

      // Paging to the last slide never stacks ten rasters into one document, and never leaves the
      // reader with none: one image per slide, all the way through.
      for (let page = 2; page <= DECK_SLIDE_COUNT; page += 1) {
        fireEvent.click(within(card).getByRole('button', { name: labels.deck.nextSlide }))
        await screen.findByRole('img', { name: DECK_SLIDE_TITLES[page - 1] })
        expect(card.querySelectorAll('img')).toHaveLength(1)
        expect(disclosure.querySelector('article')).toBeInTheDocument()
      }
      expect(within(card).getByRole('button', { name: labels.deck.nextSlide })).toBeDisabled()
      // Every small-deck page is prefetched in page order, and navigation reuses those sealed reads.
      expect(requested.slice(0, DECK_PAGE_REFS.length)).toEqual(
        DECK_PAGE_REFS.map((ref) => expect.stringContaining(`/api/artifact-outputs/${ref}/content`))
      )
      expect(createObjectURL).toHaveBeenCalledTimes(DECK_SLIDE_COUNT)

      // The whole receipt sits behind the card's collapsed technical block, and its output list
      // states THREE facts: the two files, and how many page rasters were rendered. Ten identical
      // "PNG · ready" lines would bury the two files a reader can actually download.
      expect(within(technical).getByText(labels.details.toggle)).toBeInTheDocument()
      expect(technical.querySelectorAll('li')).toHaveLength(3)
      expect(technical.querySelector('[data-output-line="slide-images"]')).toHaveTextContent(
        SLIDE_IMAGE_LINE[locale]
      )
      expect(within(technical).queryAllByText('PNG')).toEqual([])
      expect(within(technical).getByText('PDF')).toBeInTheDocument()
      expect(within(technical).getByText('PowerPoint')).toBeInTheDocument()
      // The revision's own stored facts are in the same block, not on the card face.
      expect(within(technical).getByText(labels.details.templatePin)).toBeInTheDocument()
      expect(within(technical).getByText('business@1')).toBeInTheDocument()
      expect(within(technical).getByText(labels.details.createdAt)).toBeInTheDocument()

      // The deck's action row is its only download path, in the reader's language, and it offers
      // the two files — never a page raster.
      fireEvent.click(
        within(card).getByRole('button', { name: DOWNLOAD_MENU_LABEL[locale] })
      )
      expect(
        screen.getByRole('button', { name: DOWNLOAD_LABEL[locale].pdf })
      ).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: DOWNLOAD_LABEL[locale].pptx })
      ).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /PNG/ })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: DOWNLOAD_LABEL[locale].pdf }))
      await waitFor(() =>
        expect(documentOutput.downloads).toEqual([{ ref: DECK_PDF_REF, format: 'pdf' }])
      )

      // Collapsing a previously opened card hides its preview but keeps its revision-scoped page
      // URLs alive for the next open.
      const cardToggle = card.querySelector<HTMLButtonElement>('[aria-controls]')!
      const cardContent = document.getElementById(cardToggle.getAttribute('aria-controls')!)!
      fireEvent.click(cardToggle)
      expect(cardContent).toHaveAttribute('hidden')
      expect(cardContent.querySelector('img')).toHaveAttribute('alt', DECK_SLIDE_TITLES.at(-1))
      expect(cardContent.querySelector('img')).toHaveAttribute('src', 'blob:sealed-page-10')
      expect(revokeObjectURL).not.toHaveBeenCalled()
      // The existing collapsed-card thumbnail is a separate consumer of page 1.
      expect(requested.slice(DECK_PAGE_REFS.length)).toEqual([
        expect.stringContaining(`/api/artifact-outputs/${DECK_PAGE_REFS[0]}/content`),
      ])
      await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(DECK_SLIDE_COUNT + 1))
      fireEvent.click(cardToggle)
      expect(await screen.findByRole('img', { name: DECK_SLIDE_TITLES.at(-1) })).toHaveAttribute(
        'src',
        'blob:sealed-page-10'
      )
    }
  )

  it('lists every slot honestly when the receipt carries no slot role at all', () => {
    documentOutput.actualViewer = true
    revisionQuery.data = deckRead(false)
    renderWithIntl(
      <ArtifactCard params={artifactParams({ state: 'ready' })} body={<p>{DECK_BODY.en}</p>} />
    )
    const card = screen.getByRole('region', { name: DECK_TITLE })
    const technical = card.querySelector<HTMLElement>('[data-artifact-technical]')!

    // Without a role no png is a page image, so there is no stage, no present mode and no sealed
    // read at all — and the text preview opens itself as the only honest view of the slide.
    expect(card.querySelector('img')).toBeNull()
    expect(card.querySelector('[data-slide-image-state]')).toBeNull()
    expect(within(card).queryByRole('button', { name: EN.deck.present })).toBeNull()
    expect(outputTransport.authFetch).not.toHaveBeenCalled()
    const article = card.querySelector<HTMLElement>('article')!
    expect(article).not.toBeNull()
    expect(within(article).getByRole('heading')).toHaveTextContent(DECK_SLIDE_TITLES[0])

    // The aggregation is driven by the role, so its absence degrades to the old complete listing:
    // twelve lines, ten of them a png, and never a silently dropped raster or an empty list.
    expect(technical.querySelectorAll('li')).toHaveLength(12)
    expect(within(technical).getAllByText('PNG')).toHaveLength(DECK_SLIDE_COUNT)
    expect(technical.querySelector('[data-output-line="slide-images"]')).toBeNull()
    expect(within(technical).getByText('PDF')).toBeInTheDocument()
    expect(within(technical).getByText('PowerPoint')).toBeInTheDocument()
    // The two files stay downloadable even though no page image was recognized.
    expect(within(card).getByRole('button', { name: DOWNLOAD_LABEL.en.pdf })).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: DOWNLOAD_LABEL.en.pptx })).toBeInTheDocument()
  })
})
