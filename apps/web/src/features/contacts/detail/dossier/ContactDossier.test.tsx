import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ObjectWikiApiError, type SubmitWikiItemActionInput } from '@/lib/api/object-wiki'
import * as knowledgeApi from '@/lib/api/knowledge'
import * as contactsDossierApi from '@/lib/api/contacts-dossier'
import * as atomicContextApi from '@/lib/api/atomic-context'
import type { EntityKnowledgePayload, KnowledgeOverview } from '@/lib/api/knowledge'
import {
  OBJECT_WIKI_PAGE_SCHEMA,
  WIKI_SECTION_KEYS,
  type ObjectWikiPage,
  type WikiItem,
} from '@sara/contracts'
import { ContactDossier, DOSSIER_SECTION_KEYS } from './ContactDossier'
import { catalogue } from '@/features/contacts/__tests__/catalogue'

vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://core.test' }))
vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn(async () => ({})) }))

const enCrm = catalogue('crm')
const enKnowledge = catalogue('knowledge')

const CONTACT_ID = '10000000-0000-4000-8000-000000000011'

function objectWikiPageFixture(): ObjectWikiPage {
  const unitId = '10000000-0000-4000-8000-000000000001'
  const item: WikiItem = {
    item_key: 'wi_000000000000000000000001',
    section: 'current',
    statement: 'Known from a source.',
    rendering: 'deterministic',
    unit_ids: [unitId],
    original_statements: [{ unit_id: unitId, statement: 'Canonical stored unit wording.' }],
    unit_heads: [{ unit_id: unitId, head_key_hash: 'a'.repeat(64), head_version: 3 }],
    support_state: 'supported',
    confirmation_state: 'unreviewed',
    contested: false,
    observed_at: '2026-09-17T10:00:00.000Z',
    valid_from: null,
    valid_until: null,
    limitations: [],
    last_revision_id: null,
    sources: [
      {
        source_ref: 'chat_thread:10000000-0000-4000-8000-000000000021',
        object_type: 'chat_thread',
        label: 'Chat · Nora Sonntag follow-up',
        observed_at: '2026-09-17T10:00:00.000Z',
        href: '/chat/10000000-0000-4000-8000-000000000021',
      },
    ],
  }
  return {
    schema: OBJECT_WIKI_PAGE_SCHEMA,
    language: 'en',
    subject: {
      object_type: 'contact',
      object_id: CONTACT_ID,
      object_ref_id: unitId,
      display_name: 'Nora Sonntag',
    },
    projection: {
      projection_id: '10000000-0000-4000-8000-000000000013',
      head_version: 7,
      unit_set_hash: 'b'.repeat(64),
    },
    summary: { statement: 'A recorded summary.', unit_ids: [unitId] },
    sections: WIKI_SECTION_KEYS.map((key) => ({ key, items: key === 'current' ? [item] : [] })),
    coverage: {
      unit_count: 1,
      source_count: 1,
      contested_count: 0,
      omitted: [{ reason: 'policy_filtered', count: 2 }],
      complete: false,
      attribution: { total: 1, subject: 1, other: 0, unresolved: 0, unattributed: 0 },
    },
    generation: {
      state: 'current',
      in_progress: false,
      reason: null,
      generated_at: '2026-09-17T10:00:00.000Z',
      fingerprint: 'c'.repeat(64),
      prompt_version: null,
      renderer_version: '1',
      model: null,
      llm_items_accepted: 0,
      llm_items_dropped: {},
      deterministic_items: 1,
      regeneration: {
        status: 'none',
        units_newer_than_page: 0,
        queued_at: null,
        started_at: null,
        last_error_at: null,
        last_error_reason: null,
      },
    },
    actions: { enabled: true, reason: null },
    limitations: [],
  }
}

function mount(
  page: ObjectWikiPage,
  submitAction = vi.fn(async (_input: SubmitWikiItemActionInput) => undefined),
  key = 'contact-dossier'
) {
  const loadPage = vi.fn(async () => page)
  const view = render(
    <NextIntlClientProvider
      locale="en"
      timeZone="Europe/Vienna"
      messages={{ crm: enCrm, knowledge: enKnowledge }}
    >
      <ContactDossier
        key={key}
        contactId={CONTACT_ID}
        loadPage={loadPage}
        submitAction={submitAction}
      />
    </NextIntlClientProvider>
  )
  return { loadPage, submitAction, ...view }
}

beforeEach(() => {
  vi.spyOn(knowledgeApi, 'getEntityKnowledge').mockResolvedValue([])
  vi.spyOn(knowledgeApi, 'getKnowledgeOverview').mockResolvedValue({
    by_primary_entity_type: [],
  } as unknown as KnowledgeOverview)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function knowledgeRecord(
  id: string,
  title: string,
  metadata_json: Record<string, unknown> | null,
  primaryEntityType = 'contact'
): EntityKnowledgePayload {
  return {
    record: {
      id,
      record_type: 'contact_rollup',
      title,
      primary_entity_type: primaryEntityType,
      primary_entity_id: CONTACT_ID,
      metadata_json,
    } as EntityKnowledgePayload['record'],
    links: [],
    evidence: [],
  }
}

function overviewWithContactStage(stage: 'writer_freeze' | 'legacy_primary'): KnowledgeOverview {
  return {
    by_primary_entity_type: [
      {
        key: 'contact',
        writer_control: { state: 'available', stage },
      },
    ],
  } as KnowledgeOverview
}

describe('ContactDossier', () => {
  it.each(['queued', 'running', 'failed'] as const)('shows %s alongside the prior date and failed attempt', async status => {
    const page = objectWikiPageFixture()
    mount({ ...page, generation: { ...page.generation,
      state: status === 'failed' ? 'stale' : 'regenerating', in_progress: status !== 'failed',
      regeneration: { ...page.generation.regeneration, status, units_newer_than_page: null,
        last_error_at: '2026-10-20T20:00:00.000Z', last_error_reason: 'Unsupported summary' },
    } })
    const state = await screen.findByTestId('dossier-state')
    expect(state).toHaveTextContent('Unsupported summary')
    expect(state).toHaveTextContent('How far behind')
    if (status === 'queued') expect(state).toHaveTextContent('queued')
    if (status === 'running') expect(state).toHaveTextContent('Being rewritten')
    expect(screen.getByTestId('dossier-freshness').querySelector('time')).toHaveAttribute('datetime', page.generation.generated_at)
  })

  it.each(['pending', 'forbidden'] as const)('removes the old head when a manual refresh loses its admission (%s)', async kind => {
    const previous = objectWikiPageFixture()
    const loadPage = vi.fn().mockResolvedValueOnce(previous)
      .mockRejectedValue(new ObjectWikiApiError('No safe page', 'NO_SAFE_STORED_PAGE', kind === 'pending' ? 202 : 403, kind))
    const refreshPage = vi.fn(async () => ({ status: 'accepted' as const,
      previous_projection_id: previous.projection!.projection_id,
      regeneration: { ...previous.generation.regeneration, status: 'queued' as const } }))
    render(<NextIntlClientProvider locale="en" timeZone="Europe/Vienna" messages={{ crm: enCrm, knowledge: enKnowledge }}>
      <ContactDossier firstName="Nora" contactId={CONTACT_ID} loadPage={loadPage} refreshPage={refreshPage} />
    </NextIntlClientProvider>)
    expect(await screen.findByText('A recorded summary.')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('dossier-reread'))
    await waitFor(() => expect(screen.queryByText('A recorded summary.')).not.toBeInTheDocument())
    expect(screen.getByTestId(`contact-dossier-${kind}`)).not.toHaveTextContent('Nora')
  })

  it('keeps the stored page until manual refresh publishes a distinct reviewed generation', async () => {
    const previous = objectWikiPageFixture()
    const queued = {
      ...previous,
      generation: {
        ...previous.generation,
        state: 'regenerating' as const,
        in_progress: true,
        regeneration: { ...previous.generation.regeneration, status: 'running' as const },
      },
    }
    const reviewed = {
      ...previous,
      projection: { ...previous.projection!, projection_id: '20000000-0000-4000-8000-000000000099' },
      summary: { ...previous.summary!, statement: 'A newly assessed summary.' },
      generation: {
        ...previous.generation,
        semantic_review: {
          schema: 'object_wiki.semantic_review.v1',
          reviewed_at: '2026-10-20T20:00:00.000Z',
          events: [{ candidate_id: 'candidate-private', outcome: 'reworded',
            verdict: 'embellished', original_statement: 'Overstated source claim.',
            replacement_statement: 'Source-backed claim.', unit_ids: ['unit-private'],
            source_refs: ['email_message:private'] }],
        },
      },
    } as unknown as ObjectWikiPage
    const loadPage = vi.fn()
      .mockResolvedValueOnce(previous)
      .mockResolvedValueOnce(queued)
      .mockResolvedValueOnce(reviewed)
    const refreshPage = vi.fn(async () => ({ status: 'accepted' as const,
      previous_projection_id: previous.projection!.projection_id,
      regeneration: { status: 'queued' as const, queued_at: '2026-10-20T20:00:00.000Z',
        started_at: null, last_error_at: null, last_error_reason: null } }))
    render(
      <NextIntlClientProvider locale="en" timeZone="Europe/Vienna"
        messages={{ crm: enCrm, knowledge: enKnowledge }}>
        <ContactDossier contactId={CONTACT_ID} loadPage={loadPage} refreshPage={refreshPage} />
      </NextIntlClientProvider>
    )
    expect(await screen.findByText('A recorded summary.')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('dossier-reread'))
    await waitFor(() => expect(refreshPage).toHaveBeenCalledWith({ objectType: 'contact',
      objectId: CONTACT_ID, language: 'en' }))
    await waitFor(() => expect(loadPage).toHaveBeenCalledTimes(2))
    expect(screen.getByText('A recorded summary.')).toBeInTheDocument()
    expect(screen.getByTestId('dossier-reread')).toBeDisabled()

    act(() => window.dispatchEvent(new Event('focus')))
    expect(await screen.findByText('A newly assessed summary.')).toBeInTheDocument()
    expect(screen.getByTestId('dossier-reread')).toBeEnabled()
    expect(screen.getByText('SARA review')).toBeInTheDocument()
    expect(screen.getByTestId('dossier-semantic-review-history')).toHaveTextContent('Reworded')
    expect(screen.getByTestId('dossier-semantic-review-history')).toHaveTextContent(
      'Before: Overstated source claim. → After: Source-backed claim.'
    )
    expect(screen.queryByText('candidate-private')).not.toBeInTheDocument()
    expect(screen.queryByText('email_message:private')).not.toBeInTheDocument()
  })

  it('shows complete current-record origins and contact writer stage at 390px, with honest loading, empty, and error states', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    expect(window.innerWidth).toBe(390)

    const records = [
      knowledgeRecord('unit-record', 'Latest contact summary', {
        projection_origin: 'atomic_units',
      }),
      knowledgeRecord('legacy-record', 'Earlier contact summary', null),
      knowledgeRecord('related-record', 'Company summary', null, 'company'),
    ]
    let resolveRecords!: (value: EntityKnowledgePayload[]) => void
    vi.mocked(knowledgeApi.getEntityKnowledge).mockReturnValue(
      new Promise((resolve) => {
        resolveRecords = resolve
      })
    )
    vi.mocked(knowledgeApi.getKnowledgeOverview).mockResolvedValue(
      overviewWithContactStage('writer_freeze')
    )

    const view = mount(objectWikiPageFixture(), undefined, 'frozen-contact')
    await waitFor(() => expect(screen.getByTestId('contact-dossier-ready')).toBeInTheDocument())
    expect(screen.getByTestId('contact-knowledge-loading')).toBeInTheDocument()
    expect(await screen.findByTestId('contact-writer-stage')).toHaveTextContent(
      'Writer stage: Writer freeze'
    )
    await act(async () => resolveRecords(records))
    const unitRow = await screen.findByTestId('contact-knowledge-record-unit-record')
    const legacyRow = screen.getByTestId('contact-knowledge-record-legacy-record')
    expect(unitRow).toHaveTextContent('Latest contact summary')
    expect(unitRow).toHaveTextContent('Unit-generated')
    expect(legacyRow).toHaveTextContent('Earlier contact summary')
    expect(legacyRow).not.toHaveTextContent('Unit-generated')
    expect(screen.queryByText('Company summary')).not.toBeInTheDocument()

    vi.mocked(knowledgeApi.getEntityKnowledge).mockResolvedValue([
      knowledgeRecord('legacy-only', 'Legacy contact summary', null),
    ])
    vi.mocked(knowledgeApi.getKnowledgeOverview).mockResolvedValue(
      overviewWithContactStage('legacy_primary')
    )
    view.rerender(
      <NextIntlClientProvider
        locale="en"
        timeZone="Europe/Vienna"
        messages={{ crm: enCrm, knowledge: enKnowledge }}
      >
        <ContactDossier
          key="legacy-contact"
          contactId={CONTACT_ID}
          loadPage={vi.fn(async () => objectWikiPageFixture())}
          submitAction={vi.fn(async (_input: SubmitWikiItemActionInput) => undefined)}
        />
      </NextIntlClientProvider>
    )
    const legacyOnlyRow = await screen.findByTestId('contact-knowledge-record-legacy-only')
    expect(legacyOnlyRow).toHaveTextContent('Legacy contact summary')
    expect(legacyOnlyRow).not.toHaveTextContent('Unit-generated')
    expect(screen.queryByTestId('contact-writer-stage')).not.toBeInTheDocument()

    vi.mocked(knowledgeApi.getEntityKnowledge).mockResolvedValue([])
    view.rerender(
      <NextIntlClientProvider
        locale="en"
        timeZone="Europe/Vienna"
        messages={{ crm: enCrm, knowledge: enKnowledge }}
      >
        <ContactDossier
          key="empty-contact"
          contactId={CONTACT_ID}
          loadPage={vi.fn(async () => objectWikiPageFixture())}
          submitAction={vi.fn(async (_input: SubmitWikiItemActionInput) => undefined)}
        />
      </NextIntlClientProvider>
    )
    expect(await screen.findByTestId('contact-knowledge-empty')).toBeInTheDocument()
    expect(screen.queryByTestId('contact-knowledge-loading')).not.toBeInTheDocument()

    vi.mocked(knowledgeApi.getEntityKnowledge).mockRejectedValue(new Error('malformed response'))
    view.rerender(
      <NextIntlClientProvider
        locale="en"
        timeZone="Europe/Vienna"
        messages={{ crm: enCrm, knowledge: enKnowledge }}
      >
        <ContactDossier
          key="error-contact"
          contactId={CONTACT_ID}
          loadPage={vi.fn(async () => objectWikiPageFixture())}
          submitAction={vi.fn(async (_input: SubmitWikiItemActionInput) => undefined)}
        />
      </NextIntlClientProvider>
    )
    expect(await screen.findByTestId('contact-knowledge-error')).toBeInTheDocument()
    expect(screen.queryByTestId('contact-knowledge-empty')).not.toBeInTheDocument()

    vi.mocked(knowledgeApi.getEntityKnowledge).mockResolvedValue([])
    vi.mocked(knowledgeApi.getKnowledgeOverview).mockResolvedValue({
      by_primary_entity_type: [
        { key: 'contact', writer_control: { state: 'available', stage: null } },
      ],
    } as unknown as KnowledgeOverview)
    view.rerender(
      <NextIntlClientProvider
        locale="en"
        timeZone="Europe/Vienna"
        messages={{ crm: enCrm, knowledge: enKnowledge }}
      >
        <ContactDossier
          key="invalid-stage-contact"
          contactId={CONTACT_ID}
          loadPage={vi.fn(async () => objectWikiPageFixture())}
          submitAction={vi.fn(async (_input: SubmitWikiItemActionInput) => undefined)}
        />
      </NextIntlClientProvider>
    )
    expect(await screen.findByTestId('contact-dossier-ready')).toBeInTheDocument()
    expect(await screen.findByTestId('contact-writer-stage-unavailable')).toBeInTheDocument()
  })

  it('rejects a successful but malformed entity response rather than treating it as an empty record set', async () => {
    vi.mocked(knowledgeApi.getEntityKnowledge).mockRestore()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200 }))
    )
    await expect(knowledgeApi.getEntityKnowledge('contact', CONTACT_ID)).rejects.toThrow(
      'records must be an array'
    )
  })

  it('shows five chapters with counts, the summary, attribution and what the page leaves out', async () => {
    const page = objectWikiPageFixture()
    page.coverage = {
      ...page.coverage,
      participation: { considered: 10, covered: 4, omitted: 6 },
      attribution: { total: 12, subject: 3, other: 2, unresolved: 4, unattributed: 3 },
    }
    const { loadPage } = mount(page)
    await waitFor(() => expect(screen.getByTestId('contact-dossier-ready')).toBeInTheDocument())
    expect(loadPage).toHaveBeenCalledWith({
      objectType: 'contact',
      objectId: CONTACT_ID,
      language: 'en',
    })
    expect(DOSSIER_SECTION_KEYS).toHaveLength(11)
    expect(
      screen.getByRole('heading', { name: 'What SARA knows about Nora Sonntag' })
    ).toBeInTheDocument()
    for (const chapter of [
      'Who this is',
      'Right now',
      'Decided and promised',
      'Open points and risks',
      'People around Nora Sonntag',
    ]) {
      expect(screen.getByRole('button', { name: new RegExp(`^${chapter}`) })).toBeInTheDocument()
    }
    expect(screen.getByTestId('dossier-section-current')).toHaveTextContent('Known from a source.')
    expect(screen.getByTestId('dossier-section-sources')).toBeInTheDocument()
    expect(screen.getByTestId('dossier-summary')).toHaveTextContent('A recorded summary.')
    // State is written out, never colour alone.
    expect(screen.getByTestId('dossier-item')).toHaveTextContent('Supported · Not reviewed')
    expect(screen.getByTestId('dossier-attribution')).toHaveTextContent('3 of 12 recorded as')
    const details = screen.getByTestId('dossier-details')
    expect(within(details).queryByTestId('dossier-omissions')).not.toBeInTheDocument()
    fireEvent.click(within(details).getByRole('button'))
    expect(within(details).getByTestId('dossier-participation')).toHaveTextContent(
      'This page is built from 4 of 10 conversations'
    )
    expect(within(details).getByTestId('dossier-omissions')).toHaveTextContent(
      '2 units left out: held back by a source policy'
    )
    expect(screen.getByTestId('dossier-freshness')).toHaveTextContent('1 source')
  })

  it('keeps canonical original statements inside each item technical disclosure', async () => {
    mount(objectWikiPageFixture())
    await waitFor(() => expect(screen.getByTestId('contact-dossier-ready')).toBeInTheDocument())
    expect(screen.queryByText('Canonical stored unit wording.')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Show next chapter/ }))
    const item = screen.getByTestId('dossier-item')
    fireEvent.click(within(item).getByRole('button', { name: 'Technical details' }))
    expect(within(item).getByText(/Canonical stored unit wording\./)).toHaveTextContent(
      'As recorded (10000000-0000-4000-8000-000000000001): Canonical stored unit wording.'
    )
  })

  // C047: the producer caps each omission's id list (500 ids) and the stored page (262,144 B), so
  // `count` and the ids the page carries routinely disagree. The shortfall and the page's own
  // truncation must be readable BEFORE the ids are opened, otherwise the control reads as a
  // complete list of what was left out.
  it('names how many omitted ids the stored page does not carry, before the list is opened', async () => {
    const page = objectWikiPageFixture()
    page.coverage = {
      ...page.coverage,
      omitted: [
        {
          reason: 'policy_filtered',
          count: 1200,
          unit_ids: ['20000000-0000-4000-8000-000000000001'],
          unit_ids_truncated: true,
        },
      ],
    }
    mount(page)
    await waitFor(() => expect(screen.getByTestId('contact-dossier-ready')).toBeInTheDocument())
    const details = screen.getByTestId('dossier-details')
    fireEvent.click(within(details).getByRole('button'))
    const unlisted = screen.getByTestId('omission-unlisted')
    expect(unlisted).toHaveTextContent('1,199 further ids are not listed here')
    expect(unlisted).toHaveTextContent('The page capped this id list itself')
    // The control still says how many it can show, and the list itself is not rendered yet.
    expect(screen.getByRole('button', { name: 'Show the ID' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('says a page that names no omitted ids names none, rather than showing an empty list', async () => {
    const page = objectWikiPageFixture()
    page.coverage = { ...page.coverage, omitted: [{ reason: 'policy_filtered', count: 2 }] }
    mount(page)
    await waitFor(() => expect(screen.getByTestId('contact-dossier-ready')).toBeInTheDocument())
    const details = screen.getByTestId('dossier-details')
    fireEvent.click(within(details).getByRole('button'))
    expect(screen.getByTestId('omission-no-ids')).toHaveTextContent(
      'This page does not name the units behind this omission'
    )
    expect(screen.queryByTestId('omission-unlisted')).not.toBeInTheDocument()
  })

  it('refuses a page that answered for a different contact', async () => {
    const page = objectWikiPageFixture()
    page.subject = { ...page.subject, object_id: '10000000-0000-4000-8000-000000000099' }
    mount(page)
    await waitFor(() => expect(screen.getByTestId('contact-dossier-mismatch')).toBeInTheDocument())
    expect(screen.queryByText('Known from a source.')).not.toBeInTheDocument()
    expect(screen.queryByText('A recorded summary.')).not.toBeInTheDocument()
  })

  it('says an empty, incomplete page is not the same as knowing nothing', async () => {
    const page = objectWikiPageFixture()
    page.sections = page.sections.map((section) => ({ ...section, items: [] }))
    page.summary = null
    mount(page)
    await waitFor(() => expect(screen.getByTestId('dossier-empty')).toBeInTheDocument())
    expect(screen.getByTestId('dossier-empty')).toHaveTextContent('not everything was read')
  })

  it('shows source metadata and an explicit missing-passage state without inventing a quote', async () => {
    mount(objectWikiPageFixture())
    await waitFor(() => expect(screen.getByTestId('contact-dossier-ready')).toBeInTheDocument())
    fireEvent.click(
      within(screen.getByTestId('dossier-summary-sources')).getByRole('button', {
        name: /Nora Sonntag follow-up/,
      })
    )
    await waitFor(() => expect(screen.getByTestId('contact-evidence-peek')).toBeInTheDocument())
    expect(screen.getByTestId('contact-evidence-peek')).toHaveTextContent('chat_thread')
    expect(screen.getByTestId('contact-evidence-peek')).toHaveTextContent('Known from a source.')
    expect(screen.getByRole('link', { name: 'Open original' })).toHaveAttribute(
      'href',
      '/chat/10000000-0000-4000-8000-000000000021'
    )
    // Still no invented quote: the peek states why this source has no passage.
    expect(screen.getByTestId('contact-passage-unavailable')).toHaveTextContent(
      'not an email message SARA can quote'
    )
    expect(screen.getByTestId('contact-evidence-peek')).not.toHaveTextContent('“')
  })

  it('deduplicates summary mail sources, preserves the home-item peek fence and stays read-only', async () => {
    const page = objectWikiPageFixture()
    const home = page.sections.find((section) => section.key === 'current')!.items[0]!
    const source = {
      ...home.sources[0]!,
      source_ref: 'email_message:10000000-0000-4000-8000-000000000021',
      object_type: 'email_message',
      label: 'Mail · Summary evidence',
    }
    home.sources = [source]
    const secondUnit = '10000000-0000-4000-8000-000000000002'
    page.summary!.unit_ids.push(secondUnit)
    page.sections.find((section) => section.key === 'identity')!.items.push({
      ...home, item_key: 'wi_000000000000000000000002', section: 'identity', unit_ids: [secondUnit],
    })
    // A different admitted fact on the same page is not a summary source.
    page.sections.find((section) => section.key === 'identity')!.items.push({
      ...home, item_key: 'wi_000000000000000000000003', section: 'identity',
      unit_ids: ['10000000-0000-4000-8000-000000000003'],
      sources: [{ ...source, source_ref: 'email_message:10000000-0000-4000-8000-000000000099' }],
    })
    // A mixed-unit statement cannot attribute its additional sources to this summary.
    page.sections.find((section) => section.key === 'identity')!.items.push({
      ...home, item_key: 'wi_000000000000000000000004', section: 'identity',
      unit_ids: [secondUnit, '10000000-0000-4000-8000-000000000004'],
      sources: [{ ...source, source_ref: 'email_message:10000000-0000-4000-8000-000000000098' }],
    })
    const peek = vi.spyOn(contactsDossierApi, 'getWikiEvidencePeek').mockResolvedValue({
      status: 'unavailable', reason: 'source_unavailable',
    })
    const { submitAction } = mount(page)
    const summary = await screen.findByTestId('dossier-summary')
    expect(within(summary).getAllByRole('button')).toHaveLength(1)
    fireEvent.click(within(summary).getByRole('button'))
    await waitFor(() => expect(peek).toHaveBeenCalledWith({
      objectType: 'contact', objectId: CONTACT_ID,
      itemKey: 'wi_000000000000000000000002', projectionId: page.projection!.projection_id,
      sourceRef: source.source_ref, language: 'en',
    }))
    expect(await screen.findByTestId('contact-passage-unavailable')).toBeInTheDocument()
    expect(submitAction).not.toHaveBeenCalled()
  })

  it('discloses unresolved summary lineage without borrowing contested or view sources', async () => {
    const page = objectWikiPageFixture()
    const home = page.sections.find((section) => section.key === 'current')!.items[0]!
    home.contested = true
    page.sections.find((section) => section.key === 'sources')!.items.push({ ...home, contested: false })
    mount(page)
    const summary = await screen.findByTestId('dossier-summary')
    expect(within(summary).queryByRole('button')).not.toBeInTheDocument()
    expect(summary).toHaveTextContent('Not all summary sources can be matched on this page.')
  })

  it('keeps the complete stored-unit reader reachable behind the simplified label', async () => {
    const loadStored = vi.spyOn(atomicContextApi, 'getAtomicContextForSubject')
      .mockImplementation(() => new Promise(() => {}))
    mount(objectWikiPageFixture())
    await screen.findByTestId('contact-dossier-ready')
    expect(loadStored).not.toHaveBeenCalled()
    fireEvent.click(within(screen.getByTestId('dossier-details')).getByRole('button'))
    fireEvent.click(screen.getByRole('button', { name: 'All entries behind this page' }))
    expect(screen.getByTestId('dossier-page-units')).toHaveTextContent('Known from a source.')
    fireEvent.click(screen.getByRole('button', { name: /Stored units on Nora Sonntag’s own record/ }))
    await waitFor(() => expect(loadStored).toHaveBeenCalledWith({
      objectType: 'contact', objectId: CONTACT_ID,
    }))
  })

  it('renders contact record loading, empty and error states in German', async () => {
    let rejectRecords!: (reason: Error) => void
    vi.mocked(knowledgeApi.getEntityKnowledge).mockReturnValue(new Promise((_, reject) => {
      rejectRecords = reject
    }))
    const renderGerman = (key: string) => (
      <NextIntlClientProvider locale="de" timeZone="Europe/Vienna"
        messages={{ crm: catalogue('crm', 'de'), knowledge: catalogue('knowledge', 'de') }}>
        <ContactDossier key={key} contactId={CONTACT_ID}
          loadPage={vi.fn(async () => ({ ...objectWikiPageFixture(), language: 'de' as const }))} />
      </NextIntlClientProvider>
    )
    const view = render(renderGerman('loading'))
    await screen.findByTestId('contact-dossier-ready')
    fireEvent.click(within(screen.getByTestId('dossier-details')).getByRole('button'))
    expect(screen.getByRole('heading', { name: 'Wissenseinträge zum Kontakt' })).toBeInTheDocument()
    expect(screen.getByTestId('contact-knowledge-loading')).toHaveTextContent('Wissenseinträge werden geladen')
    await act(async () => rejectRecords(new Error('unavailable')))
    expect(screen.getByTestId('contact-knowledge-error')).toHaveTextContent('Wissenseinträge konnten nicht geladen werden.')
    vi.mocked(knowledgeApi.getEntityKnowledge).mockResolvedValue([])
    view.rerender(renderGerman('empty'))
    await screen.findByTestId('contact-dossier-ready')
    fireEvent.click(within(screen.getByTestId('dossier-details')).getByRole('button'))
    expect(await screen.findByTestId('contact-knowledge-empty')).toHaveTextContent('Keine aktuellen Wissenseinträge zum Kontakt.')
  })

  it('submits the existing AU-CAS projection and cited unit head for confirmation', async () => {
    const page = objectWikiPageFixture()
    const { submitAction } = mount(page)
    await waitFor(() => expect(screen.getByTestId('contact-dossier-ready')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('dossier-confirm'))
    await waitFor(() => expect(submitAction).toHaveBeenCalledTimes(1))
    expect(submitAction.mock.calls[0]?.[0]).toMatchObject({
      objectType: 'contact',
      objectId: CONTACT_ID,
      request: {
        action: 'confirm',
        unit_id: page.sections.find((section) => section.key === 'current')?.items[0]?.unit_ids[0],
        expected: {
          projection_id: page.projection?.projection_id,
          head_version: page.projection?.head_version,
          unit_set_hash: page.projection?.unit_set_hash,
          unit_head: { head_version: 3 },
        },
      },
    })
    // Revision history is a real read; only revert stays honestly unavailable.
    expect(screen.getByText('Revision history')).toBeInTheDocument()
  })

  it('offers no statement actions while Core has them switched off, and says why once', async () => {
    const page = objectWikiPageFixture()
    page.actions = { enabled: false, reason: 'WIKI_ACTIONS_DECISION_MISSING' }
    mount(page)
    await waitFor(() => expect(screen.getByTestId('contact-dossier-ready')).toBeInTheDocument())
    expect(screen.queryByTestId('dossier-confirm')).not.toBeInTheDocument()
    expect(screen.getByTestId('dossier-actions-note')).toHaveAttribute(
      'data-reason',
      'WIKI_ACTIONS_DECISION_MISSING'
    )
  })
})
