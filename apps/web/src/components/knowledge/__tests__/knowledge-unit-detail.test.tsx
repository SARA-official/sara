import { render as testingLibraryRender, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'

import enKnowledge from '../../../../messages/en/knowledge.json'

import { MemoryInspectionApiError } from '@/lib/api/memory-inspection'
import type {
  MemoryObjectPage,
  MemoryObjectType,
  MemoryOverviewRow,
  MemoryUnit,
  MemoryUnitsResult,
} from '@/lib/api/memory-inspection'
import { KnowledgeUnitInspectorPanel } from '../KnowledgeUnitInspectorPanel'

/**
 * G1 (safe Unit inspection) and G4 (human-readable citations) on `/operations/knowledge`.
 *
 * "Safe" is asserted twice over: the row must show everything a user needs to judge a stored
 * claim, and must show nothing from the prompt or provider side of the runtime.
 */

const OBJECT_ID = '40000000-0000-4000-8000-000000000001'

/**
 * The per-unit "how is this indexed" toggle translates from the `knowledge` namespace, so the
 * inspector is wrapped here the way the wiki tests wrap theirs. Everything else on this panel is
 * still untranslated English copy.
 */
function render(ui: ReactElement) {
  return testingLibraryRender(
    <NextIntlClientProvider locale="en" messages={{ knowledge: enKnowledge }}>
      {ui}
    </NextIntlClientProvider>
  )
}

const overview: MemoryOverviewRow[] = [
  {
    object_type: 'email_thread',
    object_count: 3,
    unit_count: 7,
    latest_observed_at: '2026-08-29T16:00:00.000Z',
    wiki_available: false,
  },
  {
    object_type: 'contact',
    object_count: 1,
    unit_count: 2,
    latest_observed_at: '2026-08-30T10:00:00.000Z',
    wiki_available: true,
  },
]

function objectPage(overrides: Partial<MemoryObjectPage> = {}): MemoryObjectPage {
  return {
    stale: false,
    computed_at: '2026-11-16T09:00:00.000Z',
    total: 3,
    limit: 10,
    offset: 0,
    objects: [
      {
        object_type: 'email_thread',
        object_id: OBJECT_ID,
        object_ref_id: '50000000-0000-4000-8000-000000000001',
        display_name: 'Re: Website feedback',
        unit_count: 2,
        latest_observed_at: '2026-08-29T16:00:00.000Z',
        label_keys: ['email.commitment'],
      },
    ],
    ...overrides,
  }
}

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
    origin_ref: `email_thread:${OBJECT_ID}`,
    sources: [],
    evidence: [
      {
        object_type: 'email_thread',
        object_id: '80000000-0000-4000-8000-000000000001',
        locator_type: 'text_span',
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
      object_id: OBJECT_ID,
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

function mount(
  input: {
    units?: MemoryUnitsResult
    unitsError?: unknown
    objects?: MemoryObjectPage
    overviewRows?: MemoryOverviewRow[]
  } = {}
) {
  const loadUnits = vi.fn(async () => {
    if (input.unitsError) throw input.unitsError
    return input.units ?? unitsResult()
  })
  render(
    <KnowledgeUnitInspectorPanel
      loadOverview={async () => input.overviewRows ?? overview}
      loadObjects={async (_args: { objectType: MemoryObjectType }) => input.objects ?? objectPage()}
      loadUnits={loadUnits}
    />
  )
  return { loadUnits }
}

async function drillToUnits(user: ReturnType<typeof userEvent.setup>) {
  await screen.findAllByTestId('knowledge-source-row')
  await user.click(screen.getByRole('button', { name: /Email threads/ }))
  await user.click(await screen.findByTestId('knowledge-object-row'))
}

describe('AU5 C13-b1 Unit inspection on /operations/knowledge', () => {
  it('names every source in words with its object and unit counts', async () => {
    mount()
    const rows = await screen.findAllByTestId('knowledge-source-row')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('Email threads')
    expect(rows[0]).toHaveTextContent('3 objects · 7 units')
    expect(rows[1]).toHaveTextContent('Contacts')
    // The raw enum is never the only thing on offer.
    expect(screen.queryByText('email_thread', { exact: true })).not.toBeInTheDocument()
  })

  it('renders a Unit row with label, type, value, observed time, state and provenance', async () => {
    const user = userEvent.setup()
    mount()
    await drillToUnits(user)

    const row = await screen.findByTestId('memory-unit-row')
    expect(row).toHaveTextContent('email.commitment')
    expect(row).toHaveTextContent('commitment')
    expect(row).toHaveTextContent('Send the website feedback by Friday')
    expect(row).toHaveTextContent('2026-08-29 16:00Z')
    expect(row).toHaveTextContent('supported')
    expect(row).toHaveTextContent('Supported by evidence')
    expect(row).toHaveTextContent('unreviewed')
    expect(row).toHaveTextContent('Not reviewed yet')
    expect(row).toHaveTextContent('Read from an email')
    expect(row).toHaveTextContent('email_extraction')
  })

  it('shows the contested and excluded-from-wiki badges instead of hiding those units', async () => {
    const user = userEvent.setup()
    mount({
      units: unitsResult({
        units: [
          unit({ contested: true, excluded_from_wiki: true }),
          unit({ unit_id: '60000000-0000-4000-8000-000000000002', label_key: 'chat.next_action' }),
        ],
        excluded_count: 1,
      }),
    })
    await drillToUnits(user)

    expect(await screen.findAllByTestId('memory-unit-row')).toHaveLength(2)
    expect(screen.getByTestId('memory-unit-excluded')).toHaveTextContent('excluded from wiki')
    expect(screen.getByText('contested')).toBeInTheDocument()
    expect(screen.getByTestId('knowledge-unit-summary')).toHaveTextContent('1 excluded from wiki')
  })

  it('never renders raw prompt or provider text next to a Unit', async () => {
    const user = userEvent.setup()
    mount()
    await drillToUnits(user)
    await screen.findByTestId('memory-unit-row')

    const rendered = document.body.textContent ?? ''
    for (const forbidden of [
      'system prompt',
      'You are SARA',
      'provider',
      'completion_tokens',
      'intent_json',
      'result_json',
    ]) {
      expect(rendered.toLowerCase()).not.toContain(forbidden.toLowerCase())
    }
  })

  it('cites evidence with a human type label and never as a bare identifier', async () => {
    const user = userEvent.setup()
    mount()
    await drillToUnits(user)

    const citation = await screen.findByTestId('atomic-unit-citation')
    expect(citation).toHaveTextContent('Email thread')
    expect(citation).toHaveTextContent('A passage of text')
    expect(citation).toHaveTextContent('First party')
    // The identifier appears only shortened and only behind its label.
    expect(citation).toHaveTextContent('80000000')
    expect(citation.textContent).not.toContain('80000000-0000-4000-8000-000000000001')
  })

  it('falls back to the raw code when a citation code is unknown', async () => {
    const user = userEvent.setup()
    mount({
      units: unitsResult({
        units: [
          unit({
            origin_kind: 'telepathy_extraction',
            evidence: [
              {
                object_type: 'moon_phase',
                object_id: '90000000-0000-4000-8000-000000000009',
                locator_type: 'crater_id',
                trust_tier: 'lunar',
                observed_at: '2026-08-29T15:59:00.000Z',
              },
            ],
          }),
        ],
      }),
    })
    await drillToUnits(user)

    const citation = await screen.findByTestId('atomic-unit-citation')
    expect(citation).toHaveTextContent('moon_phase')
    expect(citation).toHaveTextContent('crater_id')
    expect(citation).toHaveTextContent('lunar')
    // The human label falls back to the code itself, and the machine code is still shown beside it.
    expect(screen.getAllByText('telepathy_extraction')).toHaveLength(2)
  })

  it('says a unit has no source rather than rendering an empty provenance cell', async () => {
    const user = userEvent.setup()
    mount({ units: unitsResult({ units: [unit({ evidence: [], sources: [] })] }) })
    await drillToUnits(user)

    expect(await screen.findByTestId('atomic-unit-no-citation')).toHaveTextContent(
      'No source is attached to this unit.'
    )
  })

  it('discloses a bounded unit list instead of silently truncating it', async () => {
    const user = userEvent.setup()
    mount({ units: unitsResult({ continuation_ref: 'cursor-2' }) })
    await drillToUnits(user)

    expect(await screen.findByTestId('knowledge-unit-truncation')).toHaveTextContent(
      'bounded from this view'
    )
  })

  it('names a forbidden unit read as blocked and offers no retry for it', async () => {
    const user = userEvent.setup()
    mount({
      unitsError: new MemoryInspectionApiError(
        'Forbidden',
        'WORKSPACE_CAPABILITY_REQUIRED',
        403,
        'forbidden'
      ),
    })
    await drillToUnits(user)

    const state = await screen.findByTestId('knowledge-units-state')
    expect(state).toHaveAttribute('data-state', 'blocked')
    expect(state).toHaveTextContent('does not let your role read stored memory')
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it('separates an empty workspace from a feature that is not switched on', async () => {
    mount({ overviewRows: [] })
    const state = await screen.findByTestId('knowledge-sources-state')
    expect(state).toHaveAttribute('data-state', 'empty')
    expect(state).toHaveTextContent('The read path works — there is nothing in it.')
  })

  it('names a disabled read path as not wired, not as empty', async () => {
    render(
      <KnowledgeUnitInspectorPanel
        loadOverview={async () => {
          throw new MemoryInspectionApiError('disabled', 'ATOMIC_CONTEXT_DISABLED', 403, 'disabled')
        }}
      />
    )
    const state = await screen.findByTestId('knowledge-sources-state')
    expect(state).toHaveAttribute('data-state', 'not_wired')
    expect(state).toHaveTextContent('not switched on for this workspace')
    expect(state).toHaveTextContent('ATOMIC_CONTEXT_DISABLED')
  })

  it('shows a loading state before the first answer, never an empty section', async () => {
    render(<KnowledgeUnitInspectorPanel loadOverview={() => new Promise(() => undefined)} />)
    const state = await screen.findByTestId('knowledge-sources-state')
    expect(state).toHaveAttribute('data-state', 'loading')
    expect(state).toHaveTextContent('Reading which sources carry stored memory')
    await waitFor(() => expect(screen.getByTestId('knowledge-unit-inspector')).toBeInTheDocument())
  })
})
