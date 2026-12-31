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

  return { TaskApiRequestError, getTaskHistory: vi.fn() }
})

vi.mock('@/lib/api/tasks', () => ({
  TaskApiRequestError: api.TaskApiRequestError,
  getTaskHistory: api.getTaskHistory,
  updateTask: vi.fn(),
}))

/** A refusal as the backend publishes it: a code, a sentence, and whether trying again is worth it. */
function forbidden(): Error {
  return new api.TaskApiRequestError('Forbidden', 403, {
    error: { code: 'TASK_FORBIDDEN', message: 'Not yours', retryable: false },
  })
}

import type { TaskHistoryEntry } from '@/lib/api/tasks'

import { TaskHistory } from '../TaskHistory'
import { renderWithTaskMessages } from './render'

/* This host runs several suites at once, and a single render can wait far longer than the
   library's 1s default for a resolved transport double to reach the DOM. The assertions are
   unchanged; only the patience is. */
configure({ asyncUtilTimeout: 20_000 })

const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function entry(overrides: Partial<TaskHistoryEntry> = {}): TaskHistoryEntry {
  return {
    id: 'entry-1',
    activity_id: 'activity-1',
    entity: 'task',
    entity_id: TASK_ID,
    label: 'Renew the maintenance contract',
    action: 'update',
    op: 'U',
    actor_type: 'user',
    actor_label: 'Ada Lovelace',
    actor_avatar_url: null,
    actor_subtitle: 'Operations',
    changed_fields: ['status'],
    before: null,
    after: null,
    patch: {},
    created_at: '2026-08-20T09:00:00.000Z',
    ...overrides,
  }
}

function disclosure(): HTMLElement {
  return screen.getByRole('button', { name: /What happened/ })
}

beforeEach(() => {
  api.getTaskHistory.mockReset()
  api.getTaskHistory.mockResolvedValue([entry()])
})

describe('What happened — the section at rest', () => {
  it('is collapsed, and states the count without being opened', async () => {
    renderWithTaskMessages(<TaskHistory taskId={TASK_ID} />)

    await waitFor(() => expect(disclosure()).toHaveTextContent('1 entry'))
    expect(disclosure()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
  })

  it('says "nothing yet" rather than a zero when the task has no past', async () => {
    api.getTaskHistory.mockResolvedValue([])
    renderWithTaskMessages(<TaskHistory taskId={TASK_ID} />)

    await waitFor(() => expect(disclosure()).toHaveTextContent('Nothing yet'))
  })
})

describe('What happened — opened', () => {
  it('draws named sentences and a timestamp, with technical data in a final disclosure', async () => {
    const user = userEvent.setup()
    api.getTaskHistory.mockResolvedValue([
      entry({ id: 'a', action: 'create', changed_fields: [] }),
      entry({
        id: 'b',
        changed_fields: ['title', 'due_date'],
        created_at: '2026-08-21T09:00:00.000Z',
      }),
    ])
    renderWithTaskMessages(<TaskHistory taskId={TASK_ID} />)

    await waitFor(() => expect(disclosure()).toHaveTextContent('2 entries'))
    await user.click(disclosure())

    expect(disclosure()).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Ada Lovelace changed the task.')).toBeInTheDocument()
    expect(screen.getByText('Ada Lovelace created the task.')).toBeInTheDocument()
    expect(screen.getAllByText(/2026/, { selector: 'time' })).toHaveLength(2)
    expect(screen.getByText('Technical details')).toBeInTheDocument()
    expect(screen.queryByText(/changed_fields/)).not.toBeInTheDocument()
  })

  it('shows the real actor and status transition, keeping ids inside technical details', async () => {
    const user = userEvent.setup()
    api.getTaskHistory.mockResolvedValue([
      entry({
        before: { status: 'todo' },
        after: { status: 'in_progress' },
      }),
    ])
    renderWithTaskMessages(<TaskHistory taskId={TASK_ID} />)

    await waitFor(() => expect(disclosure()).toHaveTextContent('1 entry'))
    await user.click(disclosure())

    expect(screen.getByText(/Ada Lovelace changed the status/)).toBeInTheDocument()
    expect(screen.queryByText(/"id": "entry-1"/)).not.toBeInTheDocument()
    await user.click(screen.getByText('Technical details'))
    expect(screen.getByText(/"activity_id": "activity-1"/)).toBeVisible()
  })

  it('falls back to the generic sentence for an action it has no name for', async () => {
    const user = userEvent.setup()
    api.getTaskHistory.mockResolvedValue([
      entry({ action: 'archive' as unknown as TaskHistoryEntry['action'] }),
    ])
    renderWithTaskMessages(<TaskHistory taskId={TASK_ID} />)

    await waitFor(() => expect(disclosure()).toHaveTextContent('1 entry'))
    await user.click(disclosure())

    expect(screen.getByText('Ada Lovelace changed the task.')).toBeInTheDocument()
    expect(screen.queryByText(/archive/)).not.toBeInTheDocument()
  })

  it('states plainly that nothing has happened', async () => {
    const user = userEvent.setup()
    api.getTaskHistory.mockResolvedValue([])
    renderWithTaskMessages(<TaskHistory taskId={TASK_ID} />)

    await waitFor(() => expect(disclosure()).toHaveTextContent('Nothing yet'))
    await user.click(disclosure())

    expect(screen.getByText('Nothing has happened yet.')).toBeInTheDocument()
  })

  it('reports a section that could not be read, in the backend’s own words', async () => {
    const user = userEvent.setup()
    api.getTaskHistory.mockRejectedValue(forbidden())
    renderWithTaskMessages(<TaskHistory taskId={TASK_ID} />)

    await waitFor(() => expect(api.getTaskHistory).toHaveBeenCalled())
    await user.click(disclosure())

    const notice = await screen.findByRole('status')
    expect(notice).toHaveTextContent('The history could not be read')
    expect(notice).toHaveTextContent(
      'You do not have access to these tasks — the workspace decides who can open them'
    )
  })

  it('says in the closed header that it could not be read, rather than nothing at all', async () => {
    api.getTaskHistory.mockRejectedValue(forbidden())
    renderWithTaskMessages(<TaskHistory taskId={TASK_ID} />)

    /* A reader who never opens the section still has to be able to tell a task with no past from
       one whose past could not be fetched. Before this the header simply printed nothing. */
    await waitFor(() => expect(disclosure()).toHaveTextContent('Not loaded'))
    expect(disclosure()).not.toHaveTextContent('Nothing yet')
  })

  it('asks again when the retry is pressed', async () => {
    const user = userEvent.setup()
    api.getTaskHistory.mockRejectedValue(forbidden())
    renderWithTaskMessages(<TaskHistory taskId={TASK_ID} />)

    await waitFor(() => expect(api.getTaskHistory).toHaveBeenCalled())
    await user.click(disclosure())

    const before = api.getTaskHistory.mock.calls.length
    await user.click(await screen.findByRole('button', { name: 'Try again' }))

    await waitFor(() => expect(api.getTaskHistory.mock.calls.length).toBeGreaterThan(before))
  })

  it('states that it is reading, as a live region rather than a gap', async () => {
    api.getTaskHistory.mockReturnValue(new Promise(() => undefined))
    const user = userEvent.setup()
    renderWithTaskMessages(<TaskHistory taskId={TASK_ID} />)

    await user.click(disclosure())
    expect(await screen.findByRole('status')).toHaveTextContent('Reading the history…')
  })

  it('reads the same section in German', async () => {
    const user = userEvent.setup()
    renderWithTaskMessages(<TaskHistory taskId={TASK_ID} />, { locale: 'de' })

    const german = await screen.findByRole('button', { name: /Was passiert ist/ })
    await user.click(german)

    expect(screen.getByText('Ada Lovelace hat die Aufgabe geändert.')).toBeInTheDocument()
  })
})
