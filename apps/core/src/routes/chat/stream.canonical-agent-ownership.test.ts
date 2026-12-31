import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import ts from 'typescript'
import { sql } from 'kysely'
import { z } from 'zod'

const streamPath = path.resolve(process.cwd(), 'src/routes/chat/stream.ts')

async function readStreamSource(): Promise<string> {
  return readFile(streamPath, 'utf8')
}

describe('Canonical Chat stream ownership', () => {
  it('projects persisted Broker provenance instead of model-authored provider prose', async () => {
    const source = await readStreamSource()
    const repository = await readFile(path.resolve(process.cwd(), 'src/db/repositories/agentSession.ts'), 'utf8')
    const step = repository.slice(repository.indexOf('export function streamReadToolStep(')).split('\n}')[0]
    expect(source).toContain('agentSessionRepository.streamReadToolStep(')
    expect(step).toContain(".select(['input_json', 'normalized_input_json', 'result_json'])")
    expect(source).toContain('chatToolSourceFromResult(step?.result_json, eventSource)')
    expect(source).toContain('...chatToolSourceParams(source)')
    expect(source).toContain("['connected_system_read', 'connected_result_read'].includes(toolName)")
    expect(source).not.toContain("readString(step?.input_json, 'source_provider')")
  })

  it('does not emit a non-agent intent restatement as assistant content', async () => {
    const source = await readStreamSource()

    expect(source).not.toContain('buildTurnIntentRestatement')
    expect(source).not.toContain('TURN_INTENT_RESTATEMENT_')
    expect(source).not.toContain('Turn intent restatement failed')

    const chatHandler = source.slice(
      source.indexOf("fastify.post(\n    '/api/chat/stream'"),
      source.indexOf("fastify.get(\n    '/api/chat/engine-presets'")
    )
    expect(chatHandler).not.toContain("sendSSEEvent(reply, 'content'")
  })

  it('contains no legacy semantic router, Sidecar, direct search, or canned reply source', async () => {
    const source = await readStreamSource()
    const chatHandlerStart = source.indexOf("fastify.post(\n    '/api/chat/stream'")
    const chatHandlerEnd = source.indexOf(
      "fastify.get(\n    '/api/chat/engine-presets'",
      chatHandlerStart
    )
    const chatHandler = source.slice(chatHandlerStart, chatHandlerEnd)
    const runtimeLoad = chatHandler.indexOf(
      'const canonicalAgentRuntime = await loadCanonicalAgentChatRuntime'
    )
    const guard = chatHandler.indexOf('if (!canonicalAgentRuntime) {', runtimeLoad)
    const canonicalWait = chatHandler.indexOf(
      'const result = await waitForCanonicalAgentChatReply(',
      guard
    )
    const guardedBlock = chatHandler.slice(guard, canonicalWait)

    expect(chatHandlerStart).toBeGreaterThan(-1)
    expect(chatHandlerEnd).toBeGreaterThan(chatHandlerStart)
    expect(runtimeLoad).toBeGreaterThan(-1)
    expect(guard).toBeGreaterThan(runtimeLoad)
    expect(canonicalWait).toBeGreaterThan(guard)
    expect(chatHandler).not.toContain('if (canonicalAgentRuntime)')
    expect(guardedBlock).toContain('CHAT_CANONICAL_RUNTIME_NOT_AVAILABLE')
    expect(guardedBlock).toContain('finishSSE(reply)')
    expect(guardedBlock).toMatch(/await closeTelemetrySession\(\)\s+return/u)

    // Deliberately name only semantic/canned execution symbols. Mechanical parsing and security
    // validation may continue to use regular expressions in this route.
    for (const forbiddenSourceFragment of [
      "from '../../services/SearchService'",
      "from '../../services/chat/SidecarFacadeService'",
      'searchService.search',
      'sidecarFacadeService',
      'resolveInjectedTools({',
      'capabilityChatExecutionService.maybeExecutePromotedReadonly',
      'capabilityEngineService.assessDemand',
      'shouldSearchWeb',
      'performWebSearch',
      'buildDeterministicNewsDigest',
      'buildDeterministicWorkspaceInsight',
      'buildFastPathReply',
      'buildActiveHatGoalsResponse',
      'buildLowSignalFallbackText',
      'buildWorkspaceBriefFallbackText',
      'formatWorkspaceFollowupFromAnchor',
      'formatExternalProviderUnavailable',
      'isGoalQuery',
      'isHatContextQuery',
      'isCapabilityQuestion',
      'isGeneralNewsQuery',
      'inferChatIntentClass',
      'shouldLoadWorkspaceTasks',
      'isConversationalWorkspaceBriefQuery',
      'isWorkspaceFollowupQuery',
      'looksWorkspaceRecencyRequest',
    ]) {
      expect(source, forbiddenSourceFragment).not.toContain(forbiddenSourceFragment)
    }

    // The unrelated authenticated AI connection test remains allowed to construct AIService.
    expect(source).toContain("workload: 'chat.connection_test'")
  })

  it('returns only the safe effective chat default beside configured presets', async () => {
    const source = await readStreamSource()
    const routeStart = source.indexOf("fastify.get(\n    '/api/chat/engine-presets'")
    const routeEnd = source.indexOf("fastify.get(\n    '/api/chat/ai/test'", routeStart)
    const route = source.slice(routeStart, routeEnd)

    expect(routeStart).toBeGreaterThan(-1)
    expect(routeEnd).toBeGreaterThan(routeStart)
    expect(route).toContain("runtimeKey: 'canonical_agent.chat'")
    expect(route).toContain('aiModelRuntimeResolver.getReadiness({')
    expect(route).toContain("required: ['presets', 'effective_default']")
    expect(route).toContain("required: ['model', 'provider']")
    expect(route).toContain(
      'return reply.send({ presets, effective_default: effectiveDefault, models, skills })'
    )
    expect(route).toContain(
      'aiModelRuntimeResolver.listAvailableChatModels(request.tenantId, userId)'
    )
    expect(route).toContain('listChatProcedureSkills(getDatabase(), request.tenantId)')
    expect(route).toContain('return reply.send({ presets: [], effective_default: null })')
    expect(route).not.toContain('credential_configured')
    expect(route).not.toContain('apiKey')
    expect(route).not.toContain('credentialId')
  })

  it('uses stream only as a Demo attach/resume fallback and bypasses queue observation', async () => {
    const source = await readStreamSource()
    const handlerStart = source.indexOf("fastify.post(\n    '/api/chat/stream'")
    const handlerEnd = source.indexOf("fastify.get(\n    '/api/chat/engine-presets'", handlerStart)
    const handler = source.slice(handlerStart, handlerEnd)
    const requestedTurn = handler.indexOf('const requestedTurn = body.message_id')
    const attach = handler.indexOf('demoRequestChatExecutor.start', requestedTurn)
    const runtimeLoad = handler.indexOf(
      'const canonicalAgentRuntime = await loadCanonicalAgentChatRuntime',
      attach
    )

    expect(attach).toBeGreaterThan(requestedTurn)
    expect(runtimeLoad).toBeGreaterThan(attach)
    expect(handler.slice(attach, runtimeLoad)).toContain("trigger: 'stream_attach'")
    expect(handler).toContain('canonicalAgentRuntime.run_id || isDemoRequestChatExecutionEnabled()')
    expect(handler).toContain('!isDemoRequestChatExecutionEnabled() &&')
  })

  it('reattaches evidence research to a real assistant reply without finalizing on a placeholder', async () => {
    const source = await readStreamSource()
    const handlerStart = source.indexOf("fastify.post(\n    '/api/chat/stream'")
    const handlerEnd = source.indexOf("fastify.get(\n    '/api/chat/engine-presets'", handlerStart)
    const handler = source.slice(handlerStart, handlerEnd)
    const turnLookup = handler.indexOf('const requestedTurn = body.message_id')
    const evidenceLookup = handler.indexOf(
      'evidenceResearchRunService.getRunBySourceMessage',
      turnLookup
    )
    const evidenceStarted = handler.indexOf("'evidence_research_started'", evidenceLookup)
    const backgroundLookup = handler.indexOf(
      ".where('semantic_type', '=', 'background_handoff')",
      evidenceStarted
    )
    const candidateResolution = handler.indexOf(
      'const finalCandidateIds: string[] = []',
      backgroundLookup
    )
    const persistedReplyGuard = handler.indexOf("if (persistedReply && persistedReply.semantic_type !== 'error_notice') {", candidateResolution)
    const persistedMessage = handler.indexOf("'persisted_message'", candidateResolution)
    const done = handler.indexOf('finishSSE(reply)', persistedMessage)

    expect(turnLookup).toBeGreaterThan(-1)
    expect(evidenceLookup).toBeGreaterThan(turnLookup)
    expect(evidenceStarted).toBeGreaterThan(evidenceLookup)
    expect(backgroundLookup).toBeGreaterThan(evidenceStarted)
    expect(candidateResolution).toBeGreaterThan(backgroundLookup)
    expect(persistedReplyGuard).toBeGreaterThan(candidateResolution)
    expect(persistedMessage).toBeGreaterThan(persistedReplyGuard)
    expect(done).toBeGreaterThan(persistedMessage)
    expect(handler.slice(evidenceStarted, persistedReplyGuard)).not.toContain('finishSSE(reply)')
    expect(handler.slice(evidenceLookup, persistedMessage)).toContain(
      'requestedTurn?.final_message_id'
    )
    expect(handler.slice(evidenceLookup, persistedMessage)).toContain(
      'backgroundHandoff?.superseded_by_message_id'
    )
    expect(handler.slice(evidenceLookup, persistedMessage)).toContain("if (persistedReply && persistedReply.semantic_type !== 'error_notice')")
    expect(handler.slice(evidenceLookup, persistedMessage)).not.toContain(
      'message: {\n                    ...evidenceHandoff'
    )
  })

  it('rejects placeholder, self, wrong-thread, and non-assistant final targets', async () => {
    const source = await readStreamSource()
    const candidateStart = source.indexOf('const excludedPlaceholderIds = new Set(')
    const candidateEnd = source.indexOf("if (persistedReply && persistedReply.semantic_type !== 'error_notice') {", candidateStart)
    const candidateBlock = source.slice(candidateStart, candidateEnd)

    expect(candidateStart).toBeGreaterThan(-1)
    expect(candidateEnd).toBeGreaterThan(candidateStart)
    expect(candidateBlock).toContain('evidenceHandoff.id')
    expect(candidateBlock).toContain('backgroundHandoff?.id')
    expect(candidateBlock).toContain('!excludedPlaceholderIds.has(candidateId)')
    expect(candidateBlock).toContain(".where('thread_id', '=', body.thread_id)")
    expect(candidateBlock).toContain(".where('role', '=', 'assistant')")
    expect(candidateBlock).toContain(".where('id', '!=', evidenceHandoff.id)")
    expect(candidateBlock).toContain("candidateQuery.where('id', '!=', backgroundHandoff.id)")
  })

  it('keeps live Demo attaches behind the durable and in-process execution fences', async () => {
    const source = await readStreamSource()
    const handlerStart = source.indexOf("fastify.post(\n    '/api/chat/stream'")
    const handlerEnd = source.indexOf("fastify.get(\n    '/api/chat/engine-presets'", handlerStart)
    const handler = source.slice(handlerStart, handlerEnd)
    const guardStart = handler.indexOf('const turnAlreadyExecuting =')
    const start = handler.indexOf('demoRequestChatExecutor.start', guardStart)
    const guardBlock = handler.slice(guardStart, start)

    expect(guardStart).toBeGreaterThan(-1)
    expect(start).toBeGreaterThan(guardStart)
    expect(guardBlock).toContain('requestedTurn.active_run_id !== null')
    expect(guardBlock).toContain("requestedTurn.status === 'running'")
    expect(guardBlock).toContain("requestedTurn.status === 'background'")
    expect(guardBlock).toContain('demoRequestChatExecutor.hasInFlight(requestedTurn.id)')
    expect(guardBlock).toContain("requestedTurn.status === 'queued'")
    expect(guardBlock).toContain('chatTurnLifecycleService.dispatchNext({')
    expect(guardBlock).toContain("requestedTurn.status === 'dispatching'")
    expect(guardBlock).toContain('chatTurnLifecycleService.getRequestDispatchForTurn({')
    for (const terminalStatus of ['completed', 'failed', 'cancelled']) {
      expect(guardBlock).not.toContain(`requestedTurn.status === '${terminalStatus}'`)
    }
  })
})


/** Execute only the selected production function/block with inert bindings, without loading the
 * route's worker/provider imports. The code under test is parsed from the current stream source. */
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
  const runtime = {
    activeCanonicalSseStreams: 0, beginLogolyticsSpan: () => undefined,
    withDatabaseConnectionScope: (read: () => unknown) => read(),
    setDatabaseScopeChatTurnId: vi.fn(),
    agentSessionRepository: {
      agentSessionScope: () => ({}), streamReadTerminalSessionAndActiveRun: async () => undefined,
      streamReadCurrentStep: async () => undefined,
    },
    ...bindings,
  }
  return new Function(...Object.keys(runtime), `${compiled}; return ${name}`)(...Object.values(runtime))
}

it.each([undefined, 'no_reply', 'cancelled'] as const)('ends the foreground stream and preserves the explicit turn outcome %s', async outcome => {
  const send = vi.fn()
  const finish = await streamFunction('finishSSE', { sendSSEEvent: send,
      deliverToStream: (_reply: unknown, write: () => void) => write() })
  const reply = { raw: { end: vi.fn() } }
  finish(reply, outcome)
  expect(send).toHaveBeenCalledWith(reply, 'done', outcome ? { outcome } : {}, 'primary')
  expect(reply.raw.end).toHaveBeenCalledTimes(1)
})

const admittedTurn = { id: 'turn-1', user_message_id: 'message-1', status: 'queued',
  final_message_id: null, cancel_requested_at: null, agent_session_id: 'session-1', active_run_id: null }

describe('accepted queued stream during worker outage', () => {
  it('keeps waiting for a bound, accepted turn when the worker is absent', async () => {
    const source = await readStreamSource()
    const workerFailure = source.indexOf(
      'if (!aiEmployeeWorkerAvailable && !isAcceptedTurnAwaitingReply(requestedTurn))'
    )
    expect(workerFailure).toBeGreaterThan(-1)
    expect(source.indexOf('await waitForCanonicalAgentChatReply({', workerFailure)).toBeGreaterThan(workerFailure)

    const isAwaitingReply = await streamFunction('isAcceptedTurnAwaitingReply')
    for (const status of ['queued', 'dispatching', 'running']) {
      expect(isAwaitingReply({ ...admittedTurn, status })).toBe(true)
    }
  })

  it.each([null, { ...admittedTurn, status: 'failed' },
    { ...admittedTurn, final_message_id: 'answer' },
    { ...admittedTurn, cancel_requested_at: new Date() }])('does not mask a refused or terminal turn %j', async (turn) => {
    const isAwaitingReply = await streamFunction('isAcceptedTurnAwaitingReply')
    expect(isAwaitingReply(turn)).toBe(false)
  })
})

describe('first visible status on authorized admission', () => {
  it('reports a queued admission in debug without pretending a tool or model has started', async () => {
    const emit = vi.fn()
    const send = await streamFunction('sendChatTurnAdmission', { sendSSEEvent: emit, turnsAheadOf: () => 1 })
    send({}, { threadId: 'thread-1', sessionId: 'session-1', runId: null, turn: admittedTurn })
    expect(emit).toHaveBeenCalledOnce()
    expect(emit.mock.calls[0]).toEqual([{}, 'working_state', expect.objectContaining({
      thread_id: 'thread-1', chat_turn_id: 'turn-1', user_message_id: 'message-1',
      tool_name: 'chat_turn_admission', run_id: '', status_key: 'queued', step_index: 0,
    }), 'debug'])
  })
  it('keeps the later verified run and queue diagnostics on the same debug lifecycle row', async () => {
    const emit = vi.fn()
    const send = await streamFunction('sendChatTurnAdmission', { sendSSEEvent: emit, turnsAheadOf: () => 3 })
    send({}, { threadId: 'thread-1', sessionId: 'session-1', runId: 'run-1', turn: { ...admittedTurn, status: 'running' } })
    expect(emit.mock.calls[0][2]).toMatchObject({ run_id: 'run-1', status_key: 'running' })
    send({}, { threadId: 'thread-1', sessionId: 'session-1', runId: null, turn: admittedTurn,
      queueBacklog: { blocked: true, activeRuns: 2, workerSlots: 2 } })
    expect(emit.mock.calls[1][2]).toMatchObject({ status_key: 'queued', state: 'queued_behind_active_runs', turns_ahead: 3 })
    expect(emit.mock.calls.every(call => call[3] === 'debug')).toBe(true)
  })
  it.each([
    { status: 'completed' }, { status: 'failed' }, { status: 'background' },
    { final_message_id: 'already-visible' }, { cancel_requested_at: new Date() },
  ])('does not reopen a finished/cancelled/handed-off turn: %j', async patch => {
    const emit = vi.fn()
    const send = await streamFunction('sendChatTurnAdmission', { sendSSEEvent: emit, turnsAheadOf: () => 0 })
    send({}, { threadId: 'thread-1', sessionId: 'session-1', runId: null, turn: { ...admittedTurn, ...patch } })
    expect(emit).not.toHaveBeenCalled()
  })

  async function admissionPrefix(options: { user?: boolean; thread?: boolean; turn?: boolean; holdTelemetry?: boolean } = {}) {
    const source = await readStreamSource()
    const start = source.indexOf('const body = streamRequestSchema.parse(request.body)')
    const end = source.indexOf('        if (body.message_id) {\n          const evidenceRun', start)
    expect(start).toBeGreaterThan(-1); expect(end).toBeGreaterThan(start)
    const log: string[] = []
    let release!: () => void, entered!: () => void
    const telemetryEntered = new Promise<void>(resolve => { entered = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const emit = vi.fn((_reply: unknown, event: string, _data: unknown, scope: string) => { log.push(`${event}:${scope}`) })
    const sender = await streamFunction('sendChatTurnAdmission', { sendSSEEvent: emit, turnsAheadOf: () => 0 })
    const getThread = vi.fn(async () => { log.push('authorize-thread'); return options.thread === false ? null : { id: 'thread-1' } })
    const getTurn = vi.fn(async (...args: unknown[]) => { log.push('read-exact-turn'); expect(args).toEqual(['tenant-1', 'thread-1', 'message-1']); return options.turn === false ? null : admittedTurn })
    const reply: any = { raw: { setHeader: vi.fn() }, status: vi.fn(() => reply), send: vi.fn() }
    const bindings = { request: { body: {}, user: options.user === false ? null : { id: 'owner' } }, tenantId: 'tenant-1', reply,
      streamRequestSchema: { parse: () => ({ thread_id: 'thread-1', message_id: 'message-1', messages: [] }) },
      chatService: { getThreadById: getThread }, chatTurnLifecycleService: { getByUserMessage: getTurn }, getDatabase: () => ({}),
      setDatabaseScopeChatTurnId: vi.fn(), sendSSEEvent: emit, sendChatTurnAdmission: sender, fastify: { log: { warn: vi.fn() } }, logTelemetryEvent: vi.fn(),
      telemetryService: { startSession: async () => { log.push('telemetry'); entered(); if (options.holdTelemetry) await held; return 'telemetry-1' } },
    }
    const compiled = ts.transpileModule(`async function prefix() { let sessionId = null, sseStarted = false; ${source.slice(start, end)} }`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText
    const running = new Function(...Object.keys(bindings), `${compiled}; return prefix()`)(...Object.values(bindings))
    return { running, release, telemetryEntered, log, emit, getThread, getTurn, reply }
  }
  it('sends the authorized admission before a held telemetry call and before any runtime/backlog hydration', async () => {
    const f = await admissionPrefix({ holdTelemetry: true })
    await f.telemetryEntered
    expect(f.log).toEqual(['authorize-thread', 'read-exact-turn', 'connected:debug', 'working_state:debug', 'telemetry'])
    f.release(); await f.running
  })
  it.each([{ user: false }, { thread: false }])('emits no status before authentication and thread access: %j', async options => {
    const f = await admissionPrefix(options); await f.running
    expect(f.emit).not.toHaveBeenCalled(); expect(f.getTurn).not.toHaveBeenCalled()
  })
  it('does not claim admission for an unknown exact turn', async () => {
    const f = await admissionPrefix({ turn: false }); await f.running
    expect(f.emit.mock.calls.map(call => call[1])).toEqual(['connected'])
  })
})

async function runHandoffBoundary(options: {
  runtime?: Record<string, unknown> | null
  runtimeError?: boolean
  disconnectDuringRead?: boolean
  disconnectDuringPersist?: boolean
  disconnected?: boolean
  notice?: { id: string } | null
} = {}) {
  const source = await readStreamSource()
  const start = source.indexOf('const latestRuntimeForHandoff = await loadCanonicalAgentChatRuntime({')
  const end = source.indexOf('} finally {', start)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  const controller = new AbortController()
  if (options.disconnected) controller.abort()
  const persist = vi.fn(async () => {
    if (options.disconnectDuringPersist) controller.abort()
    return options.notice === undefined ? { id: 'notice-1' } : options.notice
  })
  const emit = vi.fn()
  const runtime = options.runtime === undefined ? {
    session_id: 'current-session', run_id: 'current-run', turn_status: 'running',
    final_message_id: null, cancel_requested_at: null,
  } : options.runtime
  const bindings = {
    db: {}, tenantId: 'tenant-1', body: { thread_id: 'thread-1' }, requestedTurn: { id: 'turn-1' },
    streamClosed: controller, reply: { raw: { destroyed: false } }, actorContext: { traceId: 'trace-1' },
    fastify: { log: { warn: vi.fn() } }, finishSSE: vi.fn(), closeTelemetrySession: vi.fn(),
    loadCanonicalAgentChatRuntime: vi.fn(async () => {
      if (options.disconnectDuringRead) controller.abort()
      if (options.runtimeError) throw new Error('runtime read unavailable')
      return runtime
    }),
    persistChatSemanticNotice: persist,
    backgroundHandoffSemanticFields: (runId: string) => ({ semantic_type: 'background_handoff', message_params: { runId } }),
    sendSSEEvent: emit,
  }
  const compiled = ts.transpileModule(`async function boundary() { ${source.slice(start, end)} }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
  await new Function(...Object.keys(bindings), `${compiled}; return boundary()`)(...Object.values(bindings))
  return { persist, emit, controller }
}

describe('Canonical Chat foreground handoff boundary', () => {
  it.each(['turn-1', undefined])('reconciles a final reply even when the foreground deadline has just elapsed (turn %s)', async turnId => {
    const reply = { id: 'final-1', content: 'Completed reply', thread_id: 'thread-1', created_at: new Date(), role: 'assistant' }
    const chain: any = {
      select: () => chain, where: () => chain, orderBy: () => chain, limit: () => chain,
      executeTakeFirst: async () => reply,
    }
    const close = vi.fn()
    const wait = await streamFunction('waitForCanonicalAgentChatReply', {
      sql, listenForChatMessageWake: async () => ({ close, version: 0, wait: vi.fn() }),
      chatService: { getThreadById: async () => ({ id: 'thread-1' }) },
    })
    const result = await wait({
      db: { selectFrom: () => chain }, tenantId: 'tenant-1', threadId: 'thread-1',
      turnId, afterMessageId: null, timeoutMs: 0,
    })
    expect(result?.kind).toBe('reply')
    expect(result?.reply.id).toBe('final-1')
    expect(close).toHaveBeenCalledTimes(turnId ? 1 : 0)
  })

  it.each([false, true])('rechecks actor/thread access after a progress wake (revoked=%s)', async revoked => {
    const afterAt = new Date('2026-10-24T12:00:00Z')
    const message = { id: 'reply-1', thread_id: 'thread-1', role: 'assistant', content: 'Private answer',
      chat_turn_id: 'turn-1', chat_turn_user_message_id: 'message-1', semantic_type: 'plain',
      agent_session_id: 'session-1', agent_session_run_id: 'run-1', created_at: new Date(afterAt.getTime() + 1) }
    const listTurnMessages = vi.fn().mockResolvedValueOnce([])
    if (revoked) listTurnMessages.mockRejectedValueOnce(new Error('Thread access revoked'))
    else listTurnMessages.mockResolvedValueOnce([message])
    const close = vi.fn()
    const onPersistedMessage = vi.fn()
    const wakeWait = vi.fn(async () => { expect(listTurnMessages).toHaveBeenCalledTimes(1) })
    const listen = vi.fn(async () => ({ close, version: 0, wait: wakeWait }))
    const wait = await streamFunction('waitForCanonicalAgentChatReply', {
      sql, listenForChatMessageWake: listen, chatService: { listTurnMessages },
      chatTurnLifecycleService: { getByUserMessage: async () => ({ id: 'turn-1', final_message_id: 'reply-1' }) },
    })
    const selectFrom = (table: string) => {
      const chain: any = { select: () => chain, where: () => chain, orderBy: () => chain,
        executeTakeFirst: async () => table === 'chat_messages' ? { created_at: afterAt }
          : table === 'chat_turn' ? { status: 'running' } : undefined }
      return chain
    }
    const running = wait({ db: { selectFrom }, tenantId: 'tenant-1', threadId: 'thread-1', userId: 'actor-1',
      turnId: 'turn-1', afterMessageId: 'message-1', sessionId: 'session-1', runId: 'run-1',
      allPersistedMessages: true, enforceRunAttribution: true, onPersistedMessage, timeoutMs: 10_000 })
    if (revoked) {
      await expect(running).rejects.toThrow('Thread access revoked')
      expect(onPersistedMessage).not.toHaveBeenCalled()
    } else {
      expect((await running)?.reply.id).toBe('reply-1')
      expect(onPersistedMessage).toHaveBeenCalledWith(message, true)
    }
    expect(listTurnMessages.mock.calls).toEqual([
      ['thread-1', 'tenant-1', 'actor-1', 'turn-1'], ['thread-1', 'tenant-1', 'actor-1', 'turn-1'],
    ])
    expect(listen).toHaveBeenCalledWith({ tenant_id: 'tenant-1', thread_id: 'thread-1', chat_turn_id: 'turn-1',
      session_id: 'session-1', run_id: 'run-1' })
    expect(wakeWait).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('refuses legacy progress and content when thread access is revoked during a wake', async () => {
    let progressCommitted = false
    const getThreadById = vi.fn().mockResolvedValueOnce({ id: 'thread-1' }).mockResolvedValueOnce(null)
    const progressRead = vi.fn(async () => {
      if (progressCommitted) throw new Error('Progress must not be read after revocation')
      return []
    })
    const close = vi.fn()
    const onWorkingState = vi.fn()
    const onPersistedMessage = vi.fn()
    const wait = await streamFunction('waitForCanonicalAgentChatReply', {
      sql, chatService: { getThreadById },
      subscribeChatPhaseRealtimeEvents: () => () => undefined,
      chatProgressEvents: () => selectFrom('agent_session_progress_event'),
      listenForChatMessageWake: async () => ({ close, version: 0,
        wait: async () => { progressCommitted = true } }),
      ChatCanonicalRuntimeProjectionService: class { async loadOne() { return null } },
    })
    const selectFrom = (table: string) => {
      const chain: any = { select: () => chain, where: () => chain, orderBy: () => chain, limit: () => chain,
        execute: progressRead,
        executeTakeFirst: async () => table === 'chat_turn' ? { status: 'running' } : undefined }
      return chain
    }
    await expect(wait({ db: { selectFrom }, tenantId: 'tenant-1', threadId: 'thread-1', userId: 'actor-1',
      turnId: 'turn-1', afterMessageId: null, sessionId: 'session-1', runId: 'run-1',
      allPersistedMessages: false, onWorkingState, onPersistedMessage, timeoutMs: 10_000 }))
      .rejects.toThrow('Thread access revoked')
    expect(getThreadById.mock.calls).toEqual([
      ['thread-1', 'tenant-1', 'actor-1'], ['thread-1', 'tenant-1', 'actor-1'],
    ])
    expect(progressRead).toHaveBeenCalledOnce()
    expect(onWorkingState).not.toHaveBeenCalled()
    expect(onPersistedMessage).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
  })

  it('does not observe further messages for an already disconnected stream', async () => {
    const controller = new AbortController()
    controller.abort()
    const selectFrom = vi.fn()
    const wait = await streamFunction('waitForCanonicalAgentChatReply', {
      listenForChatMessageWake: async () => ({ close: vi.fn(), version: 0 }),
    })
    expect(await wait({ db: { selectFrom }, tenantId: 'tenant-1', threadId: 'thread-1',
      turnId: 'turn-1', afterMessageId: null, timeoutMs: 0, signal: controller.signal,
    })).toBeNull()
    expect(selectFrom).not.toHaveBeenCalled()
  })

  it('keeps the close listener until every wait and handoff exit has finished', async () => {
    const source = await readStreamSource()
    const listener = source.indexOf("reply.raw.once('close', abortStreamWait)")
    const cleanup = source.indexOf("reply.raw.removeListener('close', abortStreamWait)", listener)
    const persist = source.indexOf('const handoffNotice = await persistChatSemanticNotice', listener)
    expect(cleanup).toBeGreaterThan(persist)
    expect(source.slice(persist, cleanup)).toContain('} finally {')
  })

  it.each([
    { disconnected: true }, { disconnectDuringRead: true }, { runtime: null }, { runtimeError: true },
    { runtime: { turn_status: 'completed', final_message_id: 'final-1' } },
    { runtime: { turn_status: 'failed' } }, { runtime: { turn_status: 'cancelled' } },
    { runtime: { turn_status: 'queued' } }, { runtime: { turn_status: 'unknown' } },
    { runtime: { turn_status: 'running', run_id: null } },
  ])('does not persist or announce background running for %j', async (options) => {
    const { persist, emit } = await runHandoffBoundary(options)
    expect(persist).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
  })

  it.each(['running', 'background'])('preserves a verified ongoing %s handoff', async (status) => {
    const { persist, emit, controller } = await runHandoffBoundary({ runtime: {
      session_id: 'current-session', run_id: 'current-run', turn_status: status,
      final_message_id: null, cancel_requested_at: null,
    } })
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant-1', threadId: 'thread-1', turnId: 'turn-1',
      sessionId: 'current-session', runId: 'current-run', signal: controller.signal,
    }))
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it.each([{ notice: null }, { disconnectDuringPersist: true }])(
    'does not announce background running if the writer denies it: %j', async (options) => {
      const { emit } = await runHandoffBoundary(options)
      expect(emit).not.toHaveBeenCalled()
    }
  )

  it('does not fall back to a different session when the requested turn is missing', async () => {
    const chain: any = { select: () => chain, where: () => chain, executeTakeFirst: async () => undefined }
    const selectFrom = vi.fn(() => chain)
    const load = await streamFunction('loadCanonicalAgentChatRuntime')
    expect(await load({ db: { selectFrom }, tenantId: 'tenant-1', threadId: 'thread-1', turnId: 'missing-turn' })).toBeNull()
    expect(selectFrom).toHaveBeenCalledTimes(1)
  })
})


describe('early stream submit-key correlation', () => {
  const tenantId = 'tenant-1', threadId = 'thread-1', userId = 'actor-1'
  const messageId = '33333333-3333-4333-8333-333333333333'
  const requestKey = 'submit-key-exact'
  const turn = { ...admittedTurn, id: 'turn-1', tenant_id: tenantId, thread_id: threadId,
    requested_by_user_id: userId, user_message_id: messageId, status: 'completed', final_message_id: 'final-1' }
  const journal = { tenant_id: tenantId, source: 'chat', actor_type: 'user', actor_id: userId,
    idempotency_key: 'resolved-exact-key', status: 'success', result_json: { data: [
      { type: 'chat.message.create.result', message: { id: messageId, role: 'user', thread_id: threadId } },
    ] } }

  it('accepts the optional submit key with bounded validation and keeps message-ID requests valid', async () => {
    const source = await readStreamSource()
    const start = source.indexOf('const streamRequestSchema = z')
    const end = source.indexOf('function readHeaderString', start)
    const schema = new Function('z', `${source.slice(start, end)}; return streamRequestSchema`)(z)
    const body = { thread_id: '22222222-2222-4222-8222-222222222222', messages: [] }
    expect(schema.parse({ ...body, message_request_key: '  submit-key-exact  ' }).message_request_key)
      .toBe('submit-key-exact')
    expect(schema.safeParse({ ...body, message_request_key: 'short' }).success).toBe(false)
    expect(schema.safeParse({ ...body, message_request_key: 'x'.repeat(201) }).success).toBe(false)
    expect(schema.safeParse({ ...body, message_request_key: 'x'.repeat(200) }).success).toBe(true)
    expect(schema.safeParse({ ...body, message_id: messageId }).success).toBe(true)
  })

  async function fixture(options: {
    action?: unknown; boundTurn?: unknown; holdJournal?: boolean; timeoutMs?: number;
    threadReads?: Array<unknown>; messageId?: string
    /** Demo Hot: rows the submit-key read of chat_turn answers, one entry per poll. */
    hotRows?: Array<unknown>
  } = {}) {
    const { EventEmitter } = await import('node:events')
    let releaseJournal!: (value: unknown) => void, journalEntered!: () => void
    const entered = new Promise<void>(resolve => { journalEntered = resolve })
    const held = new Promise<unknown>(resolve => { releaseJournal = resolve })
    const raw = Object.assign(new EventEmitter(), { setHeader: vi.fn(), destroyed: false })
    const requestRaw = Object.assign(new EventEmitter(), { aborted: false })
    const emit = vi.fn()
    const where: unknown[][] = []
    const readThread = vi.fn(async () => options.threadReads?.length ? options.threadReads.shift() : { id: threadId })
    const getTurn = vi.fn(async () => options.boundTurn === undefined ? turn : options.boundTurn)
    const resolveKey = vi.fn(() => 'resolved-exact-key')
    const selectFrom = vi.fn((table: string) => {
      expect(table).toBe('action_log')
      const query: any = { select: () => query, where: (...args: unknown[]) => { where.push(args); return query },
        executeTakeFirst: async () => { journalEntered(); return options.holdJournal ? held
          : Object.hasOwn(options, 'action') ? options.action : journal } }
      return query
    })
    const hotQueries: Array<{ text: string; values: unknown[] }> = []
    const db = { selectFrom }
    const helper = await streamFunction('waitForChatMessageRequestTurn', {
      isDemoHot: options.hotRows !== undefined,
      sql: (text: TemplateStringsArray, ...values: unknown[]) => ({ execute: async (handle: unknown) => {
        expect(handle).toBe(db)
        hotQueries.push({ text: text.join('?').replace(/\s+/g, ' '), values })
        const row = options.hotRows!.shift()
        return { rows: row ? [row] : [] }
      } }),
      resolveChatMessageIdempotencyKey: resolveKey, chatService: { getThreadById: readThread },
      chatTurnLifecycleService: { getByUserMessage: getTurn },
    })
    const source = await readStreamSource()
    const start = source.indexOf('const body = streamRequestSchema.parse(request.body)')
    const end = source.indexOf('        // The exact authorized turn is already accepted.', start)
    const reply: any = { raw, status: vi.fn(() => reply), send: vi.fn() }
    const bindings = { request: { raw: requestRaw, body: {}, user: { id: userId } }, tenantId, reply,
      streamRequestSchema: { parse: () => ({ thread_id: threadId, messages: [], message_request_key: requestKey,
        ...(options.messageId ? { message_id: options.messageId } : {}) }) },
      chatService: { getThreadById: readThread }, chatTurnLifecycleService: { getByUserMessage: getTurn },
      setDatabaseScopeChatTurnId: vi.fn(), readChatTurnSettings: async () => null,
      getDatabase: () => db, sendSSEEvent: emit, waitForChatMessageRequestTurn: helper,
      readChatTestForegroundTimeoutOverrideMs: () => options.timeoutMs, CHAT_TEST_TIMEOUT_OVERRIDE_DEFAULT_MS: 180_000 }
    const compiled = ts.transpileModule(`async function prefix() { let sseStarted = false;
      ${source.slice(start, end)}; return { body, requestedTurn }; }`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText
    const run = () => new Function(...Object.keys(bindings), `${compiled}; return prefix()`)(...Object.values(bindings))
    return { run, raw, requestRaw, emit, where, selectFrom, readThread, getTurn, resolveKey, entered, releaseJournal, hotQueries }
  }

  it('connects before the exact journal result, then accepts an already terminal turn without writing/dispatching', async () => {
    const f = await fixture({ holdJournal: true })
    const running = f.run()
    await f.entered
    expect(f.emit.mock.calls.map(call => call[1])).toEqual(['connected'])
    expect(f.raw.listenerCount('close')).toBe(1)
    f.releaseJournal(journal)
    const result = await running
    expect(result.body.message_id).toBe(messageId)
    expect(result.requestedTurn).toEqual(turn)
    expect(f.emit.mock.calls.map(call => call[1])).toEqual(['connected', 'turn_accepted'])
    expect(f.emit.mock.calls[1]).toEqual([expect.anything(), 'turn_accepted', {
      tenant_id: tenantId, thread_id: threadId, chat_turn_id: 'turn-1', user_message_id: messageId,
      message_request_key: requestKey,
    }, 'debug'])
    expect(f.getTurn).toHaveBeenCalledOnce()
    expect(f.getTurn).toHaveBeenCalledWith(tenantId, threadId, messageId)
    expect(f.resolveKey).toHaveBeenCalledWith({ tenantId, threadId, userId,
      bodyValue: requestKey, fallbackTraceId: requestKey })
    expect(f.where).toEqual([
      ['tenant_id', '=', tenantId], ['source', '=', 'chat'], ['actor_type', '=', 'user'],
      ['actor_id', '=', userId], ['idempotency_key', '=', 'resolved-exact-key'],
    ])
    expect(f.raw.listenerCount('close')).toBe(0)
    expect(f.requestRaw.listenerCount('aborted')).toBe(0)
  })

  it.each([
    { action: { ...journal, actor_id: 'other-actor' } },
    { action: { ...journal, tenant_id: 'other-tenant' } },
    { action: { ...journal, idempotency_key: 'other-key' } },
    { action: { ...journal, result_json: { data: [{ type: 'chat.message.create.result', message: {
      id: messageId, role: 'user', thread_id: 'other-thread',
    } }] } } },
    { boundTurn: { ...turn, requested_by_user_id: 'other-actor' } },
    { boundTurn: { ...turn, user_message_id: 'other-message' } },
    { messageId: '44444444-4444-4444-8444-444444444444' },
  ])('never correlates another actor/thread/message/key: %j', async options => {
    const f = await fixture(options)
    await expect(f.run()).rejects.toThrow(/match|requested user message/)
    expect(f.emit.mock.calls.map(call => call[1])).toEqual(['connected'])
    expect(f.raw.listenerCount('close')).toBe(0)
    expect(f.requestRaw.listenerCount('aborted')).toBe(0)
  })

  describe('Demo Hot, journal still open and the turn already stored', () => {
    const bound = { user_message_id: messageId }

    it('accepts the turn of this exact submit key without reading the journal', async () => {
      const f = await fixture({ hotRows: [bound], action: undefined })
      const result = await f.run()
      expect(result.requestedTurn).toEqual(turn)
      expect(f.emit.mock.calls.map(call => call[1])).toEqual(['connected', 'turn_accepted'])
      expect(f.selectFrom).not.toHaveBeenCalled()
      expect(f.getTurn).toHaveBeenCalledWith(tenantId, threadId, messageId)
      // Every scope of the submit is part of the read. None of them may be left to a later check alone.
      expect(f.hotQueries).toEqual([{ values: [tenantId, 'resolved-exact-key', threadId, userId],
        text: 'SELECT user_message_id FROM public.chat_turn WHERE tenant_id = ?::uuid AND demo_hot_request_key = ?' +
          ' AND thread_id = ?::uuid AND requested_by_user_id = ?::uuid' }])
      // The route proves access once, the wait before its lookup and again before the turn is announced.
      expect(f.readThread).toHaveBeenCalledTimes(3)
    })

    it('polls until the turn is stored and still accepts through the journal', async () => {
      const late = await fixture({ hotRows: [undefined, bound], action: undefined })
      expect((await late.run()).requestedTurn).toEqual(turn)
      expect(late.hotQueries).toHaveLength(2)
      expect(late.selectFrom).toHaveBeenCalledOnce()
      const journalFirst = await fixture({ hotRows: [undefined] })
      expect((await journalFirst.run()).requestedTurn).toEqual(turn)
    })

    it.each([
      ['a turn of another user', { boundTurn: { ...turn, requested_by_user_id: 'other-actor' } }, /did not match/],
      ['a turn of another workspace', { boundTurn: { ...turn, tenant_id: 'other-tenant' } }, /did not match/],
      ['a turn of another chat', { boundTurn: { ...turn, thread_id: 'other-thread' } }, /did not match/],
      ['another message than the requested one', { messageId: '44444444-4444-4444-8444-444444444444' }, /did not match/],
      ['access revoked before the lookup', { threadReads: [{ id: threadId }, null] }, 'Thread access revoked'],
      ['access revoked between lookup and announcement', { threadReads: [{ id: threadId }, { id: threadId }, null] }, 'Thread access revoked'],
    ])('announces nothing for %s', async (_, options, error) => {
      const f = await fixture({ hotRows: [bound], action: undefined, ...options })
      await expect(f.run()).rejects.toThrow(error)
      expect(f.emit.mock.calls.map(call => call[1])).toEqual(['connected'])
      expect(f.raw.listenerCount('close')).toBe(0)
    })

    it('never reads the submit key outside Demo Hot', async () => {
      const f = await fixture()
      await f.run()
      expect(f.hotQueries).toEqual([])
      expect(f.selectFrom).toHaveBeenCalled()
    })
  })

  it.each(['close', 'aborted'])('closes the pending acceptance read on %s without delivering a turn', async event => {
    const f = await fixture({ holdJournal: true })
    const running = f.run()
    await f.entered
    ;(event === 'close' ? f.raw : f.requestRaw).emit(event)
    f.releaseJournal(journal)
    expect(await running).toBeUndefined()
    expect(f.getTurn).not.toHaveBeenCalled()
    expect(f.emit.mock.calls.map(call => call[1])).toEqual(['connected'])
    expect(f.raw.listenerCount('close')).toBe(0)
    expect(f.requestRaw.listenerCount('aborted')).toBe(0)
  })

  it('clears its reconciliation timer on abort and rechecks revoked access while waiting', async () => {
    vi.useFakeTimers()
    try {
      const aborted = await fixture({ action: undefined })
      const waiting = aborted.run()
      await aborted.entered
      // Let the completed journal read install its bounded reconciliation wait.
      await Promise.resolve(); await Promise.resolve()
      expect(vi.getTimerCount()).toBe(1)
      aborted.raw.emit('close')
      expect(await waiting).toBeUndefined()
      expect(vi.getTimerCount()).toBe(0)
      const revoked = await fixture({ action: undefined, threadReads: [{ id: threadId }, { id: threadId }, null] })
      const denied = expect(revoked.run()).rejects.toThrow('Thread access revoked')
      await vi.advanceTimersByTimeAsync(1000)
      await denied
      expect(revoked.getTurn).not.toHaveBeenCalled()
      expect(revoked.emit.mock.calls.map(call => call[1])).toEqual(['connected'])
      expect(revoked.raw.listenerCount('close')).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it.each([
    { action: { ...journal, status: 'error' }, error: 'could not be accepted' },
    { action: { ...journal, result_json: { data: [] } }, error: 'did not create' },
    { action: undefined, timeoutMs: 0, error: 'not accepted before' },
  ])('reports canonical failure/no result truthfully: %j', async ({ error, ...options }) => {
    const f = await fixture(options)
    await expect(f.run()).rejects.toThrow(error)
    expect(f.getTurn).not.toHaveBeenCalled()
    expect(f.emit.mock.calls.map(call => call[1])).toEqual(['connected'])
    expect(f.raw.listenerCount('close')).toBe(0)
  })
})


describe('safe public reply stream relay', () => {
  const scope = { tenant_id: 'tenant', thread_id: 'thread', user_message_id: 'message', chat_turn_id: 'turn',
    session_id: 'session', run_id: 'run', stream_id: 'reply-tool' }
  const event = (id: string, offset: number, content: string) => ({ id, created_at: new Date('2026-10-25T00:00:00Z'),
    event_payload: { ...scope, kind: 'reply_delta', offset, content } })
  async function fixture(rows: any[]) {
    const wheres: any[][] = []
    const query: any = {
      select: () => query,
      where: (...args: any[]) => { wheres.push(args); return query },
      orderBy: () => query,
      execute: async () => rows,
    }
    // No chatService binding: the relay itself must not read the thread; the calling round
    // authorizes once and hands the batch in.
    const relay = await streamFunction('relayChatReplyStreamEvents', {
      sql, chatProgressEvents: () => query })
    const delta = vi.fn(), interrupted = vi.fn()
    const params = { db: { selectFrom: () => query }, tenantId: 'tenant', threadId: 'thread',
      userMessageId: 'message', turnId: 'turn', sessionId: 'session', runId: 'run', delivered: new Set(),
      since: null, onDelta: delta, onInterrupted: interrupted }
    return { relay, params, delta, interrupted, wheres }
  }

  it('replays exact scoped rows in Unicode offset order, ignores other tenant/thread/run and deduplicates one connection', async () => {
    const f = await fixture([event('second', 2, 'B'), event('first', 0, 'A🙂'),
      ...['tenant_id', 'thread_id', 'run_id', 'chat_turn_id', 'user_message_id'].map((key, index) => ({
        ...event(`wrong-${index}`, 3, 'WRONG'), event_payload: { ...event('x', 3, 'WRONG').event_payload, [key]: 'other' },
      }))])
    await f.relay(f.params)
    expect(f.delta.mock.calls.map(call => call[0].content)).toEqual(['A🙂', 'B'])
    expect(f.wheres.some(args => args[0] === 'created_at')).toBe(false)
    await f.relay(f.params)
    expect(f.delta).toHaveBeenCalledTimes(2)
    await f.relay({ ...f.params, delivered: new Set() })
    expect(f.delta.mock.calls.slice(2).map(call => call[0].offset)).toEqual([0, 2])
  })

  it('starts the next round at the handed-in cursor instead of reading every part again', async () => {
    const since = new Date('2026-10-25T00:00:01Z')
    const f = await fixture([event('first', 0, 'A')])
    await f.relay({ ...f.params, since })
    expect(f.wheres).toContainEqual(['created_at', '>=', since])
    expect(f.delta).toHaveBeenCalledOnce()
  })

  it('relays an explicit interruption without inventing completed content', async () => {
    const f = await fixture([event('first', 0, 'A'), { id: 'interrupted', created_at: new Date(), event_payload: {
      ...scope, kind: 'reply_stream_interrupted', offset: 1, stream_partial: true } }])
    await f.relay(f.params)
    expect(f.interrupted).toHaveBeenCalledWith({ ...scope, offset: 1, stream_partial: true })
    expect(f.delta).toHaveBeenCalledOnce()
  })
})


it.each(['error_notice', 'plain'] as const)(
  'fresh terminal attach replays partial before %s, while a valid plain final bypasses old checkpoints', async semanticType => {
    const afterAt = new Date('2026-10-25T00:00:00Z')
    const scope = { tenant_id: 'tenant', thread_id: 'thread', user_message_id: 'message', chat_turn_id: 'turn',
      session_id: 'session', run_id: 'run', stream_id: 'reply-tool' }
    const checkpoints = [
      { id: 'delta', created_at: afterAt, event_payload: { ...scope, kind: 'reply_delta', offset: 0, content: 'Retained prefix' } },
      { id: 'interrupted', created_at: afterAt, event_payload: { ...scope, kind: 'reply_stream_interrupted', offset: 15, stream_partial: true } },
    ]
    const final = { id: 'final', thread_id: 'thread', role: 'assistant', semantic_type: semanticType,
      content: semanticType === 'plain' ? 'Validated final answer' : 'Failure diagnostic',
      chat_turn_id: 'turn', chat_turn_user_message_id: 'message', agent_session_id: 'session',
      agent_session_run_id: 'run', created_at: new Date(afterAt.getTime() + 1) }
    const authority = vi.fn(async () => ({ id: 'thread' }))
    const close = vi.fn()
    // The relay reads the reply stream once per round from the handed-in cursor; it never
    // re-reads the thread itself.
    const relayQuery: any = { select: () => relayQuery, where: () => relayQuery,
      orderBy: () => relayQuery, execute: async () => checkpoints }
    const relay = await streamFunction('relayChatReplyStreamEvents', {
      sql, chatProgressEvents: () => relayQuery })
    const listTurnMessages = vi.fn(async () => [final])
    const wait = await streamFunction('waitForCanonicalAgentChatReply', {
      sql, relayChatReplyStreamEvents: relay,
      listenForChatMessageWake: async () => ({ version: 0, close, wait: vi.fn() }),
      chatService: { listTurnMessages },
      chatTurnLifecycleService: { getByUserMessage: async () => ({ id: 'turn', final_message_id: 'final', active_run_id: null }) },
    })
    const selectFrom = (table: string) => {
      const query: any = { select: () => query, where: () => query, orderBy: () => query,
        executeTakeFirst: async () => table === 'chat_messages' ? { created_at: afterAt } : undefined,
        execute: async () => checkpoints }
      return query
    }
    const delivered: string[] = []
    const result = await wait({ db: { selectFrom }, tenantId: 'tenant', threadId: 'thread', userId: 'owner',
      turnId: 'turn', afterMessageId: 'message', sessionId: 'session', runId: null,
      allPersistedMessages: true, enforceRunAttribution: true, timeoutMs: 0,
      onReplyDelta: (event: any) => delivered.push(`delta:${event.content}`),
      onReplyInterrupted: () => delivered.push('interrupted'),
      onPersistedMessage: (message: any) => delivered.push(`persisted:${message.semantic_type}`),
    })
    expect(result.kind).toBe('reply')
    expect(delivered).toEqual(semanticType === 'plain' ? ['persisted:plain']
      : ['delta:Retained prefix', 'interrupted', 'persisted:error_notice'])
    expect(authority).not.toHaveBeenCalled()
    expect(listTurnMessages).toHaveBeenCalledWith('thread', 'tenant', 'owner', 'turn')
    expect(close).toHaveBeenCalledOnce()
    // Exercise the actual terminal route block too: failure checkpoint+notice+done must not
    // synthesize a false Reply-ready/completed event after the interruption.
    const source = await readStreamSource()
    const start = source.indexOf("if (canonicalAgentReply?.kind === 'reply') {")
    const end = source.indexOf("if (canonicalAgentReply?.kind === 'terminal_failure') {", start)
    const sent = vi.fn()
    const finish = vi.fn(() => delivered.push('done'))
    const bindings = { canonicalAgentReply: result, canonicalAgentRuntime: { session_id: 'session', run_id: null },
      body: { thread_id: 'thread' }, reply: {}, sendSSEEvent: sent, finishSSE: finish,
      closeTelemetrySession: async () => undefined, allPersistedMessages: true, messageScope: scope }
    const compiled = ts.transpileModule(`async function terminal() { ${source.slice(start, end)} }`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText
    await new Function(...Object.keys(bindings), `${compiled}; return terminal()`)(...Object.values(bindings))
    expect(sent.mock.calls.filter(call => call[1] === 'working_state' && call[2].phase === 'completed'))
      .toHaveLength(semanticType === 'plain' ? 1 : 0)
    expect(delivered.at(-1)).toBe('done')
    expect(finish).toHaveBeenCalledOnce()
  }
)


describe('terminal reply delta completion', () => {
  const scope = { tenant_id: 'tenant', thread_id: 'thread', user_message_id: 'message', chat_turn_id: 'turn',
    session_id: 'session', run_id: 'run', stream_id: 'reply-tool' }

  it('sends the rest of the producer buffer as reply_delta at the next Unicode offset', async () => {
    const pendingReplyDelta = await streamFunction('pendingReplyDelta')
    const persisted = 'Antwort bis zum Schluss 🙂'
    const tail = pendingReplyDelta('Antwort bis zum', persisted, { ...scope, offset: 0, content: 'Antwort bis zum' })
    expect(tail).toMatchObject({ ...scope, offset: 15, content: ' Schluss 🙂' })
    // The web consumer accepts only a contiguous offset and appends the suffix; after this delta
    // the streamed characters equal the persisted characters.
    const deltas = [{ ...scope, offset: 0, content: 'Antwort bis zum' }, tail]
    let draft = ''
    for (const delta of deltas) {
      expect(delta.offset).toBe(Array.from(draft).length)
      draft += delta.content
    }
    expect(draft).toBe(persisted)
  })

  it.each([
    ['fresh attach, nothing streamed', '', 'Validated final answer'],
    ['complete stream, nothing missing', 'Validated final answer', 'Validated final answer'],
    ['longer stream than row', 'Validated final answer!', 'Validated final answer'],
    ['divergent stream', 'Retained prefix', 'Different authoritative answer'],
  ])('leaves %s untouched', async (_label, streamed, persisted) => {
    const pendingReplyDelta = await streamFunction('pendingReplyDelta')
    expect(pendingReplyDelta(streamed, persisted, { ...scope, offset: 0, content: streamed })).toBeNull()
  })

  it('emits the tail before persisted_message in the completion loop', async () => {
    const source = await readStreamSource()
    const wait = source.indexOf('async function waitForCanonicalAgentChatReply')
    const flush = source.indexOf('pendingReplyDelta(streamedReplyContent', wait)
    const persisted = source.indexOf('params.onPersistedMessage(message', flush)
    expect(wait).toBeGreaterThan(-1)
    expect(flush).toBeGreaterThan(wait)
    expect(persisted).toBeGreaterThan(flush)
  })
})


it.each(['error_notice', 'plain'] as const)(
  'Evidence terminal fastpath sends %s through its correct existing owner', async semanticType => {
    const source = await readStreamSource()
    const file = ts.createSourceFile('stream.ts', source, ts.ScriptTarget.Latest, true)
    let block: ts.IfStatement | undefined
    const visit = (node: ts.Node): void => {
      if (ts.isIfStatement(node) && node.expression.getText(file) ===
          "persistedReply && persistedReply.semantic_type !== 'error_notice'") block = node
      ts.forEachChild(node, visit)
    }
    visit(file)
    expect(block).toBeDefined()
    const send = vi.fn(), done = vi.fn(), close = vi.fn(async () => undefined)
    const compiled = ts.transpileModule(`async function branch() { ${block!.getText(file)}; return 'common_wait'; }`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText
    const bindings = { persistedReply: { id: 'final', content: 'Canonical content',
      semantic_type: semanticType, created_at: new Date() }, reply: {},
      sendSSEEvent: send, finishSSE: done, closeTelemetrySession: close }
    const result = await new Function(...Object.keys(bindings), `${compiled}; return branch()`)(...Object.values(bindings))
    if (semanticType === 'error_notice') {
      expect(result).toBe('common_wait')
      expect(send).not.toHaveBeenCalled()
      expect(done).not.toHaveBeenCalled()
    } else {
      expect(result).toBeUndefined()
      expect(send).toHaveBeenCalledWith({}, 'persisted_message', { message: expect.objectContaining({
        content: 'Canonical content', semantic_type: 'plain' }) }, 'primary')
      expect(done).toHaveBeenCalledOnce()
      expect(close).toHaveBeenCalledOnce()
    }
  }
)


it.each(['failed', 'queued'])(
  'keeps an exact %s turn isolated from another active run in the same session', async status => {
    const turn = { agent_session_id: 'session', active_run_id: null, status,
      final_message_id: status === 'failed' ? 'failure' : null, cancel_requested_at: null }
    const session = { id: 'session', agent_id: 'agent', agent_loop_version: 'canonical',
      active_run_id: 'other-turn-run', status: 'running', decision_state: 'continue', updated_at: new Date() }
    const selectFrom = vi.fn((table: string) => {
      if (table === 'agent_session_run') throw new Error('Must not borrow another turn run')
      const query: any = { select: () => query, where: () => query, orderBy: () => query,
        executeTakeFirst: async () => table === 'chat_turn' ? turn : session }
      return query
    })
    const load = await streamFunction('loadCanonicalAgentChatRuntime', {
      agentSessionRepository: {
        agentSessionScope: () => ({}),
        streamReadSessionBinding: async () => selectFrom('agent_session').executeTakeFirst(),
        streamReadRunStart: async () => selectFrom('agent_session_run').executeTakeFirst(),
      },
    })
    expect(await load({ db: { selectFrom }, tenantId: 'tenant', threadId: 'thread', turnId: 'exact-turn' }))
      .toMatchObject({ session_id: 'session', run_id: null, turn_status: status })
    expect(selectFrom.mock.calls.map(call => call[0])).toEqual(['chat_turn', 'agent_session'])
  }
)


it('reads one wake row on a quiet timer tick and everything after a change, a notification or a lost listener', async () => {
  const afterAt = new Date('2026-12-11T00:00:00Z')
  const final = { id: 'final', thread_id: 'thread', role: 'assistant', semantic_type: 'plain', content: 'Answer',
    chat_turn_id: 'turn', chat_turn_user_message_id: 'message', agent_session_id: 'session',
    agent_session_run_id: 'run', created_at: new Date(afterAt.getTime() + 1) }
  let fullReads = 0, wakeRowReads = 0, wakeRow = 'a'
  const wake = { ready: true, version: 0, close: vi.fn(), wait: async () => undefined as void }
  const seen: string[] = []
  // What happens during each wait, applied before the following pass.
  const duringWait = [
    () => {}, // timer: no baseline yet, full read
    () => {}, // timer: unchanged
    () => {}, // timer: unchanged
    () => { wakeRow = 'b' }, // timer: changed row, full read
    () => {}, // timer: unchanged
    () => { wake.version += 1 }, // notification: full read without the wake row
    () => {}, // timer: baseline was reset, full read
    () => { wake.ready = false }, // lost listener: full read without the wake row
  ]
  let waits = 0
  wake.wait = async () => {
    seen.push(`${fullReads}/${wakeRowReads}`)
    duringWait[waits++]!()
  }
  const wait = await streamFunction('waitForCanonicalAgentChatReply', {
    sql, activeCanonicalSseStreams: 0, beginLogolyticsSpan: () => undefined,
    listenForChatMessageWake: async () => wake,
    withDatabaseConnectionScope: (read: () => unknown) => read(),
    chatTurnLifecycleService: { getByUserMessage: async () => ({ id: 'turn', final_message_id: 'final',
      agent_session_id: 'session', active_run_id: null }) },
    chatService: { listTurnMessages: async () => { fullReads += 1; return waits === duringWait.length ? [final] : [] } },
    agentSessionRepository: {
      agentSessionScope: () => ({}),
      streamReadTurnWakeVersion: async () => { wakeRowReads += 1; return { turn_status: wakeRow } },
      streamReadTerminalSessionAndActiveRun: async () => undefined,
    },
  })
  const db = { selectFrom: (table: string) => {
    const query: any = { select: () => query, where: () => query,
      executeTakeFirst: async () => table === 'chat_messages' ? { created_at: afterAt } : { status: 'running' } }
    return query
  } }
  const result = await wait({ db, tenantId: 'tenant', threadId: 'thread', userId: 'owner', turnId: 'turn',
    afterMessageId: 'message', sessionId: 'session', runId: null, allPersistedMessages: true, timeoutMs: 60_000 })

  expect(result.kind).toBe('reply')
  // full reads / wake-row reads, as seen at each of the eight waits
  expect(seen).toEqual(['1/0', '2/1', '2/2', '2/3', '3/4', '3/5', '4/5', '5/6'])
  expect({ fullReads, wakeRowReads }).toEqual({ fullReads: 6, wakeRowReads: 6 })
  expect(wake.close).toHaveBeenCalledOnce()
})
