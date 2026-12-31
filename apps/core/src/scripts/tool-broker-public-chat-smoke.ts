import { setTimeout as sleep } from 'node:timers/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import dotenv from 'dotenv'

type JsonObject = Record<string, any>

interface SmokeScenario {
  key: string
  prompt: string
}

interface SseEvent {
  event: string
  data: unknown
}

interface SmokeTurnResult {
  turn: number
  userMessage: JsonObject
  assistant: JsonObject
  assistantReport: PublicChatSmokeAssistantReport
  persistedMessages: JsonObject[]
  persistedThread: JsonObject
  events: SseEvent[]
}

interface CancelledSmokeTurnResult {
  turn: number
  userMessage: JsonObject
  requestId: string | null
  cancellation: JsonObject
  persistedMessages: JsonObject[]
  persistedThread: JsonObject
  events: SseEvent[]
}

export interface PublicChatSmokeAssistantReport {
  request_id: string | null
  assistant_content: string
  assistant_content_preview: string
}

export function buildPublicChatSmokeAssistantReport(
  requestId: string | null,
  assistant: { content: string }
): PublicChatSmokeAssistantReport {
  return {
    request_id: requestId,
    assistant_content: assistant.content,
    assistant_content_preview: assistant.content.slice(0, 2_000),
  }
}

export function publicChatSmokeRequestId(response: Pick<Response, 'headers'>): string | null {
  return response.headers.get('x-request-id')
}

const scenarioPrompts: Record<string, () => string> = {
  moco_latest: () => 'Show me the latest three MOCO invoices.',
  dolibarr_latest: () => 'Show me the latest three Dolibarr invoices.',
  pipedrive_mentions: () =>
    `Find every Pipedrive note or activity that mentions ${requiredEnv('SARA_CHAT_SMOKE_PIPEDRIVE_NAME')}.`,
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer.`)
  }
  return parsed
}

function optionalPositiveIntegerEnv(name: string): number | null {
  const raw = process.env[name]?.trim()
  if (!raw) return null
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer.`)
  }
  return parsed
}

function boundedPositiveIntegerEnv(name: string, fallback: number, maximum: number): number {
  const value = positiveIntegerEnv(name, fallback)
  if (value > maximum) {
    throw new Error(`${name} must be at most ${maximum}.`)
  }
  return value
}

function booleanEnv(name: string): boolean {
  return ['1', 'true', 'yes'].includes(process.env[name]?.trim().toLowerCase() ?? '')
}

function resolveScenario(): SmokeScenario {
  const customPrompt = process.env.SARA_CHAT_SMOKE_PROMPT?.trim()
  if (customPrompt) return { key: 'custom', prompt: customPrompt }
  const key = process.argv[2]?.trim() || process.env.SARA_CHAT_SMOKE_SCENARIO?.trim()
  if (!key || !Object.hasOwn(scenarioPrompts, key)) {
    throw new Error(
      `Choose one smoke scenario: ${Object.keys(scenarioPrompts).join(', ')}; or set SARA_CHAT_SMOKE_PROMPT.`
    )
  }
  return { key, prompt: scenarioPrompts[key]() }
}

function safeErrorBody(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]').slice(0, 1_000)
}

async function fetchJson<T>(
  url: string,
  init: RequestInit,
  label: string,
  onResponse?: (response: Response) => void
): Promise<T> {
  const response = await fetch(url, init)
  onResponse?.(response)
  const text = await response.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  if (!response.ok) {
    throw new Error(`${label} failed with HTTP ${response.status}: ${safeErrorBody(body)}`)
  }
  return body as T
}

function parseSseFrame(frame: string): SseEvent | null {
  let event = 'message'
  const dataLines: string[] = []
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice('event:'.length).trim()
    if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trimStart())
  }
  if (dataLines.length === 0) return null
  const raw = dataLines.join('\n')
  try {
    return { event, data: JSON.parse(raw) }
  } catch {
    return { event, data: raw }
  }
}

async function collectSse(response: Response, events: SseEvent[] = []): Promise<SseEvent[]> {
  if (!response.body) throw new Error('Chat stream did not return a response body.')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const chunk = await reader.read()
    buffer += decoder.decode(chunk.value ?? new Uint8Array(), { stream: !chunk.done })
    const frames = buffer.split(/\r?\n\r?\n/)
    buffer = frames.pop() ?? ''
    for (const frame of frames) {
      const parsed = parseSseFrame(frame)
      if (parsed) events.push(parsed)
    }
    if (chunk.done) break
  }
  const trailing = parseSseFrame(buffer)
  if (trailing) events.push(trailing)
  return events
}

function summarizeEvents(events: SseEvent[]) {
  const counts: Record<string, number> = {}
  const workingTools = new Set<string>()
  const workingLabels: string[] = []
  const errors: string[] = []
  for (const item of events) {
    counts[item.event] = (counts[item.event] ?? 0) + 1
    if (item.event === 'working_state' && item.data && typeof item.data === 'object') {
      const event = item.data as JsonObject
      if (typeof event.tool_name === 'string') workingTools.add(event.tool_name)
      if (typeof event.label === 'string' && !workingLabels.includes(event.label)) {
        workingLabels.push(event.label.slice(0, 180))
      }
    }
    if (item.event === 'error') errors.push(safeErrorBody(item.data))
  }
  return {
    counts,
    working_tools: [...workingTools].slice(0, 40),
    working_labels: workingLabels.slice(0, 80),
    errors: errors.slice(0, 10),
  }
}

async function executeTurn(input: {
  appBaseUrl: string
  headers: Record<string, string>
  threadId: string
  prompt: string
  turn: number
  timeoutMs: number
  seenRunIds: Set<string>
}): Promise<SmokeTurnResult> {
  let requestId: string | null = null
  const userMessage = await fetchJson<JsonObject>(
    `${input.appBaseUrl}/api/chat/threads/${encodeURIComponent(input.threadId)}/messages`,
    {
      method: 'POST',
      headers: input.headers,
      body: JSON.stringify({ role: 'user', content: input.prompt }),
    },
    `Create user message for turn ${input.turn}`,
    (response) => {
      requestId = publicChatSmokeRequestId(response)
    }
  )

  const streamController = new AbortController()
  const timeout = setTimeout(() => streamController.abort(), input.timeoutMs)
  let events: SseEvent[] = []
  let streamEvents: Promise<SseEvent[]> = Promise.resolve([])
  try {
    const stream = await fetch(`${input.appBaseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: input.headers,
      body: JSON.stringify({
        thread_id: input.threadId,
        message_id: userMessage.id,
        messages: [{ role: 'user', content: input.prompt }],
        context_type: 'none',
        context_id: null,
        mode: 'standard',
      }),
      signal: streamController.signal,
    })
    if (!stream.ok) {
      throw new Error(
        `Chat stream failed with HTTP ${stream.status}: ${safeErrorBody(await stream.text())}`
      )
    }
    streamEvents = collectSse(stream, events).catch((error) => {
      if (streamController.signal.aborted) return events
      events.push({
        event: 'stream_disconnected',
        data: {
          message:
            'The foreground event stream disconnected; smoke verification continued from durable chat state.',
          reason: error instanceof Error ? error.name : 'transport_error',
        },
      })
      return events
    })

    const deadline = Date.now() + input.timeoutMs
    let persistedMessages: JsonObject[] = []
    let persistedThread: JsonObject = {}
    let assistant: JsonObject | null = null
    while (Date.now() < deadline) {
      persistedMessages = await fetchJson<JsonObject[]>(
        `${input.appBaseUrl}/api/chat/threads/${encodeURIComponent(input.threadId)}/messages`,
        { method: 'GET', headers: input.headers },
        `Read persisted messages for turn ${input.turn}`
      )
      persistedThread = await fetchJson<JsonObject>(
        `${input.appBaseUrl}/api/chat/threads/${encodeURIComponent(input.threadId)}`,
        { method: 'GET', headers: input.headers },
        `Read persisted thread for turn ${input.turn}`
      )
      assistant =
        [...persistedMessages].reverse().find((message) => {
          const runId =
            typeof message.agent_session_run_id === 'string' ? message.agent_session_run_id : null
          return (
            message.role === 'assistant' &&
            typeof message.content === 'string' &&
            message.content.trim().length > 0 &&
            Boolean(runId) &&
            !input.seenRunIds.has(runId!)
          )
        }) ?? null
      const stillRunning = ['processing', 'yielding'].includes(
        String(persistedThread.agent_status ?? '')
      )
      if (assistant && !stillRunning) break
      await sleep(2_000)
    }

    if (!assistant) {
      throw new Error(`Turn ${input.turn} did not persist a new attributed assistant reply.`)
    }
    const runId = String(assistant.agent_session_run_id)
    const attributedReplies = persistedMessages.filter(
      (message) =>
        message.role === 'assistant' &&
        message.agent_session_run_id === runId &&
        typeof message.content === 'string' &&
        message.content.trim().length > 0
    )
    if (attributedReplies.length !== 1) {
      throw new Error(
        `Turn ${input.turn} persisted ${attributedReplies.length} attributed assistant replies for run ${runId}; expected exactly one.`
      )
    }
    input.seenRunIds.add(runId)
    streamController.abort()
    await Promise.race([streamEvents, sleep(1_000)])

    return {
      turn: input.turn,
      userMessage,
      assistant,
      assistantReport: buildPublicChatSmokeAssistantReport(requestId, assistant),
      persistedMessages,
      persistedThread,
      events,
    }
  } finally {
    streamController.abort()
    clearTimeout(timeout)
    await Promise.race([streamEvents.catch(() => events), sleep(1_000)])
  }
}

async function executeCancelledTurn(input: {
  appBaseUrl: string
  headers: Record<string, string>
  threadId: string
  prompt: string
  turn: number
  timeoutMs: number
  cancelAfterMs: number
}): Promise<CancelledSmokeTurnResult> {
  let requestId: string | null = null
  const userMessage = await fetchJson<JsonObject>(
    `${input.appBaseUrl}/api/chat/threads/${encodeURIComponent(input.threadId)}/messages`,
    {
      method: 'POST',
      headers: input.headers,
      body: JSON.stringify({ role: 'user', content: input.prompt }),
    },
    `Create cancellable user message for turn ${input.turn}`,
    (response) => {
      requestId = publicChatSmokeRequestId(response)
    }
  )

  const streamController = new AbortController()
  const timeout = setTimeout(() => streamController.abort(), input.timeoutMs)
  let events: SseEvent[] = []
  let cancellation: JsonObject
  try {
    const stream = await fetch(`${input.appBaseUrl}/api/chat/stream`, {
      method: 'POST',
      headers: input.headers,
      body: JSON.stringify({
        thread_id: input.threadId,
        message_id: userMessage.id,
        messages: [{ role: 'user', content: input.prompt }],
        context_type: 'none',
        context_id: null,
        mode: 'standard',
      }),
      signal: streamController.signal,
    })
    if (!stream.ok) {
      throw new Error(
        `Cancellable chat stream failed with HTTP ${stream.status}: ${safeErrorBody(await stream.text())}`
      )
    }
    const streamEvents = collectSse(stream, events).catch((error) => {
      if (streamController.signal.aborted) return events
      throw error
    })
    await sleep(input.cancelAfterMs)
    const activeDeadline = Date.now() + Math.min(input.timeoutMs, 60_000)
    let activeThread: JsonObject | null = null
    while (Date.now() < activeDeadline) {
      activeThread = await fetchJson<JsonObject>(
        `${input.appBaseUrl}/api/chat/threads/${encodeURIComponent(input.threadId)}`,
        { method: 'GET', headers: input.headers },
        `Wait for active chat run ${input.turn}`
      )
      const active = ['processing', 'yielding'].includes(String(activeThread.agent_status ?? ''))
      if (active && typeof activeThread.last_agent_run_id === 'string') break
      if (!active && typeof activeThread.last_agent_run_id === 'string') {
        throw new Error(`Turn ${input.turn} completed before it reached cancellable state.`)
      }
      await sleep(100)
    }
    if (
      !activeThread ||
      !['processing', 'yielding'].includes(String(activeThread.agent_status ?? '')) ||
      typeof activeThread.last_agent_run_id !== 'string'
    ) {
      throw new Error(`Turn ${input.turn} did not reach a cancellable active-run state.`)
    }
    cancellation = await fetchJson<JsonObject>(
      `${input.appBaseUrl}/api/chat/threads/${encodeURIComponent(input.threadId)}/cancel-active`,
      {
        method: 'POST',
        headers: { Authorization: input.headers.Authorization },
      },
      `Cancel active chat turn ${input.turn}`
    )
    streamController.abort()
    await Promise.race([streamEvents, sleep(1_000)])
  } finally {
    streamController.abort()
    clearTimeout(timeout)
  }

  if (cancellation.cancelled !== true) {
    throw new Error(`Turn ${input.turn} completed before the public cancellation was accepted.`)
  }
  if (typeof cancellation.session_id !== 'string' || !cancellation.session_id) {
    throw new Error(`Turn ${input.turn} cancellation did not identify the canonical chat session.`)
  }
  if (typeof cancellation.run_id !== 'string' || !cancellation.run_id) {
    throw new Error(`Turn ${input.turn} cancellation did not identify an active session run.`)
  }

  const deadline = Date.now() + input.timeoutMs
  let persistedMessages: JsonObject[] = []
  let persistedThread: JsonObject = {}
  while (Date.now() < deadline) {
    persistedMessages = await fetchJson<JsonObject[]>(
      `${input.appBaseUrl}/api/chat/threads/${encodeURIComponent(input.threadId)}/messages`,
      { method: 'GET', headers: input.headers },
      `Read messages after cancellation for turn ${input.turn}`
    )
    persistedThread = await fetchJson<JsonObject>(
      `${input.appBaseUrl}/api/chat/threads/${encodeURIComponent(input.threadId)}`,
      { method: 'GET', headers: input.headers },
      `Read thread after cancellation for turn ${input.turn}`
    )
    if (!['processing', 'yielding'].includes(String(persistedThread.agent_status ?? ''))) break
    await sleep(500)
  }

  if (persistedThread.agent_status !== 'idle') {
    throw new Error(
      `Turn ${input.turn} remained in agent status ${String(persistedThread.agent_status)} after cancellation.`
    )
  }
  const lateReplies = persistedMessages.filter(
    (message) =>
      message.role === 'assistant' &&
      message.agent_session_run_id === cancellation.run_id &&
      typeof message.content === 'string' &&
      message.content.trim().length > 0
  )
  if (lateReplies.length > 0) {
    throw new Error(
      `Turn ${input.turn} persisted ${lateReplies.length} late assistant reply or replies after cancellation.`
    )
  }

  return {
    turn: input.turn,
    userMessage,
    requestId,
    cancellation,
    persistedMessages,
    persistedThread,
    events,
  }
}

async function main(): Promise<void> {
  dotenv.config({
    path:
      process.env.SARA_CHAT_SMOKE_ENV_FILE ?? resolve(process.cwd(), '../../.env.chat-smoke.local'),
    override: false,
    quiet: true,
  })
  dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })

  const scenario = resolveScenario()
  const email = requiredEnv('SARA_CHAT_SMOKE_EMAIL')
  const password = requiredEnv('SARA_CHAT_SMOKE_PASSWORD')
  const supabaseUrl = requiredEnv('NEXT_PUBLIC_SUPABASE_URL').replace(/\/+$/, '')
  const anonKey = requiredEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY')
  const appBaseUrl = (
    process.env.SARA_CHAT_SMOKE_APP_URL?.trim() || 'https://app.getsara.pro'
  ).replace(/\/+$/, '')
  const timeoutMs = positiveIntegerEnv('SARA_CHAT_SMOKE_TIMEOUT_MS', 8 * 60_000)
  const repeat = boundedPositiveIntegerEnv('SARA_CHAT_SMOKE_REPEAT', 1, 10)
  const cancelAfterMs = optionalPositiveIntegerEnv('SARA_CHAT_SMOKE_CANCEL_AFTER_MS')
  const keepThread = booleanEnv('SARA_CHAT_SMOKE_KEEP_THREAD')

  const auth = await fetchJson<JsonObject>(
    `${supabaseUrl}/auth/v1/token?grant_type=password`,
    {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    },
    'Password authentication'
  )
  const accessToken = String(auth.access_token ?? '')
  if (!accessToken) throw new Error('Password authentication did not return an access token.')
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  }

  let threadId: string | null = null
  let completed = false
  try {
    const thread = await fetchJson<JsonObject>(
      `${appBaseUrl}/api/chat/threads`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          context_type: 'none',
          context_id: null,
          hat_id: null,
          current_mode: 'standard',
          title: `Tool Broker smoke: ${scenario.key}`,
          detected_entities: [],
        }),
      },
      'Create chat thread'
    )
    threadId = String(thread.id)
    const seenRunIds = new Set<string>()
    const turns: SmokeTurnResult[] = []
    const cancelledTurn = cancelAfterMs
      ? await executeCancelledTurn({
          appBaseUrl,
          headers,
          threadId,
          prompt: scenario.prompt,
          turn: 1,
          timeoutMs,
          cancelAfterMs,
        })
      : null
    if (cancelledTurn) seenRunIds.add(String(cancelledTurn.cancellation.run_id))
    const firstCompletedTurn = cancelledTurn ? 2 : 1
    for (let index = 0; index < repeat; index += 1) {
      turns.push(
        await executeTurn({
          appBaseUrl,
          headers,
          threadId,
          prompt: scenario.prompt,
          turn: firstCompletedTurn + index,
          timeoutMs,
          seenRunIds,
        })
      )
    }

    const sessionIds = new Set(
      [
        cancelledTurn?.cancellation.session_id,
        ...turns.map((turn) => turn.assistant.agent_session_id),
      ].filter((value): value is string => typeof value === 'string' && value.length > 0)
    )
    if (sessionIds.size !== 1) {
      throw new Error(
        `Repeated turns used ${sessionIds.size} chat sessions; expected one reused session.`
      )
    }
    const expectedRunCount = repeat + (cancelledTurn ? 1 : 0)
    if (seenRunIds.size !== expectedRunCount) {
      throw new Error(
        `Smoke turns produced ${seenRunIds.size} unique runs; expected ${expectedRunCount}.`
      )
    }

    const lastTurn = turns.at(-1)!
    const assistant = lastTurn.assistant
    const persistedThread = lastTurn.persistedThread
    const runtimeTrace = assistant.runtime_trace as JsonObject | null
    const runtimeLog = Array.isArray(runtimeTrace?.log) ? runtimeTrace.log : []
    const result = {
      status: 'passed',
      scenario: scenario.key,
      repeat,
      total_turns: repeat + (cancelledTurn ? 1 : 0),
      thread_id: threadId,
      thread_url: `${appBaseUrl}/chat?conversation=${threadId}`,
      selected_tool_hints_sent: false,
      session_reused: true,
      unique_session_count: sessionIds.size,
      unique_run_count: seenRunIds.size,
      cancellation: cancelledTurn
        ? {
            turn: cancelledTurn.turn,
            user_message_id: cancelledTurn.userMessage.id,
            request_id: cancelledTurn.requestId,
            session_id: cancelledTurn.cancellation.session_id,
            run_id: cancelledTurn.cancellation.run_id,
            cancelled_chat_turn_ids: cancelledTurn.cancellation.cancelled_chat_turn_ids ?? [],
            cancelled_evidence_research_runs:
              cancelledTurn.cancellation.cancelled_evidence_research_runs ?? 0,
            cancelled_tool_broker_runs: cancelledTurn.cancellation.cancelled_tool_broker_runs ?? 0,
            cancelled_tool_broker_sessions:
              cancelledTurn.cancellation.cancelled_tool_broker_sessions ?? 0,
            thread_agent_status: cancelledTurn.persistedThread.agent_status ?? null,
            stream: summarizeEvents(cancelledTurn.events),
          }
        : null,
      user_message_id: lastTurn.userMessage.id,
      ...lastTurn.assistantReport,
      agent_session_id: assistant.agent_session_id ?? null,
      agent_session_run_id: assistant.agent_session_run_id ?? null,
      thread_agent_status: persistedThread.agent_status ?? null,
      assistant_message_id: assistant.id,
      assistant_source_count: Array.isArray(assistant.sources) ? assistant.sources.length : 0,
      runtime_trace_status: runtimeTrace?.status ?? null,
      runtime_tools: [
        ...new Set(
          runtimeLog
            .map((entry: JsonObject) => entry.tool_name)
            .filter((value: unknown): value is string => typeof value === 'string')
        ),
      ].slice(0, 40),
      turns: turns.map((turn) => {
        const turnTrace = turn.assistant.runtime_trace as JsonObject | null
        const turnRuntimeLog = Array.isArray(turnTrace?.log) ? turnTrace.log : []
        return {
          turn: turn.turn,
          user_message_id: turn.userMessage.id,
          request_id: turn.assistantReport.request_id,
          assistant_message_id: turn.assistant.id,
          agent_session_id: turn.assistant.agent_session_id ?? null,
          agent_session_run_id: turn.assistant.agent_session_run_id ?? null,
          thread_agent_status: turn.persistedThread.agent_status ?? null,
          assistant_source_count: Array.isArray(turn.assistant.sources)
            ? turn.assistant.sources.length
            : 0,
          runtime_tools: [
            ...new Set(
              turnRuntimeLog
                .map((entry: JsonObject) => entry.tool_name)
                .filter((value: unknown): value is string => typeof value === 'string')
            ),
          ].slice(0, 40),
          stream: summarizeEvents(turn.events),
        }
      }),
      retained: keepThread,
    }
    completed = true
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify(
        {
          status: 'failed',
          scenario: scenario.key,
          thread_id: threadId,
          thread_url: threadId ? `${appBaseUrl}/chat?conversation=${threadId}` : null,
          selected_tool_hints_sent: false,
          retained: Boolean(threadId),
          error: error instanceof Error ? error.message : String(error),
        },
        null,
        2
      )}\n`
    )
    process.exitCode = 1
  } finally {
    if (threadId && completed && !keepThread) {
      await fetchJson(
        `${appBaseUrl}/api/chat/threads/${encodeURIComponent(threadId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: headers.Authorization },
        },
        'Delete successful smoke thread'
      )
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  void main()
}
