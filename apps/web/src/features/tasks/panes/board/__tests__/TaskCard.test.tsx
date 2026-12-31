import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import styles from '../TaskCard.module.css'
import {
  cardBodyOf as cardBody,
  cardOf as card,
  column,
  dragTransfer,
  installMenuEnvironment,
  renderBoard,
  taskItem,
} from './fixtures'

beforeAll(() => {
  installMenuEnvironment()
})

/** Radix opens a dropdown on ArrowDown/Enter, not on a synthetic click: it listens for pointerdown. */
function openMoveMenu(title: string): void {
  fireEvent.keyDown(screen.getByRole('button', { name: `Move ${title}` }), { key: 'ArrowDown' })
}

describe('what a card shows', () => {
  it('prints the backend’s progress sentence with the backend’s own params', () => {
    const item = taskItem({
      status: 'todo',
      progress: {
        completed: 3,
        total: 7,
        percent: 42.9,
        label_key: 'tasks.progress.completed',
        label_params: { completed: 3, total: 7, percent: 42.9 },
      },
    })
    renderBoard({ columns: [column('todo', [item])] })

    /* The catalogue's sentence, resolved with the published params. Nothing divides 3 by 7 and
       nothing assembles "3/7" — the grammar of that line belongs to the locale. */
    expect(screen.getByText('3 of 7 done')).toBeInTheDocument()
  })

  it('draws no progress line when the task has no steps', () => {
    const item = taskItem({
      status: 'todo',
      progress: {
        completed: 0,
        total: 0,
        percent: 0,
        label_key: 'tasks.progress.completed',
        label_params: { completed: 0, total: 0, percent: 0 },
      },
    })
    const { container } = renderBoard({ columns: [column('todo', [item])] })

    expect(container.querySelector(`.${styles.progress}`)).toBeNull()
  })

  it('takes the due tone from the backend’s labels and never from the date', () => {
    const stale = taskItem({ status: 'todo', due_date: '2020-01-01', label_keys: [] })
    const flagged = taskItem({
      status: 'todo',
      due_date: '2099-01-01',
      label_keys: ['tasks.labels.overdue'],
    })
    const { container } = renderBoard({ columns: [column('todo', [stale, flagged])] })

    /* A date years in the past with no label is *normal*: classification is 1B's, not this pane's,
       and comparing a UTC instant to "today" is a timezone decision no surface may make. */
    expect(card(container, stale.id).querySelector(`.${styles.due}`)).toHaveAttribute(
      'data-tone',
      'normal'
    )
    expect(card(container, flagged.id).querySelector(`.${styles.due}`)).toHaveAttribute(
      'data-tone',
      'overdue'
    )
  })

  it('renders the backend’s labels as chips, in the contract’s order', () => {
    const item = taskItem({
      status: 'todo',
      label_keys: ['tasks.labels.urgent', 'tasks.labels.overdue'],
    })
    const { container } = renderBoard({ columns: [column('todo', [item])] })

    const chips = card(container, item.id).querySelectorAll(`.${styles.chip}`)
    expect(Array.from(chips).map((chip) => chip.textContent)).toEqual(['Overdue', 'Urgent'])
  })

  it('shows the recipient name stored on a waiting task', () => {
    const item = taskItem({ status: 'todo', waiting_for_person_name: 'WEN' })
    renderBoard({ columns: [column('todo', [item])] })

    expect(screen.getByText('Waiting for a reply from WEN')).toBeInTheDocument()
  })

  it('says "Urgent" once on an urgent card, not as a label chip and a priority chip', () => {
    const item = taskItem({
      status: 'todo',
      priority: 'urgent',
      label_keys: ['tasks.labels.urgent', 'tasks.labels.overdue'],
    })
    const { container } = renderBoard({ columns: [column('todo', [item])] })

    expect(within(card(container, item.id)).getAllByText('Urgent')).toHaveLength(1)
    expect(within(card(container, item.id)).getByText('Overdue')).toBeInTheDocument()
  })

  it('says only that the task waits when no person is recorded, without a placeholder', () => {
    const item = taskItem({
      status: 'todo',
      flow: { ownership: { addressed_wait: 'unknown_recipient' } },
    } as never)
    const { container } = renderBoard({ columns: [column('todo', [item])] })

    expect(within(card(container, item.id)).getByText('Waiting')).toBeInTheDocument()
    expect(card(container, item.id)).not.toHaveTextContent('person not recorded')
  })

  it('draws the priority dot as a shape, and says the priority in words', () => {
    const urgent = taskItem({ status: 'todo', priority: 'urgent' })
    const high = taskItem({ status: 'todo', priority: 'high' })
    const medium = taskItem({ status: 'todo', priority: 'medium' })
    const low = taskItem({ status: 'todo', priority: 'low' })
    const { container } = renderBoard({ columns: [column('todo', [urgent, high, medium, low])] })

    expect(card(container, urgent.id).querySelector('[data-mark]')).toHaveAttribute(
      'data-mark',
      'filled'
    )
    expect(card(container, high.id).querySelector('[data-mark]')).toHaveAttribute(
      'data-mark',
      'ring'
    )
    /* Medium and low draw nothing: a card without a dot is a card whose priority is unremarkable,
       and four dots in four shades would destroy that information. */
    expect(card(container, medium.id).querySelector('[data-mark]')).toBeNull()

    expect(within(card(container, urgent.id)).getByText('Urgent')).toBeInTheDocument()
    expect(within(card(container, high.id)).getByText('High')).toBeInTheDocument()
    expect(within(card(container, medium.id)).getByText('Medium')).toBeInTheDocument()
    expect(within(card(container, low.id)).getByText('Low')).toBeInTheDocument()
  })

  it('formats due dates in Vienna time and omits the system hat placeholder', () => {
    const item = taskItem({
      status: 'todo',
      due_date: '2026-10-25T23:30:00.000Z',
      hat: { id: 'system-hat', label: 'kein Hut', is_system: true },
    })
    const { container } = renderBoard({ columns: [column('todo', [item])] })
    const taskCard = card(container, item.id)

    expect(within(taskCard).getByText('26/10/2026')).toBeInTheDocument()
    expect(taskCard).not.toHaveTextContent('kein Hut')
  })

  it('shows the v4 context row — milestone and human ID — and never a repeated board or a UUID', () => {
    const withContext = taskItem({
      status: 'todo',
      milestone_label: 'M3 · Build',
      display_id: 'SKW-28',
      id: '06774168-f4c6-49ae-be37-08abfed68278',
    })
    const plain = taskItem({
      status: 'todo',
      project: { id: 'project-1', label: 'Website relaunch' },
      board: { id: 'board-1', label: 'WP-Comet Leads' },
    })
    const { container } = renderBoard({ columns: [column('todo', [withContext, plain])] })

    const context = card(container, withContext.id).querySelector(`.${styles.context}`)
    expect(context).toHaveTextContent('M3 · Build')
    expect(context).toHaveTextContent('SKW-28')
    expect(context).not.toHaveTextContent('fed68278')
    expect(card(container, withContext.id).querySelector(`[title="${withContext.id}"]`)).toBeNull()

    /* The board, project or company the reader is already on is not printed on every card. */
    expect(card(container, plain.id).querySelector(`.${styles.context}`)).toBeNull()
    expect(card(container, plain.id)).not.toHaveTextContent('Website relaunch')
    expect(card(container, plain.id)).not.toHaveTextContent('WP-Comet Leads')
  })

  it('draws no face at all when there is no assignee', () => {
    const unassigned = taskItem({ status: 'todo', assignee: null })
    const assigned = taskItem({
      status: 'todo',
      assignee: { kind: 'user', id: 'user-1', label: 'Erika Muster', avatar_url: null },
    })
    const { container } = renderBoard({
      columns: [column('todo', [unassigned, assigned])],
    })

    /*
     * The card used to draw an anonymous silhouette in a grey disc here, and the reason that had to
     * go is what the picture claimed. A face with no identity is read as a user the card declined
     * to name — a value that failed to load — rather than as the absence of an assignment. The
     * truthful drawing of "nobody is assigned" is nothing.
     *
     * UI-004 is satisfied rather than waived: it forbids printing an absent relation as a bare id
     * or a broken value, and an omitted slot is neither. The named "Unassigned" placeholder still
     * belongs in the drawer's property list, because that surface is a list of fields where a
     * missing row really would read as a gap. A card is not a list of fields.
     */
    expect(within(card(container, unassigned.id)).queryByText('Unassigned')).toBeNull()
    expect(card(container, unassigned.id).querySelector(`.${styles.avatar}`)).toBeNull()

    /* The other half: a card that does have an assignee still draws them. */
    expect(card(container, assigned.id).querySelector(`.${styles.avatar}`)).toHaveAttribute(
      'title',
      'Erika Muster'
    )
  })
})

describe('opening, selecting and moving one card', () => {
  it('opens the drawer from the card body', () => {
    const item = taskItem({ status: 'todo', title: 'Draft the offer' })
    const { container, props } = renderBoard({ columns: [column('todo', [item])] })

    fireEvent.click(cardBody(container, item.id))

    expect(props.onOpenTask).toHaveBeenCalledWith(item.id)
  })

  it('marks the open card without redrawing it as something else', () => {
    const item = taskItem({ status: 'todo', title: 'Draft the offer' })
    const { container } = renderBoard({ columns: [column('todo', [item])], activeTaskId: item.id })

    expect(cardBody(container, item.id)).toHaveAttribute('aria-current', 'true')
  })

  it('toggles selection from a checkbox that is always in the accessibility tree', () => {
    const title = 'Messraster und Selbsttäuschungs-Check operativ aufsetzen'
    const item = taskItem({ status: 'todo', title })
    const { props } = renderBoard({ columns: [column('todo', [item])] })

    /* The checkbox stays independently named and operable beside the full long title. */
    expect(screen.getByText(title)).toBeVisible()
    const mark = screen.getByRole('checkbox', { name: `Select ${title}` })
    expect(mark).toBeEnabled()
    expect(mark).not.toBeChecked()

    fireEvent.click(mark)
    expect(props.onToggleSelected).toHaveBeenCalledWith(item.id)
    expect(props.onOpenTask).not.toHaveBeenCalled()
  })

  it('keeps the selection mark inside the card, in the quick bar left of the move trigger', () => {
    const title = 'Draft the offer'
    const item = taskItem({ status: 'todo', title })
    const { container } = renderBoard({ columns: [column('todo', [item])] })

    /* v4 782: the quick bar in the top-right corner holds the selection mark, then "…". Nothing of
       the card hangs over its border (decided 2026-10-26). */
    const taskCard = card(container, item.id)
    const controls = taskCard.querySelector(`.${styles.controls}`)
    if (!controls) throw new Error(`Card ${item.id} has no controls`)
    const children = Array.from(controls.children)
    const checkboxIndex = children.findIndex((el) => el.classList.contains(styles.selectMark))
    const triggerIndex = children.findIndex((el) => el.classList.contains(styles.moveTrigger))
    expect(checkboxIndex).toBeGreaterThanOrEqual(0)
    expect(checkboxIndex).toBeLessThan(triggerIndex)
    expect(taskCard.querySelector(`:scope > .${styles.selectMark}`)).toBeNull()
  })

  it('offers selection from the card menu, for touch where the mark waits for selection mode', async () => {
    const item = taskItem({ status: 'todo', title: 'Draft the offer' })
    const { props } = renderBoard({ columns: [column('todo', [item])] })

    openMoveMenu('Draft the offer')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Select' }))
    expect(props.onToggleSelected).toHaveBeenCalledWith(item.id)
  })

  it('draws the completion circle left of the title and moves the task to Done with it', () => {
    const item = taskItem({ status: 'todo', title: 'Draft the offer' })
    const { container, props } = renderBoard({ columns: [column('todo', [item])] })

    fireEvent.click(screen.getByRole('button', { name: 'Mark Draft the offer complete' }))
    expect(props.onMoveTask).toHaveBeenCalledWith(item.id, 'done', undefined)
    expect(card(container, item.id).querySelector(`.${styles.check}`)).not.toBeNull()
  })

  it('shows the selected state on the card once the owner reports it', () => {
    const item = taskItem({ status: 'todo', title: 'Draft the offer' })
    const { container } = renderBoard({
      columns: [column('todo', [item])],
      selectedIds: [item.id],
    })

    expect(screen.getByRole('checkbox', { name: 'Select Draft the offer' })).toBeChecked()
    expect(card(container, item.id)).toHaveAttribute('data-selected')
  })

  it('marks every card as selectable while a selection exists', () => {
    const selected = taskItem({ status: 'todo' })
    const other = taskItem({ status: 'todo' })
    const { container } = renderBoard({
      columns: [column('todo', [selected, other])],
      selectedIds: [selected.id],
    })

    expect(card(container, other.id)).toHaveAttribute('data-selecting')
  })

  it('reports a move in flight on the card and leaves the board operable', () => {
    const moving = taskItem({ status: 'todo', title: 'Draft the offer' })
    const other = taskItem({ status: 'todo' })
    const { container } = renderBoard({
      columns: [column('todo', [moving, other])],
      movingTaskIds: [moving.id],
    })

    expect(card(container, moving.id)).toHaveAttribute('aria-busy', 'true')
    expect(
      within(card(container, moving.id)).getByText('Moving Draft the offer')
    ).toBeInTheDocument()
    expect(card(container, other.id)).not.toHaveAttribute('aria-busy')
    expect(screen.getByRole('button', { name: 'Move Draft the offer' })).toBeEnabled()
  })

  it('keeps moves available while a bulk command runs', () => {
    const item = taskItem({ status: 'todo', title: 'Draft the offer' })
    renderBoard({ columns: [column('todo', [item])], busy: true })

    expect(screen.getByRole('button', { name: 'Move Draft the offer' })).toBeEnabled()
  })
})

describe('the Move menu', () => {
  it('offers every other workflow lane including cancelled', async () => {
    const item = taskItem({ status: 'todo', title: 'Draft the offer' })
    renderBoard({ columns: [column('todo', [item])] })

    openMoveMenu('Draft the offer')

    const menu = await screen.findByRole('menu')
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((entry) => entry.textContent)
      /* The lanes, then — after a separator — selection, the touch door into selection mode. */
    ).toEqual(['Backlog', 'In progress', 'Review', 'Done', 'Cancelled', 'Select'])
  })

  it('issues the same command a drop issues, with no invented position', async () => {
    const item = taskItem({ status: 'todo', title: 'Draft the offer' })
    const { props } = renderBoard({ columns: [column('todo', [item])] })

    openMoveMenu('Draft the offer')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Review' }))

    /* No third argument: a keyboard move has no drop index, and inventing one would claim an order
       the backend has nowhere to store. */
    expect(props.onMoveTask).toHaveBeenCalledWith(item.id, 'review', undefined)
  })

  it('opens from the printed key, and states that key to the machine too', async () => {
    const item = taskItem({ status: 'todo', title: 'Draft the offer' })
    const { container } = renderBoard({ columns: [column('todo', [item])] })

    expect(screen.getByRole('button', { name: 'Move Draft the offer' })).toHaveAttribute(
      'aria-keyshortcuts',
      'm'
    )

    fireEvent.keyDown(card(container, item.id), { key: 'm' })

    expect(await screen.findByRole('menu')).toBeVisible()
  })

  it('leaves the key alone while the reader is typing a new task title', async () => {
    const item = taskItem({ status: 'todo' })
    renderBoard({ columns: [column('todo', [item])] })

    fireEvent.click(screen.getByRole('button', { name: 'Add a task to To do' }))
    const field = screen.getByRole('textbox', { name: 'New task in To do' })
    fireEvent.keyDown(field, { key: 'm' })

    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  })
})

describe('the drag ghost', () => {
  it('drags an undimmed copy of the card face, not the card with its dimmed frame', async () => {
    const item = taskItem({ status: 'todo', title: 'Draft the offer' })
    const { container, props } = renderBoard({ columns: [column('todo', [item])] })
    const transfer = { ...dragTransfer(), setDragImage: vi.fn() }

    fireEvent.dragStart(card(container, item.id), { dataTransfer: transfer })

    expect(transfer.setDragImage).toHaveBeenCalledTimes(1)
    const ghost = transfer.setDragImage.mock.calls[0][0] as HTMLElement
    expect(ghost.className).toContain(styles.dragGhost)
    expect(ghost.querySelector(`.${styles.body}`)).toHaveTextContent('Draft the offer')
    expect(ghost.closest('[data-dragging]')).toBeNull()
    /* The board hears about the drag one task later, so the snapshot never sees the dimmed card. */
    expect(props.onMoveTask).not.toHaveBeenCalled()
    await waitFor(() => expect(document.body.contains(ghost)).toBe(false))
    await waitFor(() => expect(card(container, item.id)).toHaveAttribute('data-dragging'))
  })
})
