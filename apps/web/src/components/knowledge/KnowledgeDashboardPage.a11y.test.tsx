import {
  fireEvent,
  render as testingLibraryRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import deKnowledge from '../../../messages/de/knowledge.json'
import enKnowledge from '../../../messages/en/knowledge.json'
import { expectNoAxeViolations } from '../../../test/a11y/axe'
import { KnowledgeDashboardPage } from './KnowledgeDashboardPage'
import { KnowledgeTracePanel } from './KnowledgeTracePanel'
import { KnowledgeUnitInspectorPanel } from './KnowledgeUnitInspectorPanel'
import { UnitRepresentationSection } from './units/UnitRepresentationSection'
import {
  KnowledgeRepresentationApiError,
  type KnowledgeUnitRepresentationResult,
} from '@/lib/api/knowledge-representations'

/** The representation section translates from the `knowledge` namespace; the page is wrapped. */
function render(ui: ReactElement, locale: 'en' | 'de' = 'en') {
  return testingLibraryRender(
    <NextIntlClientProvider
      locale={locale}
      messages={{ knowledge: locale === 'de' ? deKnowledge : enKnowledge }}
    >
      {ui}
    </NextIntlClientProvider>
  )
}

/**
 * Gate G9, the DOM half: `/operations/knowledge` and its new inspection sections must be clean at
 * desktop 1440 and phone 390 -- including in the states a reader is most likely to hit, which are
 * exactly the states a page usually gets wrong: blocked, empty, and the partial page.
 *
 * Both the loaded page (metric cards, status panel, all sections) and the partial page are
 * checked: a state that only ever renders on a failure is exactly the state nobody looks at.
 */

vi.mock('@/lib/auth-utils', () => ({ authFetch: vi.fn(), getAuthHeaders: vi.fn(async () => ({})) }))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => '' }))

vi.mock('@/lib/api/knowledge', () => ({
  getKnowledgeOverview: vi.fn(),
  getKnowledgeRecordOriginPage: vi.fn(),
  listKnowledgeJobs: vi.fn(async () => []),
  listKnowledgeEmbeddingBatches: vi.fn(async () => []),
  enqueueKnowledgeBackfill: vi.fn(),
  cancelKnowledgeJob: vi.fn(),
}))

vi.mock('@/lib/api/settings-semantic-memory', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/settings-semantic-memory')>()
  return {
    ...original,
    getSemanticMemorySettings: vi.fn(async () => KNOWLEDGE_SETTINGS),
    getSourceStatus: vi.fn(async () => ({
      force_partial: false,
      stale: false,
      limitations: [],
    })),
  }
})

vi.mock('@/lib/api/memory-inspection', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/memory-inspection')>()
  return {
    ...original,
    getMemoryOverview: vi.fn(async () => [
      {
        object_type: 'email_thread' as const,
        object_count: 3,
        unit_count: 7,
        latest_observed_at: '2026-08-29T16:00:00.000Z',
        wiki_available: false,
      },
    ]),
    listMemoryObjects: vi.fn(async () => ({ total: 0, limit: 10, offset: 0, objects: [] })),
    getMemoryUnits: vi.fn(),
  }
})

vi.mock('@/lib/api/knowledge-traces', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/knowledge-traces')>()
  return {
    ...original,
    listKnowledgeTraces: vi.fn(async () => {
      throw new original.KnowledgeTraceApiError(
        'Workspace capability required',
        'WORKSPACE_CAPABILITY_REQUIRED',
        403,
        'blocked'
      )
    }),
  }
})

const KNOWLEDGE_SETTINGS = {
  schema: 'sara.semantic-memory-effective-settings.v1',
  key: 'semantic_memory.sources',
  definition_version: 1,
  source: 'platform_default',
  revision: null,
  editable: false,
  effective_settings: {
    schema: 'sara.semantic-memory-source-settings.v1',
    enabled: true,
    scope: { effectiveKind: 'tenant', preparedKinds: ['workspace', 'user', 'user_workspace'] },
    chat: { enabled: true, postTerminalProcessing: true, nextTurnWaitMs: 2000 },
    email: {
      enabled: false,
      defaultHistoryStartAt: null,
      includeThreadContext: true,
      includeAttachments: true,
      defaultProcessingPolicy: 'remote_allowed',
      defaultExcludedContainers: ['spam', 'trash', 'junk'],
    },
    processing: { autoReprocessOnMaterialProfileChange: true, retryFailedRetryable: true },
  },
  requested_settings: null,
  runtime_activation: { state: 'inactive', reason_code: 'release_gate_not_passed' },
  scope_modes: [
    {
      kind: 'tenant',
      status: 'effective',
      label: 'Tenant-wide',
      mutation_available: true,
      reason_code: 'tenant_scope_effective',
    },
    {
      kind: 'workspace',
      status: 'prepared_inactive',
      label: 'Workspace',
      mutation_available: false,
      reason_code: 'scope_mode_not_activated',
    },
    {
      kind: 'user',
      status: 'prepared_inactive',
      label: 'User',
      mutation_available: false,
      reason_code: 'scope_mode_not_activated',
    },
    {
      kind: 'user_workspace',
      status: 'prepared_inactive',
      label: 'User within workspace',
      mutation_available: false,
      reason_code: 'scope_mode_not_activated',
    },
  ],
} as unknown as Awaited<
  ReturnType<typeof import('@/lib/api/settings-semantic-memory').getSemanticMemorySettings>
>

const OVERVIEW = {
  total_records: 120,
  current_records: 100,
  stale_current_records: 4,
  fresh_current_records: 96,
  invalidated_records: 2,
  total_embeddings: 300,
  current_embeddings: 280,
  total_traces: 42,
  latest_generated_at: '2026-09-06T04:00:00.000Z',
  embedding_runtime: {
    ready: true,
    reason: 'active_embedding_runtime' as const,
    provider: 'openai',
    model: 'text-embedding-3-small',
    policy: 'tenant_visible_records_with_contact_mail_aggregates_only',
  },
  generation_prompt: { version: '1', text: '' },
  jobs: {
    total: 10,
    pending: 1,
    running: 0,
    completed: 8,
    failed: 1,
    skipped: 0,
    refresh_entity: 4,
    backfill_legacy: 2,
  },
  embedding_batches: {
    total: 5,
    pending: 0,
    running: 0,
    completed: 5,
    failed: 0,
    cancelled: 0,
  },
  by_record_type: [],
  by_primary_entity_type: [],
} as unknown as Awaited<ReturnType<typeof import('@/lib/api/knowledge').getKnowledgeOverview>>

/** One representation in every state the section draws differently: stale, redacted, omitted. */
const REPRESENTATIONS = {
  schema: 'sara.knowledge-unit-representation-inspection.v1',
  unit_id: '44444444-4444-4444-8444-444444444441',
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
  representations: [
    {
      representation_kind: 'canonical',
      language: 'en',
      owner_kind: 'stored_unit',
      owner_head_version: 3,
      exposure_state: 'stale',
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
      staleness: {
        stale: true,
        since_binding_version: 3,
        since: '2026-09-06T04:00:00.000Z',
        reason: 'exposure_state_stale',
      },
      artifact: {
        status: 'available',
        artifact_ref: 'rag_chunk:aaaaaaaa-1111-4111-8111-111111111111',
        rendered_text_hash: 'a'.repeat(64),
        token_count: 24,
        preview: {
          status: 'available',
          text: 'travel.arrival (fact): Arrival is at 16:00 in Vienna.',
          truncated: true,
          max_chars: 160,
        },
        error_code: null,
      },
      updated_at: '2026-09-06T04:00:00.000Z',
    },
  ],
  returned_count: 1,
  empty_reason: null,
  omissions: [
    {
      code: 'binding_invalid',
      reason: 'binding de/v2 does not satisfy the frozen contract (invalid_type)',
    },
  ],
  reader_authority: 'workspace_manager',
} as KnowledgeUnitRepresentationResult

/** jsdom has no layout, so the viewport is set for the media-query-aware bits and matchMedia. */
function setViewport(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    writable: true,
    value: height,
  })
  window.dispatchEvent(new Event('resize'))
}

describe('/operations/knowledge accessibility', () => {
  beforeEach(async () => {
    const { getKnowledgeOverview } = await import('@/lib/api/knowledge')
    vi.mocked(getKnowledgeOverview).mockReset()
    vi.mocked(getKnowledgeOverview).mockRejectedValue(
      new Error('Knowledge overview is unavailable')
    )
  })

  it('has no WCAG 2.2 AA violations on the loaded page at desktop 1440x900', async () => {
    const { getKnowledgeOverview } = await import('@/lib/api/knowledge')
    vi.mocked(getKnowledgeOverview).mockResolvedValue(OVERVIEW)
    setViewport(1440, 900)
    const { container } = render(<KnowledgeDashboardPage />)

    // The happy path: metric cards, the status panel, the Unit inspector and the trace panel.
    await waitFor(() => expect(screen.getByText('Retrieval Traces')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByTestId('knowledge-semantic-status')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByTestId('knowledge-scope-summary')).toBeInTheDocument())
    expect(screen.getByTestId('knowledge-unit-inspector')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Embeddings are generated only for tenant-visible knowledge records. Contact records may use mail aggregates, never mail content.'
      )
    ).toBeInTheDocument()
    await expectNoAxeViolations(container)
    // The whole loaded dashboard is a large tree; axe over it exceeds the 5s default.
  }, 30_000)

  it('has no WCAG 2.2 AA violations on the loaded page at phone 390x844', async () => {
    const { getKnowledgeOverview } = await import('@/lib/api/knowledge')
    vi.mocked(getKnowledgeOverview).mockResolvedValue(OVERVIEW)
    setViewport(390, 844)
    const { container } = render(<KnowledgeDashboardPage />)
    await waitFor(() => expect(screen.getByTestId('knowledge-semantic-status')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByTestId('knowledge-scope-summary')).toBeInTheDocument())
    await expectNoAxeViolations(container)
  }, 30_000)

  it('shows per-family writer state and keeps unknown distinct from legacy at phone width', async () => {
    const { getKnowledgeOverview } = await import('@/lib/api/knowledge')
    vi.mocked(getKnowledgeOverview).mockResolvedValue({
      ...OVERVIEW,
      by_primary_entity_type: [
        {
          key: 'contact',
          total_records: 3,
          current_records: 2,
          stale_current_records: 0,
          writer_control: { state: 'available', stage: 'writer_freeze' },
        },
        {
          key: 'initiative',
          total_records: 1,
          current_records: 1,
          stale_current_records: 0,
          writer_control: { state: 'available', stage: 'legacy_primary' },
        },
        {
          key: 'project',
          total_records: 1,
          current_records: 1,
          stale_current_records: 0,
          writer_control: { state: 'error', code: 'WRITER_CONTROL_READ_FAILED' },
        },
        {
          key: 'company',
          total_records: 1,
          current_records: 1,
          stale_current_records: 0,
          writer_control: { state: 'unknown', reason: 'not_configured' },
        },
        {
          key: 'opportunity',
          total_records: 1,
          current_records: 1,
          stale_current_records: 0,
        },
      ],
    })
    setViewport(390, 844)
    render(<KnowledgeDashboardPage />)

    expect(await screen.findByText('Writer stage: writer freeze')).toBeTruthy()
    expect(
      screen.getByText('Writer stage could not be read (WRITER_CONTROL_READ_FAILED).')
    ).toBeTruthy()
    expect(screen.getByText('Writer stage unavailable: control is not configured.')).toBeTruthy()
    expect(
      screen.getByText('Writer stage was not included in this overview response.')
    ).toBeTruthy()
    expect(screen.queryByText('Writer stage: legacy primary')).toBeNull()
  })

  it('shows current per-record origins with honest empty and not-loaded states at phone width', async () => {
    const { getKnowledgeOverview, getKnowledgeRecordOriginPage } =
      await import('@/lib/api/knowledge')
    vi.mocked(getKnowledgeOverview).mockResolvedValue({
      ...OVERVIEW,
      by_primary_entity_type: [
        {
          key: 'contact',
          total_records: 2,
          current_records: 1,
          stale_current_records: 0,
          writer_control: { state: 'available', stage: 'writer_freeze' },
        },
        {
          key: 'initiative',
          total_records: 1,
          current_records: 1,
          stale_current_records: 0,
          writer_control: { state: 'available', stage: 'legacy_primary' },
        },
        {
          key: 'project',
          total_records: 1,
          current_records: 1,
          stale_current_records: 0,
          writer_control: { state: 'available', stage: 'writer_freeze' },
        },
        {
          key: 'opportunity',
          total_records: 0,
          current_records: 0,
          stale_current_records: 0,
          writer_control: { state: 'available', stage: 'legacy_primary' },
        },
      ],
    })
    vi.mocked(getKnowledgeRecordOriginPage).mockImplementation(async (family, cursor) => {
      if (family === 'project' && cursor === 'project-next') {
        return {
          family,
          observed_at: '2026-10-03T22:45:00.000Z',
          next_cursor: null,
          records: [
            {
              id: '10000000-0000-4000-8000-000000000007',
              record_type: 'project_summary_page_two',
              primary_entity_id: '20000000-0000-4000-8000-000000000004',
              projection_origin: 'atomic_units',
            },
          ],
        }
      }
      if (family === 'initiative' && cursor === 'initiative-error') {
        throw new Error('Origin page unavailable')
      }
      return {
        family,
        observed_at: '2026-10-03T22:45:00.000Z',
        next_cursor:
          family === 'project' && !cursor
            ? 'project-next'
            : family === 'initiative' && !cursor
              ? 'initiative-error'
              : null,
        records:
          family === 'opportunity'
            ? []
            : family === 'contact'
              ? [
                  {
                    id: '10000000-0000-4000-8000-000000000001',
                    record_type: 'contact_rollup',
                    primary_entity_id: '20000000-0000-4000-8000-000000000002',
                    projection_origin: 'atomic_units',
                  },
                ]
              : family === 'project'
                ? [
                    {
                      id: '10000000-0000-4000-8000-000000000003',
                      record_type: 'project_summary',
                      primary_entity_id: '20000000-0000-4000-8000-000000000004',
                      projection_origin: 'unexpected_marker',
                    },
                  ]
                : [
                    {
                      id: '10000000-0000-4000-8000-000000000005',
                      record_type: 'initiative_summary',
                      primary_entity_id: '20000000-0000-4000-8000-000000000006',
                      projection_origin: null,
                    },
                  ],
      }
    })
    setViewport(390, 844)
    render(<KnowledgeDashboardPage />)

    const contact = await screen.findByTestId('knowledge-origin-family-contact')
    expect(within(contact).getByTestId('knowledge-origin-not-loaded').textContent).toContain(
      'Current record origins are not loaded.'
    )
    expect(within(contact).getByText('Writer stage: writer freeze')).toBeTruthy()
    fireEvent.click(within(contact).getByRole('button', { name: 'View record origins' }))
    expect(await within(contact).findByText('Unit-generated')).toBeTruthy()
    expect(within(contact).getByText(/contact_rollup/)).toBeTruthy()

    const initiative = screen.getByTestId('knowledge-origin-family-initiative')
    expect(within(initiative).queryByText('Writer stage: legacy primary')).toBeNull()
    fireEvent.click(within(initiative).getByRole('button', { name: 'View record origins' }))
    await waitFor(() => expect(within(initiative).getByText(/initiative_summary/)).toBeTruthy())
    expect(within(initiative).queryByText('Unit-generated')).toBeNull()
    expect(within(initiative).queryByText('Unknown origin')).toBeNull()
    fireEvent.click(within(initiative).getByRole('button', { name: 'Next page' }))
    expect(await within(initiative).findByText('Origin page unavailable')).toBeTruthy()
    expect(within(initiative).getByRole('button', { name: 'Return to first page' })).toBeTruthy()
    fireEvent.click(within(initiative).getByRole('button', { name: 'Return to first page' }))
    expect(await within(initiative).findByText(/initiative_summary/)).toBeTruthy()

    const project = screen.getByTestId('knowledge-origin-family-project')
    fireEvent.click(within(project).getByRole('button', { name: 'View record origins' }))
    expect(await within(project).findByText('Unknown origin')).toBeTruthy()
    expect(getKnowledgeRecordOriginPage).toHaveBeenCalledWith('project', null)
    fireEvent.click(within(project).getByRole('button', { name: 'Next page' }))
    expect(await within(project).findByText(/project_summary_page_two/)).toBeTruthy()
    expect(getKnowledgeRecordOriginPage).toHaveBeenCalledWith('project', 'project-next')
    fireEvent.click(within(project).getByRole('button', { name: 'Previous page' }))
    expect(await within(project).findByText(/project_summary/)).toBeTruthy()
    expect(getKnowledgeRecordOriginPage).toHaveBeenCalledWith('project', null)
    fireEvent.click(within(project).getByRole('button', { name: 'Next page' }))
    expect(await within(project).findByText(/project_summary_page_two/)).toBeTruthy()
    fireEvent.click(within(project).getByRole('button', { name: 'Return to first page' }))
    expect(await within(project).findByText(/project_summary/)).toBeTruthy()

    const opportunity = screen.getByTestId('knowledge-origin-family-opportunity')
    expect(within(opportunity).getByTestId('knowledge-origin-not-loaded').textContent).toContain(
      'Overview currently reports 0 current.'
    )
    fireEvent.click(within(opportunity).getByRole('button', { name: 'View record origins' }))
    expect(
      (
        await within(opportunity).findByText('No current records were returned for this page.')
      ).closest('[data-state]')
    ).toHaveAttribute('data-state', 'empty-page')
  })

  it('has no WCAG 2.2 AA violations at desktop 1440x900, partial page included', async () => {
    setViewport(1440, 900)
    const { container } = render(<KnowledgeDashboardPage />)
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-dashboard-partial')).toBeInTheDocument()
    )
    await waitFor(() => expect(screen.getByTestId('knowledge-trace-state')).toBeInTheDocument())
    await expectNoAxeViolations(container)
  })

  it('has no WCAG 2.2 AA violations at phone 390x844', async () => {
    setViewport(390, 844)
    const { container } = render(<KnowledgeDashboardPage />)
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-dashboard-partial')).toBeInTheDocument()
    )
    await waitFor(() => expect(screen.getByTestId('knowledge-trace-state')).toBeInTheDocument())
    await expectNoAxeViolations(container)
  })

  it('keeps the blocked trace panel accessible on its own', async () => {
    setViewport(390, 844)
    const { container } = render(<KnowledgeTracePanel />)
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-trace-state')).toHaveAttribute('data-state', 'blocked')
    )
    await expectNoAxeViolations(container)
  })

  it('keeps the representation section accessible when it lists representations, at phone 390', async () => {
    setViewport(390, 844)
    const { container } = render(
      <UnitRepresentationSection
        unitId="44444444-4444-4444-8444-444444444441"
        load={async () => REPRESENTATIONS}
      />
    )
    await waitFor(() => expect(screen.getByTestId('knowledge-representations')).toBeInTheDocument())
    expect(screen.getByTestId('knowledge-representation-stale')).toBeInTheDocument()
    await expectNoAxeViolations(container)
  })

  it('keeps the blocked representation section accessible, in German too', async () => {
    setViewport(390, 844)
    const { container } = render(
      <UnitRepresentationSection
        unitId="44444444-4444-4444-8444-444444444441"
        load={async () => {
          throw new KnowledgeRepresentationApiError(
            'Workspace capability required',
            'WORKSPACE_CAPABILITY_REQUIRED',
            403,
            'blocked'
          )
        }}
      />,
      'de'
    )
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-representations-state')).toHaveAttribute(
        'data-state',
        'blocked'
      )
    )
    await expectNoAxeViolations(container)
  })

  it('keeps the source picker accessible, with a pressed state a screen reader can read', async () => {
    setViewport(1440, 900)
    const { container } = render(<KnowledgeUnitInspectorPanel />)
    const source = await screen.findByTestId('knowledge-source-row')
    expect(source).toHaveAttribute('aria-pressed', 'false')
    await expectNoAxeViolations(container)
  })
})
