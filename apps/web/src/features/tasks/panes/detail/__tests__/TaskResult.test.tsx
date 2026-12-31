import { configure, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => {
  /* The real error type, in the shape `features/tasks/data/api-errors.ts` reads: the status and the
     unparsed body are what let a failure become the backend's own code instead of UNKNOWN, so a
     double that dropped them would let a "names the reason" assertion pass on nothing. */
  class TaskApiRequestError extends Error {
    constructor(
      message: string,
      readonly status: number,
      readonly payload: unknown
    ) {
      super(message)
      this.name = 'TaskApiRequestError'
    }
  }

  return { TaskApiRequestError, getTaskResults: vi.fn(), getTaskResultValidation: vi.fn() }
})

vi.mock('@/lib/api/tasks', () => ({
  TaskApiRequestError: api.TaskApiRequestError,
  getTaskResults: api.getTaskResults,
  getTaskResultValidation: api.getTaskResultValidation,
  updateTask: vi.fn(),
}))

/* The artifact read (S3's `useArtifactRevision` against `GET /api/artifacts/:ref`) and the S3
   card itself stand in as doubles: the pane's contract is WHICH ref it reads and WHAT it shows —
   the card's internals are S3's own suite. */
const artifactRead = vi.hoisted(() => ({ useArtifactRevision: vi.fn() }))

vi.mock('@/features/artifacts/data/artifact-revision', () => artifactRead)

vi.mock('@/features/artifacts/ArtifactCard', () => ({
  ArtifactCard: ({ params }: { params: { revision_ref: string; state: string } }) => (
    <section data-testid="artifact-card" data-artifact-state={params.state}>
      {params.revision_ref}
    </section>
  ),
}))

/** A server fault as the backend publishes it: a code, a sentence, and that it may be retried. */
function serverFault(): Error {
  return new api.TaskApiRequestError('Server Error', 500, {
    error: { code: 'TASK_REQUEST_FAILED', message: 'Upstream fell over', retryable: true },
  })
}

import type { TaskResult as TaskResultRow, TaskResultValidation } from '@/lib/api/tasks'

import { TaskResult } from '../TaskResult'
import { renderWithTaskMessages } from './render'

/* This host runs several suites at once, and a single render can wait far longer than the
   library's 1s default for a resolved transport double to reach the DOM. The assertions are
   unchanged; only the patience is. */
configure({ asyncUtilTimeout: 20_000 })

const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function resultRow(overrides: Partial<TaskResultRow> = {}): TaskResultRow {
  return {
    id: 'result-1',
    task_id: TASK_ID,
    subtask_id: null,
    tenant_id: 'tenant-1',
    result_type: 'markdown',
    title: 'Supplier comparison',
    content: 'Three suppliers answered.\nOne of them is cheaper.',
    content_json: null,
    metadata_json: {},
    status: 'final',
    created_by_user_profile_id: null,
    created_by_agent_id: 'agent-1',
    agent_session_id: null,
    agent_session_run_id: null,
    agent_session_step_id: null,
    created_at: '2026-08-20T09:00:00.000Z',
    updated_at: '2026-08-20T09:00:00.000Z',
    ...overrides,
  }
}

function validationRow(overrides: Partial<TaskResultValidation> = {}) {
  return {
    missing_context_sources: [],
    missing_result_fields: [],
    missing_sections: [],
    ...overrides,
  } as TaskResultValidation
}

beforeEach(() => {
  api.getTaskResults.mockReset()
  api.getTaskResultValidation.mockReset()
  api.getTaskResults.mockResolvedValue([resultRow()])
  api.getTaskResultValidation.mockResolvedValue(validationRow())
  artifactRead.useArtifactRevision.mockReset()
  artifactRead.useArtifactRevision.mockReturnValue({ isPending: true, isError: false, data: undefined })
})

describe('Result — absent unless there is one', () => {
  it('draws nothing at all when the task produced nothing', async () => {
    api.getTaskResults.mockResolvedValue([])
    const { container } = renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    await waitFor(() => expect(api.getTaskResults).toHaveBeenCalledWith(TASK_ID))
    await waitFor(() => expect(container).toBeEmptyDOMElement())
    expect(api.getTaskResultValidation).not.toHaveBeenCalled()
  })
})

describe('Result — the card', () => {
  it('states the title, the status and who last updated it', async () => {
    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    expect(await screen.findByText('Supplier comparison')).toBeInTheDocument()
    expect(screen.getByText('Final')).toBeInTheDocument()
    expect(screen.getByText(/An AI employee/)).toBeInTheDocument()
    expect(screen.getByText(/Three suppliers answered/)).toBeInTheDocument()
  })

  it('draws the newest final result rather than the newest row', async () => {
    api.getTaskResults.mockResolvedValue([
      resultRow({
        id: 'draft',
        status: 'draft',
        title: 'Half a comparison',
        updated_at: '2026-08-30T09:00:00.000Z',
      }),
      resultRow(),
    ])
    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    expect(await screen.findByText('Supplier comparison')).toBeInTheDocument()
    expect(screen.queryByText('Half a comparison')).not.toBeInTheDocument()
  })

  it('shows the complete structured result when prose content is null', async () => {
    const longFinding = 'Official source: '.repeat(200)
    api.getTaskResults.mockResolvedValue([
      resultRow({
        result_type: 'json',
        content: null,
        content_json: {
          finding: longFinding,
          sources: ['https://example.test/release'],
        },
      }),
    ])
    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    const result = await screen.findByText(/Official source:/)
    expect(result).toHaveTextContent(longFinding)
    expect(result).toHaveTextContent('https://example.test/release')
  })

  it('names the gaps the backend found, and stays silent when it found none', async () => {
    api.getTaskResultValidation.mockResolvedValue(
      validationRow({ missing_result_fields: ['content'], missing_sections: ['summary'] })
    )
    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    expect(await screen.findByText('2 open gaps')).toBeInTheDocument()
  })

  it('says nothing about gaps when the backend found none', async () => {
    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    expect(await screen.findByText('Supplier comparison')).toBeInTheDocument()
    await waitFor(() => expect(api.getTaskResultValidation).toHaveBeenCalled())
    expect(screen.queryByText(/open gap/)).not.toBeInTheDocument()
  })

  it('reports a section that could not be read, in the backend’s own words', async () => {
    api.getTaskResults.mockRejectedValue(serverFault())
    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    /* The canon's exception is "no result, no section" — it is *not* "a read that failed draws
       nothing". A failed read keeps the heading and says why, or the reader cannot tell a task
       that produced nothing from one whose result could not be fetched. */
    /* The loading line is a live region too, so the failure is waited for by its own words before
       the region is read — otherwise this asserts against whichever state happened to be first. */
    const line = await screen.findByText('The result could not be read')
    expect(screen.getByRole('heading', { name: 'Result' })).toBeInTheDocument()

    const notice = line.closest('[role="status"]') as HTMLElement
    expect(notice).toBeTruthy()
    expect(notice).toHaveTextContent('The request failed on the server — trying again is safe')
    expect(notice).toHaveTextContent('This can be tried again')
  })

  it('asks again when the retry is pressed', async () => {
    const user = userEvent.setup()
    api.getTaskResults.mockRejectedValue(serverFault())
    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    await screen.findByText('The result could not be read')
    const before = api.getTaskResults.mock.calls.length
    await user.click(screen.getByRole('button', { name: 'Try again' }))

    await waitFor(() => expect(api.getTaskResults.mock.calls.length).toBeGreaterThan(before))
  })

  it('says so when the gap judgement could not be read, rather than printing no gaps', async () => {
    api.getTaskResultValidation.mockRejectedValue(serverFault())
    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    /* Two published answers, two ways to fail. A card that silently showed no gaps because the
       judgement never arrived would be stating that the backend found nothing missing. */
    expect(await screen.findByText('Supplier comparison')).toBeInTheDocument()
    expect(await screen.findByText('The open gaps could not be read')).toBeInTheDocument()
    expect(screen.queryByText(/open gap[s]? *$/)).not.toBeInTheDocument()
  })

  it('states that it is reading, as a live region rather than a gap', async () => {
    api.getTaskResults.mockReturnValue(new Promise(() => undefined))
    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    expect(await screen.findByRole('status')).toHaveTextContent('Reading the result…')
  })

  it('reads the same card in German', async () => {
    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />, { locale: 'de' })

    expect(await screen.findByText('Endgültig')).toBeInTheDocument()
    expect(screen.getByText('Ergebnis')).toBeInTheDocument()
    expect(screen.getByText(/Ein KI-Mitarbeiter/)).toBeInTheDocument()
  })
})

/* PPW-302 — the task pane docks the shared S3 card on the persisted bridge reference: the same
   revision as chat, read live, with explicit pending/unavailable states and no existence leak. */
describe('Result — the artifact bridge', () => {
  const ARTIFACT_REF = 'art_abcdefghjkmnpqrstuvwxy'
  const REVISION_REF = '20000000-0000-4000-8000-000000000001'

  function artifactRow(overrides: Partial<TaskResultRow> = {}): TaskResultRow {
    return resultRow({
      result_type: 'artifact_ref',
      content: null,
      content_json: {
        schema: 'task-artifact-ref.v1',
        artifact_ref: ARTIFACT_REF,
        revision_ref: REVISION_REF,
        required_outputs: ['svg'],
      },
      ...overrides,
    })
  }

  it('renders the shared card from the live receipt read of the pinned revision', async () => {
    api.getTaskResults.mockResolvedValue([artifactRow()])
    artifactRead.useArtifactRevision.mockReturnValue({
      isPending: false,
      isError: false,
      data: {
        receipt: {
          artifact_ref: ARTIFACT_REF,
          revision_ref: REVISION_REF,
          operation_ref: null,
          state: 'ready',
          outputs: [],
          warnings: [],
        },
        source_json: {},
      },
    })

    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    const card = await screen.findByTestId('artifact-card')
    expect(artifactRead.useArtifactRevision).toHaveBeenCalledWith(REVISION_REF)
    expect(card).toHaveTextContent(REVISION_REF)
    expect(card).toHaveAttribute('data-artifact-state', 'ready')
  })

  it('states the read as pending while the receipt is in flight', async () => {
    api.getTaskResults.mockResolvedValue([artifactRow()])

    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    expect(await screen.findByText('Reading the artifact…')).toBeInTheDocument()
    expect(screen.queryByTestId('artifact-card')).not.toBeInTheDocument()
  })

  it('says only that it is not available when the read fails — no existence, no reason', async () => {
    api.getTaskResults.mockResolvedValue([artifactRow()])
    artifactRead.useArtifactRevision.mockReturnValue({
      isPending: false,
      isError: true,
      data: undefined,
    })

    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    expect(await screen.findByText('The referenced artifact is not available here')).toBeInTheDocument()
    expect(screen.queryByTestId('artifact-card')).not.toBeInTheDocument()
  })

  it('falls back to the plain card when the persisted payload carries no addressable reference', async () => {
    api.getTaskResults.mockResolvedValue([
      artifactRow({ content_json: { schema: 'task-artifact-ref.v1' } }),
    ])

    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    expect(await screen.findByText('Supplier comparison')).toBeInTheDocument()
    expect(screen.queryByTestId('artifact-card')).not.toBeInTheDocument()
    expect(artifactRead.useArtifactRevision).not.toHaveBeenCalled()
  })

  it('never reads an artifact for a non-artifact result (no regression)', async () => {
    renderWithTaskMessages(<TaskResult taskId={TASK_ID} />)

    expect(await screen.findByText(/Three suppliers answered/)).toBeInTheDocument()
    expect(artifactRead.useArtifactRevision).not.toHaveBeenCalled()
    expect(screen.queryByTestId('artifact-card')).not.toBeInTheDocument()
  })
})
