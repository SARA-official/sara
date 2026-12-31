import { render as testingLibraryRender, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'

import deKnowledge from '../../../../messages/de/knowledge.json'
import enKnowledge from '../../../../messages/en/knowledge.json'
import {
  KnowledgeRepresentationApiError,
  type KnowledgeRepresentationProjection,
  type KnowledgeUnitRepresentationResult,
} from '@/lib/api/knowledge-representations'
import { UnitRepresentationSection } from '../units/UnitRepresentationSection'

/**
 * The representation section (`AU5 C13-b2`), asserted on what it *renders*.
 *
 * Every disclosure the server can send has a line here and a test for that line, in both locales:
 * "no representations because …", "out of date since revision …", "the indexed text is redacted for
 * your role", "what I could not read". A field the page receives and never draws is the failure
 * mode this file exists to prevent, so nothing below asserts on props or state -- only on text a
 * reader would see.
 */

const UNIT_ID = '44444444-4444-4444-8444-444444444441'

type Locale = 'en' | 'de'

function render(ui: ReactElement, locale: Locale = 'en') {
  return testingLibraryRender(
    <NextIntlClientProvider
      locale={locale}
      messages={{ knowledge: locale === 'de' ? deKnowledge : enKnowledge }}
    >
      {ui}
    </NextIntlClientProvider>
  )
}

function representation(
  overrides: Partial<KnowledgeRepresentationProjection> = {}
): KnowledgeRepresentationProjection {
  return {
    representation_kind: 'canonical',
    language: 'en',
    owner_kind: 'stored_unit',
    owner_head_version: 3,
    exposure_state: 'active',
    binding_version: 3,
    representation_revision: {
      contract: 'atomic-unit.representation.v1',
      renderer: 'atomic-unit.canonical-text.v1',
      owner_generation_ref: 'owner_generation:abc123abc123',
    },
    embedding_revision: {
      provider: 'jina',
      model: 'jina-embeddings-v3',
      runtime: 'local.embedding.chunk',
      dimensions: 1024,
      index_contract: 'atomic-unit.representation.index.v1',
    },
    staleness: { stale: false, since_binding_version: null, since: null, reason: null },
    artifact: {
      status: 'available',
      artifact_ref: 'rag_chunk:aaaaaaaa-1111-4111-8111-111111111111',
      rendered_text_hash: 'a'.repeat(64),
      token_count: 24,
      preview: {
        status: 'available',
        text: 'travel.arrival (fact): Arrival is at 16:00 in Vienna.',
        truncated: false,
        max_chars: 160,
      },
      error_code: null,
    },
    updated_at: '2026-09-06T04:00:00.000Z',
    ...overrides,
  }
}

function result(
  overrides: Partial<KnowledgeUnitRepresentationResult> = {}
): KnowledgeUnitRepresentationResult {
  return {
    schema: 'sara.knowledge-unit-representation-inspection.v1',
    unit_id: UNIT_ID,
    unit_status: 'found',
    capability: {
      id: 'atomic-units.representations',
      version: '1.0.0',
      cell_id: 'au5.representations.v1',
      state: 'decision_applied',
      stage: 'canary_read',
      enabled: true,
      materialization_enabled: true,
      reason: 'applied',
    },
    representations: [representation()],
    returned_count: 1,
    empty_reason: null,
    omissions: [],
    reader_authority: 'workspace_manager',
    ...overrides,
  }
}

function mount(payload: KnowledgeUnitRepresentationResult, locale: Locale = 'en') {
  const load = vi.fn(async () => payload)
  render(<UnitRepresentationSection unitId={UNIT_ID} load={load} />, locale)
  return load
}

describe('AU5 C13-b2 representation section', () => {
  it('says in words what a unit is indexed as, never as a raw enum', async () => {
    mount(result())
    const headline = await screen.findByTestId('knowledge-representation-headline')
    expect(headline).toHaveTextContent(
      'Stored summary · revision 3 · jina-embeddings-v3 · 1024 · current'
    )
    expect(headline).not.toHaveTextContent('stored_unit')
    expect(headline).not.toHaveTextContent('active')
    expect(screen.getByTestId('knowledge-representation-preview')).toHaveTextContent(
      'Arrival is at 16:00 in Vienna.'
    )
    expect(screen.getByTestId('knowledge-representation-summary')).toHaveTextContent(
      'One representation · read as workspace manager'
    )
  })

  it('says a representation that is not embedded is not embedded, instead of leaving a gap', async () => {
    mount(result({ representations: [representation({ embedding_revision: null })] }))
    expect(await screen.findByTestId('knowledge-representation-headline')).toHaveTextContent(
      'Stored summary · revision 3 · not embedded · current'
    )
  })

  it.each([
    ['no_bindings', 'No representations, because nothing has been indexed for this unit yet.'],
    [
      'capability_not_enabled',
      'No representations, because indexing is not switched on for this workspace.',
    ],
    [
      'store_absent',
      'No representations, because the representation store does not exist on this database yet.',
    ],
    [
      'store_unavailable',
      'No representations, because the representation store could not be read.',
    ],
    ['unit_unknown', 'No representations, because I do not hold this unit in this workspace.'],
    // All five values of `empty_reason` are listed here on purpose: a reason with a key and a
    // catalogue string but no rendered assertion is a disclosure we cannot prove ships.
  ])('renders the empty reason %s as a sentence', async (reason, expected) => {
    mount(
      result({
        representations: [],
        returned_count: 0,
        empty_reason: reason as KnowledgeUnitRepresentationResult['empty_reason'],
      })
    )
    expect(await screen.findByTestId('knowledge-representations-empty')).toHaveTextContent(expected)
  })

  it('renders "out of date since" with the revision it dates from', async () => {
    mount(
      result({
        representations: [
          representation({
            exposure_state: 'stale',
            staleness: {
              stale: true,
              since_binding_version: 4,
              since: '2026-09-06T04:00:00.000Z',
              reason: 'exposure_state_stale',
            },
          }),
        ],
      })
    )
    expect(await screen.findByTestId('knowledge-representation-stale')).toHaveTextContent(
      'Out of date since revision 4 (exposure_state_stale).'
    )
  })

  it('renders the redaction line instead of an empty preview when the role may not read the text', async () => {
    mount(
      result({
        reader_authority: 'ordinary_member',
        representations: [
          representation({
            artifact: {
              ...representation().artifact,
              preview: {
                status: 'redacted_for_role',
                text: null,
                truncated: false,
                max_chars: 160,
              },
            },
          }),
        ],
      })
    )
    expect(await screen.findByTestId('knowledge-representation-redacted')).toHaveTextContent(
      'The indexed text is redacted for your role; the reference and the fingerprint are shown instead.'
    )
    expect(screen.queryByTestId('knowledge-representation-preview')).not.toBeInTheDocument()
    // The row itself stays: the role decides the text, not whether the representation exists.
    expect(screen.getByTestId('knowledge-representation-headline')).toBeInTheDocument()
  })

  it('says the preview was cut, rather than showing a silently shortened text', async () => {
    mount(
      result({
        representations: [
          representation({
            artifact: {
              ...representation().artifact,
              preview: {
                status: 'available',
                text: 'x'.repeat(160),
                truncated: true,
                max_chars: 160,
              },
            },
          }),
        ],
      })
    )
    expect(await screen.findByTestId('knowledge-representation-truncated')).toHaveTextContent(
      'Shown up to 160 characters; the rest is not sent to this page.'
    )
  })

  it('names an unreadable artifact with its code and keeps the representation visible', async () => {
    mount(
      result({
        representations: [
          representation({
            artifact: {
              status: 'unreadable',
              artifact_ref: 'rag_chunk:aaaaaaaa-1111-4111-8111-111111111111',
              rendered_text_hash: null,
              token_count: null,
              preview: { status: 'unavailable', text: null, truncated: false, max_chars: 160 },
              error_code: '42703',
            },
          }),
        ],
      })
    )
    expect(await screen.findByTestId('knowledge-representation-artifact')).toHaveTextContent(
      'The indexed text could not be read (42703).'
    )
    expect(screen.getByTestId('knowledge-representation-headline')).toBeInTheDocument()
  })

  it('renders every omission the server named, code and reason', async () => {
    mount(
      result({
        representations: [],
        returned_count: 0,
        empty_reason: 'store_absent',
        omissions: [
          {
            code: 'representation_store_absent',
            reason: 'The representation schema is not applied on this database (SQLSTATE 42P01).',
          },
          {
            code: 'rollout_unreadable',
            reason: 'The governed rollout decision could not be read (Error).',
          },
        ],
      })
    )
    const omissions = await screen.findAllByTestId('knowledge-representation-omission')
    expect(omissions).toHaveLength(2)
    expect(omissions[0]).toHaveTextContent('The representation store (not on this database)')
    expect(omissions[0]).toHaveTextContent('SQLSTATE 42P01')
    expect(omissions[1]).toHaveTextContent('Whether indexing is switched on')
  })

  it('renders the omissions the degraded-read paths produce, code and reason', async () => {
    mount(
      result({
        representations: [],
        returned_count: 0,
        empty_reason: 'store_unavailable',
        omissions: [
          {
            code: 'unit_unverified',
            reason: 'The Unit could not be looked up (TypeError).',
          },
          {
            code: 'representation_store_unavailable',
            reason: 'The representation store could not be read (SQLSTATE 42501).',
          },
        ],
      })
    )
    const omissions = await screen.findAllByTestId('knowledge-representation-omission')
    expect(omissions).toHaveLength(2)
    expect(omissions[0]).toHaveTextContent('Whether this unit exists here')
    expect(omissions[0]).toHaveTextContent('The Unit could not be looked up (TypeError).')
    expect(omissions[1]).toHaveTextContent('The representation store')
    expect(omissions[1]).toHaveTextContent('SQLSTATE 42501')
    // With `unit_unverified` and `representation_store_unavailable` here,
    // `representation_store_absent` and `rollout_unreadable` above, and `binding_invalid` in the
    // German suite, every omission code the route can send has a rendered assertion.
  })

  it('names the switched-off capability with its cell and the reason the server gave', async () => {
    mount(
      result({
        representations: [],
        returned_count: 0,
        empty_reason: 'capability_not_enabled',
        capability: {
          ...result().capability,
          enabled: false,
          stage: 'disabled',
          state: 'decision_missing',
          reason: 'Atomic Units are disabled because no governed decision exists.',
        },
      })
    )
    expect(await screen.findByTestId('knowledge-representation-capability')).toHaveTextContent(
      'Indexing capability au5.representations.v1 is switched off for this workspace (Atomic Units are disabled because no governed decision exists.).'
    )
  })

  it('shows a loading state before the first answer, never an empty section', async () => {
    const load = vi.fn(() => new Promise<KnowledgeUnitRepresentationResult>(() => undefined))
    render(<UnitRepresentationSection unitId={UNIT_ID} load={load} />)
    expect(await screen.findByTestId('knowledge-representations-state')).toHaveAttribute(
      'data-state',
      'loading'
    )
  })

  it('names a forbidden read as blocked and offers no retry for it', async () => {
    const load = vi.fn(async () => {
      throw new KnowledgeRepresentationApiError(
        'Workspace capability required',
        'WORKSPACE_CAPABILITY_REQUIRED',
        403,
        'blocked'
      )
    })
    render(<UnitRepresentationSection unitId={UNIT_ID} load={load} />)
    const state = await screen.findByTestId('knowledge-representations-state')
    expect(state).toHaveAttribute('data-state', 'blocked')
    expect(state).toHaveTextContent('does not let your role read how a unit is indexed')
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it('separates a route this deployment does not serve from an empty answer', async () => {
    const load = vi.fn(async () => {
      throw new KnowledgeRepresentationApiError('Not found', 'NOT_FOUND', 404, 'not_wired')
    })
    render(<UnitRepresentationSection unitId={UNIT_ID} load={load} />)
    const state = await screen.findByTestId('knowledge-representations-state')
    expect(state).toHaveAttribute('data-state', 'not_wired')
    expect(state).toHaveTextContent('does not serve unit representations yet')
  })

  it('shows an unknown code verbatim rather than guessing at a label', async () => {
    mount(
      result({
        representations: [
          representation({
            owner_kind: 'holographic_unit' as KnowledgeRepresentationProjection['owner_kind'],
          }),
        ],
      })
    )
    expect(await screen.findByTestId('knowledge-representation-headline')).toHaveTextContent(
      'holographic_unit · revision 3'
    )
  })
})

describe('AU5 C13-b2 representation section in German', () => {
  it('renders the headline and the empty reason in German', async () => {
    mount(
      result({
        representations: [],
        returned_count: 0,
        empty_reason: 'capability_not_enabled',
      }),
      'de'
    )
    expect(await screen.findByTestId('knowledge-representations-empty')).toHaveTextContent(
      'Keine Repräsentationen, weil die Indizierung für diesen Workspace nicht eingeschaltet ist.'
    )
  })

  it('renders the stale line, the redaction line and the omission list in German', async () => {
    mount(
      result({
        representations: [
          representation({
            exposure_state: 'stale',
            staleness: {
              stale: true,
              since_binding_version: 4,
              since: '2026-09-06T04:00:00.000Z',
              reason: 'artifact_superseded',
            },
            artifact: {
              ...representation().artifact,
              preview: {
                status: 'redacted_for_role',
                text: null,
                truncated: false,
                max_chars: 160,
              },
            },
          }),
        ],
        omissions: [
          { code: 'binding_invalid', reason: 'binding en/v2 does not satisfy the frozen contract' },
        ],
      }),
      'de'
    )
    expect(await screen.findByTestId('knowledge-representation-headline')).toHaveTextContent(
      'Gespeicherte Zusammenfassung · Revision 3 · jina-embeddings-v3 · 1024 · veraltet'
    )
    expect(screen.getByTestId('knowledge-representation-stale')).toHaveTextContent(
      'Veraltet seit Revision 4 (artifact_superseded).'
    )
    expect(screen.getByTestId('knowledge-representation-redacted')).toHaveTextContent(
      'Der indizierte Text ist für deine Rolle geschwärzt'
    )
    expect(screen.getByTestId('knowledge-representation-omission')).toHaveTextContent(
      'Eine gespeicherte Repräsentation, die ihrem Vertrag nicht mehr entspricht'
    )
  })
})

describe('AU5 C13-b2 representation toggle on the Unit inspector', () => {
  it('is keyboard reachable and says what it controls', async () => {
    const user = userEvent.setup()
    const { KnowledgeUnitInspectorPanel } = await import('../KnowledgeUnitInspectorPanel')
    const unitId = '60000000-0000-4000-8000-000000000001'
    render(
      <KnowledgeUnitInspectorPanel
        loadOverview={async () => [
          {
            object_type: 'email_thread' as const,
            object_count: 1,
            unit_count: 1,
            latest_observed_at: '2026-08-29T16:00:00.000Z',
            wiki_available: false,
          },
        ]}
        loadObjects={async () => ({
          total: 1,
          limit: 10,
          offset: 0,
          objects: [
            {
              object_type: 'email_thread' as const,
              object_id: '40000000-0000-4000-8000-000000000001',
              object_ref_id: '50000000-0000-4000-8000-000000000001',
              display_name: 'Re: Website feedback',
              unit_count: 1,
              latest_observed_at: '2026-08-29T16:00:00.000Z',
              label_keys: ['email.commitment'],
            },
          ],
        })}
        loadUnits={async () => ({
          subject: {
            object_type: 'email_thread' as const,
            object_id: '40000000-0000-4000-8000-000000000001',
            object_ref_id: '50000000-0000-4000-8000-000000000001',
            display_name: 'Re: Website feedback',
            wiki_available: false,
          },
          context_status: 'success' as const,
          freshness_state: 'current' as const,
          units: [
            {
              unit_id: unitId,
              unit_type: 'commitment',
              label_key: 'email.commitment',
              value_type: 'text',
              value: 'Send the deck',
              qualifiers: {},
              observed_at: '2026-08-29T16:00:00.000Z',
              valid_from: null,
              valid_until: null,
              head_version: 1,
              head_updated_at: '2026-08-30T10:00:00.000Z',
              exposure_state: 'active' as const,
              contested: false,
              contradiction_group_id: null,
              support_state: 'supported',
              confirmation_state: 'unreviewed',
              origin_kind: 'email_extraction',
              origin_ref: 'email_thread:40000000-0000-4000-8000-000000000001',
              sources: [],
              evidence: [],
              excluded_from_wiki: false,
            },
          ],
          excluded_count: 0,
          omitted_count: 0,
          limitations: [],
          continuation_ref: null,
        })}
      />
    )

    await user.click(await screen.findByRole('button', { name: /Email threads/ }))
    await user.click(await screen.findByTestId('knowledge-object-row'))
    const toggle = await screen.findByTestId('knowledge-representation-toggle')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveAttribute('aria-controls', `representations-${unitId}`)
    expect(toggle).toHaveTextContent('Show how this unit is indexed')

    toggle.focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'true'))
    expect(toggle).toHaveTextContent('Hide how this unit is indexed')
    expect(await screen.findByTestId('knowledge-representations-state')).toBeInTheDocument()
  })
})
