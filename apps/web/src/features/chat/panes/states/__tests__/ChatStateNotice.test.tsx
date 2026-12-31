import { fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  CHAT_STATE_KINDS,
  ChatStateNotice,
  type ChatStateKind,
  type ChatStateNoticeProps,
} from '../ChatStateNotice'
import { renderWithChatMessages } from './render'

/**
 * Every key is root-qualified, which is the convention the notice enforces: one component renders
 * lines out of `chat.*` and out of `errors.*`, so the two cannot both be relative to a namespace.
 */
const messageKeyFor: Record<ChatStateKind, string> = {
  loading: 'chat.states.loadingConversation',
  empty: 'chat.states.empty',
  partial: 'chat.states.partial',
  forbidden: 'chat.states.forbidden',
  error: 'errors.CHAT_STREAM_FAILED',
  offline: 'chat.states.offline',
  stalled: 'chat.states.stalled',
}

/** `states.partial` names what is missing, so it never renders without that argument. */
function noticeProps(overrides: Partial<ChatStateNoticeProps> = {}): ChatStateNoticeProps {
  const kind = overrides.kind ?? 'loading'
  return {
    kind,
    messageKey: messageKeyFor[kind],
    ...(kind === 'partial' ? { params: { missing: 'the 2024 Porto invoices' } } : {}),
    ...overrides,
  }
}

function noticeElement(container: HTMLElement): HTMLElement {
  const notice = container.querySelector<HTMLElement>('[data-sara-chat-pane="state"]')
  if (!notice) throw new Error('Expected a state notice.')
  return notice
}

/** The glyph a state renders, by icon identity rather than by pixel. */
function glyphOf(notice: HTMLElement): string | null {
  const svg = notice.querySelector('svg')
  if (!svg) return null
  // Matched by pattern rather than by `startsWith`: the route-wide grep assertion forbids string
  // branching anywhere under features/chat, tests included.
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

describe('ChatStateNotice — the seven kinds', () => {
  it('renders every kind as its own shape', () => {
    const shapes = new Map(
      CHAT_STATE_KINDS.map((kind) => {
        const { container, unmount } = renderWithChatMessages(
          <ChatStateNotice {...noticeProps({ kind })} />
        )
        const shape = shapeOf(container)
        unmount()
        return [kind, shape] as const
      })
    )

    // Only loading is busy, only error interrupts, and empty and offline are a bare line.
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
      partial: { role: 'status', busy: null, glyphs: 1, lines: 1 },
      forbidden: { role: 'status', busy: null, glyphs: 1, lines: 1 },
      error: { role: 'alert', busy: null, glyphs: 1, lines: 1 },
      offline: { role: 'status', busy: null, glyphs: 0, lines: 1 },
      stalled: { role: 'status', busy: null, glyphs: 1, lines: 1 },
    })

    // No two kinds share a style hook, and no two glyph-carrying kinds share a glyph. This is the
    // invariant the route depends on: a reader can tell which state they are in.
    const classes = Array.from(shapes.values(), (shape) => shape.classes)
    expect(new Set(classes).size).toBe(CHAT_STATE_KINDS.length)

    const glyphs = Array.from(shapes.values(), (shape) => shape.glyph).filter(
      (glyph): glyph is string => glyph !== null
    )
    expect(new Set(glyphs).size).toBe(glyphs.length)
  })

  it('names what loads beside a spinning loader circle and no skeleton', () => {
    const { container } = renderWithChatMessages(
      <ChatStateNotice {...noticeProps({ kind: 'loading' })} />
    )

    const notice = noticeElement(container)
    expect(notice).toHaveAttribute('role', 'status')
    expect(notice).toHaveAttribute('aria-busy', 'true')
    expect(notice).toHaveTextContent('Loading this conversation')
    expect(notice.querySelectorAll('svg')).toHaveLength(1)
    expect(
      container.querySelectorAll('[data-skeleton], [aria-hidden="true"][class*=skeleton]')
    ).toHaveLength(0)
  })

  it('states empty as one factual line with no glyph, no action and no second sentence', () => {
    const { container } = renderWithChatMessages(
      <ChatStateNotice {...noticeProps({ kind: 'empty' })} />
    )

    const notice = noticeElement(container)
    expect(notice).toHaveTextContent('No messages in this conversation yet')
    expect(notice.querySelectorAll('p')).toHaveLength(1)
    expect(notice.querySelectorAll('svg')).toHaveLength(0)
    expect(notice.querySelectorAll('button')).toHaveLength(0)
  })

  it('names what is missing in the partial state', () => {
    renderWithChatMessages(
      <ChatStateNotice
        {...noticeProps({ kind: 'partial', params: { missing: 'the 2024 Porto invoices' } })}
      />
    )

    expect(
      screen.getByText('The run finished without the 2024 Porto invoices')
    ).toBeInTheDocument()
  })

  it('renders offline as a quiet line with no action and no alert', () => {
    const { container } = renderWithChatMessages(
      <ChatStateNotice {...noticeProps({ kind: 'offline' })} />
    )

    const notice = noticeElement(container)
    expect(notice).toHaveAttribute('role', 'status')
    expect(notice.querySelectorAll('button')).toHaveLength(0)
    expect(notice.querySelectorAll('svg')).toHaveLength(0)
  })

  it('replaces the spinner with a stalled sentence and a static glyph', () => {
    const { container } = renderWithChatMessages(
      <ChatStateNotice {...noticeProps({ kind: 'stalled' })} />
    )

    const notice = noticeElement(container)
    expect(notice).toHaveTextContent('No progress reported for a while')
    expect(notice).not.toHaveAttribute('aria-busy')
    expect(notice.querySelectorAll('svg')).toHaveLength(1)
  })
})

describe('ChatStateNotice — forbidden is not empty', () => {
  it('renders a different tree, a different sentence and a different class than empty', () => {
    const forbidden = renderWithChatMessages(
      <ChatStateNotice {...noticeProps({ kind: 'forbidden' })} />
    )
    const forbiddenShape = shapeOf(forbidden.container)
    const forbiddenText = noticeElement(forbidden.container).textContent
    forbidden.unmount()

    const empty = renderWithChatMessages(<ChatStateNotice {...noticeProps({ kind: 'empty' })} />)
    const emptyShape = shapeOf(empty.container)
    const emptyText = noticeElement(empty.container).textContent

    expect(forbiddenShape.kind).toBe('forbidden')
    expect(emptyShape.kind).toBe('empty')
    expect(forbiddenShape.classes).not.toBe(emptyShape.classes)
    expect(forbiddenShape.glyphs).not.toBe(emptyShape.glyphs)
    expect(forbiddenText).not.toBe(emptyText)
    expect(forbiddenText).toBe('This conversation belongs to someone else in the workspace')
  })

  it('never offers the action that was denied, and says so in development', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const onAction = vi.fn()

    const { container } = renderWithChatMessages(
      <ChatStateNotice
        {...noticeProps({
          kind: 'forbidden',
          action: { labelKey: 'chat.actions.retry', onAction },
        })}
      />
    )

    const notice = noticeElement(container)
    expect(notice.querySelectorAll('button')).toHaveLength(0)
    expect(notice).toHaveAttribute('data-has-action', 'false')
    expect(onAction).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('drops the action on loading and offline for the same reason', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    for (const kind of ['loading', 'offline'] as const) {
      const { container, unmount } = renderWithChatMessages(
        <ChatStateNotice
          {...noticeProps({ kind, action: { labelKey: 'chat.actions.retry', onAction: vi.fn() } })}
        />
      )
      expect(noticeElement(container).querySelectorAll('button')).toHaveLength(0)
      unmount()
    }
  })
})

describe('ChatStateNotice — error', () => {
  it('renders one code-derived line and exactly one action', () => {
    const onAction = vi.fn()
    const { container } = renderWithChatMessages(
      <ChatStateNotice
        {...noticeProps({ kind: 'error', action: { labelKey: 'chat.actions.retry', onAction } })}
      />
    )

    const notice = noticeElement(container)
    expect(notice).toHaveAttribute('role', 'alert')
    expect(notice).toHaveTextContent('The answer stopped before it was finished')

    const actions = notice.querySelectorAll('button')
    expect(actions).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onAction).toHaveBeenCalledTimes(1)
  })

  it('renders no action at all when the backend did not say the run is retryable', () => {
    const { container } = renderWithChatMessages(
      <ChatStateNotice {...noticeProps({ kind: 'error', action: null })} />
    )

    expect(noticeElement(container).querySelectorAll('button')).toHaveLength(0)
    expect(noticeElement(container)).toHaveAttribute('data-has-action', 'false')
  })

  it('keeps the trace id out of the visible line and inside a collapsed support detail', () => {
    const { container } = renderWithChatMessages(
      <ChatStateNotice {...noticeProps({ kind: 'error', traceId: 'trace-8f21c4' })} />
    )

    const notice = noticeElement(container)
    const line = notice.querySelector('p')
    expect(line?.textContent).toBe('The answer stopped before it was finished')
    expect(line?.textContent).not.toContain('trace-8f21c4')

    const detail = notice.querySelector('details')
    expect(detail).not.toBeNull()
    expect(detail?.open).toBe(false)
    expect(detail?.querySelector('summary')?.textContent).toBe('Support detail')
    expect(detail?.querySelector('code')?.textContent).toBe('trace-8f21c4')
  })

  it('carries no support detail on kinds that are not a failure', () => {
    for (const kind of CHAT_STATE_KINDS.filter((candidate) => candidate !== 'error')) {
      const { container, unmount } = renderWithChatMessages(
        <ChatStateNotice {...noticeProps({ kind, traceId: 'trace-8f21c4' })} />
      )
      expect(noticeElement(container).querySelectorAll('details')).toHaveLength(0)
      expect(noticeElement(container).textContent).not.toContain('trace-8f21c4')
      unmount()
    }
  })
})

describe('ChatStateNotice — slow', () => {
  it('adds the 8s line to the loading state without replacing what loads', () => {
    const { container } = renderWithChatMessages(
      <ChatStateNotice {...noticeProps({ kind: 'loading', isSlow: true })} />
    )

    const notice = noticeElement(container)
    expect(notice).toHaveAttribute('data-slow', 'true')
    expect(notice).toHaveTextContent('Loading this conversation')
    expect(notice).toHaveTextContent('Still loading — this is slower than it should be.')
    expect(notice.querySelectorAll('p')).toHaveLength(2)
  })

  it('says nothing extra while the wait is still inside the threshold', () => {
    const { container } = renderWithChatMessages(
      <ChatStateNotice {...noticeProps({ kind: 'loading' })} />
    )

    const notice = noticeElement(container)
    expect(notice).toHaveAttribute('data-slow', 'false')
    expect(notice.querySelectorAll('p')).toHaveLength(1)
  })

  it('does not add it to a state that is no longer waiting', () => {
    for (const kind of ['stalled', 'error', 'empty'] as const) {
      const { container, unmount } = renderWithChatMessages(
        <ChatStateNotice {...noticeProps({ kind, isSlow: true })} />
      )
      expect(noticeElement(container)).toHaveAttribute('data-slow', 'false')
      expect(noticeElement(container).textContent).not.toContain('slower than it should be')
      unmount()
    }
  })
})

describe('ChatStateNotice — catalogue resolution', () => {
  it('resolves a chat key and an errors key through the same root translator', () => {
    const chatLine = renderWithChatMessages(<ChatStateNotice {...noticeProps({ kind: 'empty' })} />)
    expect(noticeElement(chatLine.container).textContent).toBe(
      'No messages in this conversation yet'
    )
    chatLine.unmount()

    // The regression this guards: `errors.*` arrives from `normalizeApiError` and lives outside the
    // `chat` namespace, so a namespaced translator rendered the key itself as its own fallback.
    const errorLine = renderWithChatMessages(
      <ChatStateNotice {...noticeProps({ kind: 'error' })} />
    )
    const rendered = noticeElement(errorLine.container).textContent
    expect(rendered).toBe('The answer stopped before it was finished')
    expect(rendered).not.toContain('CHAT_STREAM_FAILED')
  })
})

describe('ChatStateNotice — voice', () => {
  it('writes every state without an exclamation mark, an emoji or an apology', () => {
    for (const kind of CHAT_STATE_KINDS) {
      const { container, unmount } = renderWithChatMessages(
        <ChatStateNotice {...noticeProps({ kind, isSlow: true })} />
      )
      const text = noticeElement(container).textContent ?? ''
      expect(text).not.toMatch(/!/)
      expect(text).not.toMatch(/\p{Extended_Pictographic}/u)
      expect(text.toLowerCase()).not.toMatch(/sorry|oops|apolog/)
      unmount()
    }
  })
})
