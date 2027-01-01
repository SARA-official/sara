/**
 * Semantic dispatch (6C.1).
 *
 * The point of these tests is not that nine components exist — it is that the *choice* of component
 * comes from the registry and from nothing else. So each case sets only `semantic_type` and asserts
 * the renderer the registry names, and the fallback case proves an unknown type from a newer
 * backend still reaches the reader.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CHAT_AGENT_MESSAGE_KEY, CHAT_MESSAGE_SEMANTIC_TYPES } from '@sara/contracts'
import { ChatApiRequestError } from '@/lib/chat-queries'

import { toChatMessageView } from '../../../data/chat-read-model'
import {
  presentSemanticMessage,
  resetSemanticTypeWarnings,
  SEMANTIC_MESSAGE_RENDERERS,
} from '../../../model/semantic-message'
import { MessageTurn } from '../MessageTurn'
import { SemanticMessage } from '../SemanticMessage'
import { messageView, renderWithIntl, testMessages } from './test-harness'

const runMocks = vi.hoisted(() => ({
  query: { data: null as Record<string, unknown> | null },
  cancel: {
    data: null as Record<string, unknown> | null,
    isPending: false,
    mutate: vi.fn(),
  },
  finish: {
    data: null as Record<string, unknown> | null,
    isPending: false,
    mutate: vi.fn(),
  },
  provideInput: {
    data: null as Record<string, unknown> | null,
    isPending: false,
    mutate: vi.fn(),
  },
  identity: { actorId: 'actor-1', tenantId: 'tenant-1' },
}))

const chatMessages = {
  en: JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/en/chat.json'), 'utf8')),
  de: JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8')),
}

const proactiveSettingsMessages = {
  en: JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/en/settings.json'), 'utf8')),
  de: JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/de/settings.json'), 'utf8')),
}

vi.mock('../../../data/evidence-research', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../data/evidence-research')>()
  return {
    ...actual,
    useEvidenceResearchRun: () => runMocks.query,
    useCancelEvidenceResearchRun: () => runMocks.cancel,
    useFinishEvidenceResearchRun: () => runMocks.finish,
    useProvideEvidenceResearchInput: () => runMocks.provideInput,
  }
})

vi.mock('@/lib/supabase/auth-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/auth-context')>()),
  useAuth: () => ({ user: { id: runMocks.identity.actorId } }),
}))

vi.mock('@/lib/chat-queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chat-queries')>()
  return {
    ...actual,
    useCurrentChatTenantId: () => ({
      data: runMocks.identity.tenantId,
      isSuccess: true,
      isFetching: false,
    }),
  }
})

// Real query hooks used by RunCard need the same provider as the product surface.
// A fresh client per case preserves rerender continuity without leaking cache across tests.
let queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
beforeEach(() => { queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }) })
afterEach(() => queryClient.clear())

function semanticElement(
  message: ReturnType<typeof messageView>,
  onOpenRun: ((runId: string) => void) | null = null
) {
  return (
    <QueryClientProvider client={queryClient}>
    <NextIntlClientProvider locale="en" messages={testMessages} timeZone="Europe/Vienna">
      <SemanticMessage
        message={message}
        presentation={presentSemanticMessage(message)}
        onAnswerProposal={null}
        onOpenRun={onOpenRun}
      />
    </NextIntlClientProvider>
    </QueryClientProvider>
  )
}

function renderSemantic(
  message: ReturnType<typeof messageView>,
  onOpenRun: ((runId: string) => void) | null = null
) {
  return render(semanticElement(message, onOpenRun))
}

function waitingRunData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'run-77',
    tenant_id: 'tenant-1',
    user_id: 'actor-1',
    status: 'waiting_for_user',
    control_version: 3,
    input_request: {
      request_id: 'ask-9',
      question: 'Which month should I include?',
      node_id: 'node-1',
      lease_generation: 2,
      scope_revision: 0,
    },
    sources: [],
    ...overrides,
  }
}

describe('SemanticMessage dispatch', () => {
  it.each([['de', 'Planer', 'Du'], ['en', 'Planner', 'You']] as const)(
    'shows the complete Planner question apart from SARA and the owner in %s',
    (locale, plannerLabel, ownerLabel) => {
      const content = 'TEST 10.55: What does **this** represent?\n\nSecond line: <example>'
      const carrier = {
        id: 'planner-question',
        thread_id: 'thread-1',
        content,
        role: 'system',
        semantic_type: 'agent_message',
        message_key: CHAT_AGENT_MESSAGE_KEY,
        message_params: {
          origin: 'machine', author: 'planner', kind: 'question',
          sender: { class: 'machine', role: 'planner' },
          sender_key_id: 'planner-key', idempotency_key: 'f30-t1',
        },
      }
      const rows = [
        toChatMessageView(carrier),
        toChatMessageView({
          id: 'sara-answer', thread_id: carrier.thread_id, role: 'assistant',
          content: 'It is a fictional example.', chat_turn_user_message_id: carrier.id,
        }),
        toChatMessageView({
          ...carrier, id: 'owner-message', role: 'user', semantic_type: 'plain', message_key: null,
        }),
        toChatMessageView({
          ...carrier, id: 'unattributed-notice', message_params: { author: 'planner', kind: 'question' },
        }),
      ]

      render(
        <QueryClientProvider client={queryClient}>
          <NextIntlClientProvider locale={locale} messages={{ chat: chatMessages[locale] }} timeZone="Europe/Vienna">
            {rows.map(message => (
              <MessageTurn
                key={message.id}
                message={message}
                currentUserAvatarUrl="/avatar/user/owner?v=test"
                isSourceTurnActive={false}
                onSelectMessageSources={vi.fn()}
                onOpenSourcePeek={vi.fn()}
                actions={{ onCopyMessage: null, onCopyTranscript: null, onFork: null, onToggleContext: null, onDelete: null }}
              >
                <SemanticMessage message={message} presentation={presentSemanticMessage(message)} onAnswerProposal={null} onOpenRun={null} />
              </MessageTurn>
            ))}
          </NextIntlClientProvider>
        </QueryClientProvider>
      )

      const planner = screen.getByRole('article', { name: plannerLabel })
      expect(planner).toHaveAttribute('data-message-role', 'system')
      expect(within(planner).getByText(plannerLabel)).toBeVisible()
      expect(within(planner).getByRole('img', { name: plannerLabel })).toHaveTextContent('P')
      expect(within(planner).queryByRole('img', { name: ownerLabel })).toBeNull()
      expect(planner.querySelector('[data-renderer="prose"] p')?.textContent).toBe(content)

      const sara = screen.getByRole('article', { name: 'SARA' })
      expect(within(sara).getByText('It is a fictional example.')).toBeVisible()
      expect(within(sara).getByRole('img', { name: 'SARA' })).toBeInTheDocument()
      const owner = screen.getByRole('article', { name: ownerLabel })
      expect(within(owner).getByRole('img', { name: ownerLabel })).toBeInTheDocument()
      expect(within(owner).queryByText(plannerLabel)).toBeNull()
      expect(owner.querySelector('[data-renderer="prose"] p')?.textContent).toBe(content)
      expect(screen.getByRole('article', { name: 'System' })).toHaveAttribute('data-has-avatar', 'false')
    }
  )

  it.each(['blocked', 'escalated', 'failed', 'cancelled'])('shows terminal runtime %s with a static terminal icon', (statusKey) => {
    const message = messageView({ role: 'system', semanticType: 'runtime_status', messageKey: 'chat.runtime.terminalStatus', messageParams: { statusKey, runId: 'run-terminal' } })
    const { container } = renderSemantic(message)
    const notice = container.querySelector('[data-renderer="runtimeStatus"]')!
    expect(notice).toHaveAttribute('data-tone', 'attention')
    expect(notice.querySelector('svg')).not.toBeNull()
    expect(notice.querySelector('svg')!.getAttribute('class')).not.toMatch(/loader/i)
  })
  it('keeps an active runtime notice separate without guessing from its prose', () => {
    const message = messageView({ role: 'system', semanticType: 'runtime_status', content: 'Dieser Lauf wurde blockiert, bevor eine Antwort fertig war.' })
    const { container } = renderSemantic(message)
    const notice = container.querySelector('[data-renderer="runtimeStatus"]')!
    expect(notice).toHaveAttribute('data-tone', 'quiet')
    expect(notice.querySelector('svg')!.getAttribute('class')).toMatch(/loader/i)
  })

  beforeEach(() => {
    resetSemanticTypeWarnings()
    runMocks.query.data = null
    runMocks.cancel = { data: null, isPending: false, mutate: vi.fn() }
    runMocks.finish = { data: null, isPending: false, mutate: vi.fn() }
    runMocks.provideInput = { data: null, isPending: false, mutate: vi.fn() }
    runMocks.identity = { actorId: 'actor-1', tenantId: 'tenant-1' }
  })

  it('covers every frozen semantic type', () => {
    expect(Object.keys(SEMANTIC_MESSAGE_RENDERERS).sort()).toEqual(
      [...CHAT_MESSAGE_SEMANTIC_TYPES].sort()
    )
  })

  it.each(CHAT_MESSAGE_SEMANTIC_TYPES)('renders %s through its registered renderer', (type) => {
    const message = messageView({ semanticType: type, content: 'A stored body.' })
    const { container } = renderSemantic(message)

    // The line of an ended run carries its time in front of the words.
    expect(screen.getByText(/A stored body\./)).toBeInTheDocument()

    const rendererId = SEMANTIC_MESSAGE_RENDERERS[type]
    if (rendererId === 'prose') {
      expect(container.querySelector('[data-renderer="prose"]')).not.toBeNull()
      return
    }
    if (rendererId === 'writeProposal') {
      expect(container.querySelector('[data-sara-chat-write-proposal]')).not.toBeNull()
      return
    }
    if (rendererId === 'evidenceResearchHandoff') {
      /* Without a run projection the handoff still reads as a handoff, never as an empty card. */
      expect(container.querySelector('[data-renderer="handoffNotice"]')).not.toBeNull()
      return
    }
    expect(container.querySelector(`[data-renderer="${rendererId}"]`)).not.toBeNull()
  })

  it('renders an evidence-research handoff as a run card once the backend names a run', () => {
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'running', sourceCount: 24, gapCount: 2 },
      content: null,
    })
    const { container } = renderSemantic(message)

    expect(container.querySelector('[data-sara-chat-run="run-77"]')).not.toBeNull()
    expect(screen.getByText('Starting evidence research for this.')).toBeInTheDocument()
    expect(screen.getByText('24 sources found so far · coverage pending')).toBeInTheDocument()
    expect(screen.queryByText(/no gaps/u)).toBeNull()
  })

  it('restores an applied finish receipt from the run detail after a cold remount', () => {
    runMocks.query.data = {
      id: 'run-77',
      tenant_id: 'tenant-1',
      status: 'completed_with_warnings',
      sources: [],
      control_receipt: {
        commandId: 'command-77',
        kind: 'finish_now',
        state: 'applied',
        expectedVersion: 3,
        acceptedVersion: 4,
        requestKey: 'evidence-research-finish-now:run-77:key',
      },
    }
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'completed_with_warnings' },
      content: null,
    })

    const firstMount = renderSemantic(message)
    expect(
      screen.getByText('Finish request acknowledged; research status is shown separately.')
    ).toBeInTheDocument()
    expect(screen.queryByText('No control response observed')).not.toBeInTheDocument()

    firstMount.unmount()
    renderSemantic(message)

    expect(
      screen.getByText('Finish request acknowledged; research status is shown separately.')
    ).toBeInTheDocument()
    expect(screen.queryByText('No control response observed')).not.toBeInTheDocument()
  })

  it('separates research, exact-run control and delivery without promoting 100% to completion', () => {
    runMocks.query.data = {
      id: 'run-77',
      status: 'running',
      tenant_id: 'tenant-1',
      thread_id: 'thread-1',
      handoff_message_id: 'handoff-1',
      final_message_id: null,
      sources: [],
    }
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'running', progressPercent: 100 },
      content: null,
    })
    renderSemantic(message)

    expect(screen.getByRole('region', { name: 'Research' })).toHaveTextContent('Running')
    expect(screen.getByRole('region', { name: 'Control' })).toHaveTextContent(
      'No control response observed'
    )
    expect(screen.getByRole('region', { name: 'Delivery' })).toHaveTextContent(
      'Delivery not observed'
    )
    expect(document.querySelector('[data-sara-chat-run="run-77"]')).toHaveAttribute(
      'data-run-status',
      'running'
    )
    expect(screen.getByText('Operation ID')).toBeInTheDocument()
    expect(screen.getByText('run-77')).toBeInTheDocument()
    expect(screen.getByText('100% done')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open the run' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel this run' }))
    expect(runMocks.cancel.mutate).toHaveBeenCalledWith(
      { runId: 'run-77' },
      expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) })
    )
    const callbacks = runMocks.cancel.mutate.mock.calls[0]?.[1] as {
      onSuccess: (detail: Record<string, unknown>) => void
    }
    act(() => {
      callbacks.onSuccess({
        id: 'run-77',
        tenant_id: 'tenant-1',
        status: 'cancelled',
      })
    })
    expect(screen.getByRole('region', { name: 'Control' })).toHaveTextContent(
      'Response observed: Cancelled'
    )
  })

  it('replays an unknown finish outcome with the same request key and keeps acknowledgement separate from run status', () => {
    runMocks.query.data = {
      id: 'run-77',
      status: 'running',
      tenant_id: 'tenant-1',
      user_id: 'actor-1',
      thread_id: 'thread-1',
      handoff_message_id: 'handoff-1',
      final_message_id: null,
      control_version: 5,
      sources: [],
    }
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'running' },
      content: null,
    })
    renderSemantic(message)

    fireEvent.click(screen.getByRole('button', { name: 'Finish now' }))
    expect(runMocks.finish.mutate).toHaveBeenCalledOnce()
    const firstVariables = runMocks.finish.mutate.mock.calls[0]?.[0]
    const firstCallbacks = runMocks.finish.mutate.mock.calls[0]?.[1] as {
      onError: (error: Error) => void
    }
    expect(firstVariables).toMatchObject({ runId: 'run-77', expectedVersion: 5 })
    expect(firstVariables.requestKey).toEqual(expect.any(String))

    act(() => firstCallbacks.onError(new TypeError('connection dropped')))
    expect(screen.getByText(/outcome not observed/u)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry finish request' }))

    expect(runMocks.finish.mutate).toHaveBeenCalledTimes(2)
    expect(runMocks.finish.mutate.mock.calls[1]?.[0]).toEqual(firstVariables)
    const replayCallbacks = runMocks.finish.mutate.mock.calls[1]?.[1] as {
      onSuccess: (response: Record<string, unknown>) => void
    }
    act(() =>
      replayCallbacks.onSuccess({
        id: 'run-77',
        tenant_id: 'tenant-1',
        status: 'running',
        control_version: 6,
        control_receipt: {
          commandId: 'command-1',
          kind: 'finish_now',
          state: 'applied',
          expectedVersion: 5,
          acceptedVersion: 6,
          requestKey: `evidence-research-finish-now:run-77:${firstVariables.requestKey}`,
        },
      })
    )

    expect(screen.getByRole('region', { name: 'Research' })).toHaveTextContent('Running')
    expect(screen.getByRole('region', { name: 'Control' })).toHaveTextContent(
      'Finish request acknowledged; research status is shown separately.'
    )
    expect(screen.getByRole('region', { name: 'Control' })).not.toHaveTextContent(
      'No control response observed'
    )
    expect(screen.queryByRole('status', { name: 'Completed' })).not.toBeInTheDocument()
  })

  it('does not expose an unknown finish operation after identity changes', () => {
    runMocks.query.data = {
      id: 'run-77',
      status: 'running',
      tenant_id: 'tenant-1',
      user_id: 'actor-1',
      control_version: 6,
      sources: [],
    }
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'running' },
      content: null,
    })
    const view = renderSemantic(message)

    fireEvent.click(screen.getByRole('button', { name: 'Finish now' }))
    const firstVariables = runMocks.finish.mutate.mock.calls[0]?.[0]
    const firstCallbacks = runMocks.finish.mutate.mock.calls[0]?.[1] as {
      onError: (error: Error) => void
    }
    act(() => firstCallbacks.onError(new TypeError('connection dropped')))
    expect(screen.getByText(/outcome not observed/u)).toBeInTheDocument()

    runMocks.identity = { actorId: 'actor-2', tenantId: 'tenant-1' }
    view.rerender(semanticElement(message))
    expect(screen.queryByText(/outcome not observed/u)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Finish now' }))

    const secondVariables = runMocks.finish.mutate.mock.calls[1]?.[0]
    expect(secondVariables).toMatchObject({ runId: 'run-77', expectedVersion: 6 })
    expect(secondVariables.requestKey).not.toBe(firstVariables.requestKey)
  })

  it('renders the exact current ask and submits only answer, request id, control version, and key', () => {
    runMocks.query.data = waitingRunData()
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'needs_input' },
      content: null,
    })
    renderSemantic(message)

    expect(screen.getByText('Which month should I include?')).toBeInTheDocument()
    const answer = screen.getByRole('textbox', { name: 'Your answer' })
    fireEvent.change(answer, { target: { value: 'March 2026' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))

    expect(runMocks.provideInput.mutate).toHaveBeenCalledOnce()
    expect(runMocks.provideInput.mutate.mock.calls[0]?.[0]).toMatchObject({
      runId: 'run-77',
      expectedVersion: 3,
      inputRequestId: 'ask-9',
      text: 'March 2026',
    })
    expect(runMocks.provideInput.mutate.mock.calls[0]?.[0]).not.toHaveProperty('nodeId')
    expect(runMocks.provideInput.mutate.mock.calls[0]?.[0]).not.toHaveProperty('leaseGeneration')
    expect(runMocks.provideInput.mutate.mock.calls[0]?.[0]).not.toHaveProperty('scopeRevision')
    expect(runMocks.provideInput.mutate.mock.calls[0]?.[0].requestKey).toEqual(expect.any(String))
  })

  it('replays an unknown answer result with the identical ask, text, version, and request key', () => {
    runMocks.query.data = waitingRunData()
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'needs_input' },
      content: null,
    })
    renderSemantic(message)

    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
      target: { value: '  March 2026  ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    const firstVariables = runMocks.provideInput.mutate.mock.calls[0]?.[0]
    const firstCallbacks = runMocks.provideInput.mutate.mock.calls[0]?.[1] as {
      onError: (error: Error) => void
    }
    expect(firstVariables).toMatchObject({ text: '  March 2026  ', expectedVersion: 3 })

    act(() => firstCallbacks.onError(new TypeError('connection dropped')))
    expect(screen.getByText(/answer result was not observed/u)).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Retry sending the same answer' }))

    expect(runMocks.provideInput.mutate).toHaveBeenCalledTimes(2)
    expect(runMocks.provideInput.mutate.mock.calls[1]?.[0]).toEqual(firstVariables)
  })

  it('renders the next canonical sibling ask after one answer without implying the run completed', () => {
    runMocks.query.data = waitingRunData()
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'needs_input' },
      content: null,
    })
    const view = renderSemantic(message)

    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
      target: { value: 'March' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    const firstVariables = runMocks.provideInput.mutate.mock.calls[0]?.[0]
    const firstCallbacks = runMocks.provideInput.mutate.mock.calls[0]?.[1] as {
      onSuccess: (response: Record<string, unknown>) => void
    }
    const nextRequest = {
      request_id: 'ask-10',
      question: 'Which region should I include?',
      node_id: 'node-2',
      lease_generation: 1,
      scope_revision: 0,
    }
    const nextRun = waitingRunData({ control_version: 4, input_request: nextRequest })
    runMocks.query.data = nextRun
    act(() =>
      firstCallbacks.onSuccess({
        ...nextRun,
        control_receipt: {
          commandId: 'command-1',
          kind: 'provide_input',
          state: 'applied',
          expectedVersion: 3,
          acceptedVersion: 4,
          requestKey: `evidence-research-provide-input:run-77:${firstVariables.requestKey}`,
        },
      })
    )
    view.rerender(semanticElement(message))

    expect(screen.getByRole('region', { name: 'Research' })).toHaveTextContent('Needs input')
    expect(screen.getByText('Which region should I include?')).toBeInTheDocument()
    expect(screen.queryByText('Which month should I include?')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveValue('')

    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
      target: { value: 'North' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    const secondVariables = runMocks.provideInput.mutate.mock.calls[1]?.[0]
    expect(secondVariables).toMatchObject({
      runId: 'run-77',
      expectedVersion: 4,
      inputRequestId: 'ask-10',
      text: 'North',
    })
    expect(secondVariables.requestKey).not.toBe(firstVariables.requestKey)
    expect(screen.queryByRole('status', { name: 'Completed' })).not.toBeInTheDocument()
  })

  it.each(['CONTROL_VERSION_CONFLICT', 'INPUT_REQUEST_STALE'] as const)(
    'requires a refreshed canonical value after %s before accepting a new answer',
    (code) => {
      runMocks.query.data = waitingRunData()
      const message = messageView({
        semanticType: 'evidence_research_handoff',
        messageKey: 'chat.runtime.evidenceResearchHandoff',
        messageParams: { runId: 'run-77', statusKey: 'needs_input' },
        content: null,
      })
      const view = renderSemantic(message)

      fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
        target: { value: 'March' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
      const firstVariables = runMocks.provideInput.mutate.mock.calls[0]?.[0]
      const firstCallbacks = runMocks.provideInput.mutate.mock.calls[0]?.[1] as {
        onError: (error: Error) => void
      }
      act(() =>
        firstCallbacks.onError(
          new ChatApiRequestError('Stale input control.', 409, { error: { code } })
        )
      )
      expect(screen.getByText(/changed before the answer was accepted/u)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled()

      if (code === 'CONTROL_VERSION_CONFLICT') {
        runMocks.query.data = { ...runMocks.query.data, control_version: 4 }
      } else {
        runMocks.query.data = waitingRunData({
          control_version: 3,
          input_request: {
            request_id: 'ask-10',
            question: 'Which month should I include?',
            node_id: 'node-1',
            lease_generation: 3,
            scope_revision: 0,
          },
        })
      }
      view.rerender(semanticElement(message))

      if (code === 'INPUT_REQUEST_STALE') {
        expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveValue('')
        fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
          target: { value: 'April' },
        })
      }
      fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))

      const secondVariables = runMocks.provideInput.mutate.mock.calls[1]?.[0]
      expect(secondVariables.requestKey).not.toBe(firstVariables.requestKey)
      expect(secondVariables.expectedVersion).toBe(code === 'CONTROL_VERSION_CONFLICT' ? 4 : 3)
      expect(secondVariables.inputRequestId).toBe(
        code === 'CONTROL_VERSION_CONFLICT' ? 'ask-9' : 'ask-10'
      )
    }
  )

  it('does not silently offer stale or unavailable input requests', () => {
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'needs_input' },
      content: null,
    })
    runMocks.query.data = waitingRunData({ input_request: null })
    const view = renderSemantic(message)
    expect(screen.getByText(/current question is unavailable/u)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Your answer' })).not.toBeInTheDocument()

    runMocks.query.data = waitingRunData({ status: 'running' })
    view.rerender(semanticElement(message))
    expect(screen.queryByText('Which month should I include?')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Your answer' })).not.toBeInTheDocument()
  })

  it('keeps answer drafts in the current actor, tenant, run, and request only', () => {
    runMocks.query.data = waitingRunData()
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'needs_input' },
      content: null,
    })
    const view = renderSemantic(message)
    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
      target: { value: 'Actor A private draft' },
    })

    runMocks.identity = { actorId: 'actor-2', tenantId: 'tenant-2' }
    runMocks.query.data = waitingRunData({
      tenant_id: 'tenant-2',
      user_id: 'actor-2',
      input_request: {
        request_id: 'ask-9',
        question: 'Which month should I include?',
        node_id: 'node-1',
        lease_generation: 2,
        scope_revision: 0,
      },
    })
    view.rerender(semanticElement(message))

    expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveValue('')
  })

  it('reconstructs the active question from the canonical run read after remount without restoring a draft', () => {
    runMocks.query.data = waitingRunData()
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'needs_input' },
      content: null,
    })
    const view = renderSemantic(message)
    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
      target: { value: 'Unsaved private draft' },
    })
    view.unmount()

    renderSemantic(message)
    expect(screen.getByText('Which month should I include?')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveValue('')
  })

  it('blocks a stale version retry until the refreshed run exposes a new control version', () => {
    runMocks.query.data = {
      id: 'run-77',
      status: 'running',
      tenant_id: 'tenant-1',
      user_id: 'actor-1',
      control_version: 9,
      sources: [],
    }
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'running' },
      content: null,
    })
    const view = renderSemantic(message)

    fireEvent.click(screen.getByRole('button', { name: 'Finish now' }))
    const firstVariables = runMocks.finish.mutate.mock.calls[0]?.[0]
    const firstCallbacks = runMocks.finish.mutate.mock.calls[0]?.[1] as {
      onError: (error: Error) => void
    }
    act(() =>
      firstCallbacks.onError(
        new ChatApiRequestError('Control version conflict.', 409, {
          error: { code: 'CONTROL_VERSION_CONFLICT' },
        })
      )
    )
    expect(screen.getByText(/changed before that request/u)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Finish now' })).not.toBeInTheDocument()

    runMocks.query.data = { ...runMocks.query.data, control_version: 10 }
    view.rerender(semanticElement(message))
    fireEvent.click(screen.getByRole('button', { name: 'Finish now' }))
    const secondVariables = runMocks.finish.mutate.mock.calls[1]?.[0]
    expect(firstVariables).toMatchObject({ expectedVersion: 9 })
    expect(secondVariables).toMatchObject({ expectedVersion: 10 })
    expect(secondVariables.requestKey).not.toBe(firstVariables.requestKey)
  })

  it('does not offer finish when the persisted control version is unavailable', () => {
    runMocks.query.data = {
      id: 'run-77',
      status: 'running',
      tenant_id: 'tenant-1',
      user_id: 'actor-1',
      control_version: null,
      sources: [],
    }
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'running' },
      content: null,
    })

    renderSemantic(message)

    expect(screen.queryByRole('button', { name: 'Finish now' })).not.toBeInTheDocument()
    expect(runMocks.finish.mutate).not.toHaveBeenCalled()
  })

  it('observes the canonical run status and exposes open only for a real result panel', () => {
    const onOpenRun = vi.fn()
    const message = messageView({
      semanticType: 'evidence_research_handoff',
      messageKey: 'chat.runtime.evidenceResearchHandoff',
      messageParams: { runId: 'run-77', statusKey: 'queued', sourceCount: 0, gapCount: 0 },
      content: null,
    })
    const { unmount } = renderSemantic(message, onOpenRun)

    expect(screen.getByRole('status')).toHaveTextContent('Queued')
    expect(screen.queryByRole('button', { name: 'Open the run' })).not.toBeInTheDocument()

    unmount()
    runMocks.query.data = {
      id: 'run-77',
      status: 'completed',
      sources: [{ title: 'Source one' }, { title: 'Source two' }],
    }
    renderSemantic(message, onOpenRun)

    expect(screen.getByRole('status')).toHaveTextContent('Completed')
    expect(screen.getByText('2 sources · no gaps')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open the run' }))
    expect(onOpenRun).toHaveBeenCalledWith('run-77')
  })

  it('renders a message_key body through the catalogue and a plain body verbatim', () => {
    renderSemantic(
      messageView({
        semanticType: 'capability_handoff',
        messageKey: 'chat.runtime.capabilityHandoff',
        messageParams: { runId: 'run-1' },
        content: 'raw fallback text that must not be shown',
      })
    )

    expect(screen.getByText('Starting a capability run for this.')).toBeInTheDocument()
    expect(screen.queryByText('raw fallback text that must not be shown')).toBeNull()
  })

  it.each([
    [
      'en' as const,
      'I could not verify whether an internal capability was available for this message, so I withheld it instead of silently treating it as absent.',
    ],
    [
      'de' as const,
      'Ich konnte für diese Nachricht nicht überprüfen, ob eine interne Fähigkeit verfügbar war. Deshalb habe ich sie zurückgehalten, statt sie stillschweigend als nicht vorhanden zu behandeln.',
    ],
  ])(
    'renders withheld-unverified capability truth in %s without internal payload',
    (locale, copy) => {
      const rawErrorPayload = 'RAW_ATOMIC_ROLLOUT_SECRET_STACKTRACE_0932'
      const rawMessageKey = 'chat.notice.capabilityWithheldUnverified'
      const message = messageView({
        semanticType: 'system_notice',
        messageKey: rawMessageKey,
        messageParams: {},
        content: rawErrorPayload,
      })
      const { container } = render(
        <NextIntlClientProvider
          locale={locale}
          messages={{ chat: chatMessages[locale] }}
          timeZone="Europe/Vienna"
        >
          <SemanticMessage
            message={message}
            presentation={presentSemanticMessage(message)}
            onAnswerProposal={null}
            onOpenRun={null}
          />
        </NextIntlClientProvider>
      )

      expect(screen.getByText(copy)).toBeInTheDocument()
      expect(container).not.toHaveTextContent('atomic_context_read')
      expect(container).not.toHaveTextContent(rawErrorPayload)
      expect(container).not.toHaveTextContent(rawMessageKey)
    }
  )

  it.each(['en', 'de'] as const)(
    'renders the Public Web uncertainty notice in %s without internal readiness payload',
    (locale) => {
      const message = messageView({
        semanticType: 'system_notice',
        messageKey: 'chat.notice.capabilityUnverified',
        messageParams: { capabilities: 'Public Web Search', count: 1 },
        content:
          'credential key=raw-secret provider=brave public_web_search_provider_readiness web_search sara.web.research chat.notice.capabilityUnverified',
      })
      const { container } = render(
        <NextIntlClientProvider
          locale={locale}
          messages={{ chat: chatMessages[locale] }}
          timeZone="Europe/Vienna"
        >
          <SemanticMessage
            message={message}
            presentation={presentSemanticMessage(message)}
            onAnswerProposal={null}
            onOpenRun={null}
          />
        </NextIntlClientProvider>
      )

      expect(container).toHaveTextContent('Public Web Search')
      expect(container).not.toHaveTextContent('raw-secret')
      expect(container).not.toHaveTextContent('brave')
      expect(container).not.toHaveTextContent('public_web_search_provider_readiness')
      expect(container).not.toHaveTextContent('web_search')
      expect(container).not.toHaveTextContent('sara.web.research')
      expect(container).not.toHaveTextContent('chat.notice.capabilityUnverified')
    }
  )

  it.each([
    ['tool_schema_rejected', 'Claude Opus 5.5', 'ein Werkzeug von SARA ein ungültiges Format hat', 'a SARA tool has an invalid format'],
    ['request_rejected', 'Claude Opus 5.5', 'hat die Anfrage als fehlerhaft abgelehnt', 'rejected the request as invalid'],
    ['price_unavailable', 'qwen4-max', 'weil für das Modell kein Preis hinterlegt ist', 'because no price is configured for the model'],
    ['budget_unavailable', 'DeepSeek', 'kein nutzbares KI-Budget', 'no usable workspace AI budget'],
    ['budget_exhausted', 'DeepSeek', 'das aktuelle KI-Budget', 'the current workspace AI budget'],
    ['timeout', 'Claude Opus 5.5', 'nicht rechtzeitig geantwortet', 'did not respond in time'],
  ].flatMap(([reason, model, de, en]) => ([
    { locale: 'de' as const, reason, model, cause: de, resend: 'noch einmal' },
    { locale: 'en' as const, reason, model, cause: en, resend: 'send the question again' },
  ])))('renders the model and $reason in $locale', ({ locale, reason, model, cause, resend }) => {
    const message = messageView({
      semanticType: 'error_notice',
      messageKey: 'chat.notice.providerFailed',
      messageParams: { provider: model, reason },
      content: 'raw fallback text',
    })
    const { container } = render(
      <NextIntlClientProvider
        locale={locale}
        messages={{ chat: chatMessages[locale] }}
        timeZone="Europe/Vienna"
      >
        <SemanticMessage
          message={message}
          presentation={presentSemanticMessage(message)}
          onAnswerProposal={null}
          onOpenRun={null}
        />
      </NextIntlClientProvider>
    )

    const notice = screen.getByText(text => text.includes(`${model} `) && text.includes(cause!))
    expect(notice.textContent?.includes(resend)).toBe(reason === 'timeout')
    if (reason === 'tool_schema_rejected') expect(notice).not.toHaveTextContent(/Anfrage anpassen|adjust the request/)
    expect(container).not.toHaveTextContent('raw fallback text')
  })

  it('falls back to plain and warns in development for an unknown semantic type', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const message = messageView({
      semanticType: 'a_type_this_frontend_does_not_know',
      content: 'A body from a newer backend.',
    })
    const { container } = renderSemantic(message)

    expect(screen.getByText('A body from a newer backend.')).toBeInTheDocument()
    expect(container.querySelector('[data-renderer="prose"]')).not.toBeNull()
    expect(warn).toHaveBeenCalledOnce()

    warn.mockRestore()
  })

  it('states verb, target and consequence on a controlled write proposal', () => {
    renderSemantic(
      messageView({
        semanticType: 'controlled_write_proposal',
        content: 'The phone number would change.',
        messageParams: {
          verbKey: 'chat.write.verb.update',
          targetLabel: 'Wiener Anlagen Leasing',
          consequenceKey: 'chat.write.consequence.updateContact',
          requiresConfirmation: true,
        },
      })
    )

    expect(screen.getByText('Update')).toBeInTheDocument()
    expect(screen.getByText('Wiener Anlagen Leasing')).toBeInTheDocument()
    expect(screen.getByText('The contact record changes for everyone.')).toBeInTheDocument()
    expect(screen.getByText('Needs your confirmation before it runs')).toBeInTheDocument()
  })

  it('takes the confirmation requirement from the backend, never from a client rule', () => {
    const onAnswer = vi.fn()
    const { container } = renderWithIntl(
      <SemanticMessage
        message={messageView({
          semanticType: 'controlled_write_proposal',
          content: 'A change with no gate.',
          messageParams: { targetLabel: 'A file', requiresConfirmation: false },
        })}
        presentation={presentSemanticMessage(
          messageView({
            semanticType: 'controlled_write_proposal',
            content: 'A change with no gate.',
            messageParams: { targetLabel: 'A file', requiresConfirmation: false },
          })
        )}
        onAnswerProposal={onAnswer}
        onOpenRun={null}
      />
    )

    expect(screen.getByText('Runs without a further confirmation')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull()
    expect(container.querySelector('[data-requires-confirmation="false"]')).not.toBeNull()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })
})


describe('completed-write notice presentation', () => {
  it.each([
    ['de', 'writeInterruptedTask'], ['en', 'writeInterruptedTask'],
    ['de', 'writeInterrupted'], ['en', 'writeInterrupted'],
  ] as const)('renders stored %s %s notices quietly and states the incomplete remainder', (locale, key) => {
    const message = messageView({ semanticType: 'error_notice', messageKey: `chat.notice.${key}`,
      messageParams: { count: 1, names: '"Confirmed TEST task"', namedCount: 1, unnamedCount: 0 },
      content: 'Old compatibility fallback without the remainder' })
    const presentation = presentSemanticMessage(message)
    expect(presentation.rendererId).toBe('errorNotice') // Terminal outcome semantics stay intact.
    const { container } = render(<NextIntlClientProvider locale={locale} messages={{ chat: chatMessages[locale] }} timeZone="Europe/Vienna">
      <SemanticMessage message={message} presentation={presentation} onAnswerProposal={null} onOpenRun={null} />
    </NextIntlClientProvider>)
    expect(container.querySelector('[data-renderer="systemNotice"][data-tone="quiet"]')).not.toBeNull()
    expect(container.querySelector('[data-tone="danger"]')).toBeNull()
    expect(container).toHaveTextContent('Confirmed TEST task')
    expect(container).toHaveTextContent(chatMessages[locale].notice[key].split('. ').at(-1)!)
    expect(container).not.toHaveTextContent('Old compatibility fallback')
    expect(container.textContent).not.toMatch(/noch einmal|schick|send.*again|try again/i)
  })

  it('preserves danger styling for an unrelated error notice', () => {
    const message = messageView({ semanticType: 'error_notice', messageKey: 'chat.notice.runFailed',
      messageParams: { reason: 'worker_failed' } })
    const { container } = render(<NextIntlClientProvider locale="en" messages={{ chat: chatMessages.en }} timeZone="Europe/Vienna">
      <SemanticMessage message={message} presentation={presentSemanticMessage(message)} onAnswerProposal={null} onOpenRun={null} />
    </NextIntlClientProvider>)
    expect(container.querySelector('[data-renderer="errorNotice"][data-tone="danger"]')).not.toBeNull()
  })
})


describe('Proactive system wake display', () => {
  it.each(['de', 'en'] as const)('keeps full system source collapsed by default in %s and leaves human text untouched', (locale) => {
    const content = '[PROACTIVE WAKE-UP — SYSTEM GENERATED]\n{"wake_id":"wake-1","wake_prompt":"Owner instructions","deltas":[]}'
    const message = messageView({ role: 'system', semanticType: 'system_notice', messageKey: 'chat.runtime.proactiveWake', content, messageParams: { proactive_wake_id: 'wake-1' } })
    const view = render(<NextIntlClientProvider locale={locale} messages={{ chat: chatMessages[locale], settings: proactiveSettingsMessages[locale] }}>
      <SemanticMessage message={message} presentation={presentSemanticMessage(message)} onAnswerProposal={null} onOpenRun={null} />
    </NextIntlClientProvider>)
    expect(screen.getByText(locale === 'de' ? 'Geweckt' : 'Awakened')).toBeInTheDocument()
    const source = view.container.querySelector('details pre')!
    expect(source.textContent).toBe(content)
    expect(source).not.toBeVisible()
    fireEvent.click(screen.getByText('Details'))
    expect(source).not.toBeVisible()
    fireEvent.click(screen.getByText(proactiveSettingsMessages[locale].proactive.wakeSource))
    expect(source).toBeVisible()
    view.unmount()
    const human = messageView({ role: 'user', semanticType: 'plain', content, messageParams: { proactive_wake_id: 'wake-1' } })
    const normal = render(<NextIntlClientProvider locale={locale} messages={{ chat: chatMessages[locale], settings: proactiveSettingsMessages[locale] }}>
      <SemanticMessage message={human} presentation={presentSemanticMessage(human)} onAnswerProposal={null} onOpenRun={null} />
    </NextIntlClientProvider>)
    expect(normal.container.querySelector('[data-renderer="prose"]')?.textContent).toBe(content)
    expect(normal.container.querySelector('details')).toBeNull()
  })
  it('formats a historical marked plain system carrier and keeps its source nested under Details', () => {
    const message = messageView({ role: 'system', semanticType: 'plain', content: '[PROACTIVE WAKE-UP — SYSTEM GENERATED]\n{}', messageParams: { proactive_wake_id: 'old-wake' } })
    const view = render(<NextIntlClientProvider locale="en" messages={{ chat: chatMessages.en, settings: proactiveSettingsMessages.en }}>
      <SemanticMessage message={message} presentation={presentSemanticMessage(message)} onAnswerProposal={null} onOpenRun={null} />
    </NextIntlClientProvider>)
    expect(screen.getByText('Awakened')).toBeVisible()
    expect(view.container.querySelector('[data-renderer="prose"]')).toBeNull()
    const raw = view.container.querySelector('details details pre')!
    expect(raw).not.toBeVisible()
    fireEvent.click(screen.getByText('Details'))
    expect(raw).not.toBeVisible()
    fireEvent.click(screen.getByText(proactiveSettingsMessages.en.proactive.wakeSource))
    expect(raw).toBeVisible()
    expect(raw.textContent).toContain('[PROACTIVE WAKE-UP — SYSTEM GENERATED]')
    expect(message.content).toBe('[PROACTIVE WAKE-UP — SYSTEM GENERATED]\n{}')
  })
})
