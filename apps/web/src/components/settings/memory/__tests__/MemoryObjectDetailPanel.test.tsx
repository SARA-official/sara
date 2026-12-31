import { fireEvent, render as testingLibraryRender, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'

import enKnowledge from '../../../../../messages/en/knowledge.json'
import enSettings from '../../../../../messages/en/settings.json'
import deSettings from '../../../../../messages/de/settings.json'
import deKnowledge from '../../../../../messages/de/knowledge.json'
import type { MemoryUnit, MemoryUnitsResult } from '@/lib/api/memory-inspection'
import { MemoryInspectionApiError } from '@/lib/api/memory-inspection'
import { MemoryObjectDetailPanel } from '../MemoryObjectDetailPanel'

/** The wiki preview components translate from the `knowledge` namespace; wrap like their tests. */
function render(ui: ReactElement) {
  return testingLibraryRender(
    <NextIntlClientProvider locale="en" messages={{ settings: enSettings, knowledge: enKnowledge }}>
      {ui}
    </NextIntlClientProvider>
  )
}

vi.mock('@/lib/api/object-wiki', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/object-wiki')>()
  return {
    ...original,
    getObjectWikiPage: vi.fn(
      async () => new Promise(() => undefined) // stays loading; the boundary owns its own states
    ),
    submitWikiItemAction: vi.fn(),
  }
})

const objectId = '40000000-0000-4000-8000-000000000001'

function unit(overrides: Partial<MemoryUnit> = {}): MemoryUnit {
  return {
    unit_id: '60000000-0000-4000-8000-000000000001',
    unit_type: 'commitment',
    label_key: 'email.commitment',
    value_type: 'text',
    value: 'Send the website feedback by Friday',
    qualifiers: {},
    observed_at: '2026-08-29T16:00:00.000Z',
    valid_from: null,
    valid_until: null,
    head_version: 1,
    head_updated_at: '2026-08-30T10:00:00.000Z',
    exposure_state: 'active',
    contested: false,
    contradiction_group_id: null,
    support_state: 'supported',
    confirmation_state: 'unreviewed',
    origin_kind: 'email_extraction',
    origin_ref: `email_thread:${objectId}`,
    sources: [],
    evidence: [
      {
        object_type: 'email_thread',
        object_id: '80000000-0000-4000-8000-000000000001',
        locator_type: 'message_id',
        trust_tier: 'first_party',
        observed_at: '2026-08-29T15:59:00.000Z',
      },
    ],
    excluded_from_wiki: false,
    ...overrides,
  }
}

function unitsResult(overrides: Partial<MemoryUnitsResult> = {}): MemoryUnitsResult {
  return {
    subject: {
      object_type: 'email_thread',
      object_id: objectId,
      object_ref_id: '50000000-0000-4000-8000-000000000001',
      display_name: 'Re: Website feedback',
      wiki_available: false,
    },
    context_status: 'success',
    freshness_state: 'current',
    units: [unit()],
    excluded_count: 0,
    omitted_count: 0,
    limitations: [],
    continuation_ref: null,
    ...overrides,
  }
}

describe('MemoryObjectDetailPanel', () => {
  it('shows derived mail/document origins and the record object type in German', async () => {
    const result = unitsResult({ units: [
      unit({ provenance: { source: 'mail', form: 'summarized', origin: 'mail_pipeline' } }),
      unit({ unit_id: 'document-unit', provenance: { source: 'document', form: null, origin: 'document_pipeline' } }),
      unit({ unit_id: 'record-unit', provenance: { source: 'record', object_type: 'calendar_event', form: null, origin: null } }),
    ] })
    const { container } = testingLibraryRender(<NextIntlClientProvider locale="de" timeZone="Europe/Vienna"
      messages={{ settings: deSettings, knowledge: deKnowledge }}>
      <MemoryObjectDetailPanel objectType="email_thread" objectId={objectId} loadUnits={async () => result} />
    </NextIntlClientProvider>)
    await waitFor(() => expect(screen.getAllByTestId('memory-unit-row')).toHaveLength(3))
    expect(screen.getByText('Quelle: Datensatz · Kalendereintrag')).toBeInTheDocument()
    expect(screen.getByText('Herkunft: Mail-Verarbeitung')).toBeInTheDocument()
    expect(screen.getByText('Herkunft: Dokument-Verarbeitung')).toBeInTheDocument()
    expect(container.textContent).not.toMatch(/object_type|calendar_event|mail_pipeline|document_pipeline/)
  })

  it('shows statement provenance and working methods without raw qualifiers or source identifiers', async () => {
    const result = unitsResult({ units: [unit({
      label_key: 'chat.source_fact', unit_type: 'observation',
      value: { type: 'string', value: 'Zoriva hat zwei Standorte und 15 Mitarbeiter.' },
      provenance: { source: 'owner', form: 'summarized', origin: 'chat' },
      qualifiers: { schema_id: 'statement.v1', schema_version: 1,
        fields: { concept: 'Firmenstruktur', subject_unresolved: { kind: 'company', name: 'Zoriva GmbH', candidate_count: 0 } } },
    }), unit({ unit_id: '60000000-0000-4000-8000-000000000002', label_key: 'sara.working_note',
      kind: 'working_method', value: { type: 'structured', schema_id: 'working_note.v1',
        fields: { note: 'Bei Rechnungsfragen zuerst Moco lesen.', reason: 'Rechnungen liegen dort.', judgment: 'working_method_only' } },
      provenance: { source: 'sara', form: 'inferred', origin: 'chat' } })] })
    const { container } = testingLibraryRender(<NextIntlClientProvider locale="de" timeZone="Europe/Vienna"
      messages={{ settings: deSettings, knowledge: deKnowledge }}>
      <MemoryObjectDetailPanel objectType="email_thread" objectId={objectId} loadUnits={async () => result} />
    </NextIntlClientProvider>)
    await waitFor(() => expect(screen.getAllByTestId('memory-unit-row')).toHaveLength(2))
    expect(screen.getByText('Quelle: von dir gesagt')).toBeInTheDocument()
    expect(screen.getByText('Form: zusammengefasst')).toBeInTheDocument()
    expect(screen.getByText('Zuordnung offen: Zoriva GmbH')).toBeInTheDocument()
    expect(screen.getAllByText('Arbeitsmethode').length).toBeGreaterThan(0)
    expect(container.textContent).not.toMatch(/80000000|60000000|schema_id|subject_unresolved|candidate_count|statement\.v1|working_method_only|judgment/)
  })

  it('1.74 link keeps uncertain candidates as a visible suggestion', async () => {
    const result=unitsResult({units:[unit({label_key:'chat.source_fact',
      qualifiers:{schema_id:'statement.v1',schema_version:1,fields:{
        subject_unresolved:{kind:'contact',name:'Synthetic',candidate_count:2},
        subject_candidates:[{name:'Synthetic A'},{name:'Synthetic B'}],
      }},
    })]})
    testingLibraryRender(<NextIntlClientProvider locale="de" timeZone="Europe/Vienna"
      messages={{settings:deSettings,knowledge:deKnowledge}}>
      <MemoryObjectDetailPanel objectType="contact" objectId={objectId} loadUnits={async()=>result}/>
    </NextIntlClientProvider>)
    await waitFor(()=>expect(screen.getByText(/Zuordnung offen: vermutlich Synthetic A, Synthetic B/)).toBeInTheDocument())
    expect(screen.queryByText(/zugeordnet am/)).not.toBeInTheDocument()
  })
  it('1.74 link shows assignment date and merge reason instead of an unresolved marker', async () => {
    const result=unitsResult({units:[unit({label_key:'chat.source_fact',
      qualifiers:{schema_id:'statement.v1',schema_version:1,fields:{subject_unresolved:{kind:'contact',name:'Synthetic',candidate_count:2}}},
      subject_assignment:{at:'2026-11-02T10:01:00Z',origin:'merge'},
    })]})
    testingLibraryRender(<NextIntlClientProvider locale="de" timeZone="Europe/Vienna"
      messages={{settings:deSettings,knowledge:deKnowledge}}>
      <MemoryObjectDetailPanel objectType="contact" objectId={objectId} loadUnits={async()=>result}/>
    </NextIntlClientProvider>)
    await waitFor(()=>expect(screen.getByText(/zugeordnet am .*nach Zusammenführen/)).toBeInTheDocument())
    expect(screen.queryByText(/Zuordnung offen/)).not.toBeInTheDocument()
  })
  it('shows Du without raw references or enums and collapses deduplicated workspace work', async () => {
    const result = unitsResult({
      units: [],
      context_status: 'partial',
      freshness_state: 'unknown',
      limitations: ['REQUIREMENT_WORK_OPEN', 'REQUIREMENT_WORK_OPEN', 'MISSING_SOURCE'],
    })
    testingLibraryRender(
      <NextIntlClientProvider
        locale="de"
        timeZone="Europe/Vienna"
        messages={{ settings: deSettings, knowledge: deKnowledge }}
      >
        <MemoryObjectDetailPanel
          objectType="user"
          objectId={objectId}
          loadUnits={async () => result}
        />
      </NextIntlClientProvider>
    )
    await waitFor(() => expect(screen.getByText('Noch nichts gemerkt')).toBeInTheDocument())
    expect(screen.getByText('Wissenseinträge · Du')).toBeInTheDocument()
    expect(screen.getByTestId('memory-detail-summary')).toHaveTextContent('noch nicht geprüft')
    expect(screen.getByTestId('memory-detail-summary')).toHaveTextContent('teilweise gelesen')
    const background = screen.getByRole('button', { name: 'Hintergrundarbeit läuft' })
    expect(background).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(background)
    expect(screen.getAllByText(deKnowledge.wiki.limitation.REQUIREMENT_WORK_OPEN)).toHaveLength(1)
    expect(screen.getByText(deKnowledge.wiki.limitation.MISSING_SOURCE)).toBeInTheDocument()
    expect(screen.getByTestId('memory-object-detail')).not.toHaveTextContent(objectId)
    expect(screen.getByTestId('memory-object-detail')).not.toHaveTextContent(
      'REQUIREMENT_WORK_OPEN'
    )
  })
  it('renders the unit list with an excluded-from-wiki marker instead of hiding units', async () => {
    const result = unitsResult({
      units: [
        unit(),
        unit({
          unit_id: '60000000-0000-4000-8000-000000000002',
          label_key: 'chat.pending_action',
          unit_type: 'next_action',
          value: 'User is drafting a reply',
          excluded_from_wiki: true,
        }),
      ],
      excluded_count: 1,
    })
    render(
      <MemoryObjectDetailPanel
        objectType="email_thread"
        objectId={objectId}
        loadUnits={async () => result}
      />
    )

    await waitFor(() =>
      expect(screen.getByText('Atomic Units · Re: Website feedback')).toBeInTheDocument()
    )
    expect(screen.getAllByTestId('memory-unit-row')).toHaveLength(2)
    expect(screen.getByTestId('memory-unit-excluded')).toHaveTextContent(enSettings.memoryInspection.excludedFromWiki)
    expect(screen.getByTestId('memory-detail-summary')).toHaveTextContent('1 excluded from wiki')
    expect(screen.getAllByText(enSettings.memoryInspection.unitTypes.commitment).length).toBeGreaterThan(0)
    expect(screen.getAllByText(`Origin: ${enSettings.memoryInspection.unitOrigins.email_extraction}`)).toHaveLength(2)
    // An email thread has no wiki projection; the panel says so instead of failing quietly.
    expect(screen.getByTestId('memory-no-wiki')).toBeInTheDocument()
  })

  it.each(['contact', 'user'] as const)('mounts the wiki preview for a %s with a wiki projection', async objectType => {
    const result = unitsResult({
      subject: {
        object_type: objectType,
        object_id: objectId,
        object_ref_id: '50000000-0000-4000-8000-000000000001',
        display_name: 'Nora Sonntag',
        wiki_available: true,
      },
    })
    render(
      <MemoryObjectDetailPanel
        objectType={objectType}
        objectId={objectId}
        loadUnits={async () => result}
      />
    )

    await waitFor(() => expect(screen.getByTestId('object-wiki-panel')).toBeInTheDocument())
    expect(screen.queryByTestId('memory-no-wiki')).not.toBeInTheDocument()
  })

  it('shows a readable failure and offers a retry', async () => {
    render(
      <MemoryObjectDetailPanel
        objectType="chat_thread"
        objectId={objectId}
        loadUnits={async () => {
          throw new MemoryInspectionApiError(
            'Atomic context reads are not enabled for this tenant.',
            'ATOMIC_CONTEXT_DISABLED',
            403,
            'disabled'
          )
        }}
      />
    )

    await waitFor(() =>
      expect(screen.getByText('The unit list could not be loaded.')).toBeInTheDocument()
    )
    expect(screen.queryByText('ATOMIC_CONTEXT_DISABLED')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })
})
