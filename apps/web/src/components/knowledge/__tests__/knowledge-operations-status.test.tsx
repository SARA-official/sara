import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import {
  SemanticMemorySettingsRequestError,
  type SemanticMemoryEffectiveSettingsResponse,
  type SemanticMemorySourceStatusAggregate,
} from '@/lib/api/settings-semantic-memory'
import {
  KnowledgeSemanticStatusPanel,
  type KnowledgeRuntimeLoad,
} from '../KnowledgeSemanticStatusPanel'
import { KnowledgeDashboardPage } from '../KnowledgeDashboardPage'

/**
 * The AU4 `context-ui` sentence, on the Operations side: requested vs effective tenant scope,
 * passive future scopes, named workload/cost/error state, manager-only mutations, and truthful
 * loading / partial / blocked / stale / recovery states.
 *
 * One test per state, each asserting a *distinct visible string*: a state a reader cannot tell
 * apart from another state has not been disclosed.
 */

vi.mock('@/lib/api/knowledge', () => ({
  getKnowledgeOverview: vi.fn(async () => {
    throw new Error('Knowledge overview is unavailable')
  }),
  listKnowledgeJobs: vi.fn(async () => []),
  listKnowledgeEmbeddingBatches: vi.fn(async () => []),
  enqueueKnowledgeBackfill: vi.fn(),
  cancelKnowledgeJob: vi.fn(),
}))

vi.mock('@/lib/api/memory-inspection', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/memory-inspection')>()
  return {
    ...original,
    getMemoryOverview: vi.fn(async () => []),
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

const NOW = new Date('2026-09-06T04:00:00.000Z').getTime()

const load: KnowledgeRuntimeLoad = {
  runningJobs: 0,
  pendingJobs: 0,
  failedJobs: 0,
  embeddingsReady: true,
  embeddingModel: 'text-embedding-3-small',
  embeddingPolicy: 'durable_rollups_only',
  currentEmbeddings: 4212,
}

function settings(
  overrides: Partial<SemanticMemoryEffectiveSettingsResponse> = {}
): SemanticMemoryEffectiveSettingsResponse {
  return {
    schema: 'sara.semantic-memory-effective-settings.v1',
    key: 'semantic_memory.sources',
    definition_version: 1,
    source: 'tenant_override',
    revision: 3,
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
    ...overrides,
  } as SemanticMemoryEffectiveSettingsResponse
}

const cleanCoverage: SemanticMemorySourceStatusAggregate = {
  force_partial: false,
  stale: false,
  limitations: [],
}

function mount(
  input: {
    load?: KnowledgeRuntimeLoad
    lastLoadedAt?: Date | null
    loadSettings?: () => Promise<SemanticMemoryEffectiveSettingsResponse>
    loadCoverage?: () => Promise<SemanticMemorySourceStatusAggregate>
  } = {}
) {
  return render(
    <KnowledgeSemanticStatusPanel
      load={input.load ?? load}
      lastLoadedAt={input.lastLoadedAt === undefined ? new Date(NOW - 1000) : input.lastLoadedAt}
      refreshIntervalMs={12_000}
      now={() => NOW}
      loadSettings={input.loadSettings ?? (async () => settings())}
      loadCoverage={input.loadCoverage ?? (async () => cleanCoverage)}
    />
  )
}

describe('AU5 C13-b1 Operations/Knowledge status', () => {
  it('names requested and effective tenant scope separately', async () => {
    mount()
    const summary = await screen.findByTestId('knowledge-scope-summary')
    expect(summary).toHaveTextContent('Requested: Workspace override')
    expect(summary).toHaveTextContent('Effective scope: tenant')
    expect(summary).toHaveTextContent(
      'the effective values above come straight from the platform default'
    )
  })

  it('lists the passive future scopes as prepared but not switched on', async () => {
    mount()
    const scopes = await screen.findByTestId('knowledge-passive-scopes')
    expect(within(scopes).getByText('Tenant-wide')).toBeInTheDocument()
    expect(scopes).toHaveTextContent('in effect now')
    for (const label of ['Workspace', 'User', 'User within workspace']) {
      expect(within(scopes).getByText(label)).toBeInTheDocument()
    }
    expect(scopes.textContent?.match(/prepared, not switched on/g)).toHaveLength(3)
    expect(await screen.findByTestId('knowledge-runtime-activation')).toHaveTextContent(
      'Runtime activation: inactive (release gate not passed).'
    )
  })

  it('names workload, cost and error state instead of showing bare numbers', async () => {
    mount({ load: { ...load, runningJobs: 2, failedJobs: 1 } })
    await screen.findByTestId('knowledge-scope-summary')
    expect(screen.getByTestId('knowledge-status-workload')).toHaveTextContent(
      'Working — 2 job(s) running'
    )
    expect(screen.getByTestId('knowledge-status-cost')).toHaveTextContent(
      'Embeddings are billable work and they are on'
    )
    expect(screen.getByTestId('knowledge-status-errors')).toHaveTextContent(
      '1 knowledge job(s) failed'
    )
  })

  it('names an idle runtime and a switched-off cost lever just as explicitly', async () => {
    mount({ load: { ...load, embeddingsReady: false } })
    await screen.findByTestId('knowledge-scope-summary')
    expect(screen.getByTestId('knowledge-status-workload')).toHaveTextContent(
      'Idle — no knowledge job is running'
    )
    expect(screen.getByTestId('knowledge-status-cost')).toHaveTextContent(
      'No embedding runtime is available, so no vector cost is being incurred right now.'
    )
    expect(screen.getByTestId('knowledge-status-errors')).toHaveTextContent(
      'No failed knowledge job'
    )
  })

  it('adds no mutation control: every switch stays in Settings', async () => {
    mount()
    await screen.findByTestId('knowledge-scope-summary')
    const buttons = screen.queryAllByRole('button')
    expect(buttons).toHaveLength(0)
    expect(screen.getByTestId('knowledge-semantic-status')).toHaveTextContent(
      'Changing any of it happens in Settings → Semantic Memory'
    )
    expect(screen.getByTestId('knowledge-scope-summary')).toHaveTextContent(
      'Changing this needs a workspace manager'
    )
  })

  it('shows a loading state before the configuration answers', async () => {
    mount({ loadSettings: () => new Promise(() => undefined) })
    const state = await screen.findByTestId('knowledge-scope-state')
    expect(state).toHaveAttribute('data-state', 'loading')
    expect(state).toHaveTextContent('Reading the configured semantic memory scope')
  })

  it('names a blocked configuration read and keeps the runtime numbers visible', async () => {
    mount({
      loadSettings: async () => {
        throw new SemanticMemorySettingsRequestError(
          403,
          'WORKSPACE_CAPABILITY_REQUIRED',
          'Forbidden'
        )
      },
    })
    const state = await screen.findByTestId('knowledge-scope-state')
    expect(state).toHaveAttribute('data-state', 'blocked')
    expect(state).toHaveTextContent('readable by workspace managers only')
    expect(screen.getByTestId('knowledge-status-workload')).toBeInTheDocument()
  })

  it('calls the view stale with its age when it is older than its own refresh interval', async () => {
    mount({ lastLoadedAt: new Date(NOW - 120_000) })
    await screen.findByTestId('knowledge-scope-summary')
    const state = await screen.findByTestId('knowledge-status-stale')
    expect(state).toHaveAttribute('data-state', 'stale')
    expect(state).toHaveTextContent('last got fresh numbers 2 minutes ago')
    expect(state).toHaveTextContent('Treat the counts below as a snapshot, not as now.')
  })

  it('does not claim stale while the view is inside its refresh interval', async () => {
    mount({ lastLoadedAt: new Date(NOW - 1_000) })
    await screen.findByTestId('knowledge-scope-summary')
    expect(screen.queryByTestId('knowledge-status-stale')).not.toBeInTheDocument()
  })

  it('recovers: a retry after a failure replaces the failed state with the real answer', async () => {
    const user = userEvent.setup()
    const loadSettings = vi
      .fn<[], Promise<SemanticMemoryEffectiveSettingsResponse>>()
      .mockRejectedValueOnce(
        new SemanticMemorySettingsRequestError(
          503,
          'SEMANTIC_MEMORY_SETTINGS_UNAVAILABLE',
          'Semantic Memory settings are temporarily unavailable'
        )
      )
      .mockResolvedValue(settings())

    mount({ loadSettings })

    const failed = await screen.findByTestId('knowledge-scope-state')
    expect(failed).toHaveAttribute('data-state', 'failed')
    expect(failed).toHaveTextContent('Semantic Memory settings are temporarily unavailable')

    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByTestId('knowledge-scope-summary')).toBeInTheDocument()
    expect(screen.queryByTestId('knowledge-scope-state')).not.toBeInTheDocument()
  })

  it('refuses to claim complete coverage when the coverage read itself broke', async () => {
    mount({
      loadCoverage: async () => {
        throw new SemanticMemorySettingsRequestError(
          503,
          'SEMANTIC_SOURCE_COVERAGE_UNAVAILABLE',
          'unavailable'
        )
      },
    })
    const state = await screen.findByTestId('knowledge-coverage-state')
    expect(state).toHaveAttribute('data-state', 'failed')
    expect(state).toHaveTextContent('I will not claim it is complete')
  })

  it('names coverage as not-loaded rather than rendering nothing while it is pending', async () => {
    mount({ loadCoverage: () => new Promise(() => undefined) })
    const state = await screen.findByTestId('knowledge-coverage-state')
    expect(state).toHaveAttribute('data-state', 'loading')
    expect(state).toHaveTextContent(
      'until this answers I cannot tell you whether anything is holding a read back'
    )
    // Silence here would read as "coverage is fine"; the section is never empty.
    expect(screen.queryByTestId('knowledge-coverage-summary')).not.toBeInTheDocument()
  })

  it('reports partial coverage with its limitation codes', async () => {
    mount({
      loadCoverage: async () => ({
        force_partial: true,
        stale: true,
        limitations: ['SOURCE_COVERAGE_SCANNING', 'REQUIREMENT_WORK_OPEN'],
      }),
    })
    expect(await screen.findByTestId('knowledge-coverage-summary')).toHaveTextContent(
      'Source coverage is partial and stale — SOURCE_COVERAGE_SCANNING, REQUIREMENT_WORK_OPEN.'
    )
  })
})

describe('AU5 C13-b1 dashboard partial state', () => {
  it('keeps the Unit and trace sections alive when the metrics read fails', async () => {
    render(<KnowledgeDashboardPage />)

    await waitFor(() =>
      expect(screen.getByTestId('knowledge-dashboard-partial')).toBeInTheDocument()
    )
    expect(screen.getByText('Knowledge metrics unavailable')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(
      'The sections below read their own sources and are still live.'
    )
    // The two independent sections still render, and the trace one names its own 403.
    expect(screen.getByTestId('knowledge-unit-inspector')).toBeInTheDocument()
    expect(screen.getByTestId('knowledge-trace-panel')).toBeInTheDocument()
    // The status section cannot load from a failed metrics read, so it is named, not dropped.
    const placeholder = screen.getByTestId('knowledge-status-placeholder')
    expect(placeholder).toHaveAttribute('data-state', 'not-loaded')
    expect(placeholder).toHaveTextContent('scope, passive scopes, workload, cost and errors')
    expect(placeholder).toHaveTextContent('is not loaded')
    expect(within(placeholder).getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-trace-state')).toHaveAttribute('data-state', 'blocked')
    )
  })
})
