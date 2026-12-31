import type { FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getRuntimeBuildMetadata } from '../services/RuntimeInstanceHeartbeatService'
import { findCurrentFairCase, findProductCase } from './fairCases'
import { privateFixtures } from './privateFixtures'
import type { Experiment, ExperimentResult } from './harness'

export function productChatFixture(input: {
  productChatReference?: boolean
  execution: string
  scenario: string
  fixtureId?: string
  prompt: string
  fairMode?: string
}) {
  const fixture = findCurrentFairCase(input.fixtureId) ?? findProductCase(input.fixtureId, input.prompt)
  return input.productChatReference &&
    input.execution === 'chat' &&
    input.scenario === 'tenant' &&
    !input.fairMode &&
    fixture?.prompt === input.prompt
    ? fixture
    : undefined
}

const id = z.uuid()
const threadResponse = z.object({
  id,
  tenant_id: id,
})
const userMessage = z.object({ id, thread_id: id, role: z.literal('user') })
const persisted = z.object({
  tenant_id: id,
  thread_id: id,
  user_message_id: id,
  chat_turn_id: id,
  terminal: z.literal(true),
  message: z.object({
    id,
    role: z.literal('assistant'),
    content: z.string().nullish(),
    semantic_type: z.string().nullish(),
    agent_session_run_id: id.nullish(),
  }),
})
const providerCall = z.object({
  provider: z.string().nullish(),
  model: z.string().nullish(),
  trace_id: z.string().nullish(),
  input_tokens: z.union([z.number(), z.string()]).nullish(),
  output_tokens: z.union([z.number(), z.string()]).nullish(),
  status: z.string().nullish(),
})
const runDetails = z.object({
  run: z.object({
    id,
    source_entity_type: z.literal('chat_thread'),
    source_entity_id: id,
  }),
  provider_calls: z.array(providerCall),
  tools: z.object({ history: z.string(), executed: z.array(z.unknown()) }),
  settings: z.unknown(),
  model: z.unknown(),
  completeness: z.unknown(),
})

function actorTransport(request: FastifyRequest) {
  const tenantId = request.tenantId
  const userId = request.user?.id
  const authorization = request.headers.authorization
  if (
    !request.user?.is_platform_admin ||
    !tenantId ||
    !userId ||
    !request.tenantMemberships?.some((entry) => entry.tenant_id === tenantId) ||
    !authorization?.startsWith('Bearer ')
  )
    throw new Error('A verified Playground actor with membership is required.')

  const listener = request.server.server.address()
  if (
    !listener ||
    typeof listener === 'string' ||
    !['0.0.0.0', '127.0.0.1', '::', '::1'].includes(listener.address)
  )
    throw new Error('The Core listener is unavailable over loopback.')
  const host = listener.family === 'IPv6' ? '[::1]' : '127.0.0.1'
  const origin = `http://${host}:${listener.port}`
  const timeZone = request.headers['x-user-timezone']
  const signal = AbortSignal.timeout(300_000)
  return {
    tenantId,
    userId,
    async chat(path: string, body?: unknown, headers: Record<string, string> = {}) {
      const response = await fetch(`${origin}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization,
          'x-sara-tenant-id': tenantId,
          ...(typeof timeZone === 'string' && { 'x-user-timezone': timeZone }),
          ...(body !== undefined && { 'content-type': 'application/json' }),
          ...headers,
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        redirect: 'error',
        signal,
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`Canonical Chat returned HTTP ${response.status}.`)
      }
      return response
    },
  }
}

async function readTerminal(
  response: Response,
  identity: { tenantId: string; threadId: string; userMessageId: string },
  resume?: { submissionKey: string; runId: string }
) {
  if (!response.headers.get('content-type')?.startsWith('text/event-stream') || !response.body)
    throw new Error('Expected the canonical Chat event stream.')
  const decoder = new TextDecoder()
  let pending = ''
  let done = false
  let background: string | undefined
  let acceptedTurn: string | undefined
  let terminal: z.infer<typeof persisted> | undefined
  let failed = false
  const reader = response.body.getReader()
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      pending += decoder.decode(chunk.value, { stream: true })
      let separator: RegExpExecArray | null
      while ((separator = /\r?\n\r?\n/.exec(pending))) {
        const frame = pending.slice(0, separator.index)
        pending = pending.slice(separator.index + separator[0].length)
        if (frame.length > 1_000_000)
          throw new Error('Canonical Chat event exceeds the evidence limit.')
        const lines = frame.split(/\r?\n/)
        const event = lines
          .find((line) => line.startsWith('event:'))
          ?.slice(6)
          .trim()
        if (event === 'done') done = true
        if (event === 'error') failed = true
        if (event !== 'persisted_message' && event !== 'working_state' && event !== 'turn_accepted')
          continue
        const data = JSON.parse(
          lines
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5))
            .join('\n')
        )
        if (event === 'working_state') {
          if (data?.tool_name === 'chat_background_handoff') {
            if (
              data.thread_id !== identity.threadId ||
              data.phase !== 'started' ||
              data.status !== 'running'
            )
              throw new Error('Canonical Chat handed off an unexpected thread.')
            background = id.parse(data.run_id)
          }
          continue
        }
        if (event === 'turn_accepted') {
          if (
            !resume ||
            data?.message_request_key !== resume.submissionKey ||
            data.tenant_id !== identity.tenantId ||
            data.thread_id !== identity.threadId ||
            data.user_message_id !== identity.userMessageId
          )
            throw new Error('Canonical Chat did not reattach the original submission.')
          acceptedTurn = id.parse(data.chat_turn_id)
          continue
        }
        if (data?.terminal !== true) continue
        const message = persisted.parse(data)
        if (
          message.tenant_id !== identity.tenantId ||
          message.thread_id !== identity.threadId ||
          message.user_message_id !== identity.userMessageId ||
          (resume &&
            (message.chat_turn_id !== acceptedTurn ||
              message.message.agent_session_run_id !== resume.runId)) ||
          (terminal && terminal.message.id !== message.message.id)
        )
          throw new Error('Terminal Chat evidence did not belong to this reference turn.')
        terminal = message
      }
      if (pending.length > 1_000_000)
        throw new Error('Canonical Chat event exceeds the evidence limit.')
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  if (!done || (resume && !acceptedTurn) || (pending + decoder.decode()).trim())
    throw new Error('Canonical Chat did not finish its event stream.')
  return { terminal, failed, background }
}

function tokenCount(value: string | number | null | undefined) {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0 ? number : null
}

function totalTokens(calls: z.infer<typeof providerCall>[], key: 'input_tokens' | 'output_tokens') {
  const values = calls.map((call) => tokenCount(call[key]))
  if (!values.length || values.some((value) => value === null)) return null
  const sum = values.reduce<number>((total, value) => total + (value ?? 0), 0)
  return Number.isSafeInteger(sum) ? sum : null
}

/** Submit the exact server-owned fixture through ordinary Chat admission as this actor. */
export async function runProductChatReference(
  request: FastifyRequest,
  input: Experiment,
  playgroundRunId: string
): Promise<ExperimentResult> {
  const fixture = productChatFixture(input)
  if (!fixture) throw new Error('Invalid approved Chat reference fixture.')
  const { tenantId, userId, chat } = actorTransport(request)
  if (fixture.id.startsWith('product-') && (!privateFixtures || tenantId !== privateFixtures.ownerTenantId))
    throw new Error('Product fixtures require the owner tenant.')
  let threadId: string | null = null
  let userMessageId: string | null = null
  let terminal: z.infer<typeof persisted> | undefined
  let details: z.infer<typeof runDetails> | undefined
  let failure: string | null = null
  let incompleteDetails = false
  let answer = ''
  let durationMs = 0
  const submissionKey = `playground-reference-${playgroundRunId}`
  const started = performance.now()
  let submittedAt = started
  try {
    const thread = threadResponse.parse(
      await (
        await chat('/api/chat/threads', {
          title: `${fixture.id.startsWith('product-') ? 'TEST 5.68' : 'Playground'} · ${fixture.id} · ${playgroundRunId}`,
          context_type: 'none',
        })
      ).json()
    )
    if (thread.tenant_id !== tenantId)
      throw new Error('The Chat thread was saved in an unexpected tenant.')
    const { chatService } = await import('../services/ChatService')
    const owned = await chatService.getThreadById(thread.id, tenantId, userId)
    if (!owned || owned.owner_user_id !== userId || owned.visibility !== 'private')
      throw new Error('Private Chat thread authority could not be established.')
    threadId = thread.id
    submittedAt = performance.now()
    const submitted = userMessage.parse(
      await (
        await chat(
          `/api/chat/threads/${threadId}/messages`,
          { content: fixture.prompt },
          { 'idempotency-key': submissionKey }
        )
      ).json()
    )
    if (submitted.thread_id !== threadId)
      throw new Error('The canonical message was saved on an unexpected thread.')
    userMessageId = submitted.id
    const message = {
      thread_id: threadId,
      message_id: userMessageId,
      messages: [{ role: 'user', content: fixture.prompt }],
      persisted_messages: 'all-v1',
    }
    const identity = { tenantId, threadId, userMessageId }
    let streamed = await readTerminal(
      await chat('/api/chat/stream', message, {
        accept: 'text/event-stream',
      }),
      identity
    )
    if (streamed.background && !streamed.failed && !streamed.terminal) {
      const background = { submissionKey, runId: streamed.background }
      streamed = await readTerminal(
        await chat(
          '/api/chat/stream',
          {
            ...message,
            messages: [],
            message_request_key: submissionKey,
          },
          {
            accept: 'text/event-stream',
            'x-chat-stream-resume': '1',
          }
        ),
        identity,
        background
      )
    }
    durationMs = Math.round(performance.now() - submittedAt)
    terminal = streamed.terminal
    const text = terminal?.message.content?.trim()
    if (
      streamed.failed ||
      !text ||
      (terminal?.message.semantic_type && terminal.message.semantic_type !== 'plain')
    )
      throw new Error('Canonical Chat did not confirm a terminal assistant answer.')
    answer = terminal?.message.content ?? ''
  } catch {
    durationMs ||= Math.round(performance.now() - submittedAt)
    failure =
      'The regular Chat turn did not return a verified terminal answer. Inspect its private thread before retrying.'
  }
  if (threadId && terminal?.message.agent_session_run_id) {
    const runId = terminal.message.agent_session_run_id
    try {
      const found = runDetails.parse(await (await chat(`/api/chat/runs/${runId}/details`)).json())
      if (found.run.id !== runId || found.run.source_entity_id !== threadId)
        throw new Error('Canonical run evidence did not belong to this private thread.')
      details = found
    } catch {
      incompleteDetails = true
    }
  }
  const attempts = details?.provider_calls ?? []
  const trace = userMessageId
    ? ['Submitted the reviewed fixture to regular Chat with its active default settings.']
    : []
  if (failure) trace.push(failure)
  if (incompleteDetails)
    trace.push('The terminal answer is available. Its provider details could not be verified.')
  return {
    status: failure ? 'failed' : 'completed',
    answer,
    trace,
    durationMs,
    coverage: null,
    effects: null,
    verification: 'unscored',
    effective: { discovery: 'catalog', execution: 'chat', routing: 'manual', verification: 'none' },
    requested: input,
    measurements: {
      inputTokens: totalTokens(attempts, 'input_tokens'),
      outputTokens: totalTokens(attempts, 'output_tokens'),
      costUsd: null,
      estimatedCostUsd: null,
      modelCalls: attempts.length || null,
      toolCalls: details?.tools.history === 'recorded' ? details.tools.executed.length : null,
    },
    modelAttempts: attempts.map((attempt) => ({
      purpose: 'chat',
      provider: attempt.provider ?? null,
      model: attempt.model ?? null,
      ...(attempt.trace_id && { traceId: attempt.trace_id }),
      inputTokens: tokenCount(attempt.input_tokens),
      outputTokens: tokenCount(attempt.output_tokens),
      costUsd: null,
      durationMs: null,
      status:
        attempt.status === 'succeeded' || attempt.status === 'success'
          ? 'completed'
          : attempt.status === 'error' || attempt.status === 'cancelled'
            ? 'failed'
            : 'unknown',
    })),
    evidence: [
      {
        kind: 'canonical_chat_reference',
        detail: JSON.stringify({
          fixture: fixture.id,
          buildCommit: getRuntimeBuildMetadata().build_commit,
          threadId,
          userMessageId,
          turnId: terminal?.chat_turn_id ?? null,
          finalMessageId: terminal?.message.id ?? null,
          runId: details?.run.id ?? null,
          model: details?.model ?? null,
          settings: details?.settings ?? null,
          completeness: details?.completeness ?? null,
          scope:
            'Regular Chat persists a private conversation and uses its ordinary policies. The elapsed interval starts at message submission and ends at the stream outcome.',
        }),
      },
    ],
    routingAdvice: null,
  }
}
