import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ComponentProps, ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AuthContext } from '@/lib/supabase/auth-context'

import chatMessages from '../../../../../../messages/en/chat.json'
import { ChatLeadIn, WAIT_STAGE_DEPART_MS, type ChatLeadInProps } from '../ChatLeadIn'
import { toRuntimeEventView } from '../../../model/runtime-event'
// The stage is its own chunk; loaded here, its import inside the row resolves at once.
import '../wait-stage/ChatWaitStage'
import { renderWithIntl } from './test-harness'

afterEach(cleanup)
const source = { source_provider: 'sara', source_capability_id: 'workspace.read', source_capability_version: '2.0.0', source_connection_id: 'sara', source_phase: 'confirmed' }
const time = '2026-10-24T15:14:09.674Z'
function show(payload: Record<string, unknown>) {
  return renderWithIntl(<ChatLeadIn runtimeActivity="live" runtimeEvents={[toRuntimeEventView('working_state', payload, 1, time)]} />)
}
describe('Owner three-dot status labels', () => {
  it('replays the exact persisted owner event with a readable key instead of sara', () => {
    show({ tool_name: 'workspace_read', presentation_scope: 'primary', phase: 'completed', progress_key: 'chat.tools.workspaceRead', label: 'sara', params: source })
    expect(screen.getByRole('status')).toHaveTextContent("I'm reading the information for this.")
    expect(screen.getByRole('status')).not.toHaveTextContent(/^sara$/i)
  })
  it('uses the SSE-enriched real activity while preserving native source provenance', () => {
    show({ tool_name: 'workspace_read', presentation_scope: 'primary', phase: 'completed', progress_key: 'chat.tools.workspaceRead', label: 'sara', params: { ...source, status_message: 'Ich prüfe deine offenen Aufgaben.' } })
    expect(screen.getByRole('status')).toHaveTextContent('Ich prüfe deine offenen Aufgaben.')
    expect(screen.getByRole('status')).not.toHaveTextContent('sara')
  })
  it('uses neutral copy for unknown machine identifiers rather than exposing them', () => {
    show({ tool_name: 'internal_plugin_step', progress_key: 'canonical:internal', presentation_scope: 'primary', phase: 'started' })
    expect(screen.getByRole('status')).toHaveTextContent('I’m working on it.')
    expect(screen.getByRole('status')).not.toHaveTextContent(/internal_plugin_step|canonical:internal/)
  })
  it('rejects sara passed in the human activity slot and uses the typed step instead', () => {
    show({ tool_name: 'workspace_read', progress_key: 'chat.tools.workspaceRead', presentation_scope: 'primary', phase: 'started', params: { ...source, status_message: 'sara' } })
    expect(screen.getByRole('status')).toHaveTextContent("I'm reading the information for this.")
  })
})


it('names the step with a verified external source without promoting conflicting provider prose', () => {
  show({ tool_name: 'connected_system_read', presentation_scope: 'primary', phase: 'started', progress_key: 'chat.tools.toolBrokerRead',
    params: { source_provider: 'dolibarr', source_phase: 'requested', source_capability_id: 'dolibarr.invoice.semantic', status_message: 'Ich suche in sevDesk' } })
  expect(screen.getByRole('status')).toHaveTextContent('Reading workspace data (Dolibarr)')
  expect(screen.getByRole('status')).not.toHaveTextContent('sevDesk')
})
it('does not turn a provider/plugin namespace into the displayed activity', () => {
  show({ tool_name: 'workspace_read', presentation_scope: 'primary', phase: 'started', progress_key: 'chat.tools.workspaceRead',
    params: { source_provider: 'internal_plugin.namespace', source_phase: 'confirmed', status_message: 'internal_plugin.namespace' } })
  expect(screen.getByRole('status')).toHaveTextContent("I'm reading the information for this.")
  expect(screen.getByRole('status')).not.toHaveTextContent('internal_plugin.namespace')
})


it('keeps a registered but untranslated display key out of the owner status', () => {
  // webSearch is deliberately absent from this small test catalogue.
  show({ tool_name: 'web_search', progress_key: 'chat.tools.webSearch', presentation_scope: 'primary', phase: 'started' })
  expect(screen.getByRole('status')).toHaveTextContent('I’m working on it.')
  expect(screen.getByRole('status')).not.toHaveTextContent('chat.tools.webSearch')
})

it('shows identical understanding and tool-status text once while keeping debug access', () => {
  const text = 'Ich erstelle ein PDF.'
  renderWithIntl(
    <ChatLeadIn
      leadingContent={<p>{text}</p>}
      leadingText={text.replace(' ', '  \n ')}
      runtimeActivity="live"
      runtimeEvents={[
        toRuntimeEventView(
          'working_state',
          {
            tool_name: 'workspace_read',
            presentation_scope: 'primary',
            phase: 'started',
            progress_key: 'chat.tools.workspaceRead',
            params: { ...source, status_message: text },
          },
          1,
          time
        ),
      ]}
    />
  )
  expect(screen.getAllByText(text)).toHaveLength(1)
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.getByRole('button', { name: text + '. Open debug details' })).toBeInTheDocument()
})


it('keeps waiting independent of events and keeps open debug closable after content arrives', async () => {
  const { container, rerender } = renderWithIntl(<ChatLeadIn runtimeEvents={[]} />)
  const waitingRow = screen.getByRole('button')
  expect(waitingRow).toBeDisabled()
  expect(screen.queryByRole('status')).toBeNull()

  const events = [toRuntimeEventView('working_state', {
    tool_name: 'workspace_read', presentation_scope: 'primary', phase: 'started',
    progress_key: 'chat.tools.workspaceRead', params: source,
  }, 1, time)]
  rerender(<ChatLeadIn runtimeEvents={events} />)
  expect(container.querySelector('button[data-has-debug]')).toBe(waitingRow)
  fireEvent.click(waitingRow)
  const debug = container.querySelector('[data-sara-chat-debug]') as HTMLDetailsElement
  expect(debug.open).toBe(true)
  expect(debug).not.toHaveAttribute('data-summary-hidden', 'true')

  rerender(<ChatLeadIn content="The arrived answer." answerContent={<p>The arrived answer.</p>}
    runtimeEvents={events} />)
  expect(screen.getByText('The arrived answer.')).toBeInTheDocument()
  expect(container.querySelector('button[data-has-debug]')).toBeNull()
  expect(debug.open).toBe(true)
  expect(debug).not.toHaveAttribute('data-summary-hidden', 'true')
  fireEvent.click(debug.querySelector('summary')!)
  await waitFor(() => expect(debug.open).toBe(false))
  expect(debug).not.toHaveAttribute('data-summary-hidden', 'true')
})

describe('the end of the waiting stage', () => {
  const auth: ComponentProps<typeof AuthContext.Provider>['value'] = {
    user: null,
    session: null,
    loading: false,
    signIn: async () => {},
    signUp: async () => {},
    signOut: async () => {},
    resetPassword: async () => {},
  }
  const client = new QueryClient()
  const step = (tool: string, sequence: number) =>
    toRuntimeEventView('working_state', {
      tool_name: tool, presentation_scope: 'primary', phase: 'started', step_index: sequence,
      params: { runtime_event_id: 'e' + sequence },
    }, sequence, time)
  const writing = [step('chat_context_sources', 1), step('chat_message_create', 2)]
  const stop = <button type="button">Stop</button>
  // The send lies far enough back for the stage to be due at once.
  const waiting = { sentAt: new Date(Date.now() - 60_000).toISOString() }
  const row = (props: ChatLeadInProps = {}): ReactElement => (
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={auth}>
        <NextIntlClientProvider locale="en" messages={{ chat: chatMessages }} timeZone="Europe/Vienna" onError={() => {}}>
          <ChatLeadIn waitStage={waiting} runtimeEvents={writing} stopAction={stop} {...props} />
        </NextIntlClientProvider>
      </AuthContext.Provider>
    </QueryClientProvider>
  )
  const journey = (container: HTMLElement) => container.querySelectorAll('[data-chat-journey]')
  const stage = (container: HTMLElement) => container.querySelector('[data-chat-wait-stage]')
  const pass = async (ms: number) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  }
  async function shown(props: ChatLeadInProps = {}) {
    const view = render(row(props))
    await pass(1)
    expect(stage(view.container)).not.toBeNull()
    return view
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const read = (number: number, area: string, phase = 'started') =>
    toRuntimeEventView('working_state', {
      tool_name: 'workspace_read', presentation_scope: 'primary', phase, step_index: 0,
      params: { runtime_event_id: `read:${number}:${phase}`, read_number: String(number),
        workspace_read_key: `chat.workspaceRead.${area}.list` },
    }, number, time)

  it('stages two live reads half a loop apart and gives the answer the same frame', async () => {
    const runtimeEvents = [read(1, 'note'), read(2, 'task')]
    const view = await shown({ runtimeEvents })
    const place = (name: string) => view.container.querySelector(`[data-place="${name}"]`)
    const first = place('upper')
    expect(first).toHaveAttribute('data-chat-wait-kind', 'note')
    expect(place('right')).toBeNull()
    expect(place('lower')).toBeNull()
    await pass(2200)
    expect(place('upper')).toBe(first)
    expect(place('lower')).toHaveAttribute('data-chat-wait-kind', 'task')
    expect(screen.getByRole('status')).toHaveTextContent(/notes and tasks/i)
    expect(place('right')).toBeNull()
    view.rerender(row({ runtimeEvents: [...runtimeEvents, read(1, 'note', 'completed')] }))
    expect(place('upper')).not.toHaveAttribute('data-chat-wait-running')
    await pass(2200)
    expect(place('upper')).toBeNull()
    expect(place('lower')).toHaveAttribute('data-chat-wait-running', 'workspace_read')
    view.rerender(row({ runtimeEvents, content: 'Answer', answerContent: <p>Answer</p> }))
    expect(view.container.querySelector('[data-place]')).toBeNull()
    expect(screen.getByText('Answer')).toBeInTheDocument()
  })

  it('rotates a third read without restarting the other place and clears on writing', async () => {
    const runtimeEvents = [read(1, 'note'), read(2, 'task'), read(3, 'calendar')]
    const view = await shown({ runtimeEvents })
    await pass(2200)
    const lower = view.container.querySelector('[data-place="lower"] svg')
    await pass(2200)
    expect(view.container.querySelector('[data-place="upper"]')).toHaveAttribute('data-chat-wait-kind', 'calendar')
    expect(view.container.querySelector('[data-place="lower"] svg')).toBe(lower)
    view.rerender(row({ runtimeEvents: [...runtimeEvents, ...writing] }))
    expect(view.container.querySelector('[data-place]')).toBeNull()
  })

  it('keeps the reduced motion status instead of mounting the pictures', async () => {
    document.documentElement.dataset.reducedMotion = 'always'
    try {
      const view = render(row({ runtimeEvents: [read(1, 'note'), read(2, 'task')] }))
      await pass(4400)
      expect(stage(view.container)).toBeNull()
      expect(screen.getByRole('status')).toBeInTheDocument()
    } finally { delete document.documentElement.dataset.reducedMotion }
  })

  it('retires the reduced motion read caption and names only work still running', () => {
    document.documentElement.dataset.reducedMotion = 'always'
    try {
      const events = [read(1, 'task'), read(2, 'note')]
      const view = render(row({ runtimeEvents: events }))
      expect(screen.getByRole('status')).toHaveTextContent(chatMessages.workspaceRead.note.list)
      const ended = [...events, read(2, 'note', 'completed')]
      view.rerender(row({ runtimeEvents: ended }))
      expect(screen.getByRole('status')).toHaveTextContent(chatMessages.workspaceRead.task.list)
      view.rerender(row({ runtimeEvents: [...ended, read(1, 'task', 'completed')] }))
      expect(screen.getByRole('status')).toHaveTextContent(chatMessages.stage.thinking)
      expect(stage(view.container)).toBeNull()
    } finally { delete document.documentElement.dataset.reducedMotion }
  })

  it('holds Stop in the bar, then takes her to her place beside one line', async () => {
    const { container } = await shown()
    expect(container.querySelector('[data-chat-wait-bar][data-has-action]')).not.toBeNull()
    // The bar's time keeps the bar's own type and separator.
    expect(screen.getByRole('timer').getAttribute('class')).toContain('elapsed')
    const sentence = screen.getByRole('status').textContent
    await pass(WAIT_STAGE_DEPART_MS - 100)
    expect(journey(container)).toHaveLength(0)
    await pass(200)
    expect(stage(container)).toBeNull()
    const line = container.querySelector('[data-sara-chat-at-place]')!
    expect(line).toContainElement(screen.getByRole('button', { name: 'Stop' }))
    expect(line).toContainElement(screen.getByRole('timer'))
    expect(screen.getByRole('status')).toHaveTextContent(sentence!)
    expect(journey(container)).toHaveLength(1)
    expect(container.querySelector('[data-chat-avatar-slot] [data-chat-journey] video')).not.toBeNull()
    expect(container.querySelector('[data-sara-chat-hairline]')).toBeNull()
  })

  it('turns the film into the portrait when the answer comes, and keeps no copy', async () => {
    const { container, rerender } = await shown()
    await pass(WAIT_STAGE_DEPART_MS + 100)
    rerender(row({ content: 'The answer.', answerContent: <p>The answer.</p> }))
    expect(screen.getByText('The answer.')).toBeInTheDocument()
    expect(container.querySelector('[data-sara-chat-at-place]')).toBeNull()
    await pass(400)
    expect(journey(container)).toHaveLength(0)
    expect(container.querySelector('[data-journey]')).toBeNull()
    // Her avatar is simply there: its entrance animation does not start over.
    expect(container.querySelector('[data-sara-chat-lead-in]')).toHaveAttribute('data-at-place', 'true')
  })

  it('takes her back at once when the run stops', async () => {
    const { container, rerender } = await shown()
    await pass(WAIT_STAGE_DEPART_MS + 100)
    rerender(row({ waitStage: null, stopAction: null }))
    expect(journey(container)).toHaveLength(0)
    expect(container.querySelector('[data-sara-chat-at-place]')).toBeNull()
  })

  it('moves her and the answer to the saved row that takes the turn over', async () => {
    const saved = (
      <article data-role="assistant" data-sara-chat-message="saved">
        <span data-chat-avatar-slot=""><span data-face="" /></span>
        <div data-sara-chat-message-column="true">The answer.</div>
      </article>
    )
    const onHandover = vi.fn()
    const at = (props: ChatLeadInProps, answer = false) => (
      <div>{row(props)}{answer ? saved : null}</div>
    )
    const view = render(at({ onHandover }))
    await pass(1)
    await pass(WAIT_STAGE_DEPART_MS + 100)
    expect(journey(view.container)).toHaveLength(1)
    view.rerender(at({ content: 'The answer.', canHandover: true, onHandover }))
    // The row asks to stay for one step: she is still to be passed on.
    expect(onHandover).toHaveBeenCalledWith({ animateCanonical: false, stageLeaving: true })
    view.rerender(at({ waitStage: null, stageLeaving: true, activityVisible: false, stopAction: null }, true))
    expect(view.container.querySelector('[data-face] [data-chat-journey]')).not.toBeNull()
    expect(journey(view.container)).toHaveLength(1)
    await pass(400)
    expect(journey(view.container)).toHaveLength(0)
    expect(view.container.querySelector('[data-face]')).not.toHaveAttribute('data-journey')
  })

  it('opens the streamed thoughts and the debug details under the steps', async () => {
    const { container } = await shown({ reasoning: 'I look at the sources first.' })
    fireEvent.click(screen.getByRole('button', { name: /Show 2 steps/ }))
    expect(screen.queryByText('I look at the sources first.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: chatMessages.stage.thoughts }))
    expect(screen.getByText('I look at the sources first.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: chatMessages.stage.debug }))
    expect(container.querySelector<HTMLDetailsElement>('[data-sara-chat-debug]')!.open).toBe(true)
  })

  it('shows only the question until the stage comes: no dots, no avatar, no sentence, but its room and Stop', async () => {
    const { container } = render(row({ waitStage: { sentAt: new Date().toISOString() } }))
    await pass(1)
    expect(stage(container)).toBeNull()
    expect(container.querySelector('[data-sara-chat-lead-in]')).toHaveAttribute('data-stage-ahead')
    expect(container.querySelector('[data-room]')).not.toBeNull()
    expect(container.querySelector('[data-status-sequence]')).toBeNull()
    expect(container.querySelector('[data-sara-chat-hairline]')).toBeNull()
    expect(container.querySelector('button[aria-label]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument()
    await pass(1_200)
    expect(stage(container)).not.toBeNull()
    expect(container.querySelector('[data-room]')).toBeNull()
  })

  it('puts Stop at the end of her line without the stage', async () => {
    document.documentElement.dataset.reducedMotion = 'always'
    try {
      const { container } = render(row())
      await pass(1)
      expect(stage(container)).toBeNull()
      const button = screen.getByRole('button', { name: 'Stop' })
      expect(button.parentElement!.parentElement).toContainElement(screen.getByRole('timer'))
      await pass(WAIT_STAGE_DEPART_MS + 100)
      expect(journey(container)).toHaveLength(0)
    } finally {
      delete document.documentElement.dataset.reducedMotion
    }
  })
})
