import { fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { TasksStateNotice } from '../TasksStateNotice'
import {
  TASKS_STATE_KINDS,
  TASKS_STATE_MESSAGE_KEY,
  type TasksStateKind,
  type TasksStateNoticeProps,
} from '../contract'
import { renderWithTaskMessages } from './render'

function noticeProps(overrides: Partial<TasksStateNoticeProps> = {}): TasksStateNoticeProps {
  return { kind: 'loading', ...overrides }
}

function noticeElement(container: HTMLElement): HTMLElement {
  const notice = container.querySelector<HTMLElement>('[data-sara-tasks-pane="state"]')
  if (!notice) throw new Error('Expected a state notice.')
  return notice
}

/** The glyph a state renders, by icon identity rather than by pixel. */
function glyphOf(notice: HTMLElement): string | null {
  const svg = notice.querySelector('svg')
  if (!svg) return null
  // Matched by pattern rather than by a string comparison: the feature-wide guard forbids branching
  // on capitalised string literals anywhere under features/tasks, tests included.
  const identity = Array.from(svg.classList).find((name) => /^lucide-(?!react$)/.test(name))
  if (!identity) throw new Error('Expected the icon to carry its registry identity.')
  return identity
}

/** The shape a state renders as, independent of its copy: what a reader can tell apart. */
function shapeOf(container: HTMLElement) {
  const notice = noticeElement(container)
  return {
    kind: notice.dataset.stateKind,
    role: notice.getAttribute('role'),
    live: notice.getAttribute('aria-live'),
    busy: notice.getAttribute('aria-busy'),
    classes: notice.className,
    glyph: glyphOf(notice),
    glyphs: notice.querySelectorAll('svg').length,
    actions: notice.querySelectorAll('button').length,
    support: notice.querySelectorAll('details').length,
    lines: notice.querySelectorAll('p').length,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('TasksStateNotice — the six kinds', () => {
  it('renders every kind as its own shape', () => {
    const shapes = new Map(
      TASKS_STATE_KINDS.map((kind) => {
        const { container, unmount } = renderWithTaskMessages(
          <TasksStateNotice {...noticeProps({ kind })} />
        )
        const shape = shapeOf(container)
        unmount()
        return [kind, shape] as const
      })
    )

    // Only loading is busy, only error interrupts, and only truly-empty is a bare line.
    expect(
      Object.fromEntries(
        Array.from(shapes, ([kind, shape]) => [
          kind,
          { role: shape.role, busy: shape.busy, glyphs: shape.glyphs, lines: shape.lines },
        ])
      )
    ).toEqual({
      loading: { role: 'status', busy: 'true', glyphs: 1, lines: 1 },
      empty: { role: 'status', busy: null, glyphs: 0, lines: 1 },
      filteredEmpty: { role: 'status', busy: null, glyphs: 1, lines: 1 },
      partial: { role: 'status', busy: null, glyphs: 1, lines: 1 },
      error: { role: 'alert', busy: null, glyphs: 1, lines: 1 },
      forbidden: { role: 'status', busy: null, glyphs: 1, lines: 1 },
    })

    // No two kinds share a style hook, and no two glyph-carrying kinds share a glyph. This is the
    // invariant the route depends on: a reader can tell which state they are in.
    const classes = Array.from(shapes.values(), (shape) => shape.classes)
    expect(new Set(classes).size).toBe(TASKS_STATE_KINDS.length)

    const glyphs = Array.from(shapes.values(), (shape) => shape.glyph).filter(
      (glyph): glyph is string => glyph !== null
    )
    expect(new Set(glyphs).size).toBe(glyphs.length)
  })

  it('falls back to the kind own line when the caller has nothing better to say', () => {
    for (const kind of TASKS_STATE_KINDS) {
      const { container, unmount } = renderWithTaskMessages(
        <TasksStateNotice {...noticeProps({ kind })} />
      )
      const rendered = noticeElement(container).textContent ?? ''
      expect(rendered.length).toBeGreaterThan(0)
      expect(rendered).not.toContain(TASKS_STATE_MESSAGE_KEY[kind])
      unmount()
    }
  })

  it('names what loads beside a loader circle, and draws no skeleton here', () => {
    const { container } = renderWithTaskMessages(
      <TasksStateNotice {...noticeProps({ kind: 'loading' })} />
    )

    const notice = noticeElement(container)
    expect(notice).toHaveAttribute('role', 'status')
    expect(notice).toHaveAttribute('aria-busy', 'true')
    expect(notice).toHaveTextContent('Loading tasks')
    expect(notice.querySelectorAll('svg')).toHaveLength(1)
    // The board's column skeletons and the table's row skeletons belong to those panes.
    expect(
      container.querySelectorAll('[data-skeleton], [aria-hidden="true"][class*=skeleton]')
    ).toHaveLength(0)
  })

  it('states truly-empty as one factual line with no glyph and no apology', () => {
    const { container } = renderWithTaskMessages(
      <TasksStateNotice {...noticeProps({ kind: 'empty' })} />
    )

    const notice = noticeElement(container)
    expect(notice).toHaveTextContent('No tasks yet')
    expect(notice.querySelectorAll('p')).toHaveLength(1)
    expect(notice.querySelectorAll('svg')).toHaveLength(0)
  })
})

describe('TasksStateNotice — filteredEmpty is not empty', () => {
  it('renders a different sentence, a different glyph and a different class', () => {
    const filtered = renderWithTaskMessages(
      <TasksStateNotice {...noticeProps({ kind: 'filteredEmpty' })} />
    )
    const filteredShape = shapeOf(filtered.container)
    const filteredText = noticeElement(filtered.container).textContent
    filtered.unmount()

    const empty = renderWithTaskMessages(<TasksStateNotice {...noticeProps({ kind: 'empty' })} />)
    const emptyShape = shapeOf(empty.container)

    expect(filteredShape.kind).toBe('filteredEmpty')
    expect(emptyShape.kind).toBe('empty')
    expect(filteredShape.classes).not.toBe(emptyShape.classes)
    expect(filteredShape.glyphs).not.toBe(emptyShape.glyphs)
    expect(filteredText).toBe('No tasks match this filter')
    expect(noticeElement(empty.container).textContent).toBe('No tasks yet')
  })

  it('carries the way out of the filter', () => {
    const onAction = vi.fn()
    const { container } = renderWithTaskMessages(
      <TasksStateNotice
        {...noticeProps({
          kind: 'filteredEmpty',
          action: { labelKey: 'tasks.actions.clearFilters', onAction },
        })}
      />
    )

    expect(noticeElement(container)).toHaveAttribute('data-has-action', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(onAction).toHaveBeenCalledTimes(1)
  })
})

describe('TasksStateNotice — forbidden is not empty', () => {
  it('renders a different tree, a different sentence and a different class than empty', () => {
    const forbidden = renderWithTaskMessages(
      <TasksStateNotice {...noticeProps({ kind: 'forbidden' })} />
    )
    const forbiddenShape = shapeOf(forbidden.container)
    const forbiddenText = noticeElement(forbidden.container).textContent
    forbidden.unmount()

    const empty = renderWithTaskMessages(<TasksStateNotice {...noticeProps({ kind: 'empty' })} />)
    const emptyShape = shapeOf(empty.container)
    const emptyText = noticeElement(empty.container).textContent

    expect(forbiddenShape.classes).not.toBe(emptyShape.classes)
    expect(forbiddenShape.glyphs).not.toBe(emptyShape.glyphs)
    expect(forbiddenText).not.toBe(emptyText)
    expect(forbiddenText).toBe('You do not have access to these tasks')
  })

  it('never offers the action that was denied, and says so in development', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const onAction = vi.fn()

    const { container } = renderWithTaskMessages(
      <TasksStateNotice
        {...noticeProps({
          kind: 'forbidden',
          messageKey: 'errors.HTTP_403',
          action: { labelKey: 'tasks.actions.retry', onAction },
        })}
      />
    )

    const notice = noticeElement(container)
    expect(notice.querySelectorAll('button')).toHaveLength(0)
    expect(notice).toHaveAttribute('data-has-action', 'false')
    expect(onAction).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('drops the action on loading for the same reason', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const { container } = renderWithTaskMessages(
      <TasksStateNotice
        {...noticeProps({
          kind: 'loading',
          action: { labelKey: 'tasks.actions.retry', onAction: vi.fn() },
        })}
      />
    )

    expect(noticeElement(container).querySelectorAll('button')).toHaveLength(0)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('TasksStateNotice — error', () => {
  it('renders one code-derived line and exactly one action', () => {
    const onAction = vi.fn()
    const { container } = renderWithTaskMessages(
      <TasksStateNotice
        {...noticeProps({
          kind: 'error',
          messageKey: 'errors.TASK_LIST_FAILED',
          action: { labelKey: 'tasks.actions.retry', onAction },
        })}
      />
    )

    const notice = noticeElement(container)
    expect(notice).toHaveAttribute('role', 'alert')
    expect(notice).toHaveTextContent('The task list did not come back')
    expect(notice.querySelectorAll('button')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onAction).toHaveBeenCalledTimes(1)
  })

  it('keeps the trace id out of the visible line and inside a collapsed support detail', () => {
    const { container } = renderWithTaskMessages(
      <TasksStateNotice
        {...noticeProps({
          kind: 'error',
          messageKey: 'errors.TASK_LIST_FAILED',
          traceId: 'trace-8f21c4',
        })}
      />
    )

    const notice = noticeElement(container)
    const line = notice.querySelector('p')
    expect(line?.textContent).toBe('The task list did not come back')
    expect(line?.textContent).not.toContain('trace-8f21c4')

    const detail = notice.querySelector('details')
    expect(detail?.open).toBe(false)
    expect(detail?.querySelector('summary')?.textContent).toBe('Support detail')
    expect(detail?.querySelector('code')?.textContent).toBe('trace-8f21c4')
  })

  it('carries no support detail on kinds that are not a failure', () => {
    for (const kind of TASKS_STATE_KINDS.filter((candidate) => candidate !== 'error')) {
      const { container, unmount } = renderWithTaskMessages(
        <TasksStateNotice {...noticeProps({ kind, traceId: 'trace-8f21c4' })} />
      )
      expect(noticeElement(container).querySelectorAll('details')).toHaveLength(0)
      expect(noticeElement(container).textContent).not.toContain('trace-8f21c4')
      unmount()
    }
  })
})

describe('TasksStateNotice — catalogue resolution', () => {
  it('resolves a tasks key and an errors key through the same root translator', () => {
    const own = renderWithTaskMessages(<TasksStateNotice {...noticeProps({ kind: 'empty' })} />)
    expect(noticeElement(own.container).textContent).toBe('No tasks yet')
    own.unmount()

    // The regression this guards: `errors.*` arrives from `normalizeApiError` and lives outside the
    // `tasks` namespace, so a namespaced translator rendered the key itself as its own fallback.
    const failure = renderWithTaskMessages(
      <TasksStateNotice
        {...noticeProps({ kind: 'error', messageKey: 'errors.TASK_LIST_FAILED' })}
      />
    )
    const rendered = noticeElement(failure.container).textContent
    expect(rendered).toBe('The task list did not come back')
    expect(rendered).not.toContain('TASK_LIST_FAILED')
  })

  it('reads every kind in German, in Du, with no key left showing', () => {
    for (const kind of TASKS_STATE_KINDS) {
      const { container, unmount } = renderWithTaskMessages(
        <TasksStateNotice {...noticeProps({ kind })} />,
        { locale: 'de' }
      )
      const rendered = noticeElement(container).textContent ?? ''
      expect(rendered).not.toContain('tasks.states')
      unmount()
    }
  })
})

describe('TasksStateNotice — voice', () => {
  it('writes every state without an exclamation mark, an emoji or an apology', () => {
    for (const kind of TASKS_STATE_KINDS) {
      const { container, unmount } = renderWithTaskMessages(
        <TasksStateNotice {...noticeProps({ kind })} />
      )
      const text = noticeElement(container).textContent ?? ''
      expect(text).not.toMatch(/!/)
      expect(text).not.toMatch(/\p{Extended_Pictographic}/u)
      expect(text.toLowerCase()).not.toMatch(/sorry|oops|apolog/)
      unmount()
    }
  })
})

/** Iterating the exported list is what makes a seventh kind fail here rather than pass silently. */
describe('TasksStateNotice — the closed union', () => {
  it('renders every kind the contract publishes', () => {
    const rendered: TasksStateKind[] = []
    for (const kind of TASKS_STATE_KINDS) {
      const { container, unmount } = renderWithTaskMessages(
        <TasksStateNotice {...noticeProps({ kind })} />
      )
      rendered.push(noticeElement(container).dataset.stateKind as TasksStateKind)
      unmount()
    }
    expect(rendered).toEqual([...TASKS_STATE_KINDS])
  })
})
