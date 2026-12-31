/**
 * The comments block and the composer, rendered together.
 *
 * They are two components in two bands of the drawer and one conversation, so they are tested as
 * one: the assertion that matters most is that pressing Reply in the thread reaches the field in
 * the footer, and a test that rendered either alone could not see it.
 */

import { configure, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const transport = vi.hoisted(() => ({
  getTaskComments: vi.fn(),
  createTaskComment: vi.fn(),
}))

vi.mock('@/lib/api/tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/tasks')>()),
  getTaskComments: transport.getTaskComments,
  createTaskComment: transport.createTaskComment,
}))

import type { TaskAssigneeReference, TaskReadModelItem } from '@sara/contracts'

import { TaskApiRequestError, type TaskComment } from '@/lib/api/tasks'

import { resetTaskCommentUiState } from '../../../data/use-task-comments'
import { TaskCommentComposer } from '../TaskCommentComposer'
import { TaskComments } from '../TaskComments'
import { detailView, renderWithTaskMessages } from './render'

const ADA: TaskAssigneeReference = {
  kind: 'user',
  id: 'user-1',
  label: 'Ada Lovelace',
  avatar_url: null,
}

function comment(overrides: Partial<TaskComment> = {}): TaskComment {
  return {
    id: 'comment-1',
    task_id: 'task-1',
    tenant_id: 'tenant-1',
    parent_comment_id: null,
    body: 'The supplier has not answered yet.',
    author_type: 'user',
    author_user_profile_id: 'profile-1',
    author_agent_id: null,
    author_label: 'Ada Lovelace',
    author_avatar_url: null,
    author_subtitle: 'Operations',
    mentions: [],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  }
}

/** The two bands as the drawer mounts them: one thread, one field, one query client. */
function renderConversation(overrides: Partial<TaskReadModelItem> = {}) {
  const task = detailView(overrides)

  return renderWithTaskMessages(
    <>
      <TaskComments task={task} />
      <TaskCommentComposer taskId={task.id} />
    </>
  )
}

function sendButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: 'Send' })
}

/** A refusal as the backend publishes it: a code, a sentence, and whether trying again is worth it. */
function forbidden(): Error {
  return new TaskApiRequestError('Forbidden', 403, {
    error: { code: 'TASK_FORBIDDEN', message: 'Not yours', retryable: false },
  })
}

/*
 * The thread arrives through a query, so every `findBy*` here waits on a resolved promise and a
 * render rather than on a synchronous DOM write. The library's one-second default is enough on an
 * idle machine and not on a loaded one, and a suite that fails by machine load is not testing the
 * component. The assertions themselves are unchanged.
 */
configure({ asyncUtilTimeout: 10_000 })

beforeEach(() => {
  resetTaskCommentUiState()
  transport.getTaskComments.mockReset()
  transport.createTaskComment.mockReset()
  transport.getTaskComments.mockResolvedValue([])
})

describe('TaskComments — the thread', () => {
  it('names the block, counts it, and lists every comment as a list item', async () => {
    transport.getTaskComments.mockResolvedValue([
      comment({ id: 'root-1' }),
      comment({
        id: 'reply-1',
        parent_comment_id: 'root-1',
        author_label: 'Research employee',
        author_type: 'agent',
        author_subtitle: null,
        body: 'I chased them this morning.',
      }),
    ])

    renderConversation()

    expect(await screen.findByRole('heading', { level: 2, name: 'Comments' })).toBeInTheDocument()
    expect(await screen.findByText('2')).toBeInTheDocument()

    const items = await screen.findAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(screen.getByText('The supplier has not answered yet.')).toBeInTheDocument()
    expect(screen.getByText('I chased them this morning.')).toBeInTheDocument()
  })

  it('draws a reply inside its parent and says which author is a user and which is not', async () => {
    transport.getTaskComments.mockResolvedValue([
      comment({ id: 'root-1' }),
      comment({
        id: 'reply-1',
        parent_comment_id: 'root-1',
        author_label: 'Research employee',
        author_type: 'agent',
        author_subtitle: null,
        body: 'I chased them this morning.',
      }),
    ])

    renderConversation()

    const items = await screen.findAllByRole('listitem')
    // The reply is a list item nested inside the parent's list item, not a sibling of it.
    expect(within(items[0]!).getByText('I chased them this morning.')).toBeInTheDocument()

    // The backend published a subtitle for the user and none for the AI employee.
    expect(screen.getByText('Operations')).toBeInTheDocument()
    expect(screen.getByText('AI employee')).toBeInTheDocument()
  })

  it('prints no comment id anywhere in the block', async () => {
    transport.getTaskComments.mockResolvedValue([comment({ id: 'root-1' })])

    const { container } = renderConversation()
    await screen.findByText('The supplier has not answered yet.')

    expect(container.textContent ?? '').not.toMatch(/root-1/)
  })
})

describe('TaskComments — nothing to show', () => {
  it('names the assignee who would answer', async () => {
    renderConversation({ assignee: ADA })

    expect(
      await screen.findByText('No comments yet. Ask a question and Ada Lovelace answers here.')
    ).toBeInTheDocument()
  })

  it('states the same calmly when no one is assigned', async () => {
    renderConversation()

    expect(
      await screen.findByText('No comments yet. Ask a question and it is answered here.')
    ).toBeInTheDocument()
  })

  it('says a failed read failed rather than showing an empty thread', async () => {
    transport.getTaskComments.mockRejectedValue(forbidden())

    renderConversation({ assignee: ADA })

    /* The block keeps its heading and says which of the two answers this is: "no comments" and
       "we could not ask" are different, and only one of them is honest here (UI-003). */
    /* The loading line is a live region too, so the failure is waited for by its own words before
       the region is read — otherwise this asserts against whichever state happened to be first. */
    const line = await screen.findByText('These comments could not be loaded.')
    const notice = line.closest('[role="status"]') as HTMLElement
    expect(notice).toBeTruthy()
    expect(notice).toHaveTextContent(
      'You do not have access to these tasks — the workspace decides who can open them'
    )
    expect(screen.getByRole('heading', { name: 'Comments' })).toBeInTheDocument()
    expect(screen.queryByText(/No comments yet/)).not.toBeInTheDocument()
    // Nothing of the reader's was lost, so the notice is polite rather than assertive.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('asks for the thread again when the retry is pressed', async () => {
    const user = userEvent.setup()
    transport.getTaskComments.mockRejectedValue(forbidden())

    renderConversation()

    await screen.findByText('These comments could not be loaded.')
    const before = transport.getTaskComments.mock.calls.length
    await user.click(screen.getByRole('button', { name: 'Try again' }))

    await waitFor(() => expect(transport.getTaskComments.mock.calls.length).toBeGreaterThan(before))
  })

  it('states that it is loading, as a live region rather than a gap', async () => {
    transport.getTaskComments.mockReturnValue(new Promise(() => undefined))

    renderConversation()

    expect(await screen.findByRole('status')).toHaveTextContent('Loading comments…')
  })
})

describe('TaskComments — a comment that was not stored', () => {
  it('says so where it was written, in the backend’s own words, and takes the row back', async () => {
    transport.createTaskComment.mockRejectedValue(forbidden())

    renderConversation()

    const field = await screen.findByLabelText('Write a comment, or ask what is missing')
    fireEvent.change(field, { target: { value: 'Chasing the supplier today.' } })
    fireEvent.click(sendButton())

    /* The reader's own edit did not happen, so this one *is* assertive — and the optimistic row
       comes back out of the thread rather than sitting there looking stored. */
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      'You do not have access to these tasks — the workspace decides who can open them'
    )
    await waitFor(() =>
      expect(screen.queryByText('Chasing the supplier today.')).not.toBeInTheDocument()
    )
  })
})

describe('TaskComments — a comment the agent was not told about', () => {
  /*
   * Measured on dev-preview: the endpoint stored the comment and answered 500 out of the
   * agent-runtime notification, so the drawer showed a failure line and the comment at once. Core
   * now answers 201 with `runtime_notification.delivered: false`, and a disclosure with no receiver
   * is no disclosure — this is the receiver.
   */
  it('says the comment is saved and SARA was not notified, without taking the row back', async () => {
    const stored = comment({ id: 'stored-1', body: 'Chasing the supplier today.' })
    transport.createTaskComment.mockResolvedValue({
      ...stored,
      runtime_notification: { delivered: false, reason: 'activation_disabled' },
    })
    /* The comment really is stored, so the re-read that follows a post finds it. That is the half
       of the measured defect the drawer got right; the missing half was saying why SARA is silent. */
    transport.getTaskComments.mockResolvedValueOnce([]).mockResolvedValue([stored])

    renderConversation()

    const field = await screen.findByLabelText('Write a comment, or ask what is missing')
    fireEvent.change(field, { target: { value: 'Chasing the supplier today.' } })
    fireEvent.click(sendButton())

    const notice = await screen.findByRole('status')
    expect(notice).toHaveTextContent('Comment saved. SARA was not notified (runtime disabled).')
    /* Nothing of the reader's was lost, so this must not be assertive the way a failed post is. */
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Chasing the supplier today.')).toBeInTheDocument()
  })

  it('stays quiet when the runtime was notified', async () => {
    transport.createTaskComment.mockResolvedValue(
      comment({
        id: 'stored-1',
        body: 'Chasing the supplier today.',
        runtime_notification: { delivered: true, reason: null },
      })
    )

    renderConversation()

    const field = await screen.findByLabelText('Write a comment, or ask what is missing')
    fireEvent.change(field, { target: { value: 'Chasing the supplier today.' } })
    fireEvent.click(sendButton())

    await screen.findByText('Chasing the supplier today.')
    await waitFor(() =>
      expect(
        screen.queryByText('Comment saved. SARA was not notified (runtime disabled).')
      ).not.toBeInTheDocument()
    )
  })

  it('stays quiet when the backend made no statement at all', async () => {
    // An older core answers the created row with no `runtime_notification`. Absence is not a claim
    // that the runtime was skipped, and a line printed on absence would be a guess.
    transport.createTaskComment.mockResolvedValue(
      comment({ id: 'stored-1', body: 'Chasing the supplier today.' })
    )

    renderConversation()

    const field = await screen.findByLabelText('Write a comment, or ask what is missing')
    fireEvent.change(field, { target: { value: 'Chasing the supplier today.' } })
    fireEvent.click(sendButton())

    await screen.findByText('Chasing the supplier today.')
    await waitFor(() =>
      expect(
        screen.queryByText('Comment saved. SARA was not notified (runtime disabled).')
      ).not.toBeInTheDocument()
    )
  })
})

describe('TaskCommentComposer', () => {
  it('offers a labelled field and refuses to send an empty one', async () => {
    renderConversation()

    const field = await screen.findByLabelText('Write a comment, or ask what is missing')
    expect(sendButton()).toBeDisabled()

    // Whitespace is not a comment.
    fireEvent.change(field, { target: { value: '   ' } })
    expect(sendButton()).toBeDisabled()

    fireEvent.change(field, { target: { value: 'Chasing the supplier today.' } })
    expect(sendButton()).toBeEnabled()
  })

  it('shows the posted comment before the server has stored it', async () => {
    transport.createTaskComment.mockReturnValue(new Promise(() => undefined))

    renderConversation()

    const field = await screen.findByLabelText('Write a comment, or ask what is missing')
    fireEvent.change(field, { target: { value: 'Chasing the supplier today.' } })
    fireEvent.click(sendButton())

    expect(await screen.findByText('Chasing the supplier today.')).toBeInTheDocument()
    // The reader's own unacknowledged comment is named for them, not for a display name we guessed.
    expect(screen.getByText('You')).toBeInTheDocument()
    // Nothing more can be sent while one post is on its way.
    await waitFor(() => expect(sendButton()).toBeDisabled())
  })

  it('sends on Ctrl+Enter and leaves plain Enter as a line break', async () => {
    transport.createTaskComment.mockReturnValue(new Promise(() => undefined))

    renderConversation()

    const field = await screen.findByLabelText('Write a comment, or ask what is missing')
    fireEvent.change(field, { target: { value: 'First line\nsecond line' } })

    // Enter on its own is a line break: a comment is prose and its second paragraph is not a
    // second comment.
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(transport.createTaskComment).not.toHaveBeenCalled()

    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true })

    await waitFor(() => expect(transport.createTaskComment).toHaveBeenCalledTimes(1))
    expect(transport.createTaskComment.mock.calls[0]![1]).toEqual({
      body: 'First line\nsecond line',
      parent_comment_id: null,
      mentions: [],
    })
  })
})

describe('replying', () => {
  it('names who is being answered in the footer and lets the reader step back out', async () => {
    const user = userEvent.setup()
    transport.getTaskComments.mockResolvedValue([comment({ id: 'root-1' })])

    renderConversation()

    await user.click(await screen.findByRole('button', { name: 'Reply' }))

    expect(await screen.findByText('Replying to Ada Lovelace')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Cancel reply' }))
    expect(screen.queryByText('Replying to Ada Lovelace')).not.toBeInTheDocument()
  })

  it('sends the reply under the comment that was answered', async () => {
    const user = userEvent.setup()
    transport.getTaskComments.mockResolvedValue([comment({ id: 'root-1' })])
    transport.createTaskComment.mockReturnValue(new Promise(() => undefined))

    renderConversation()

    await user.click(await screen.findByRole('button', { name: 'Reply' }))
    fireEvent.change(screen.getByLabelText('Write a comment, or ask what is missing'), {
      target: { value: 'They answered just now.' },
    })
    fireEvent.click(sendButton())

    await waitFor(() => expect(transport.createTaskComment).toHaveBeenCalledTimes(1))
    expect(transport.createTaskComment.mock.calls[0]![1]).toEqual({
      body: 'They answered just now.',
      parent_comment_id: 'root-1',
      mentions: [],
    })
  })
})

describe('the composer and Escape', () => {
  /**
   * The footer field answered Escape not at all, so the drawer's own handler took it and a
   * half-written answer closed the task it was written for. The rule is the title editor's: the
   * draft is the nearer thing while there is one.
   */
  it('drops a half-written comment and keeps the drawer out of it', async () => {
    const user = userEvent.setup()
    const onPanelEscape = vi.fn()
    transport.getTaskComments.mockResolvedValue([])

    renderWithTaskMessages(
      <div onKeyDown={onPanelEscape}>
        <TaskCommentComposer taskId="task-1" />
      </div>
    )

    const field = screen.getByRole('textbox', { name: 'Write a comment, or ask what is missing' })
    await user.type(field, 'Half a thought about the supplier')
    onPanelEscape.mockClear()

    await user.keyboard('{Escape}')

    expect(field).toHaveValue('')
    expect(onPanelEscape).not.toHaveBeenCalled()
    expect(transport.createTaskComment).not.toHaveBeenCalled()
  })

  it('lets Escape close the drawer when nothing is written', async () => {
    const user = userEvent.setup()
    const onPanelEscape = vi.fn()
    transport.getTaskComments.mockResolvedValue([])

    renderWithTaskMessages(
      <div onKeyDown={onPanelEscape}>
        <TaskCommentComposer taskId="task-1" />
      </div>
    )

    screen.getByRole('textbox', { name: 'Write a comment, or ask what is missing' }).focus()
    onPanelEscape.mockClear()
    await user.keyboard('{Escape}')

    expect(onPanelEscape).toHaveBeenCalled()
  })
})
