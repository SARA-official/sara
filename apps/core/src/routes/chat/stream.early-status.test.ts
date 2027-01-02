import { readFile } from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { sql } from 'kysely'

const streamPath = path.resolve(process.cwd(), 'src/routes/chat/stream.ts')

async function readStreamSource(): Promise<string> {
  return readFile(streamPath, 'utf8')
}

async function streamFunction(name: string, bindings: Record<string, unknown> = {}) {
  const source = await readStreamSource()
  const file = ts.createSourceFile('stream.ts', source, ts.ScriptTarget.Latest, true)
  const declaration = file.statements.find((node) =>
    ts.isFunctionDeclaration(node) && node.name?.text === name
  )
  expect(declaration, `Missing production function ${name}`).toBeDefined()
  const compiled = ts.transpileModule(declaration!.getText(file), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  return new Function(...Object.keys(bindings), `${compiled}; return ${name}`)(...Object.values(bindings))
}

const preflightInput = {
  threadId: 'thread-1',
  sessionId: 'session-1',
  chatTurnId: 'turn-1',
  userMessageId: 'message-1',
  now: '2026-12-19T22:00:00.000Z',
}

describe('early live chat status on the SSE stream', () => {
  it('sends one deterministic primary preflight status immediately without a model or DB write', async () => {
    const emit = vi.fn()
    const send = await streamFunction('sendChatPreflightStatus', {
      sendSSEEvent: emit,
      describeChatToolActivity: () => ({ label: 'Reading sources' }),
      chatToolProgressKey: () => 'chat.tools.chatContextSources',
    })
    const first = send({}, preflightInput)
    const second = send({}, { ...preflightInput, now: '2026-12-19T22:00:03.000Z' })
    expect(emit).toHaveBeenCalledTimes(2)
    expect(emit.mock.calls[0]).toEqual([{}, 'working_state', expect.objectContaining({
      thread_id: 'thread-1', session_id: 'session-1', run_id: '',
      chat_turn_id: 'turn-1', user_message_id: 'message-1',
      tool_name: 'chat_context_sources', presentation_scope: 'primary',
      phase: 'started', status: 'running', step_index: 0,
      progress_key: 'chat.tools.chatContextSources',
      params: {
        runtime_event_id: 'chat.preflight:turn-1:message-1',
        status_source: 'preflight',
        preflight: 'true',
      },
      created_at: '2026-12-19T22:00:00.000Z',
    }), 'primary'])
    expect(first.params.runtime_event_id).toBe(second.params.runtime_event_id)
  })

  it('marks live phases as live and keeps an optional provisional thinking line explicit', async () => {
    const build = await streamFunction('chatLiveStatusWorkingState', {
      describeChatToolActivity: () => ({ label: 'Reading memory' }),
      chatToolProgressKey: () => 'chat_context_memory',
    })
    const live = build({
      tenantId: 'tenant-1', threadId: 'thread-1', sessionId: 'session-1', chatTurnId: 'turn-1',
      sourceMessageId: 'message-1', eventId: 'event-1', toolName: 'chat_context_memory',
      progressKey: 'chat_context_memory', label: null, detail: null, statusMessage: null,
      preflight: false, phase: 'started', status: 'running',
      createdAt: '2026-12-19T22:00:01.000Z',
    })
    expect(live).toMatchObject({
      thread_id: 'thread-1', session_id: 'session-1', run_id: '',
      chat_turn_id: 'turn-1', tool_name: 'chat_context_memory',
      presentation_scope: 'primary', phase: 'started', status: 'running',
      progress_key: 'chat_context_memory',
      params: { runtime_event_id: 'event-1', status_source: 'live' },
      created_at: '2026-12-19T22:00:01.000Z',
    })
    expect(live.params).not.toHaveProperty('preflight')

    const provisional = build({
      tenantId: 'tenant-1', threadId: 'thread-1', sessionId: 'session-1', chatTurnId: 'turn-1',
      sourceMessageId: 'message-1', eventId: 'event-2', toolName: 'chat_context_sources',
      progressKey: 'chat_context_sources', label: null, detail: null,
      statusMessage: 'Ich prüfe zuerst, ob deine Frage einen kurzen Vorlauf braucht …',
      preflight: true, phase: 'started', status: 'running',
      createdAt: '2026-12-19T22:00:02.000Z',
    })
    expect(provisional.params).toMatchObject({
      runtime_event_id: 'event-2', status_source: 'preflight', preflight: 'true',
      status_message: 'Ich prüfe zuerst, ob deine Frage einen kurzen Vorlauf braucht …',
    })
    expect(provisional.presentation_scope).toBe('primary')
  })

  it('forwards a live phase event from the realtime bus to the SSE subscriber and unsubscribes on close', async () => {
    const afterAt = new Date('2026-12-19T22:00:00.000Z')
    const onWorkingState = vi.fn()
    const onHeartbeat = vi.fn()
    const setIntervalSpy = vi.fn(() => 123 as unknown as ReturnType<typeof setInterval>)
    const clearIntervalSpy = vi.fn()
    const unsubscribe = vi.fn()
    const close = vi.fn()
    const subscribe = vi.fn((_scope: unknown, listener: (event: any) => void) => {
      listener({
        tenantId: 'tenant-1', threadId: 'thread-1', sessionId: 'session-1',
        chatTurnId: 'turn-1', sourceMessageId: 'message-1', eventId: 'live-1',
        toolName: 'chat_context_memory', progressKey: 'chat_context_memory',
        label: null, detail: null, statusMessage: null,
        preflight: false, phase: 'started', status: 'running',
        createdAt: '2026-12-19T22:00:01.000Z',
      })
      return unsubscribe
    })
    const buildLive = vi.fn((event: any) => ({ marker: 'live-status', event }))
    const wait = await streamFunction('waitForCanonicalAgentChatReply', {
      sql,
      activeCanonicalSseStreams: 0,
      beginLogolyticsSpan: () => undefined,
      listenForChatMessageWake: async () => ({ close, version: 0, wait: vi.fn() }),
      subscribeChatPhaseRealtimeEvents: subscribe,
      chatLiveStatusWorkingState: buildLive,
      setInterval: setIntervalSpy,
      clearInterval: clearIntervalSpy,
      withDatabaseConnectionScope: (read: () => unknown) => read(),
      chatService: { getThreadById: async () => ({ id: 'thread-1' }) },
      agentSessionRepository: {
        agentSessionScope: () => ({}),
        streamReadPreparationRetry: async () => null,
        streamReadTerminalSessionAndActiveRun: async () => undefined,
        streamReadToolStep: async () => undefined,
      },
      ChatCanonicalRuntimeProjectionService: class { async loadOne() { return null } },
    })
    const selectFrom = (table: string) => {
      const chain: any = { select: () => chain, where: () => chain, orderBy: () => chain,
        limit: () => chain, execute: async () => [],
        executeTakeFirst: async () => table === 'chat_messages' ? { created_at: afterAt }
          : table === 'chat_turn' ? { status: 'running', active_run_id: null,
            agent_session_id: 'session-1', terminal_reason: null } : undefined }
      return chain
    }
    await wait({ db: { selectFrom }, tenantId: 'tenant-1', threadId: 'thread-1',
      userId: 'actor-1', turnId: 'turn-1', afterMessageId: 'message-1',
      sessionId: 'session-1', runId: null, allPersistedMessages: false,
      onWorkingState, onHeartbeat, timeoutMs: 0 })
    expect(subscribe).toHaveBeenCalledWith({
      userId: 'actor-1',
      tenantId: 'tenant-1', threadId: 'thread-1', sessionId: 'session-1',
      chatTurnId: 'turn-1', sourceMessageId: 'message-1',
    }, expect.any(Function))
    expect(buildLive).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'live-1' }))
    expect(onWorkingState).toHaveBeenCalledWith(expect.objectContaining({ marker: 'live-status' }))
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 1000)
    expect(clearIntervalSpy).toHaveBeenCalledWith(123)
  })

  it('sends the initial primary status inside the non-terminal admission block before waiting', async () => {
    const source = await readStreamSource()
    const handlerStart = source.indexOf("fastify.post(\n    '/api/chat/stream'")
    const handlerEnd = source.indexOf("fastify.get(\n    '/api/chat/engine-presets'", handlerStart)
    const handler = source.slice(handlerStart, handlerEnd)
    const terminal = handler.indexOf('canonicalAgentRuntimeIsTerminal')
    const preflight = handler.indexOf('sendChatPreflightStatus(reply, {', terminal)
    const admission = handler.indexOf('sendChatTurnAdmission(reply, {', terminal)
    const wait = handler.indexOf('await waitForCanonicalAgentChatReply({', terminal)
    expect(terminal).toBeGreaterThan(-1)
    expect(preflight).toBeGreaterThan(terminal)
    expect(admission).toBeGreaterThan(-1)
    expect(wait).toBeGreaterThan(preflight)
    expect(wait).toBeGreaterThan(admission)
    expect(handler.slice(terminal, wait)).toContain('if (!canonicalAgentRuntimeIsTerminal)')
  })
})


it('wake version exposes final reply persistence even without another turn update', async () => {
  const source = await readFile(path.resolve(process.cwd(), 'src/db/repositories/agentSession.ts'), 'utf8')
  const start = source.indexOf('export function streamReadTurnWakeVersion')
  const end = source.indexOf('\nexport function streamReadTerminalSessionAndActiveRun', start)
  expect(start).toBeGreaterThan(-1)
  const wakeVersion = source.slice(start, end)
  expect(wakeVersion).toContain("'turn.final_message_id as turn_final_message_id'")
  expect(wakeVersion).toContain("'turn.completed_at as turn_completed_at'")
})


it('timer skip recognizes final_message_id/completed_at reply persistence and delivers the reply', async () => {
  const afterAt = new Date('2026-12-20T00:00:00.000Z')
  const final = { id: 'final', thread_id: 'thread', role: 'assistant', content: 'Answer',
    chat_turn_id: 'turn', chat_turn_user_message_id: 'message', semantic_type: 'plain',
    agent_session_id: 'session', agent_session_run_id: 'run',
    created_at: new Date(afterAt.getTime() + 1) }
  let wakeRow: Record<string, unknown> = {
    turn_status: 'running', turn_final_message_id: null, turn_completed_at: null,
  }
  let fullReads = 0
  let wakeRowReads = 0
  let waits = 0
  const seen: string[] = []
  const wake = {
    ready: true,
    version: 0,
    close: vi.fn(),
    wait: async () => {
      seen.push(`${fullReads}/${wakeRowReads}`)
      waits += 1
      if (waits === 3) {
        wakeRow = { turn_status: 'running', turn_final_message_id: 'final',
          turn_completed_at: '2026-12-20T00:00:05.000Z' }
      }
    },
  }
  const wait = await streamFunction('waitForCanonicalAgentChatReply', {
    sql, activeCanonicalSseStreams: 0, beginLogolyticsSpan: () => undefined,
    listenForChatMessageWake: async () => wake,
    withDatabaseConnectionScope: (read: () => unknown) => read(),
    chatTurnLifecycleService: { getByUserMessage: async () => ({
      id: 'turn', final_message_id: 'final', agent_session_id: 'session', active_run_id: null,
    }) },
    chatService: {
      listTurnMessages: async () => {
        fullReads += 1
        return wakeRow.turn_final_message_id === 'final' ? [final] : []
      },
    },
    agentSessionRepository: {
      agentSessionScope: () => ({}),
      streamReadPreparationRetry: async () => null,
      streamReadTurnWakeVersion: async () => { wakeRowReads += 1; return wakeRow },
      streamReadTerminalSessionAndActiveRun: async () => undefined,
      streamReadToolStep: async () => undefined,
    },
    ChatCanonicalRuntimeProjectionService: class { async loadOne() { return null } },
  })
  const db = { selectFrom: (table: string) => {
    const query: any = { select: () => query, where: () => query,
      executeTakeFirst: async () => table === 'chat_messages' ? { created_at: afterAt }
        : table === 'chat_turn' ? { status: 'running', active_run_id: null,
          agent_session_id: 'session', terminal_reason: null } : undefined }
    return query
  } }
  const onPersistedMessage = vi.fn()
  const result = await wait({ db, tenantId: 'tenant', threadId: 'thread', userId: 'owner',
    turnId: 'turn', afterMessageId: 'message', sessionId: 'session', runId: null,
    allPersistedMessages: true, onPersistedMessage, timeoutMs: 60_000 })
  expect(result.kind).toBe('reply')
  expect(result.reply.id).toBe('final')
  expect(seen).toEqual(['1/0', '2/1', '2/2'])
  expect({ fullReads, wakeRowReads }).toEqual({ fullReads: 3, wakeRowReads: 3 })
  expect(onPersistedMessage).toHaveBeenCalledWith(final, true)
})

it('projects only the read number and area from the private routing envelope', async () => {
  const build = await streamFunction('chatLiveStatusWorkingState', {
    describeChatToolActivity: () => ({ label: 'Reading' }), chatToolProgressKey: () => 'workspace_read',
  })
  const event = build({ eventId: 'chat.read:12:started', toolName: 'workspace_read', phase: 'started',
    read: { userId: 'private', runId: 'private', number: 12, key: 'chat.workspaceRead.note.list' } })
  expect(event.params).toEqual({ runtime_event_id: 'chat.read:12:started', status_source: 'live',
    read_number: '12', workspace_read_key: 'chat.workspaceRead.note.list' })
  expect(JSON.stringify(event)).not.toContain('private')
})
