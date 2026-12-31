import { fireEvent, screen, within } from '@testing-library/react'
import { beforeAll, describe, expect, it } from 'vitest'

import { TASK_DRAG_MIME } from '../board-drag'
import { column, dragTransfer, installMenuEnvironment, renderBoard, taskItem } from './fixtures'

beforeAll(() => {
  installMenuEnvironment()
})

function headings(): string[] {
  return screen
    .getAllByRole('heading', { level: 2 })
    .map((heading) => heading.textContent?.trim() ?? '')
}

function card(container: HTMLElement, taskId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-sara-tasks-card="${taskId}"]`)
  if (!element) throw new Error(`No card rendered for ${taskId}`)
  return element
}

describe('the six workflow lanes', () => {
  it('keeps lanes in their own named horizontal scroll region', () => {
    const { container } = renderBoard({ columns: [column('todo', [])] })
    const lanes = screen.getByRole('region', { name: 'Task lanes' })
    expect(lanes).toHaveAttribute('data-sara-tasks-region', 'board-lanes')
    expect(container.querySelectorAll('[data-sara-tasks-column]')).toHaveLength(6)
    /* v4 has no lane-scroll arrows; lanes scroll by swipe, trackpad, the bottom scrollbar, or the
       arrow keys in this focusable region. */
    expect(screen.queryByRole('button', { name: 'Scroll lanes right' })).toBeNull()
  })

  it('renders separate task IDs even when two cards share a title', () => {
    const first = taskItem({ title: 'Same task title', status: 'todo' })
    const second = taskItem({ title: 'Same task title', status: 'todo' })
    const { container } = renderBoard({ columns: [column('todo', [first, second])] })
    expect(card(container, first.id)).toBeInTheDocument()
    expect(card(container, second.id)).toBeInTheDocument()
  })

  it('draws the model’s order, whatever order the caller passed', () => {
    renderBoard({
      columns: [
        column('done', []),
        column('backlog', []),
        column('review', []),
        column('todo', []),
        column('in_progress', []),
      ],
    })

    expect(headings()).toEqual(['Backlog', 'To do', 'In progress', 'Review', 'Done', 'Cancelled'])
  })

  it('draws a lane the caller omitted, empty and without a count', () => {
    renderBoard({ columns: [column('todo', [taskItem()])] })

    expect(headings()).toEqual(['Backlog', 'To do', 'In progress', 'Review', 'Done', 'Cancelled'])

    const backlog = screen.getByRole('region', { name: 'Backlog column' })
    expect(within(backlog).queryByText('Nothing here yet')).not.toBeInTheDocument()
    expect(within(backlog).queryByRole('textbox')).toBeNull()
    fireEvent.click(within(backlog).getByRole('button', { name: 'Expand Backlog column' }))
    expect(
      within(backlog).getByRole('button', { name: 'Add a task to Backlog' })
    ).toBeInTheDocument()
    expect(within(backlog).queryByText('0')).toBeNull()
  })

  it('names every lane as its own region', () => {
    renderBoard({ columns: [column('review', [])] })

    expect(screen.getByRole('region', { name: 'Review column' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'In progress column' })).toBeInTheDocument()
  })
})

describe('the header count', () => {
  it('prints the number, and a plural sentence beside it, when the count is a count', () => {
    renderBoard({ columns: [column('todo', [taskItem(), taskItem()], 2)] })

    const todo = screen.getByRole('region', { name: 'To do column' })
    expect(within(todo).getByText('2')).toBeInTheDocument()
    expect(within(todo).getByText('2 tasks')).toBeInTheDocument()
  })

  it('prints nothing at all when the count is null', () => {
    renderBoard({ columns: [column('todo', [taskItem(), taskItem()], null)] })

    const todo = screen.getByRole('region', { name: 'To do column' })
    /* The loaded page is a sample. Printing its length here is exactly the UI-007 failure. */
    expect(within(todo).queryByText('2')).toBeNull()
    expect(within(todo).queryByText('2 tasks')).toBeNull()
  })
})

describe('the inline composer', () => {
  it('creates on Enter with the lane as the status, and clears the field', () => {
    const { props } = renderBoard({ columns: [column('review', [])] })
    fireEvent.click(screen.getByRole('button', { name: 'Add a task to Review' }))
    const field = screen.getByRole('textbox', { name: 'New task in Review' })

    fireEvent.change(field, { target: { value: '  Draft the offer  ' } })
    fireEvent.keyDown(field, { key: 'Enter' })

    expect(props.onCreateTask).toHaveBeenCalledWith('review', 'Draft the offer')
    expect(screen.queryByRole('textbox', { name: 'New task in Review' })).toBeNull()
  })

  it('creates nothing from a blank draft', () => {
    const { props } = renderBoard({ columns: [column('review', [])] })
    fireEvent.click(screen.getByRole('button', { name: 'Add a task to Review' }))
    const field = screen.getByRole('textbox', { name: 'New task in Review' })

    fireEvent.change(field, { target: { value: '   ' } })
    fireEvent.keyDown(field, { key: 'Enter' })

    expect(props.onCreateTask).not.toHaveBeenCalled()
  })

  it('clears the draft on Escape and creates nothing', () => {
    const { props } = renderBoard({ columns: [column('review', [])] })
    fireEvent.click(screen.getByRole('button', { name: 'Add a task to Review' }))
    const field = screen.getByRole('textbox', { name: 'New task in Review' })

    fireEvent.change(field, { target: { value: 'Never mind' } })
    fireEvent.keyDown(field, { key: 'Escape' })

    expect(screen.queryByRole('textbox', { name: 'New task in Review' })).toBeNull()
    expect(props.onCreateTask).not.toHaveBeenCalled()
  })

  it('opens the quiet add control only when the reader asks, then focuses its field', () => {
    renderBoard({ columns: [column('todo', [])] })
    expect(screen.queryByRole('textbox', { name: 'New task in To do' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add a task to To do' }))
    expect(screen.getByRole('textbox', { name: 'New task in To do' })).toHaveFocus()
  })

  it('focuses the canonical backlog composer for every toolbar New task request', () => {
    const { update } = renderBoard({
      columns: [column('backlog', []), column('todo', [])],
      composerFocusRequest: 0,
    })
    expect(screen.queryByRole('textbox', { name: 'New task in Backlog' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add a task to To do' }))
    const todoField = screen.getByRole('textbox', { name: 'New task in To do' })

    todoField.focus()
    update({ composerFocusRequest: 1 })
    const backlogField = screen.getByRole('textbox', { name: 'New task in Backlog' })
    expect(backlogField).toHaveFocus()

    fireEvent.click(screen.getByRole('button', { name: 'Add a task to To do' }))
    update({ composerFocusRequest: 2 })
    expect(screen.getByRole('textbox', { name: 'New task in Backlog' })).toHaveFocus()
  })

  it('shows the canon’s placeholder without making it the accessible name', () => {
    renderBoard({ columns: [column('todo', [])] })
    fireEvent.click(screen.getByRole('button', { name: 'Add a task to To do' }))
    const field = screen.getByRole('textbox', { name: 'New task in To do' })

    expect(field).toHaveAttribute('placeholder', 'Task title, then Enter')
  })
})

describe('what the board says about itself', () => {
  it('keeps keyboard vocabulary as the move control’s description without printing it', () => {
    const { container } = renderBoard({ columns: [column('todo', [taskItem()])] })

    /* The visible list lives in the toolbar's "Keyboard shortcuts" dialog (decided 2026-10-26). */
    expect(screen.queryByText('Keyboard help')).toBeNull()
    const hint = container.querySelector('[data-sara-tasks-region="board-keyboard-hint"]')
    expect(hint).toHaveTextContent(
      'Move a task without a mouse: focus a card, press M, choose a column with the arrow keys, then press Enter.'
    )
    expect(screen.getByRole('button', { name: /^Move / })).toHaveAttribute(
      'aria-describedby',
      hint?.id
    )
    expect(
      container.querySelectorAll('[data-sara-tasks-region="board-keyboard-hint"]')
    ).toHaveLength(1)
  })

  it('stays silent about exclusions when there are none', () => {
    const { container } = renderBoard({ columns: [column('todo', [])], excludedCount: 0 })

    expect(container.querySelector('[data-sara-tasks-region="board-excluded"]')).toBeNull()
  })

  it('links the compact unlaned count to the list', () => {
    const { container, props } = renderBoard({ columns: [column('todo', [])], excludedCount: 3 })

    expect(screen.getByRole('button', { name: '3 tasks without a column → List' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '3 tasks without a column → List' }))
    expect(props.onShowList).toHaveBeenCalledOnce()

    /* One compact control on every viewport, so it has one accessible name and action. */
    expect(container.querySelectorAll('[data-sara-tasks-region="board-excluded"]')).toHaveLength(1)
  })

  it('keeps the live region mounted before it has anything to say', () => {
    const { container } = renderBoard({ columns: [column('todo', [])] })

    const region = container.querySelector('[data-sara-tasks-region="move-announcer"]')
    expect(region).not.toBeNull()
    expect(region).toHaveAttribute('aria-live', 'polite')
    expect(region).toHaveAttribute('role', 'status')
  })

  it('renders the owner’s sentence when a move has completed', () => {
    const { container } = renderBoard({
      columns: [column('done', [taskItem({ status: 'done' })])],
      moveAnnouncement: 'Draft the offer is now in Done',
    })

    const region = container.querySelector('[data-sara-tasks-region="move-announcer"]')
    expect(region).toHaveTextContent('Draft the offer is now in Done')
    expect(region?.className).toMatch(/visuallyHidden/)
  })

  it('renders a failed move in the same region when the owner supplies one', () => {
    const { container } = renderBoard({
      columns: [column('todo', [taskItem()])],
      moveAnnouncement: 'Draft the offer is now in Done',
      moveFailureAnnouncement: 'Draft the offer could not be moved',
    })

    const region = container.querySelector('[data-sara-tasks-region="move-announcer"]')
    expect(region).toHaveTextContent('Draft the offer could not be moved')
    expect(region?.className).toMatch(/visuallyHidden/)
  })
})

describe('drag, which is the pointer half of the same command', () => {
  it('puts the task id on the drag payload under SARA’s own flavour', () => {
    const moving = taskItem({ status: 'todo' })
    const { container } = renderBoard({ columns: [column('todo', [moving])] })
    const transfer = dragTransfer()

    fireEvent.dragStart(card(container, moving.id), { dataTransfer: transfer })

    expect(transfer.setData).toHaveBeenCalledWith(TASK_DRAG_MIME, moving.id)
    expect(transfer.effectAllowed).toBe('move')
  })

  it('moves the card to the lane it was dropped on, appended', () => {
    const moving = taskItem({ status: 'todo' })
    const { container, props } = renderBoard({
      columns: [column('todo', [moving]), column('review', [taskItem({ status: 'review' })])],
    })
    const transfer = dragTransfer()

    fireEvent.dragStart(card(container, moving.id), { dataTransfer: transfer })
    const review = screen.getByRole('region', { name: 'Review column' })
    fireEvent.drop(review.querySelector('[data-dropzone="lane-body"]')!, {
      dataTransfer: transfer,
    })

    expect(props.onMoveTask).toHaveBeenCalledWith(moving.id, 'review', 1)
  })

  it('moves a card into the empty lane body while keeping quick-add as its empty state', () => {
    const moving = taskItem({ status: 'in_progress' })
    const { container, props } = renderBoard({
      columns: [column('in_progress', [moving]), column('todo', [])],
    })
    const transfer = dragTransfer()

    fireEvent.dragStart(card(container, moving.id), { dataTransfer: transfer })
    const todo = screen.getByRole('region', { name: 'To do column' })
    const body = todo.querySelector('[data-dropzone="lane-body"]')
    expect(body).not.toBeNull()
    expect(within(todo).queryByText('Nothing here yet')).not.toBeInTheDocument()
    expect(within(todo).getByRole('button', { name: 'Add a task to To do' })).toBeVisible()
    const accepted = !fireEvent.dragOver(body!, { dataTransfer: transfer })
    fireEvent.drop(body!, { dataTransfer: transfer })

    expect(accepted).toBe(true)
    expect(props.onMoveTask).toHaveBeenCalledWith(moving.id, 'todo', 0)
  })

  it('drops before the card it was dropped on', () => {
    const moving = taskItem({ status: 'todo' })
    const first = taskItem({ status: 'review' })
    const second = taskItem({ status: 'review' })
    const { container, props } = renderBoard({
      columns: [column('todo', [moving]), column('review', [first, second])],
    })
    const transfer = dragTransfer()

    fireEvent.dragStart(card(container, moving.id), { dataTransfer: transfer })
    fireEvent.drop(card(container, second.id), { dataTransfer: transfer })

    expect(props.onMoveTask).toHaveBeenCalledWith(moving.id, 'review', 1)
  })

  it('ignores a drop that is not carrying one of our cards', () => {
    const { props } = renderBoard({ columns: [column('review', [])] })
    const review = screen.getByRole('region', { name: 'Review column' })

    fireEvent.drop(within(review).getByRole('list'), { dataTransfer: dragTransfer() })

    expect(props.onMoveTask).not.toHaveBeenCalled()
  })

  it('refuses the drop gesture while nothing of ours is in the air', () => {
    renderBoard({ columns: [column('review', [])] })
    const review = screen.getByRole('region', { name: 'Review column' })

    const accepted = !fireEvent.dragOver(within(review).getByRole('list'), {
      dataTransfer: dragTransfer(),
    })

    expect(accepted).toBe(false)
  })
})

describe('the lanes fill the screen', () => {
  function rect(top: number, height: number): DOMRect {
    return {
      x: 0,
      y: top,
      top,
      left: 0,
      right: 390,
      bottom: top + height,
      width: 390,
      height,
      toJSON: () => ({}),
    } as DOMRect
  }

  it('ends the lane scroller where the shell scroll owner ends and takes back the bottom padding', () => {
    const owner = document.createElement('div')
    owner.style.overflowY = 'auto'
    const slot = document.createElement('div')
    slot.style.paddingBlockEnd = '24px'
    owner.appendChild(slot)
    document.body.appendChild(owner)
    Object.defineProperty(owner, 'clientHeight', { configurable: true, value: 700 })
    owner.getBoundingClientRect = () => rect(52, 700)

    renderBoard({ columns: [column('todo', [taskItem()])] }, { container: slot })
    const lanes = screen.getByRole('region', { name: 'Task lanes' })
    lanes.getBoundingClientRect = () => rect(52 + 200, 100)
    fireEvent(window, new Event('resize'))

    /* owner bottom 752 − lanes top 252 = 500: lane bottom = scroll owner bottom (tab bar top). */
    expect(lanes.style.blockSize).toBe('500px')
    expect(lanes).toHaveAttribute('data-sara-tasks-fill')
    /* The board shell's bottom padding is taken back while the lanes fill (no page scroll). */
    expect(slot.style.paddingBlockEnd).toBe('0px')
    owner.remove()
  })

  it('keeps content height when there is no scroll owner', () => {
    renderBoard({ columns: [column('todo', [taskItem()])] })
    const lanes = screen.getByRole('region', { name: 'Task lanes' })
    expect(lanes).not.toHaveAttribute('data-sara-tasks-fill')
    expect(lanes.style.blockSize).toBe('')
  })
})

describe('moving along the board without arrows', () => {
  /* jsdom ships no PointerEvent, so testing-library would build a plain Event without
     `pointerType`/`pointerId`; a minimal one keeps the handler's mouse-only check honest. */
  beforeAll(() => {
    if (typeof window.PointerEvent === 'function') return
    class TestPointerEvent extends MouseEvent {
      readonly pointerId: number
      readonly pointerType: string
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init)
        this.pointerId = init.pointerId ?? 0
        this.pointerType = init.pointerType ?? ''
      }
    }
    Object.defineProperty(window, 'PointerEvent', { configurable: true, value: TestPointerEvent })
  })

  function widen(lanes: HTMLElement) {
    Object.defineProperty(lanes, 'scrollWidth', { configurable: true, value: 1600 })
    Object.defineProperty(lanes, 'clientWidth', { configurable: true, value: 800 })
  }

  it('scrolls the lanes when the empty background is dragged with the mouse', () => {
    renderBoard({ columns: [column('todo', [taskItem()])] })
    const lanes = screen.getByRole('region', { name: 'Task lanes' })
    widen(lanes)
    lanes.scrollLeft = 200
    const body = lanes.querySelector('[data-dropzone="lane-body"]') as HTMLElement

    fireEvent.pointerDown(body, { pointerType: 'mouse', button: 0, pointerId: 1, clientX: 500 })
    fireEvent.pointerMove(lanes, { pointerType: 'mouse', pointerId: 1, clientX: 380 })
    expect(lanes.scrollLeft).toBe(320)
    expect(lanes).toHaveAttribute('data-drag-scrolling')
    fireEvent.pointerUp(lanes, { pointerType: 'mouse', pointerId: 1, clientX: 380 })
    expect(lanes).not.toHaveAttribute('data-drag-scrolling')
  })

  it('leaves a press on a card, a control or touch to them', () => {
    const item = taskItem({ status: 'todo' })
    const { container } = renderBoard({ columns: [column('todo', [item])] })
    const lanes = screen.getByRole('region', { name: 'Task lanes' })
    widen(lanes)
    lanes.scrollLeft = 200

    const taskCard = container.querySelector(`[data-sara-tasks-card="${item.id}"]`) as HTMLElement
    fireEvent.pointerDown(taskCard, { pointerType: 'mouse', button: 0, pointerId: 2, clientX: 500 })
    fireEvent.pointerMove(lanes, { pointerType: 'mouse', pointerId: 2, clientX: 300 })
    const add = screen.getByRole('button', { name: 'Add a task to To do' })
    fireEvent.pointerDown(add, { pointerType: 'mouse', button: 0, pointerId: 3, clientX: 500 })
    fireEvent.pointerMove(lanes, { pointerType: 'mouse', pointerId: 3, clientX: 300 })
    const body = lanes.querySelector('[data-dropzone="lane-body"]') as HTMLElement
    fireEvent.pointerDown(body, { pointerType: 'touch', button: 0, pointerId: 4, clientX: 500 })
    fireEvent.pointerMove(lanes, { pointerType: 'touch', pointerId: 4, clientX: 300 })

    expect(lanes.scrollLeft).toBe(200)
    expect(taskCard).toHaveAttribute('draggable', 'true')
  })

  it('moves focus between lane headings with the arrow keys', () => {
    renderBoard({ columns: [column('todo', [taskItem()]), column('review', [])] })
    const headings = Array.from(
      document.querySelectorAll<HTMLElement>('[data-sara-tasks-column-heading]')
    )
    expect(headings.map((heading) => heading.textContent)).toEqual([
      'Backlog',
      'To do',
      'In progress',
      'Review',
      'Done',
      'Cancelled',
    ])
    expect(headings.every((heading) => heading.tabIndex === 0)).toBe(true)

    headings[1].focus()
    fireEvent.keyDown(headings[1], { key: 'ArrowRight' })
    expect(headings[2]).toHaveFocus()
    fireEvent.keyDown(headings[2], { key: 'ArrowLeft' })
    fireEvent.keyDown(headings[1], { key: 'ArrowLeft' })
    expect(headings[0]).toHaveFocus()
  })
})
