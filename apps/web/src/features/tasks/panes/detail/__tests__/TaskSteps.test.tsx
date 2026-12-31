/**
 * The Steps section as a reader meets it: a count that came from the backend, four rows that toggle,
 * a field that adds one, and a removal that asks first.
 *
 * The data hook is mocked and the component is real. The hook has its own test that drives the
 * transport; what is under test here is the section's behaviour and its accessible surface, and a
 * component test that also owned the plumbing would fail for two unrelated reasons.
 */

import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { TaskStepsState } from '../../../data/use-task-subtasks'
import type { TaskStepView } from '../../../model/subtasks'
import { TaskSteps } from '../TaskSteps'
import styles from '../TaskSteps.module.css'
import { detailView, renderWithTaskMessages } from './render'

const useTaskStepsMock = vi.hoisted(() => vi.fn())

vi.mock('../../../data/use-task-subtasks', () => ({ useTaskSteps: useTaskStepsMock }))

const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const STEPS: readonly TaskStepView[] = [
  { id: 'step-1', title: 'Call the supplier', done: false },
  { id: 'step-2', title: 'File the signed contract', done: true },
]

beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
})

function stepsState(overrides: Partial<TaskStepsState> = {}): TaskStepsState {
  return {
    steps: STEPS,
    loading: false,
    loadFailure: null,
    failure: null,
    busy: false,
    addStep: vi.fn(),
    toggleStep: vi.fn(),
    removeStep: vi.fn(),
    retry: vi.fn(),
    ...overrides,
  }
}

function renderSteps(overrides: Partial<TaskStepsState> = {}, progress = detailView().progress) {
  const state = stepsState(overrides)
  useTaskStepsMock.mockReturnValue(state)
  renderWithTaskMessages(<TaskSteps progress={progress} taskId={TASK_ID} />)
  return state
}

beforeEach(() => {
  useTaskStepsMock.mockReset()
})

describe('TaskSteps — the section the canon draws', () => {
  it('heads the section and prints the backend’s count beside it', () => {
    renderSteps()

    const section = screen.getByRole('region', { name: 'Checklist' })
    // The fixture's projection is 3 of 7. Nothing here divides two and seven.
    expect(section).toHaveTextContent('3 of 7 done')
  })

  it('says there are none rather than drawing an empty list', () => {
    renderSteps({ steps: [] })

    expect(screen.getByText('No checklist items yet')).toBeInTheDocument()
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
  })

  it('states that it is loading, and offers nothing to press while it is', () => {
    renderSteps({ loading: true, steps: [] })

    // A live region rather than a silent gap: a reader who cannot see the section is told it is busy.
    expect(screen.getByRole('status')).toHaveTextContent('Loading checklist')
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('states a failed read, names the backend’s reason, and offers the retry', async () => {
    const user = userEvent.setup()
    const state = renderSteps({
      loadFailure: { messageKey: 'errors.HTTP_403', params: {}, retryable: false },
      steps: [],
    })

    /* The section's own heading stays: a reader who sees one failure line in a drawer of five
       sections has to be told which of them did not answer. */
    expect(screen.getByRole('heading', { name: 'Checklist' })).toBeInTheDocument()

    const notice = screen.getByRole('status')
    expect(notice).toHaveTextContent('Checklist could not be loaded')
    // The reason is the backend's, carried through the envelope — not a generic sentence.
    expect(notice).toHaveTextContent(
      'This is not available to you — the workspace decides who can open it'
    )
    // A read the section could not make is not the reader's own lost edit, so it is not assertive.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(state.retry).toHaveBeenCalledOnce()
  })

  it('does not print backend zero progress as task metadata', () => {
    const zeroProgress = detailView({
      progress: {
        completed: 0,
        total: 0,
        percent: 0,
        label_key: 'tasks.progress.completed',
        label_params: { completed: 0, total: 0, percent: 0 },
      },
    }).progress

    renderSteps({ steps: [] }, zeroProgress)

    expect(screen.getByRole('heading', { name: 'Checklist' })).toBeInTheDocument()
    expect(screen.queryByText('0 of 0 done')).not.toBeInTheDocument()
  })

  it('reads the same failure in German', () => {
    useTaskStepsMock.mockReturnValue(
      stepsState({
        loadFailure: { messageKey: 'errors.HTTP_500', params: {}, retryable: true },
        steps: [],
      })
    )
    renderWithTaskMessages(<TaskSteps progress={detailView().progress} taskId={TASK_ID} />, {
      locale: 'de',
    })

    expect(screen.getByRole('status')).toHaveTextContent(
      'Die Anfrage ist auf dem Server fehlgeschlagen — ein erneuter Versuch ist unbedenklich'
    )
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument()
  })
})

describe('TaskSteps — toggling one step', () => {
  it('is a checkbox per step, named for the move it makes', () => {
    renderSteps()

    expect(screen.getByRole('checkbox', { name: 'Mark Call the supplier as done' })).not.toBeChecked()
    expect(
      screen.getByRole('checkbox', { name: 'Mark File the signed contract as not done' })
    ).toBeChecked()
  })

  it('strikes a finished step through rather than hiding it', () => {
    renderSteps()

    expect(screen.getByText('File the signed contract')).toHaveAttribute('data-done', 'true')
    expect(screen.getByText('File the signed contract').className).toContain(styles.stepTitle)
  })

  it('hands the step back to the hook when pressed', async () => {
    const user = userEvent.setup()
    const state = renderSteps()

    await user.click(screen.getByRole('checkbox', { name: 'Mark Call the supplier as done' }))

    expect(state.toggleStep).toHaveBeenCalledWith(STEPS[0])
  })

  it('ticks once from the sentence, and from the keyboard with Enter and Space', async () => {
    const user = userEvent.setup()
    const state = renderSteps()

    await user.click(screen.getByText('Call the supplier'))
    expect(state.toggleStep).toHaveBeenCalledTimes(1)

    screen.getByRole('checkbox', { name: 'Mark Call the supplier as done' }).focus()
    await user.keyboard('{Enter}')
    await user.keyboard(' ')
    expect(state.toggleStep).toHaveBeenCalledTimes(3)
  })

  it('presses nothing while a command is in flight', async () => {
    renderSteps({ busy: true })

    expect(screen.getByRole('checkbox', { name: 'Mark Call the supplier as done' })).toBeDisabled()
  })
})

describe('TaskSteps — adding a step', () => {
  it('shows the inline field only after the labelled add control is tapped', async () => {
    const user = userEvent.setup()
    renderSteps({ steps: [] })

    expect(screen.queryByRole('textbox', { name: 'Add item' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Add item' }))
    expect(screen.getByRole('textbox', { name: 'Add item' })).toBeInTheDocument()
  })

  it('adds the trimmed title on Enter and empties the field', async () => {
    const user = userEvent.setup()
    const state = renderSteps()

    await user.click(screen.getByRole('button', { name: 'Add item' }))
    const field = screen.getByLabelText('Add item')
    await user.type(field, '  Book the courier  {Enter}')

    expect(state.addStep).toHaveBeenCalledWith('Book the courier')
    expect(field).toHaveValue('')
  })

  it('adds nothing on Enter when the field holds only spaces', async () => {
    const user = userEvent.setup()
    const state = renderSteps()

    await user.click(screen.getByRole('button', { name: 'Add item' }))
    await user.type(screen.getByLabelText('Add item'), '   {Enter}')

    expect(state.addStep).not.toHaveBeenCalled()
  })

  it('drops the draft on Escape and adds nothing', async () => {
    const user = userEvent.setup()
    const state = renderSteps()

    await user.click(screen.getByRole('button', { name: 'Add item' }))
    const field = screen.getByLabelText('Add item')
    await user.type(field, 'Book the courier{Escape}')

    expect(screen.queryByRole('textbox', { name: 'Add item' })).not.toBeInTheDocument()
    expect(state.addStep).not.toHaveBeenCalled()
  })

  it('is disabled while a command is in flight', () => {
    renderSteps({ busy: true })

    expect(screen.getByRole('button', { name: 'Add item' })).toBeDisabled()
  })
})

describe('TaskSteps — removing a step', () => {
  it('asks first, and names the verb, the step and the consequence', async () => {
    const user = userEvent.setup()
    const state = renderSteps()

    await user.click(screen.getByRole('button', { name: 'Remove Call the supplier' }))

    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByText('Remove this step')).toBeInTheDocument()
    expect(within(dialog).getByText('Remove')).toBeInTheDocument()
    expect(within(dialog).getByText('Call the supplier')).toBeInTheDocument()
    expect(
      within(dialog).getByText('It leaves this task, and nothing in SARA brings it back')
    ).toBeInTheDocument()
    expect(state.removeStep).not.toHaveBeenCalled()
  })

  it('removes the step once the reader confirms', async () => {
    const user = userEvent.setup()
    const state = renderSteps()

    await user.click(screen.getByRole('button', { name: 'Remove Call the supplier' }))
    await user.click(screen.getByRole('button', { name: 'Remove it' }))

    expect(state.removeStep).toHaveBeenCalledWith(STEPS[0])
  })

  it('keeps the step when the reader backs out', async () => {
    const user = userEvent.setup()
    const state = renderSteps()

    await user.click(screen.getByRole('button', { name: 'Remove Call the supplier' }))
    await user.click(screen.getByRole('button', { name: 'Keep it' }))

    expect(state.removeStep).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })
})

describe('TaskSteps — a command that did not happen', () => {
  it('states it where the edit was made', () => {
    renderSteps({
      failure: { messageKey: 'errors.TASK_UPDATE_FORBIDDEN', params: {}, retryable: false },
    })

    expect(screen.getByRole('alert')).toHaveTextContent(
      'This task belongs to someone else in the workspace'
    )
  })
})

describe('TaskSteps — Escape belongs to the nearest thing', () => {
  /**
   * The drawer closes on Escape, and the step field used to clear its draft *and* let the event
   * through, so one keypress did both: the reader lost the sentence they were typing and the task
   * they were typing it in. The title editor's rule is the right one and this is now the same rule.
   */
  it('closes the inline composer and keeps Escape away from the drawer', async () => {
    const user = userEvent.setup()
    const onPanelEscape = vi.fn()
    const state = stepsState()
    useTaskStepsMock.mockReturnValue(state)

    renderWithTaskMessages(
      <div onKeyDown={onPanelEscape}>
        <TaskSteps progress={detailView().progress} taskId={TASK_ID} />
      </div>
    )

    await user.click(screen.getByRole('button', { name: 'Add item' }))
    const field = screen.getByRole('textbox', { name: 'Add item' })
    await user.type(field, 'Draft the reply')
    onPanelEscape.mockClear()

    await user.keyboard('{Escape}')

    expect(screen.queryByRole('textbox', { name: 'Add item' })).not.toBeInTheDocument()
    // The drawer never heard it, so it is still open.
    expect(onPanelEscape).not.toHaveBeenCalled()
    expect(state.addStep).not.toHaveBeenCalled()
  })

  it('closes an empty composer before the drawer can receive Escape', async () => {
    const user = userEvent.setup()
    const onPanelEscape = vi.fn()
    useTaskStepsMock.mockReturnValue(stepsState())

    renderWithTaskMessages(
      <div onKeyDown={onPanelEscape}>
        <TaskSteps progress={detailView().progress} taskId={TASK_ID} />
      </div>
    )

    await user.click(screen.getByRole('button', { name: 'Add item' }))
    expect(screen.getByRole('textbox', { name: 'Add item' })).toHaveFocus()
    onPanelEscape.mockClear()
    await user.keyboard('{Escape}')

    expect(onPanelEscape).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: 'Add item' })).not.toBeInTheDocument()
  })
})
