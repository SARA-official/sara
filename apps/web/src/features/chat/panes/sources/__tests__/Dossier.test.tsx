import { NextIntlClientProvider } from 'next-intl'
import deChat from '../../../../../../messages/de/chat.json'
import enChat from '../../../../../../messages/en/chat.json'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { Dossier, type DossierProps } from '../Dossier'
import type { DossierView } from '../dossier-model'
import { renderWithChatMessages } from './render'

const dossier: DossierView = {
  id: 'dossier-1',
  title: 'The industrial machinery business, 2019–2025',
  summary:
    'Six years of correspondence, four lease contracts and two Lisbon notes. Every claim carries its source.',
  facts: [
    { id: 'margin', label: 'Marge 2024', value: '6%', source: { sourceId: 's-3', ordinal: 3 } },
    { id: 'maintenance', label: 'Instandhaltung 2024', value: '41.320 EUR', source: null },
  ],
  evidence: [
    {
      id: 'clause',
      claim: 'The 2023 renewal moved maintenance to us without changing the day rate.',
      quote: 'Die Instandhaltung geht mit dieser Verlängerung auf Sie über.',
      attribution: 'Wiener Anlagen Leasing, 14 March 2023',
      source: { sourceId: 's-6', ordinal: 6 },
    },
  ],
  coverage: { status: 'partial', sourceCount: 24, gapCount: 2 },
  gaps: [
    {
      id: 'commission',
      missing: 'Die Lissabonner Provision wurde mündlich vereinbart.',
      needed: 'Whether the commission stands at 3% or 4%.',
    },
    { id: 'invoices', missing: 'Die Werkstattrechnungen 2024 aus Porto fehlen im DAM.' },
  ],
  byline: 'Written by SARA · today 19:27',
}

function dossierProps(overrides: Partial<DossierProps> = {}): DossierProps {
  return {
    dossier,
    onOpenSource: vi.fn(),
    onRetryGaps: vi.fn(),
    onExportPdf: vi.fn(),
    onExportMarkdown: vi.fn(),
    ...overrides,
  }
}

describe('Dossier', () => {
  it('is a result card inside the measure, not an overlay or a column', () => {
    renderWithChatMessages(<Dossier {...dossierProps()} />)

    const card = screen.getByRole('article')
    expect(card).toHaveAttribute('data-sara-chat-dossier')
    expect(card).toHaveAttribute('data-coverage', 'partial')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('leads with the summary and the source-and-gap count', () => {
    renderWithChatMessages(<Dossier {...dossierProps()} />)

    expect(
      screen.getByRole('heading', { name: 'The industrial machinery business, 2019–2025' })
    ).toBeInTheDocument()
    expect(screen.getByText(/Six years of correspondence/)).toBeInTheDocument()
    expect(screen.getByText('24 sources · 2 gaps')).toBeInTheDocument()
  })

  it('renders the evidence chain with its quotation verbatim', () => {
    renderWithChatMessages(<Dossier {...dossierProps()} />)

    expect(
      screen.getByText('Die Instandhaltung geht mit dieser Verlängerung auf Sie über.')
    ).toBeInTheDocument()
    expect(screen.getByText('Wiener Anlagen Leasing, 14 March 2023')).toBeInTheDocument()
  })

  it('opens the peek from a citation, addressed by its ordinal', () => {
    const onOpenSource = vi.fn()
    renderWithChatMessages(<Dossier {...dossierProps({ onOpenSource })} />)

    const citation = screen.getByRole('button', { name: 'See source 6' })
    expect(citation).toHaveTextContent('#6')

    fireEvent.click(citation)

    expect(onOpenSource).toHaveBeenCalledWith({ sourceId: 's-6', ordinal: 6 })
  })

  it('offers no citation for a fact the backend did not source', () => {
    renderWithChatMessages(<Dossier {...dossierProps()} />)

    const row = screen.getByText('Instandhaltung 2024').closest('li')
    expect(row).not.toBeNull()
    expect(within(row!).queryByRole('button')).not.toBeInTheDocument()
  })

  it('states coverage from the backend status rather than from what happens to be present', () => {
    renderWithChatMessages(<Dossier {...dossierProps()} />)
    expect(
      screen.getByText('Coverage is partial — 24 sources carried this dossier, 2 gaps stay open.')
    ).toBeInTheDocument()
  })

  it('names every gap in the amber panel and offers exactly one action', () => {
    const onRetryGaps = vi.fn()
    renderWithChatMessages(<Dossier {...dossierProps({ onRetryGaps })} />)

    const panel = document.querySelector<HTMLElement>('[data-sara-chat-gap-panel]')
    expect(panel).not.toBeNull()
    expect(panel).toHaveAttribute('data-gap-count', '2')
    expect(within(panel!).getByText('2 things could not be sourced')).toBeInTheDocument()
    expect(
      within(panel!).getByText('Die Lissabonner Provision wurde mündlich vereinbart.')
    ).toBeInTheDocument()
    expect(
      within(panel!).getByText('Whether the commission stands at 3% or 4%.')
    ).toBeInTheDocument()

    const actions = within(panel!).getAllByRole('button')
    expect(actions).toHaveLength(1)

    fireEvent.click(actions[0]!)
    expect(onRetryGaps).toHaveBeenCalledTimes(1)
  })

  it('never smooths a gap away when the backend says a retry is not on offer', () => {
    renderWithChatMessages(<Dossier {...dossierProps({ onRetryGaps: null })} />)

    const panel = document.querySelector<HTMLElement>('[data-sara-chat-gap-panel]')
    expect(within(panel!).getByText('2 things could not be sourced')).toBeInTheDocument()
    expect(within(panel!).queryByRole('button')).not.toBeInTheDocument()
  })

  it('exports through the callbacks it was given, and hides an affordance it was not', () => {
    const onExportPdf = vi.fn()
    const onExportMarkdown = vi.fn()
    const view = renderWithChatMessages(
      <Dossier {...dossierProps({ onExportPdf, onExportMarkdown })} />
    )

    const exports = screen.getByRole('group', { name: 'Export' })
    fireEvent.click(within(exports).getByRole('button', { name: 'Export as PDF' }))
    fireEvent.click(within(exports).getByRole('button', { name: 'Export as Markdown' }))

    expect(onExportPdf).toHaveBeenCalledTimes(1)
    expect(onExportMarkdown).toHaveBeenCalledTimes(1)
    view.unmount()

    renderWithChatMessages(<Dossier {...dossierProps({ onExportPdf: null, onExportMarkdown })} />)
    expect(screen.queryByRole('button', { name: 'Export as PDF' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Export as Markdown' })).toBeInTheDocument()
  })

  it('states complete coverage without inventing a gap panel', () => {
    renderWithChatMessages(
      <Dossier
        {...dossierProps({
          dossier: {
            ...dossier,
            coverage: { status: 'complete', sourceCount: 1, gapCount: 0 },
            gaps: [],
          },
        })}
      />
    )

    expect(
      screen.getByText('Coverage is complete — 1 source carries this dossier.')
    ).toBeInTheDocument()
    expect(document.querySelector('[data-sara-chat-gap-panel]')).toBeNull()
  })

  it('never calls a zero-source dossier gap-free or complete', () => {
    render(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ chat: enChat }}>
        <Dossier {...dossierProps({ dossier: { ...dossier,
          coverage: { status: 'unknown', sourceCount: 0, gapCount: 0 }, gaps: [],
        } })} />
      </NextIntlClientProvider>
    )

    expect(screen.getByText('No sources · coverage unknown')).toBeInTheDocument()
    expect(
      screen.getByText(enChat.dossier.coverage.zeroSources)
    ).toBeInTheDocument()
    expect(screen.queryByText(/no gaps|complete/u)).toBeNull()
  })

  it('keeps the body identical across locales and translates only the chrome', () => {
    const bodies: string[] = []

    for (const locale of ['en', 'de'] as const) {
      const view = renderWithChatMessages(<Dossier {...dossierProps()} />, { locale })
      bodies.push(screen.getByRole('article').querySelector('blockquote')?.textContent ?? '')
      view.unmount()
    }

    expect(bodies[0]).toBe(bodies[1])
  })
})


describe('readable source coverage rendering', () => {
  const nextStep = 'Bitte das Archiv freigeben; es läuft keine weitere Recherche.'
  function show(locale: 'de' | 'en', sourceCoverage?: DossierView['sourceCoverage']) {
    return render(<NextIntlClientProvider locale={locale} timeZone="UTC" messages={{ chat: locale === 'de' ? deChat : enChat }}>
      <Dossier {...dossierProps({ dossier: { ...dossier, summary: '', facts: [], evidence: [], gaps: [],
        coverage: { status: 'unknown', sourceCount: 0, gapCount: 0 }, sourceCoverage } })} />
    </NextIntlClientProvider>)
  }

  it.each(['de', 'en'] as const)('shows one %s empty-result sentence with literal human coverage and no export', locale => {
    show(locale, { searchedSources: ['E-Mails seit 2024', 'Dateien'],
      skippedSources: [{ source: 'Kalender', reason: 'Zugriff fehlt' }], nextStep, complete: false })
    const sentence = screen.getByText(locale === 'de'
      ? 'Nichts gefunden; durchsucht: E-Mails seit 2024, Dateien; nicht durchsucht: Kalender (Zugriff fehlt); Quellenabdeckung: nicht als vollständig bestätigt; nächster Schritt: ' + nextStep
      : 'Nothing found; searched: E-Mails seit 2024, Dateien; not searched: Kalender (Zugriff fehlt); source coverage: not confirmed complete; next step: ' + nextStep)
    expect(sentence.tagName).toBe('P')
    expect(sentence).toBeVisible()
    expect(screen.queryByRole('group', { name: 'Export' })).not.toBeInTheDocument()
    expect(screen.getByRole('article')).not.toHaveTextContent('node:')
    expect(screen.getByRole('article')).not.toHaveTextContent(/0 gaps|0 Lücken/)
  })

  it.each(['de', 'en'] as const)('retains an honest %s fallback for legacy responses', locale => {
    show(locale)
    const text = locale === 'de' ? deChat : enChat
    expect(screen.getByText(text.dossier.coverage.zeroSources)).toBeVisible()
    expect(screen.queryByRole('group', { name: 'Export' })).not.toBeInTheDocument()
  })

  it('does not claim absent fields are empty or complete in a partially supplied DTO', () => {
    show('en', { searchedSources: ['E-Mails'], skippedSources: null, nextStep: null, complete: null })
    expect(screen.getByText('Nothing found; searched: E-Mails; not searched: not reported; source coverage: not reported; next step: not reported')).toBeVisible()
  })
})

describe('aggregated research audit info', () => {
  it('keeps the German index audit in an info popover instead of the evidence list', async () => {
    const audit = 'Beteiligtenindex: 545 Mailkandidaten geprüft, 542 mit indexierten Beteiligtenverweisen, 3 ohne. Dies ist keine inhaltliche Befundprüfung.'
    render(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ chat: enChat }}>
        <Dossier {...dossierProps({ dossier: { ...dossier, coverageAudit: audit } })} />
      </NextIntlClientProvider>
    )
    expect(screen.queryByText(audit)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Research audit' }))
    expect(await screen.findByText(audit)).toBeVisible()
    expect(screen.queryByText(/Verified .* indexed participant/)).not.toBeInTheDocument()
  })
})
