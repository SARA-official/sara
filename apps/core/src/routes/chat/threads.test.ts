import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { CHAT_MESSAGE_SEMANTIC_TYPES } from '@sara/contracts'
import { OperationError } from '../../utils/errors'
import {
  backgroundHandoffSemanticFields,
  buildChatRuntimeEvent,
  capabilityHandoffSemanticFields,
  CHAT_API_ERROR_SCHEMA,
  CHAT_MESSAGE_KEYS,
  CHAT_THREAD_MODES,
  chatStepFailureContract,
  createThreadSchema,
  normalizeChatErrorPayload,
  registerChatErrorContract,
  runFailedSemanticFields,
  runStoppedSemanticFields,
  runtimeStatusSemanticFields,
  updateThreadSchema,
  writeChatSseEvent,
  writeChatSseFailure,
} from './threadSchemas'

describe('chat thread create contract', () => {
  it('accepts the minimal request shape advertised by the route', () => {
    expect(createThreadSchema.parse({})).toEqual({
      tenant_id: null,
      context_type: null,
      context_id: null,
      hat_id: null,
      current_mode: 'standard',
      ai_settings: null,
      title: null,
      detected_entities: null,
      is_archived: false,
    })
  })

  it('accepts an optional UUID for replaying thread creation', () => {
    const client_thread_id = 'df53d648-75aa-4ca6-8ba2-aa673b66a448'
    expect(createThreadSchema.parse({ client_thread_id }).client_thread_id).toBe(client_thread_id)
    expect(createThreadSchema.parse({}).client_thread_id).toBeUndefined()
    expect(createThreadSchema.safeParse({ client_thread_id: 'not-a-uuid' }).success).toBe(false)
  })

  it('preserves explicit context and entity values', () => {
    expect(
      createThreadSchema.parse({
        context_type: 'none',
        context_id: null,
        hat_id: null,
        current_mode: 'standard',
        title: 'Smoke thread',
        detected_entities: [],
      })
    ).toMatchObject({
      context_type: 'none',
      context_id: null,
      hat_id: null,
      current_mode: 'standard',
      title: 'Smoke thread',
      detected_entities: [],
    })
  })

  it('rejects unsupported modes in both create and update requests', () => {
    expect(CHAT_THREAD_MODES).toEqual([
      'standard',
      'brainstorm',
      'research',
      'structure',
      'fact_check',
    ])
    expect(createThreadSchema.safeParse({ current_mode: 'general' }).success).toBe(false)
    expect(updateThreadSchema.safeParse({ current_mode: 'general' }).success).toBe(false)
  })
})

describe('chat redesign contract', () => {
  it('freezes the complete additive semantic message type vocabulary', () => {
    expect(CHAT_MESSAGE_SEMANTIC_TYPES).toEqual([
      'plain',
      'background_handoff',
      'runtime_status',
      'confirmation_request',
      'controlled_write_proposal',
      'capability_handoff',
      'evidence_research_handoff',
      'system_notice',
      'agent_message',
      'error_notice',
      'artifact_revision',
    ])
  })

  it('freezes the complete catalogue key vocabulary the backend addresses', () => {
    expect(CHAT_MESSAGE_KEYS).toEqual({
      backgroundHandoff: 'chat.runtime.backgroundHandoff',
      capabilityUnverified: 'chat.notice.capabilityUnverified',
      capabilityWithheldUnverified: 'chat.notice.capabilityWithheldUnverified',
      capabilityHandoff: 'chat.runtime.capabilityHandoff',
      evidenceResearchHandoff: 'chat.runtime.evidenceResearchHandoff',
      artifactCard: 'chat.artifact.card.label',
      runFailed: 'chat.notice.runFailed',
      stopped: 'chat.runtime.stopped',
      terminalStatus: 'chat.runtime.terminalStatus',
    })
  })

  it('writes the runtime notices the stream would otherwise only put on the wire', () => {
    expect(runStoppedSemanticFields('run-9')).toEqual({
      semantic_type: 'system_notice',
      message_key: 'chat.runtime.stopped',
      message_params: { runId: 'run-9' },
      superseded_by_message_id: null,
    })
    expect(runtimeStatusSemanticFields('escalated', 'run-9')).toEqual({
      semantic_type: 'runtime_status',
      message_key: 'chat.runtime.terminalStatus',
      message_params: { statusKey: 'escalated', runId: 'run-9' },
      superseded_by_message_id: null,
    })
    expect(backgroundHandoffSemanticFields('run-9')).toEqual({
      semantic_type: 'background_handoff',
      message_key: 'chat.runtime.backgroundHandoff',
      message_params: { runId: 'run-9' },
      superseded_by_message_id: null,
    })
    expect(runFailedSemanticFields('runtime_timeout')).toEqual({
      semantic_type: 'error_notice',
      message_key: 'chat.notice.runFailed',
      message_params: { reason: 'runtime_timeout' },
      superseded_by_message_id: null,
    })

    const source = readFileSync(join(__dirname, 'stream.ts'), 'utf8')
    expect(source).toContain('runStoppedSemanticFields(canonicalAgentReply.runId)')
    expect(source).toContain('backgroundHandoffSemanticFields(handoffRunId)')
    expect(source).toContain('runtimeStatusSemanticFields(')
  })

  it('keeps the capability-handoff semantic contract without a deterministic Chat writer', () => {
    expect(capabilityHandoffSemanticFields('run-123')).toEqual({
      semantic_type: 'capability_handoff',
      message_key: 'chat.runtime.capabilityHandoff',
      message_params: { runId: 'run-123' },
      superseded_by_message_id: null,
    })
    const source = readFileSync(join(__dirname, 'stream.ts'), 'utf8')
    expect(source).not.toContain('content: input.content')
    expect(source).not.toContain('capabilityHandoffSemanticFields')
  })

  it('preserves the Evidence Research SSE label and exposes its display descriptor', () => {
    const source = readFileSync(join(__dirname, 'stream.ts'), 'utf8')
    expect(source).toContain('progress_label: evidenceRun.progress_label')
    expect(source).toContain('progress_label_key: evidenceRun.progress_label_key')
    expect(source).toContain('progress_label_params: evidenceRun.progress_label_params')
  })

  it.each([
    'connected',
    'evidence_research_started',
    'capability_execution',
    'working_state',
    'ping',
    'sidecar_status',
    'sidecar_evidence',
    'searching',
    'search_results',
    'content',
    'reasoning',
    'persisted_message',
    'done',
    'error',
  ])('adds the complete machine runtime contract to %s events', (event) => {
    const runtime = buildChatRuntimeEvent(
      event,
      event === 'error' ? { error: 'diagnostic only' } : {},
      '2026-08-09T12:00:00.000Z'
    )
    expect(runtime.status_key).toEqual(expect.any(String))
    expect(runtime.presentation_scope).toBe('debug')
    expect(['started', 'running', 'completed', 'errored']).toContain(runtime.phase)
    expect(runtime.state).toEqual(expect.any(String))
    expect(['healthy', 'quiet', 'stale', 'terminal']).toContain(runtime.liveness)
    expect(runtime.retryable).toEqual(expect.any(Boolean))
    expect(runtime.params).toEqual(expect.any(Object))
    expect(runtime.occurred_at).toBe('2026-08-09T12:00:00.000Z')
    expect(runtime.error_code === null || runtime.error_code.startsWith('CHAT_')).toBe(true)
  })

  it('keeps explicit runtime machine values and terminal error retryability', () => {
    expect(
      buildChatRuntimeEvent('working_state', {
        status_key: 'blocked',
        presentation_scope: 'primary',
        phase: 'errored',
        state: 'worker_unavailable',
        liveness: 'stale',
        retryable: false,
        error_code: 'CHAT_WORKER_UNAVAILABLE',
        params: { queue: 'ai_employee' },
        occurred_at: '2026-08-09T10:00:00.000Z',
      })
    ).toEqual({
      status_key: 'blocked',
      presentation_scope: 'primary',
      phase: 'errored',
      state: 'worker_unavailable',
      liveness: 'stale',
      retryable: false,
      error_code: 'CHAT_WORKER_UNAVAILABLE',
      params: { queue: 'ai_employee' },
      occurred_at: '2026-08-09T10:00:00.000Z',
    })
  })

  it('fails closed to debug unless a typed emitter supplies a valid presentation scope', () => {
    expect(buildChatRuntimeEvent('working_state', {})).toMatchObject({
      presentation_scope: 'debug',
    })
    expect(
      buildChatRuntimeEvent('working_state', { presentation_scope: 'legacy-primary' })
    ).toMatchObject({ presentation_scope: 'debug' })
    expect(buildChatRuntimeEvent('working_state', { presentation_scope: 'primary' })).toMatchObject(
      { presentation_scope: 'primary' }
    )
  })

  it('normalizes legacy authorization, tenant denial, and stream failures canonically', () => {
    expect(normalizeChatErrorPayload({ error: 'Unauthorized' }, 401, 'trace-auth')).toEqual({
      error: { code: 'CHAT_UNAUTHORIZED', message: 'Unauthorized', retryable: false },
      trace_id: 'trace-auth',
    })
    expect(
      normalizeChatErrorPayload(
        { error: { code: 'MISSING_TENANT', message: 'tenant_id is required' } },
        400
      )
    ).toMatchObject({
      error: {
        code: 'CHAT_TENANT_REQUIRED',
        retryable: false,
        params: { legacy_code: 'MISSING_TENANT' },
      },
    })
    expect(normalizeChatErrorPayload({ error: 'socket closed' }, 500)).toMatchObject({
      error: { code: 'CHAT_INTERNAL_ERROR', retryable: true },
    })
  })

  it('applies canonical errors to legacy sends, validation failures, and operation failures', async () => {
    const app = Fastify()
    await app.register(async (chat) => {
      registerChatErrorContract(chat)
      chat.get(
        '/legacy',
        { schema: { response: { 401: CHAT_API_ERROR_SCHEMA } } },
        async (_request, reply) => reply.status(401).send({ error: 'Unauthorized' })
      )
      chat.get('/validation', async () => z.object({ id: z.string().uuid() }).parse({ id: 'bad' }))
      chat.get('/operation', async () => {
        throw new OperationError('Thread not found', 'NOT_FOUND', 404)
      })
      chat.get('/midstream', async (_request, reply) => {
        reply.raw.setHeader('Content-Type', 'text/event-stream')
        writeChatSseEvent(reply, 'connected', { thread_id: 'thread-1' })
        try {
          throw new Error('provider socket closed')
        } catch (error) {
          writeChatSseFailure(reply, {
            message: error instanceof Error ? error.message : 'stream failed',
            error_code: 'CHAT_STREAM_INTERRUPTED',
            retryable: true,
            state: 'stream_interrupted',
          })
          reply.raw.end()
        }
      })
    })
    expect((await app.inject('/legacy')).json()).toMatchObject({
      error: { code: 'CHAT_UNAUTHORIZED', retryable: false },
    })
    const validation = await app.inject('/validation')
    expect(validation.statusCode).toBe(400)
    expect(validation.json()).toMatchObject({
      error: { code: 'CHAT_VALIDATION_FAILED', field: 'id', retryable: false },
    })
    const operation = await app.inject('/operation')
    expect(operation.statusCode).toBe(404)
    expect(operation.json()).toMatchObject({
      error: {
        code: 'CHAT_RESOURCE_NOT_FOUND',
        params: { legacy_code: 'NOT_FOUND' },
        retryable: false,
      },
    })

    const midstream = await app.inject('/midstream')
    expect(midstream.statusCode).toBe(200)
    expect(midstream.body).toContain('event: connected')
    expect(midstream.body).toContain('event: error')
    expect(midstream.body).toContain('"error_code":"CHAT_STREAM_INTERRUPTED"')
    expect(midstream.body).toContain('"retryable":true')
    expect(midstream.body).toContain('event: done')
    await app.close()
  })

  it('installs one canonical boundary in every route plugin and one wrapper for every SSE payload', () => {
    for (const moduleName of ['threads', 'messages', 'command', 'stream']) {
      expect(readFileSync(join(__dirname, `${moduleName}.ts`), 'utf8'), moduleName).toContain(
        'registerChatErrorContract(fastify)'
      )
    }
    const stream = readFileSync(join(__dirname, 'stream.ts'), 'utf8')
    expect(stream).toContain('writeChatSseEvent(reply, event, data)')
    expect(stream).toContain("sendSSEEvent(reply, 'done', {}, 'primary')")
    expect(stream).toContain('if (!sseStarted && !reply.raw.headersSent)')
    expect(stream).toContain("'CHAT_CANONICAL_RUNTIME_NOT_AVAILABLE'")
    expect(stream.match(/reply\.raw\.write\(`event:/gu) ?? []).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------------------------------------ */
/* Step failures                                                                                       */
/* ------------------------------------------------------------------------------------------------ */

/**
 * The two failures agent_session_run c4430d97-d810-4936-8ee4-327f7fd412e8 recorded on 2026-08-17,
 * copied verbatim out of `agent_session_step.error_json.message`.
 *
 * Both are `connected_system_read` steps of a single turn, and that turn went on to persist a complete
 * assistant reply 14 seconds later. The reader was nevertheless shown "The reply stopped mid-stream"
 * beside both, because a progress event names no error code and the runtime-event contract falls
 * back to `CHAT_STREAM_INTERRUPTED` for anything errored.
 */
const PROVIDER_OUTAGE_STEP_ERROR = JSON.stringify(
  {
    error_code: 'UPSTREAM_ERROR',
    message: 'The dolibarr provider request failed with HTTP 503.',
    detected: {
      broker_error_code: 'PROVIDER_REQUEST_FAILED',
      provider: 'dolibarr',
      entity: 'invoice',
      field: null,
      safe_details: { status: 503 },
    },
    recovery: { strategy: 'use_an_available_semantic_capability_or_inform_the_human' },
    runtime_retryable: true,
    planner_retryable: false,
  },
  null,
  2
)

const REPLAYED_TERMINAL_STEP_ERROR = JSON.stringify(
  {
    error_code: 'UPSTREAM_ERROR',
    message: 'The idempotent Tool Broker attempt already ended with status failed.',
    detected: {
      broker_error_code: 'PRIOR_RUN_TERMINAL',
      provider: 'dolibarr',
      entity: 'invoice',
      field: null,
      safe_details: {
        broker_run_id: '3224a6f4-d4f3-4378-bf90-678f8d7d4254',
        status: 'failed',
      },
    },
    recovery: { strategy: 'use_an_available_semantic_capability_or_inform_the_human' },
    runtime_retryable: false,
    planner_retryable: true,
  },
  null,
  2
)

/**
 * Captured off the wire of a live `POST /api/chat/stream` against dev-preview on 2026-08-17, from a
 * turn that then carried on and handed over to the background worker.
 *
 * It is the same defect with a different cause: nothing failed upstream at all here — two connected
 * providers could answer the same read — and the reader was still told the reply had stopped
 * mid-stream and that trying again would help, when `runtime_retryable` says it would not.
 */
const AMBIGUOUS_CONNECTOR_STEP_ERROR = JSON.stringify(
  {
    error_code: 'AMBIGUOUS_MATCH',
    message: 'More than one connected provider can satisfy this semantic read; select a provider.',
    detected: {
      broker_error_code: 'AMBIGUOUS_CONNECTOR',
      provider: null,
      entity: 'invoice',
      field: null,
      safe_details: {
        candidates: [
          { provider: 'moco', capability_id: 'moco.invoice.semantic', capability_version: '2.0.0' },
          {
            provider: 'dolibarr',
            capability_id: 'dolibarr.invoice.semantic',
            capability_version: '1.0.0',
          },
        ],
      },
    },
    recovery: { strategy: 'select_one_connection_and_retry' },
    runtime_retryable: false,
    planner_retryable: true,
  },
  null,
  2
)

describe('chat step failure contract', () => {
  it('does not call an ambiguous connector an interrupted stream', () => {
    expect(chatStepFailureContract(AMBIGUOUS_CONNECTOR_STEP_ERROR)).toEqual({
      error_code: 'CHAT_STEP_FAILED',
      retryable: false,
    })
  })

  it('separates the two failures of one turn instead of calling both an interrupted stream', () => {
    const outage = chatStepFailureContract(PROVIDER_OUTAGE_STEP_ERROR)
    const replay = chatStepFailureContract(REPLAYED_TERMINAL_STEP_ERROR)

    /* Same outer `UPSTREAM_ERROR`, same provider, same turn — and two different answers, because
       only one of them is the connected system failing, and only one of them can be retried. */
    expect(outage).toEqual({ error_code: 'CHAT_STEP_UPSTREAM_UNAVAILABLE', retryable: true })
    expect(replay).toEqual({ error_code: 'CHAT_STEP_FAILED', retryable: false })
    expect(outage.error_code).not.toBe('CHAT_STREAM_INTERRUPTED')
    expect(replay.error_code).not.toBe('CHAT_STREAM_INTERRUPTED')
  })

  it('reads runtime retryability rather than the planner flag', () => {
    /* `planner_retryable` says the planner may reach for a different capability. It is not an answer
       to "would pressing retry help", and the replayed-terminal payload above sets the two flags in
       opposite directions precisely so this cannot be read the wrong way round unnoticed. */
    expect(chatStepFailureContract(REPLAYED_TERMINAL_STEP_ERROR).retryable).toBe(false)
    expect(
      chatStepFailureContract(
        JSON.stringify({ error_code: 'RATE_LIMITED', runtime_retryable: true })
      ).retryable
    ).toBe(true)
  })

  it('names a timeout, and refuses to guess about prose it cannot read', () => {
    expect(
      chatStepFailureContract(
        JSON.stringify({
          error_code: 'UPSTREAM_TIMEOUT',
          message: 'The provider did not respond in time.',
          runtime_retryable: true,
        })
      )
    ).toEqual({ error_code: 'CHAT_STEP_TIMED_OUT', retryable: true })

    for (const opaque of ['The model responded without selecting a tool.', '', null, undefined]) {
      expect(chatStepFailureContract(opaque), String(opaque)).toEqual({
        error_code: 'CHAT_STEP_FAILED',
        retryable: false,
      })
    }
  })

  it('reaches the client as a step failure once the progress event carries the contract', () => {
    const event = buildChatRuntimeEvent('working_state', {
      phase: 'errored',
      status: 'error',
      error: PROVIDER_OUTAGE_STEP_ERROR,
      ...chatStepFailureContract(PROVIDER_OUTAGE_STEP_ERROR),
    })

    expect(event).toMatchObject({
      status_key: 'failed',
      phase: 'errored',
      liveness: 'terminal',
      error_code: 'CHAT_STEP_UPSTREAM_UNAVAILABLE',
      retryable: true,
    })
  })

  it('keeps the interrupted-stream fallback for an errored event that names nothing', () => {
    /* The fallback itself is correct and stays. What was wrong is reaching it for a step failure
       that had a code all along. */
    expect(buildChatRuntimeEvent('working_state', { phase: 'errored' })).toMatchObject({
      error_code: 'CHAT_STREAM_INTERRUPTED',
    })
  })

  it('names the failure code on every errored progress event the stream forwards', () => {
    const stream = readFileSync(join(__dirname, 'stream.ts'), 'utf8')

    /* The forwarder builds one working_state event per persisted progress row. Without these two
       lines the payload reaches `buildChatRuntimeEvent` with no code and the fallback applies. */
    expect(stream).toContain(
      "const failure = phase === 'errored' ? chatStepFailureContract(error) : null"
    )
    expect(stream).toContain(
      '...(failure ? { error_code: failure.error_code, retryable: failure.retryable } : {})'
    )
    /* The canonical runtime projection is the other errored emitter on the same code path. */
    expect(stream).toContain(
      "canonical.state === 'timed_out' ? CHAT_STEP_TIMED_OUT_CODE : CHAT_STEP_FAILED_CODE"
    )
  })
})
