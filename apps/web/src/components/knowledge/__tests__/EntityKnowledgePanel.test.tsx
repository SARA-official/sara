import { act, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'

import enKnowledge from '../../../../messages/en/knowledge.json'
import deKnowledge from '../../../../messages/de/knowledge.json'
import {
  getEntityKnowledge,
  getKnowledgeOverview,
  type EntityKnowledgePayload,
  type KnowledgeEvidenceRow,
  type KnowledgeOverview,
  type KnowledgeRecordRow,
} from '@/lib/api/knowledge'
import { EntityKnowledgePanel } from '../EntityKnowledgePanel'

/**
 * The Atomic-Units compatibility writer stamps `metadata_json.projection_origin ===
 * 'atomic_units'` on the records it writes. This panel is the disclosure consumer: a record
 * carrying that flag renders one extra line naming how many units it came from and how many
 * were left out; a legacy record (no metadata_json, or a different origin) renders nothing extra.
 */

vi.mock('@/lib/api/knowledge', () => ({
  getEntityKnowledge: vi.fn(),
  getKnowledgeOverview: vi.fn(async () => ({ by_primary_entity_type: [] })),
  listKnowledgeJobs: vi.fn(async () => []),
  queueEntityKnowledgeRefresh: vi.fn(),
}))

function render_(ui: ReactElement, locale: 'en' | 'de' = 'en') {
  return render(
    <NextIntlClientProvider
      locale={locale}
      timeZone="Europe/Vienna"
      messages={{ knowledge: locale === 'de' ? deKnowledge : enKnowledge }}
    >
      {ui}
    </NextIntlClientProvider>
  )
}

function baseRecord(overrides: Partial<KnowledgeRecordRow> = {}): KnowledgeRecordRow {
  return {
    id: 'record-1',
    record_type: 'contact_rollup',
    generation_mode: 'auto',
    primary_entity_type: 'contact',
    primary_entity_id: 'contact-1',
    title: 'Overview summary',
    summary_short: 'short summary',
    summary_long: 'A longer summary of what SARA knows about this contact.',
    status_text: null,
    language: 'en',
    importance_score: null,
    confidence_score: null,
    freshness_score: null,
    source_count: 4,
    generated_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-09-01T00:00:00.000Z',
    metadata_json: null,
    ...overrides,
  }
}

function payload(record: KnowledgeRecordRow): EntityKnowledgePayload {
  return { record, links: [], evidence: [] }
}

function renderPanel(records: EntityKnowledgePayload[], locale: 'en' | 'de' = 'en') {
  vi.mocked(getEntityKnowledge).mockResolvedValueOnce(records)
  return render_(<EntityKnowledgePanel entityType="contact" entityId="contact-1" />, locale)
}

function renderPanelFor(
  entityType: string,
  entityId: string,
  records: EntityKnowledgePayload[],
  locale: 'en' | 'de' = 'en'
) {
  vi.mocked(getEntityKnowledge).mockResolvedValueOnce(records)
  return render_(<EntityKnowledgePanel entityType={entityType} entityId={entityId} />, locale)
}

function ownEntityRecord(
  entityType: string,
  entityId: string,
  id: string,
  title: string,
  metadata_json: Record<string, unknown> | null = null
): EntityKnowledgePayload {
  return payload(
    baseRecord({
      id,
      title,
      primary_entity_type: entityType,
      primary_entity_id: entityId,
      metadata_json,
    })
  )
}

function familyOverview(): KnowledgeOverview {
  return {
    by_primary_entity_type: [
      { key: 'company', writer_control: { state: 'available', stage: 'writer_freeze' } },
      { key: 'hat', writer_control: { state: 'available', stage: 'legacy_primary' } },
      { key: 'initiative', writer_control: { state: 'available', stage: 'shadow' } },
    ],
  } as unknown as KnowledgeOverview
}

/**
 * `GET /api/knowledge/entity/:entityType/:entityId` returns every record LINKED to the entity,
 * which by design includes records about a different entity (a contact rollup fans links out to
 * the companies, threads, workstreams and cohorts it touches). The panel must therefore pick by
 * the record's own `primary_entity_*`, not by rank, and must say honestly which of the three
 * cases it is in when that leaves nothing: not loaded, nothing at all, or only foreign records.
 */
const WORKSTREAM_ID = 'workstream-1'

function foreignRollup(): EntityKnowledgePayload {
  return payload(
    baseRecord({
      id: 'record-foreign',
      record_type: 'contact_rollup',
      primary_entity_type: 'contact',
      primary_entity_id: 'contact-9',
      title: 'Rollup about a different entity',
      summary_long: 'A summary that belongs to another entity entirely.',
      importance_score: 0.9,
    })
  )
}

function ownWorkstreamSummary(): EntityKnowledgePayload {
  return payload(
    baseRecord({
      id: 'record-own',
      record_type: 'workstream_summary',
      primary_entity_type: 'communication_workstream',
      primary_entity_id: WORKSTREAM_ID,
      title: 'Workstream summary of its own',
      summary_long: 'What is actually known about this workstream.',
      importance_score: 0.1,
    })
  )
}

describe('EntityKnowledgePanel canonical-slot discrimination', () => {
  it('shows each current own record origin and its family stage at 390px while keeping load states distinct', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    expect(window.innerWidth).toBe(390)

    let resolveCompanyRecords!: (rows: EntityKnowledgePayload[]) => void
    let resolveOverview!: (overview: KnowledgeOverview) => void
    vi.mocked(getEntityKnowledge).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCompanyRecords = resolve
      })
    )
    vi.mocked(getKnowledgeOverview).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveOverview = resolve
      })
    )
    const company = render_(<EntityKnowledgePanel entityType="company" entityId="company-1" />)
    expect(screen.getByTestId('entity-knowledge-stage-loading')).toBeInTheDocument()
    expect(screen.getByText('Loading what SARA knows…')).toBeInTheDocument()

    const longSummary = `${'Full summary remains available. '.repeat(16)}COMPLETE-SUMMARY-TAIL`
    await act(async () => {
      const companyUnit = ownEntityRecord(
        'company',
        'company-1',
        'company-unit',
        'Company unit summary',
        {
          projection_origin: 'atomic_units',
          included_unit_ids: ['unit-1'],
          omissions: { count: 0, reasons: [], continuation_ref: null },
        }
      )
      companyUnit.record.summary_long = longSummary
      companyUnit.evidence = Array.from({ length: 5 }, (_, index) => ({
        id: `evidence-${index + 1}`,
        source_entity_type: 'email_thread',
        source_entity_id: `thread-${index + 1}`,
        evidence_role: 'supporting',
        signal_score: null,
        snippet_preview:
          index === 4 ? 'Fifth evidence remains accessible' : `Evidence ${index + 1}`,
      })) satisfies KnowledgeEvidenceRow[]
      resolveCompanyRecords([
        companyUnit,
        ownEntityRecord('company', 'company-1', 'company-legacy', 'Company legacy summary'),
        ownEntityRecord(
          'company',
          'company-1',
          'company-unit-unknown-counts',
          'Unit origin with unknown counts',
          {
            projection_origin: 'atomic_units',
          }
        ),
        ownEntityRecord('initiative', 'initiative-1', 'related-initiative', 'Related summary'),
      ])
      resolveOverview(familyOverview())
    })
    expect(await screen.findByText('Writer stage: writer freeze')).toBeInTheDocument()
    expect(screen.getByText('Company unit summary')).toBeInTheDocument()
    expect(screen.getByText('Company legacy summary')).toBeInTheDocument()
    expect(screen.getByText('Unit origin with unknown counts')).toBeInTheDocument()
    expect(screen.getByText(longSummary)).toBeInTheDocument()
    expect(screen.getByText('Generated from 1 unit · 0 left out')).toBeInTheDocument()
    expect(screen.getByText('Unit-generated')).toBeInTheDocument()
    expect(screen.getByText('Fifth evidence remains accessible')).toBeInTheDocument()
    expect(screen.queryByText('Related summary')).not.toBeInTheDocument()
    company.unmount()

    vi.mocked(getEntityKnowledge).mockRejectedValueOnce(new Error('network failure'))
    vi.mocked(getKnowledgeOverview).mockResolvedValueOnce(familyOverview())
    const hat = render_(<EntityKnowledgePanel entityType="hat" entityId="hat-1" />)
    expect(await screen.findByTestId('entity-knowledge-not-loaded')).toBeInTheDocument()
    expect(screen.queryByTestId('entity-knowledge-empty')).not.toBeInTheDocument()
    expect(screen.queryByTestId('entity-knowledge-writer-stage')).not.toBeInTheDocument()
    hat.unmount()

    vi.mocked(getEntityKnowledge).mockResolvedValueOnce([])
    vi.mocked(getKnowledgeOverview).mockResolvedValueOnce(familyOverview())
    const initiative = render_(
      <EntityKnowledgePanel entityType="initiative" entityId="initiative-1" />
    )
    expect(await screen.findByTestId('entity-knowledge-empty')).toBeInTheDocument()
    expect(await screen.findByText('Writer stage: shadow')).toBeInTheDocument()
    initiative.unmount()

    vi.mocked(getEntityKnowledge).mockResolvedValueOnce([])
    vi.mocked(getKnowledgeOverview).mockResolvedValueOnce({
      by_primary_entity_type: [{ key: 'initiative', writer_control: { state: 'not_applicable' } }],
    } as unknown as KnowledgeOverview)
    const notApplicable = render_(
      <EntityKnowledgePanel entityType="initiative" entityId="initiative-1" />
    )
    expect(await screen.findByTestId('entity-knowledge-empty')).toBeInTheDocument()
    expect(screen.queryByTestId('entity-knowledge-writer-stage')).not.toBeInTheDocument()
    notApplicable.unmount()

    vi.mocked(getEntityKnowledge).mockResolvedValueOnce([])
    vi.mocked(getKnowledgeOverview).mockRejectedValueOnce(new Error('overview failure'))
    const stageFailure = render_(
      <EntityKnowledgePanel entityType="initiative" entityId="initiative-1" />
    )
    expect(await screen.findByTestId('entity-knowledge-stage-error')).toBeInTheDocument()
    expect(screen.getByTestId('entity-knowledge-empty')).toBeInTheDocument()
    stageFailure.unmount()

    vi.mocked(getEntityKnowledge).mockResolvedValueOnce([])
    vi.mocked(getKnowledgeOverview).mockResolvedValueOnce({
      by_primary_entity_type: [
        { key: 'initiative', writer_control: { state: 'available', stage: null } },
      ],
    } as unknown as KnowledgeOverview)
    const malformedStage = render_(
      <EntityKnowledgePanel entityType="initiative" entityId="initiative-1" />
    )
    expect(await screen.findByTestId('entity-knowledge-stage-unknown')).toBeInTheDocument()
    expect(screen.getByTestId('entity-knowledge-empty')).toBeInTheDocument()
    malformedStage.unmount()
  })

  it('renders the honest empty state, not the foreign record, when only foreign records are linked', async () => {
    renderPanelFor('communication_workstream', WORKSTREAM_ID, [foreignRollup(), foreignRollup()])

    // The panel has to finish its first load before the absence assertions mean anything.
    await waitFor(() => expect(vi.mocked(getEntityKnowledge)).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByText('Rollup about a different entity')).toBeNull())
    expect(screen.queryByText(/belongs to another entity/)).toBeNull()

    const empty = await screen.findByTestId('entity-knowledge-empty')
    expect(empty.textContent).toContain(
      'Nothing has been written about this workstream itself yet.'
    )
    expect(empty.textContent).toContain('2 knowledge records are linked here')
  })

  it('still renders the entity own record when one exists, even when a foreign record outranks it', async () => {
    renderPanelFor('communication_workstream', WORKSTREAM_ID, [
      foreignRollup(),
      ownWorkstreamSummary(),
    ])

    expect(await screen.findByText('Workstream summary of its own')).toBeInTheDocument()
    expect(screen.getByText('What is actually known about this workstream.')).toBeInTheDocument()
    expect(screen.queryByText('Rollup about a different entity')).toBeNull()
    expect(screen.queryByTestId('entity-knowledge-empty')).toBeNull()
  })

  it('distinguishes nothing at all from only-foreign-records', async () => {
    renderPanelFor('communication_workstream', WORKSTREAM_ID, [])

    const empty = await screen.findByTestId('entity-knowledge-empty')
    expect(empty.textContent).toContain('Nothing has been written about this workstream yet.')
    expect(empty.textContent).not.toContain('knowledge records are linked here')
  })

  it('distinguishes a failed load from an empty result', async () => {
    vi.mocked(getEntityKnowledge).mockRejectedValueOnce(new Error('boom'))
    render_(<EntityKnowledgePanel entityType="communication_workstream" entityId={WORKSTREAM_ID} />)

    const notLoaded = await screen.findByTestId('entity-knowledge-not-loaded')
    expect(notLoaded.textContent).toContain(
      'This panel is blank because the request failed, not because there is nothing to show'
    )
    expect(screen.queryByTestId('entity-knowledge-empty')).toBeNull()
  })

  it('renders the German empty copy for the same only-foreign case', async () => {
    renderPanelFor('communication_workstream', WORKSTREAM_ID, [foreignRollup()], 'de')

    const empty = await screen.findByTestId('entity-knowledge-empty')
    expect(empty.textContent).toContain(
      'Zu diesem Workstream selbst wurde noch nichts geschrieben.'
    )
    expect(empty.textContent).toContain('1 Wissenseintrag ist hier verknüpft')
    expect(screen.queryByText('Rollup about a different entity')).toBeNull()
  })
})

describe('EntityKnowledgePanel unit-generated disclosure', () => {
  it('renders the disclosure line with the included and omitted counts for an Atomic-Units record', async () => {
    renderPanel([
      payload(
        baseRecord({
          metadata_json: {
            projection_origin: 'atomic_units',
            included_unit_ids: ['unit-1', 'unit-2', 'unit-3'],
            omissions: { count: 1, reasons: ['unit_budget_exceeded'], continuation_ref: null },
          },
        })
      ),
    ])

    await waitFor(() => {
      expect(screen.getByText('Generated from 3 units · 1 left out')).toBeInTheDocument()
    })
  })

  it('renders nothing extra for a legacy record with no Atomic-Units metadata', async () => {
    renderPanel([payload(baseRecord({ metadata_json: null }))])

    await waitFor(() => {
      expect(screen.getByText('Overview summary')).toBeInTheDocument()
    })

    expect(screen.queryByText(/Generated from/)).toBeNull()
    expect(screen.queryByText(/left out/)).toBeNull()
  })
})
