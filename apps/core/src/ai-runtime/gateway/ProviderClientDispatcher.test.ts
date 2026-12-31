import * as demoHot from '../../config/demoHot'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, randomUUID } from 'crypto'
import { ProviderRoute429Cooldown, ROUTE_BYPASSED_429_COOLDOWN } from './providerRoute429Cooldown'
import { SARA_OWNER_TENANT_ID } from '../../config/ownerTenant'
import {
  AIModelRuntimeConfigurationError,
  type ResolvedAIModelRuntime,
} from '../../services/AIModelRuntimeResolver'
import {
  ProviderEgressError,
  PROVIDER_EGRESS_TIMEOUT_MS,
  providerCompletionTimeoutMs,
  type ProviderEndpointPolicy,
  type ProviderFetchOptions,
} from '../../services/providerEgress'
import type {
  ProviderAttemptLedger,
  ProviderAttemptOutcome,
  ProviderAttemptStart,
} from '../usage/providerAttempt'
import type { AIBudgetReservationBoundary, AIBudgetReservationDecision } from '../usage/budget'
import { conservativeTextTokenReservation } from '../usage/budget'
import { buildChatModelSelection, getCapabilityByModel } from '../capabilities/modelRegistry'
import { classifyProviderFailure } from '../usage/providerKeyIssue'
import type {
  ProviderCapacityAdmissionBoundary,
  ProviderCapacityAdmissionRequest,
} from './ProviderCapacityAdmission'
import {
  ProviderCallError,
  ProviderVisiblePartialError,
  ProviderClientDispatcher,
  serializeCanonicalProviderRequest,
  restoreWireMessage,
  isProviderContextCapacityRejection,
  isFailoverEligibleProviderError,
  type ProviderClientDispatcherDependencies,
} from './ProviderClientDispatcher'
import type { BillingRejection, ProviderBillingMemory } from './providerBillingMemory'
import { AIService } from '../../services/AIService'
import { TenantEffectiveAISettingsResolver } from '../../services/TenantEffectiveAISettingsResolver'
import { aiCallTraceService } from '../traces'
import * as factory from './capturingProviderClientDispatcher'
import { testResolvedProfile } from '../testHelpers'
import { withStepTimings } from '../../ai-employees/canonical/runtime/stepTimings'

const sseEvent = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: 'stream-1', model: 'gpt-4.1', choices: [{ index: 0, delta, finish_reason: finish }] })}\r\n\r\n`
const sseUsage = 'data: {"id":"stream-1","choices":[],"usage":{"prompt_tokens":33,"completion_tokens":17,"total_tokens":50}}\r\n\r\n'
const sseDone = 'data: [DONE]\r\n\r\n'
const streamInput = (onStreamDelta?: Parameters<ProviderClientDispatcher['call']>[0]['onStreamDelta']) => {
  const input: Parameters<ProviderClientDispatcher['call']>[0] = request()
  input.providerRequest.protocol = 'openai_chat_completions'
  input.providerRequest.request = { model: 'gpt-4.1', max_tokens: 500, messages: [{ role: 'user', content: 'question' }],
    stream: true, stream_options: { include_usage: true } }
  return { ...input, onStreamDelta }
}
const eventResponse = (text: string) => new Response(text, { headers: { 'content-type': 'text/event-stream' } })

describe('provider incremental SSE', () => {
  it('delivers before EOF, awaits consumer backpressure and holds attempt/capacity ownership until completion', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>, releaseDelta!: () => void, sawDelta!: () => void
    const firstDelta = new Promise<void>(done => { sawDelta = done })
    const deltaGate = new Promise<void>(done => { releaseDelta = done })
    const encoder = new TextEncoder(), deltas: unknown[] = []
    const body = new ReadableStream<Uint8Array>({ start(value) {
      controller = value; controller.enqueue(encoder.encode(sseEvent({ content: 'first' })))
    } })
    const response = new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    const buffered = vi.spyOn(response, 'text')
    const ledger = new TestLedger(), releaseCapacity = vi.fn(async () => undefined)
    const budget = fakeBudget(), settled = vi.spyOn(budget, 'settleActual')
    const fetchProvider = vi.fn(async (_url, _init, options) => {
      expect(options.streamResponse).toBe(true); return response
    })
    const ready = vi.fn(async payload => {
      expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'succeeded', streamCompleted: true })
      expect(settled).not.toHaveBeenCalled()
      expect(payload.choices[0].message.content).toBe('firstsecond')
    })
    const pending = dispatcher({ ledger, fetchProvider, budget, capacityAdmission: { acquire: async () => ({
      admitted: true, bypassed: false, waitMs: 0, release: releaseCapacity,
    }) } }).call({ ...streamInput(async delta => {
      if (delta.type === 'start') return false
      deltas.push(delta)
      if (deltas.length === 1) { sawDelta(); await deltaGate }
      return true
    }), onResponseReady: ready })
    await firstDelta
    expect(ledger.outcomes).toEqual([])
    expect(releaseCapacity).not.toHaveBeenCalled()
    expect(buffered).not.toHaveBeenCalled()
    controller.enqueue(encoder.encode(sseEvent({ content: 'second' }) + sseEvent({}, 'stop') + sseUsage + sseDone))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(deltas).toEqual([{ type: 'content', text: 'first' }])
    releaseDelta(); controller.close()
    await pending
    expect(deltas).toEqual([{ type: 'content', text: 'first' }, { type: 'content', text: 'second' }])
    expect(ready).toHaveBeenCalledOnce()
    expect(settled).toHaveBeenCalledOnce()
    expect(releaseCapacity).toHaveBeenCalledOnce()
    expect(ledger.outcomes[0].usage).toMatchObject({ inputTokens: 33, outputTokens: 17 })
  })

  it('passes the transport-start notification through admission to the physical fetch', async () => {
    const onTransportStarted = vi.fn()
    const fetchProvider = vi.fn(async (_url, _init, options) => {
      expect(onTransportStarted).not.toHaveBeenCalled()
      expect(options.onTransportStarted).toBe(onTransportStarted)
      options.onTransportStarted()
      return eventResponse(sseEvent({ content: 'hello' }) + sseEvent({}, 'stop') + sseUsage + sseDone)
    })
    await dispatcher({ ledger: new TestLedger(), fetchProvider }).call({
      ...streamInput(() => true), onTransportStarted,
    })
    expect(onTransportStarted).toHaveBeenCalledOnce()
  })

  it('reassembles arbitrary UTF-8/SSE splits, forwards reasoning deltas, and keeps private reasoning out of the attempt trace', async () => {
    const frames = 'data: {"id":"stream-1",\r\ndata: "choices":[{"index":0,"delta":{"reasoning_content":"private reasoning"}}]}\r\n\r\n' +
      sseEvent({ content: 'Grüße 🙂' }) +
      sseEvent({ tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'read', arguments: '{"id":' } }] }) +
      sseEvent({ tool_calls: [{ index: 0, id: 'call_', type: 'function', function: { name: 'chat_message_', arguments: '{"content":"Grü' } }] }) +
      sseEvent({ tool_calls: [{ index: 0, id: 'a', function: { name: 'create', arguments: 'ße 🙂"}' } },
        { index: 1, function: { arguments: '1}' } }] }) + sseEvent({}, 'tool_calls') + sseUsage + sseDone
    const bytes = new TextEncoder().encode(frames), deltas: unknown[] = []
    const response = new Response(new ReadableStream({ start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    } }), { headers: { 'content-type': 'text/event-stream' } })
    const ledger = new TestLedger()
    const result: any = await dispatcher({ ledger, fetchProvider: async () => response })
      .call(streamInput(delta => { deltas.push(delta) }))
    expect(result.choices[0]).toMatchObject({ finish_reason: 'tool_calls', message: {
      content: 'Grüße 🙂', reasoning_content: 'private reasoning', tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'chat_message_create', arguments: '{"content":"Grüße 🙂"}' } },
        { id: 'call_b', type: 'function', function: { name: 'read', arguments: '{"id":1}' } },
      ],
    } })
    // The tool pieces as they came, across both calls, reachable but never part of what is written out.
    expect(result.choices[0].message.tool_calls[0].raw_tool_deltas.map((piece: any) => [piece.index, piece.function.arguments]))
      .toEqual([[1, '{"id":'], [0, '{"content":"Grü'], [0, 'ße 🙂"}'], [1, '1}']])
    expect(JSON.stringify(result)).not.toContain('raw_tool_deltas')
    expect(deltas).toContainEqual({ type: 'content', text: 'Grüße 🙂' })
    expect(deltas).toContainEqual({ type: 'reasoning', text: 'private reasoning' })
    expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'succeeded', streamCompleted: true, usageQuality: 'provider_reported' })
  })

  it.each(['missing_done', 'missing_finish', 'missing_usage', 'malformed'] as const)(
    'retains observed usage and unknown liability on %s without another visible answer', async failure => {
      const text = sseEvent({ content: 'visible' }) +
        (failure === 'missing_finish' ? '' : sseEvent({}, 'stop')) +
        (failure === 'missing_usage' ? '' : sseUsage) +
        (failure === 'malformed' ? 'data: {broken}\n\n' : failure === 'missing_done' ? '' : sseDone)
      const ledger = new TestLedger(), budget = fakeBudget()
      const retained = vi.spyOn(budget, 'retainUnknownLiability'), settled = vi.spyOn(budget, 'settleActual')
      const fallback = vi.fn(async () => request().providerRequest), fetchProvider = vi.fn(async () => eventResponse(text))
      const client = dispatcher({ ledger, fetchProvider, budget })
      await expect(client.call({ ...streamInput(() => true), failover: { fallbackModel: 'qwen3-max', buildRequest: fallback } }))
        .rejects.toBeInstanceOf(ProviderVisiblePartialError)
      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(fallback).not.toHaveBeenCalled()
      expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'unknown', streamCompleted: false })
      expect(ledger.outcomes[0].usage).toEqual(failure === 'missing_usage' ? {} : { inputTokens: 33, outputTokens: 17, totalTokens: 50 })
      expect(retained).toHaveBeenCalled()
      expect(settled).not.toHaveBeenCalled()
    }
  )

  it.each([false, true])('treats stream silence as terminal with visible=%s, retaining the cause and never recovering', async visible => {
    let chunk = 0
    const response = new Response(new ReadableStream<Uint8Array>({ pull(controller) {
      if (chunk++ === 0) controller.enqueue(new TextEncoder().encode(sseEvent({ content: 'partial' }) + sseUsage))
      else controller.error(new ProviderEgressError('Provider stream went silent', 'PROVIDER_EGRESS_STREAM_SILENCE'))
    } }), { headers: { 'content-type': 'text/event-stream' } })
    const ledger = new TestLedger()
    const fetchProvider = vi.fn(async (_url, _init, options) => {
      expect(options).toMatchObject({ streamResponse: true, silenceMs: 60_000, timeoutMs: null })
      return response
    })
    const fallback = vi.fn(), prepare = vi.fn()
    const pending = dispatcher({ ledger, fetchProvider }).call({ ...streamInput(() => visible),
      failover: { fallbackModel: 'fallback', buildRequest: fallback },
      visibleReplyRecovery: { prepare, beforeAttempt: vi.fn(), validate: vi.fn() },
    })
    await expect(pending).rejects.toMatchObject(visible
      ? { code: 'PROVIDER_VISIBLE_PARTIAL', cause: { code: 'PROVIDER_EGRESS_STREAM_SILENCE' } }
      : { code: 'PROVIDER_EGRESS_STREAM_SILENCE' })
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(fallback).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'timed_out',
      errorCode: 'PROVIDER_EGRESS_STREAM_SILENCE', streamCompleted: false })
  })

  it('classifies a body abort after headers, preserves observed tokens and releases capacity', async () => {
    let chunk = 0
    const reason = new DOMException('aborted', 'AbortError')
    const response = new Response(new ReadableStream<Uint8Array>({ pull(controller) {
      if (chunk++ === 0) controller.enqueue(new TextEncoder().encode(sseEvent({ content: 'visible' }) + sseUsage))
      else controller.error(reason)
    } }), { headers: { 'content-type': 'text/event-stream' } })
    const ledger = new TestLedger(), release = vi.fn(async () => undefined)
    await expect(dispatcher({ ledger, fetchProvider: async () => response, capacityAdmission: { acquire: async () => ({
      admitted: true, bypassed: false, waitMs: 0, release,
    }) } }).call(streamInput(() => true))).rejects.toBeInstanceOf(ProviderVisiblePartialError)
    expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'timed_out', streamCompleted: false,
      errorCode: 'PROVIDER_TIMEOUT', usage: { inputTokens: 33, outputTokens: 17 } })
    expect(release).toHaveBeenCalledOnce()
  })

  it('does not retry even an otherwise retryable accounting failure once a callback released text', async () => {
    const ledger = new TestLedger()
    vi.spyOn(ledger, 'finish').mockRejectedValue(new ProviderCallError('PROVIDER_HTTP_ERROR', 'ledger failed', 503))
    const fetchProvider = vi.fn(async () => eventResponse(sseEvent({ content: 'visible' }) + sseEvent({}, 'stop') + sseUsage + sseDone))
    const fallback = vi.fn(async () => request().providerRequest)
    const pending = dispatcher({ ledger, fetchProvider }).call({ ...streamInput(() => true),
      failover: { fallbackModel: 'qwen3-max', buildRequest: fallback } })
    await expect(pending).rejects.toMatchObject({ code: 'PROVIDER_VISIBLE_PARTIAL', visiblePartial: true })
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(fallback).not.toHaveBeenCalled()
  })

  it('does not mark an unpublished fragment as visible when the stream fails', async () => {
    const ledger = new TestLedger()
    const pending = dispatcher({ ledger, fetchProvider: async () => eventResponse(sseEvent({ content: 'buffered privately' })) })
      .call(streamInput(() => false))
    await expect(pending).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_INVALID' })
    expect(ledger.outcomes[0].usage).toEqual({})
  })

  it('retries a privately buffered transport interruption once and commits only the completed response', async () => {
    const ledger = new TestLedger(), budget = fakeBudget(), ready = vi.fn()
    const fetchProvider = vi.fn()
      .mockResolvedValueOnce(eventResponse(sseEvent({ content: 'unfinished private text' })))
      .mockResolvedValueOnce(eventResponse(sseEvent({ content: 'complete answer' }) + sseEvent({}, 'stop') + sseUsage + sseDone))
    const result: any = await dispatcher({ ledger, budget, fetchProvider,
      attemptIds: ['018f08d8-4c8f-7ff0-a33c-3e697eb752d1', '018f08d8-4c8f-7ff0-a33c-3e697eb752d2'] }).call({
      ...streamInput(() => false), onResponseReady: ready,
    })
    expect(fetchProvider).toHaveBeenCalledTimes(2)
    expect(result.choices[0].message.content).toBe('complete answer')
    expect(ready).toHaveBeenCalledOnce()
    expect(ledger.starts[1]).toMatchObject({ retryNumber: 1, parentAttemptId: '018f08d8-4c8f-7ff0-a33c-3e697eb752d1' })
    expect(ledger.outcomes.map(o => o.terminalStatus)).toEqual(['unknown', 'succeeded'])
    expect(budget.retainUnknownLiability).toHaveBeenCalledOnce()
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })

  it('uses the configured qwen3.8-flash fallback once after two unpublished interrupted streams', async () => {
    const ledger = new TestLedger(), announce = vi.fn(), ready = vi.fn()
    const fallbackInput = streamInput(() => false).providerRequest
    const buildRequest = vi.fn(async () => ({ ...fallbackInput, provider: 'qwen',
      request: { ...fallbackInput.request, model: 'qwen3.8-flash' } }))
    const success = (sseEvent({ content: 'fallback answer' }) + sseEvent({}, 'stop') + sseUsage + sseDone)
      .replaceAll('gpt-4.1', 'qwen3.8-flash')
    const fetchProvider = vi.fn()
      .mockResolvedValueOnce(eventResponse(sseEvent({ content: 'private fragment 1' })))
      .mockResolvedValueOnce(eventResponse(sseEvent({ content: 'private fragment 2' })))
      .mockResolvedValueOnce(eventResponse(success))
    const result: any = await dispatcher({ ledger, fetchProvider,
      attemptIds: ['018f08d8-4c8f-7ff0-a33c-3e697eb752e1', '018f08d8-4c8f-7ff0-a33c-3e697eb752e2', '018f08d8-4c8f-7ff0-a33c-3e697eb752e3'] }).call({
      ...streamInput(() => false), onResponseReady: ready,
      failover: { fallbackModel: 'qwen3.8-flash', buildRequest, onFailover: announce },
    })
    expect(fetchProvider).toHaveBeenCalledTimes(3)
    expect(buildRequest).toHaveBeenCalledOnce()
    expect(announce).toHaveBeenCalledOnce()
    expect(ledger.starts[2]).toMatchObject({ resolvedModel: 'qwen3.8-flash', resolvedProvider: 'qwen',
      parentAttemptId: '018f08d8-4c8f-7ff0-a33c-3e697eb752e2', retryNumber: 2 })
    expect(ledger.outcomes.map(o => o.terminalStatus)).toEqual(['unknown', 'unknown', 'succeeded'])
    expect(result.choices[0].message.content).toBe('fallback answer')
    expect(ready).toHaveBeenCalledOnce()
  })

  it.each(['malformed_frame', 'finished_without_choice'] as const)(
    'never retries or builds fallback for an unpublished completed protocol error: %s', async kind => {
      const ledger = new TestLedger(), buildRequest = vi.fn()
      const text = kind === 'malformed_frame' ? 'data: {broken}\n\n' : sseUsage + sseDone
      const fetchProvider = vi.fn(async () => eventResponse(text))
      await expect(dispatcher({ ledger, fetchProvider }).call({ ...streamInput(() => false),
        failover: { fallbackModel: 'qwen3.8-flash', buildRequest } })).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_INVALID' })
      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(buildRequest).not.toHaveBeenCalled()
    }
  )

  it('preserves a local egress response limit instead of disguising it as a retryable socket loss', async () => {
    const ledger = new TestLedger(), buildRequest = vi.fn()
    const cause = new ProviderEgressError('private response detail', 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE')
    const fetchProvider = vi.fn(async () => new Response(new ReadableStream({ start(c) { c.error(cause) } }),
      { headers: { 'content-type': 'text/event-stream' } }))
    await expect(dispatcher({ ledger, fetchProvider }).call({ ...streamInput(() => false),
      failover: { fallbackModel: 'qwen3.8-flash', buildRequest } })).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE' })
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(buildRequest).not.toHaveBeenCalled()
    expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'failed', errorCode: 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE' })
  })

  it.each(['no_callback', 'stream_false', 'incompatible_protocol'] as const)('keeps %s on the unchanged buffered response path', async mode => {
    const delta = vi.fn(), input = streamInput(mode === 'no_callback' ? undefined : delta)
    if (mode === 'stream_false') input.providerRequest.request.stream = false
    if (mode === 'incompatible_protocol') input.providerRequest.protocol = 'openai_responses'
    const payload = { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'original' } }] }
    const response = new Response(JSON.stringify(payload)), buffered = vi.spyOn(response, 'text')
    const fetchProvider = vi.fn(async (_url, _init, options) => { expect(options.streamResponse).toBeUndefined(); return response })
    await expect(dispatcher({ ledger: new TestLedger(), fetchProvider }).call(input)).resolves.toEqual(payload)
    expect(buffered).toHaveBeenCalledOnce()
    expect(delta).not.toHaveBeenCalled()
  })
})

describe('provider pre-attempt timing boundary', () => {
  it.each(['utility', 'main'] as const)('finishes %s preflight timing before ledger start and records HTTP separately', async kind => {
    const values: Record<string, number> = {}
    const prefix = `turn.gateway.${kind}`
    const ledger = new TestLedger()
    const start = vi.spyOn(ledger, 'start').mockImplementation(async input => {
      for (const phase of ['credential_resolve', 'egress_policy', 'freeze_tools', 'persist_prefix', 'capacity_admission']) {
        expect(values[`${prefix}.${phase}_ms`]).toBeGreaterThanOrEqual(0)
      }
      expect(values[`${prefix}.ledger_start_offset_ms`]).toBeGreaterThanOrEqual(values[`${prefix}.attempt_entry_offset_ms`])
      expect(values).not.toHaveProperty(`${prefix}.http_dispatch_ms`)
      return { attemptId: input.attemptId, duplicate: false }
    })
    const input: Parameters<ProviderClientDispatcher['call']>[0] = request(kind === 'utility' ? { workload: 'chat.utility' } : {})
    input.runtime_context.runtime_key = 'canonical_agent.chat'
    input.providerRequest.request.input = [{ role: 'user', content: 'complete test input' }]
    const freezeTools = vi.fn(async (value: string) => value)
    const persistPrefix = vi.fn(async () => undefined)
    input.providerRequest.chatWire = { messagesJson: [], freezeTools, persistPrefix }
    const fetchProvider = vi.fn(async () => {
      expect(start).toHaveBeenCalledOnce()
      expect(freezeTools).toHaveBeenCalledOnce()
      expect(persistPrefix).toHaveBeenCalledOnce()
      expect(values).not.toHaveProperty(`${prefix}.http_dispatch_ms`)
      return new Response(JSON.stringify({ choices: [{ message: { content: 'unchanged' } }] }), { status: 200 })
    })
    await withStepTimings(values, () => dispatcher({ ledger, fetchProvider }).call(input))
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(values[`${prefix}.http_dispatch_ms`]).toBeGreaterThanOrEqual(0)
    expect(values[`${prefix}.response_body_ms`]).toBeGreaterThanOrEqual(0)
  })

  it('records rejected credential resolution without starting an attempt or egress', async () => {
    const values: Record<string, number> = {}, ledger = new TestLedger()
    const fetchProvider = vi.fn()
    const denial = new Error('credential denied')
    await expect(withStepTimings(values, () => dispatcher({ ledger, fetchProvider,
      credentialResolver: { resolveCredentialForModel: async () => { throw denial } },
    }).call(request({ workload: 'chat.utility' })))).rejects.toBe(denial)
    expect(values['turn.gateway.utility.credential_resolve_ms']).toBeGreaterThanOrEqual(0)
    expect(values).not.toHaveProperty('turn.gateway.utility.ledger_start_offset_ms')
    expect(ledger.starts).toEqual([])
    expect(fetchProvider).not.toHaveBeenCalled()
  })
})

describe('frozen Chat capacity rejection propagation', () => {
  const error = (code: string, message: string, status = 400, frozen = true) => Object.assign(
    new ProviderCallError('PROVIDER_HTTP_ERROR', 'Provider rejected request.', status),
    { chatCapacityRecovery: frozen, providerDetail: { errorStatus: code, message } })
  it('keeps the measured DeepSeek combined-window rejection on its frozen Chat recovery owner', () => {
    const message = "This model's maximum context length is 1048576 tokens. However, you requested 1071156 tokens (677940 in the messages, 393216 in the completion). Please reduce the length of the messages or completion. (request_id: 6b06508f-7475-4631-8b27-cfbfaa356990)"
    const rejected = error('invalid_request_error', message)
    expect(isProviderContextCapacityRejection(rejected)).toBe(true)
    expect(isFailoverEligibleProviderError(rejected)).toBe(false)
    expect(isFailoverEligibleProviderError(error('invalid_request_error', message, 400, false))).toBe(false)
    for (const invalid of [message.replace('1071156', '1071155'), 'Invalid max_tokens', message + ' unexpected']) {
      expect(isProviderContextCapacityRejection(error('invalid_request_error', invalid))).toBe(false)
      expect(isFailoverEligibleProviderError(error('invalid_request_error', invalid))).toBe(false)
    }
  })

  it('recognizes only documented capacity rejection and preserves unrelated failover', () => {
    const exceeded = error('InternalError.Algo.InvalidParameter', 'Range of input length should be [1, 991808]')
    expect(isProviderContextCapacityRejection(exceeded)).toBe(true)
    expect(isFailoverEligibleProviderError(exceeded)).toBe(false)
    expect(isFailoverEligibleProviderError(error('context_length_exceeded', 'input too long', 400, false))).toBe(false)
    expect(isProviderContextCapacityRejection(error('context_length_exceeded', 'input too long'))).toBe(true)
    expect(isProviderContextCapacityRejection(error('invalid_request_error', 'prompt is too long: 205215 tokens > 200000 maximum'))).toBe(true)
    expect(isProviderContextCapacityRejection(error('INVALID_ARGUMENT', 'The input token count (205215) exceeds the maximum number of tokens allowed (200000).'))).toBe(true)
    for (const rejected of [
      error('InvalidParameter', 'Range of max_tokens should be [1, 131072]'),
      error('invalid_request_error', 'prompt is too long: 123 tokens > 200000 maximum'),
      error('INVALID_ARGUMENT', 'Invalid maxOutputTokens.'),
      error('InternalError.Algo.InvalidParameter', 'Malformed multimodal input.'),
      error('InvalidParameter', 'Range of input length should be [1, 991808] extra text'),
      error('InvalidApiKey', 'Range of input length should be [1, 991808]', 401),
      error('Throttling', 'Range of input length should be [1, 991808]', 429),
    ]) {
      expect(isProviderContextCapacityRejection(rejected)).toBe(false)
      expect(isFailoverEligibleProviderError(rejected)).toBe(rejected.httpStatus === 401)
    }
  })

  it('recognizes the measured TokenPlan input range rejection only on HTTP 400', () => {
    const code = 'invalid_parameter_error'
    const message = 'Range of input length should be [1, 1048576]'
    expect(isProviderContextCapacityRejection(error(code, message))).toBe(true)
    expect(isProviderContextCapacityRejection(error(code, 'Malformed multimodal input.'))).toBe(false)
    expect(isProviderContextCapacityRejection(error(code, message, 429))).toBe(false)
  })

  it('marks the real utility runtime shape and freezes the full rejected prefix before egress', async () => {
    const prepared: any[] = []
    const input: any = request({ workload: 'chat.utility', utility: 'understanding' })
    input.providerRequest.request.input = [{ role: 'user', content: 'Complete original contract.' }]
    input.providerRequest.chatWire = { toolsJson: '[]', messagesJson: [],
      freezeTools: async (value: string) => value,
      persistPrefix: async (prefix: unknown) => { prepared.push(structuredClone(prefix)) } }
    const client = dispatcher({ ledger: new TestLedger(), fetchProvider: vi.fn(async (_url, init) => {
      expect(prepared).toHaveLength(1)
      expect(prepared[0].messagesJson[0].segments.join('')).toBe(
        JSON.stringify(JSON.parse(String(init.body)).input[0]))
      return new Response(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'Input too long.' } }), { status: 400 })
    }) })
    let rejected: unknown
    try { await client.call(input) } catch (error) { rejected = error }
    expect(rejected).toMatchObject({ code: 'PROVIDER_HTTP_ERROR', chatCapacityRecovery: true })
    expect(isProviderContextCapacityRejection(rejected)).toBe(true)
    expect(isFailoverEligibleProviderError(rejected)).toBe(false)
    expect(input.runtime_context.runtime_key).toBe('canonical_agent.chat')
    expect(input.runtime_context.metadata.workload).toBe('chat.utility')
  })
})

type DispatcherCredentialResolver = NonNullable<
  ProviderClientDispatcherDependencies['credentialResolver']
>

const TENANT_ID = '018f08d8-4c8f-7ff0-a33c-3e697eb752c7'
const USER_ID = 'd373b755-19e7-4ace-b087-14fa3ad78f0e'
const CREDENTIAL_ID = '9d7570b1-4f1d-4eb3-b8df-f05adf5c3814'

class TestLedger implements ProviderAttemptLedger {
  readonly starts: ProviderAttemptStart[] = []
  readonly outcomes: ProviderAttemptOutcome[] = []
  private readonly idempotency = new Map<string, string>()
  private readonly terminal = new Set<string>()

  async start(input: ProviderAttemptStart) {
    const key = `${input.tenantId}:${input.idempotencyKey}`
    const existing = this.idempotency.get(key)
    if (existing) return { attemptId: existing, duplicate: true }
    this.idempotency.set(key, input.attemptId)
    this.starts.push(input)
    return { attemptId: input.attemptId, duplicate: false }
  }

  async finish(input: ProviderAttemptOutcome) {
    if (this.terminal.has(input.attemptId)) return { duplicate: true }
    this.terminal.add(input.attemptId)
    this.outcomes.push(input)
    return { duplicate: false }
  }
}

function fakeBudget(): AIBudgetReservationBoundary {
  return {
    reserve: vi.fn(
      async (): Promise<AIBudgetReservationDecision> => ({
        configured: false,
        mode: 'observe/warn',
        enforcementActive: false,
        wouldBlock: false,
        quality: 'unconfigured',
        reservations: [],
      })
    ),
    settleActual: vi.fn(async () => []),
    retainUnknownLiability: vi.fn(async () => []),
    releaseNotDelivered: vi.fn(async () => []),
    expireStale: vi.fn(async () => 0),
  }
}

function unknownDailyBudgetDecision(knownLiability = 100n): AIBudgetReservationDecision {
  return {
    configured: true,
    mode: 'enforce',
    enforcementActive: true,
    wouldBlock: false,
    quality: 'unknown',
    reservations: [
      {
        reservationId: '018f08d8-4c8f-7ff0-a33c-3e697eb752d0',
        policyVersionId: '018f08d8-4c8f-7ff0-a33c-3e697eb752d1',
        budgetKey: 'ai-cost-total',
        currency: 'USD',
        policyMode: 'enforce',
        periodStart: new Date('2026-07-17T00:00:00.000Z'),
        periodEnd: new Date('2026-07-18T00:00:00.000Z'),
        estimateAmountMicros: null,
        estimateQuality: 'unknown',
        limitMicros: 5_000_000n,
        currentKnownLiabilityMicros: knownLiability,
        currentUnknownLiabilityCount: 1,
        utilizationBps: 1n,
        warning: false,
        wouldBlock: false,
        decisionQuality: 'unknown',
        duplicate: false,
      },
    ],
  }
}

function runtime(): ResolvedAIModelRuntime {
  return {
    source: 'operation_override',
    tenant_id: TENANT_ID,
    user_id: USER_ID,
    provider: 'openai',
    provider_name: 'openai',
    model: 'gpt-4.1',
    credentialId: CREDENTIAL_ID,
    apiKey: 'sk-provider-secret',
    baseURL: 'https://provider.example/v1',
    maxTokens: 500,
    ignored_models: [],
  }
}

function unlimitedCapacity(): ProviderCapacityAdmissionBoundary {
  return {
    acquire: async () => ({
      admitted: true,
      bypassed: false,
      waitMs: 0,
      release: async () => undefined,
    }),
  }
}

function request(metadata: Record<string, unknown> = {}) {
  return {
    providerRequest: {
      provider: 'openai',
      protocol: 'openai_responses',
      request: {
        model: 'gpt-4.1',
        max_output_tokens: 500,
        input: 'private prompt',
      },
      sanitized_request_summary: { message_count: 1 },
    },
    runtime_context: {
      tenant_id: TENANT_ID,
      user_id: USER_ID,
      runtime_key: 'canonical_agent.chat',
      lane: 'chat',
      trace_id: 'b1c2995e-d6e4-491d-9380-ae932ddde790',
      run_id: 'run_1',
      thread_id: 'thread_1',
      metadata,
    },
  }
}

function dispatcher(input: {
  ledger: ProviderAttemptLedger
  fetchProvider: (
    url: string,
    init: RequestInit,
    options?: ProviderFetchOptions
  ) => Promise<Response>
  attemptIds?: string[]
  times?: Date[]
  policy?: ProviderEndpointPolicy | null
  policyError?: Error
  budget?: AIBudgetReservationBoundary
  runtimeIdentity?: () => { runtimeEnvironment?: string; processName?: string }
  budgetRequired?: () => boolean
  credentialResolver?: DispatcherCredentialResolver
  capacityAdmission?: ProviderCapacityAdmissionBoundary
  billingMemory?: ProviderBillingMemory
  route429Cooldown?: ProviderRoute429Cooldown
}) {
  const attemptIds = input.attemptIds ?? ['018f08d8-4c8f-7ff0-a33c-3e697eb752c8']
  const times = input.times ?? [
    new Date('2026-07-17T10:00:00.000Z'),
    new Date('2026-07-17T10:00:00.250Z'),
  ]
  return new ProviderClientDispatcher({
    ledger: input.ledger,
    credentialResolver: input.credentialResolver ?? {
      resolveCredentialForModel: vi.fn(async ({ model }: { model: string }) => ({
        ...runtime(),
        model,
        provider_name: model.startsWith('qwen') ? 'qwen' : 'openai',
      })),
    },
    egressPolicyResolver: {
      resolveForTenant: vi.fn(async () => {
        if (input.policyError) throw input.policyError
        return input.policy ?? null
      }),
    },
    fetchProvider: input.fetchProvider,
    newAttemptId: () => attemptIds.shift() || '018f08d8-4c8f-7ff0-a33c-3e697eb752ff',
    now: () => times.shift() || new Date('2026-07-17T10:00:00.250Z'),
    budget: input.budget ?? fakeBudget(),
    runtimeIdentity: input.runtimeIdentity,
    budgetRequired: input.budgetRequired,
    capacityAdmission: input.capacityAdmission ?? unlimitedCapacity(),
    billingMemory: input.billingMemory ?? null,
    route429Cooldown: input.route429Cooldown,
  })
}

describe('serialized provider request observer', () => {
  it('is passive when omitted and observes the exact canonical body before fetch', async () => {
    const ledger = new TestLedger(), order: string[] = []
    const fetchProvider = vi.fn(async (_url: string, init: RequestInit) => {
      order.push('fetch')
      return new Response('{}', { status: 200 })
    })
    const providerRequest = request().providerRequest
    const expected = serializeCanonicalProviderRequest({ providerRequest, model: 'gpt-4.1' }).requestBody
    const input = request()
    await dispatcher({ ledger, fetchProvider }).call(input)
    expect(fetchProvider.mock.calls[0]?.[1]?.body).toBe(expected)

    const observed = vi.fn(async (capture: { requestBody: string; model: string; protocol: string }) => {
      order.push('capture')
      expect(capture).toEqual({ requestBody: expected, model: 'gpt-4.1', protocol: 'openai_responses' })
    })
    const observedRequest = request()
    observedRequest.providerRequest.onSerializedRequest = observed
    await dispatcher({ ledger: new TestLedger(), fetchProvider }).call(observedRequest)
    expect(observed).toHaveBeenCalledOnce()
    expect(order).toEqual(['fetch', 'capture', 'fetch'])
    expect(fetchProvider.mock.calls[1]?.[1]?.body).toBe(expected)
  })

  it('prevents fetch when the observer rejects', async () => {
    const fetchProvider = vi.fn(async () => new Response('{}', { status: 200 }))
    const input = request()
    input.providerRequest.onSerializedRequest = async () => { throw new Error('capture failed') }
    await expect(dispatcher({ ledger: new TestLedger(), fetchProvider }).call(input)).rejects.toThrow('capture failed')
    expect(fetchProvider).not.toHaveBeenCalled()
  })
})

describe('successful response delivery before accounting', () => {
  it.each([false, true])('settles real provider success when delivery rejects=%s without retry or failover', async rejects => {
    const ledger = new TestLedger(), budget = fakeBudget(), order: string[] = []
    const finish = vi.spyOn(ledger, 'finish')
    const fetchProvider = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'exact model answer' } }],
      usage: { prompt_tokens: 13, completion_tokens: 7, total_tokens: 20 },
    }), { status: 200 }))
    const onFailover = vi.fn()
    const deliveryError = new Error('cancelled or lost lease after provider succeeded')
    const client = dispatcher({ ledger, budget, fetchProvider })
    const call = client.call({ ...request(),
      failover: { fallbackModel: 'qwen-flash', buildRequest: async () => request().providerRequest, onFailover },
      onResponseReady: async payload => {
        order.push('delivery')
        expect(payload).toHaveProperty('choices')
        expect(finish).toHaveBeenCalledOnce()
        expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'succeeded' })
        expect(budget.settleActual).not.toHaveBeenCalled()
        if (rejects) throw deliveryError
      },
    })
    if (rejects) await expect(call).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_DELIVERY_FAILED', cause: deliveryError })
    else await expect(call).resolves.toHaveProperty('choices')
    expect(order).toEqual(['delivery'])
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(onFailover).not.toHaveBeenCalled()
    expect(ledger.outcomes).toHaveLength(1)
    expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'succeeded', usage: { inputTokens: 13, outputTokens: 7 } })
    expect(budget.settleActual).toHaveBeenCalledOnce()
  })
})

describe('settlement that waits for a running read', () => {
  const answer = (usage?: object) => vi.fn(async () => new Response(JSON.stringify({
    choices: [{ message: { content: 'answer' } }], ...(usage ? { usage } : {}),
  }), { status: 200 }))
  const judgment = () => ({ ...request(), runtime_context: { ...request().runtime_context, runtime_key: 'chat_utility.test' } })

  it.each([false, true])('gives the provider place back, waits, then settles once (wait rejects=%s)', async rejects => {
    const ledger = new TestLedger(), budget = fakeBudget(), releaseCapacity = vi.fn(async () => undefined)
    vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision())
    let end!: () => void
    const beforeSettlement = vi.fn(() => new Promise<void>((resolve, reject) => {
      end = rejects ? () => reject(new Error('turn ended')) : resolve
    }))
    const pending = dispatcher({ ledger, budget, fetchProvider: answer({ input_tokens: 13, output_tokens: 0 }),
      capacityAdmission: { acquire: async () => ({ admitted: true, bypassed: false, waitMs: 0, release: releaseCapacity }) } })
      .call({ ...judgment(), beforeSettlement })
    await vi.waitFor(() => expect(beforeSettlement).toHaveBeenCalledOnce())
    // Outcome and usage are stored before the wait, so recovery can book them if this process ends.
    expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'succeeded', usageQuality: 'provider_reported', usage: { inputTokens: 13 } })
    expect(releaseCapacity).toHaveBeenCalledOnce()
    expect(budget.settleActual).not.toHaveBeenCalled()
    end()
    await pending
    expect(budget.settleActual).toHaveBeenCalledOnce()
    expect(releaseCapacity).toHaveBeenCalledOnce()
  })

  it('does not wait with a cost that recovery could not replay', async () => {
    const ledger = new TestLedger(), budget = fakeBudget(), beforeSettlement = vi.fn(async () => {})
    vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision())
    await dispatcher({ ledger, budget, fetchProvider: answer() }).call({ ...judgment(), beforeSettlement })
    expect(beforeSettlement).not.toHaveBeenCalled()
  })
})

describe('recoverable Chat budget settlement', () => {
  it('hands recoverable settlement to the post-final owner after its durable outcome and starts it at most once', async () => {
    const ledger = new TestLedger(), budget = fakeBudget()
    vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision())
    let startSettlement!: () => void
    const handoff = vi.fn((startOnce: () => void) => {
      expect(ledger.outcomes).toHaveLength(1)
      expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'succeeded',
        usageQuality: 'provider_reported', usage: { inputTokens: 13, outputTokens: 7 } })
      expect(budget.settleActual).not.toHaveBeenCalled()
      startSettlement = startOnce
      return true
    })
    const fetchProvider = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'answer' } }], usage: { input_tokens: 13, output_tokens: 7 },
    }), { status: 200 }))
    const client = dispatcher({ ledger, budget, fetchProvider })

    await expect(client.call({ ...request(), onRecoverableSettlementReady: handoff })).resolves.toHaveProperty('choices')
    expect(handoff).toHaveBeenCalledOnce()
    expect(budget.settleActual).not.toHaveBeenCalled()
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
    startSettlement()
    startSettlement()
    await vi.waitFor(() => expect(budget.settleActual).toHaveBeenCalledOnce())
    expect(budget.settleActual).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID, attemptId: ledger.starts[0]?.attemptId,
      usageQuality: 'provider_reported', usage: expect.objectContaining({ inputTokens: 13, outputTokens: 7 }),
    }))
    expect(fetchProvider).toHaveBeenCalledOnce()
  })

  it.each(['declines', 'throws', 'starts then throws'] as const)(
    'keeps exactly one immediate recoverable settlement when the handoff %s', async behavior => {
      const ledger = new TestLedger(), budget = fakeBudget()
      vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision())
      const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const fetchProvider = vi.fn(async () => new Response(JSON.stringify({
        usage: { input_tokens: 13, output_tokens: 7 },
      }), { status: 200 }))
      let offeredStarter!: () => void
      const handoff = vi.fn((startOnce: () => void) => {
        offeredStarter = startOnce
        if (behavior === 'starts then throws') startOnce()
        if (behavior !== 'declines') throw new Error('handoff failed')
        return false
      })
      try {
        await expect(dispatcher({ ledger, budget, fetchProvider }).call({
          ...request(), onRecoverableSettlementReady: handoff,
        })).resolves.toHaveProperty('usage')
        await vi.waitFor(() => expect(budget.settleActual).toHaveBeenCalledOnce())
        offeredStarter()
        expect(budget.settleActual).toHaveBeenCalledOnce()
        expect(handoff).toHaveBeenCalledOnce()
        expect(fetchProvider).toHaveBeenCalledOnce()
        expect(ledger.starts).toHaveLength(1)
        expect(ledger.outcomes).toHaveLength(1)
        expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
        if (behavior !== 'declines') expect(report).toHaveBeenCalledWith(
          '[ai-budget] Settlement handoff failed; starting recoverable settlement',
          expect.objectContaining({ event: 'ai_budget.deferred_settlement_handoff_failed',
            tenant_id: TENANT_ID, attempt_id: ledger.starts[0]?.attemptId, error_class: 'Error' })
        )
      } finally { report.mockRestore() }
    }
  )

  it.each(['unconfigured reservation', 'incomplete provider usage'] as const)(
    'does not offer non-recoverable settlement to a post-final owner: %s', async condition => {
      const ledger = new TestLedger(), budget = fakeBudget()
      if (condition === 'incomplete provider usage') {
        vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision())
      }
      const handoff = vi.fn(() => true)
      const usage = condition === 'incomplete provider usage'
        ? { input_tokens: 13 } : { input_tokens: 13, output_tokens: 7 }
      const fetchProvider = vi.fn(async () => new Response(JSON.stringify({ usage }), { status: 200 }))
      await expect(dispatcher({ ledger, budget, fetchProvider }).call({
        ...request(), onRecoverableSettlementReady: handoff,
      })).resolves.toHaveProperty('usage')
      expect(handoff).not.toHaveBeenCalled()
      expect(budget.settleActual).toHaveBeenCalledOnce()
    }
  )

  it('preserves a delivery failure when recoverable settlement was accepted for post-final cleanup', async () => {
    const ledger = new TestLedger(), budget = fakeBudget()
    vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision())
    const deliveryError = new Error('committed reply notification failed')
    let startSettlement!: () => void
    const fetchProvider = vi.fn(async () => new Response(JSON.stringify({
      usage: { input_tokens: 13, output_tokens: 7 },
    }), { status: 200 }))
    const client = dispatcher({ ledger, budget, fetchProvider })
    await expect(client.call({
      ...request(),
      onResponseReady: async () => { throw deliveryError },
      onRecoverableSettlementReady: startOnce => { startSettlement = startOnce; return true },
    })).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_DELIVERY_FAILED', cause: deliveryError })
    expect(budget.settleActual).not.toHaveBeenCalled()
    expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'succeeded' })
    startSettlement()
    await vi.waitFor(() => expect(budget.settleActual).toHaveBeenCalledOnce())
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })

  it('returns the provider result while settlement waits, with its durable outcome already recorded', async () => {
    const ledger = new TestLedger(), budget = fakeBudget()
    vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision())
    let finishSettlement!: () => void
    const heldSettlement = new Promise<void>(resolve => { finishSettlement = resolve })
    vi.mocked(budget.settleActual).mockImplementation(async () => { await heldSettlement; return [] })
    const client = dispatcher({ ledger, budget, fetchProvider: vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'answer' } }], usage: { input_tokens: 13, output_tokens: 7 },
    }), { status: 200 })) })
    let returned = false
    const call = client.call(request()).then(result => { returned = true; return result })
    try {
      await vi.waitFor(() => expect(returned).toBe(true))
      expect(await call).toHaveProperty('choices')
      expect(ledger.outcomes).toHaveLength(1)
      expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'succeeded',
        usageQuality: 'provider_reported', usage: { inputTokens: 13, outputTokens: 7 } })
      expect(budget.settleActual).toHaveBeenCalledOnce()
      expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
    } finally { finishSettlement() }
  })

  it('retains failed deferred settlement for recovery and reports it without retrying provider output', async () => {
    const ledger = new TestLedger(), budget = fakeBudget()
    vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision())
    vi.mocked(budget.settleActual).mockRejectedValue(new Error('settlement unavailable'))
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const fetchProvider = vi.fn(async () => new Response(JSON.stringify({
      usage: { input_tokens: 13, output_tokens: 7 },
    }), { status: 200 }))
    try {
      await expect(dispatcher({ ledger, budget, fetchProvider }).call(request())).resolves.toHaveProperty('usage')
      await vi.waitFor(() => expect(report).toHaveBeenCalledWith(
        '[ai-budget] Deferred settlement retained for recovery',
        expect.objectContaining({ event: 'ai_budget.deferred_settlement_failed', attempt_id: ledger.starts[0]?.attemptId })
      ))
      expect(budget.retainUnknownLiability).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: TENANT_ID, attemptId: ledger.starts[0]?.attemptId, reasonCode: 'budget_settlement_failed',
      }))
      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
    } finally { report.mockRestore() }
  })
})

describe('ProviderClientDispatcher model-binding truth', () => {
  it('does not send or account a request whose credential resolver selected another model', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const fetchProvider = vi.fn(async () => new Response('{}'))
    const client = dispatcher({
      ledger,
      budget,
      fetchProvider,
      credentialResolver: {
        resolveCredentialForModel: vi.fn(async () => ({ ...runtime(), model: 'gpt-5' })),
      },
    })

    await expect(client.call(request())).rejects.toMatchObject({
      code: 'PROVIDER_MODEL_BINDING_MISMATCH',
    })
    expect(ledger.starts).toHaveLength(0)
    expect(budget.reserve).not.toHaveBeenCalled()
    expect(fetchProvider).not.toHaveBeenCalled()
  })

  it('does not send a provider request with another provider’s credential', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const fetchProvider = vi.fn(async () => new Response('{}'))
    const client = dispatcher({
      ledger,
      budget,
      fetchProvider,
      credentialResolver: {
        resolveCredentialForModel: vi.fn(async () => ({
          ...runtime(),
          provider_name: 'qwen',
        })),
      },
    })

    await expect(client.call(request())).rejects.toMatchObject({
      code: 'PROVIDER_MODEL_BINDING_MISMATCH',
    })
    expect(ledger.starts).toHaveLength(0)
    expect(budget.reserve).not.toHaveBeenCalled()
    expect(fetchProvider).not.toHaveBeenCalled()
  })

  it('refuses a preparation mismatch without changing the selected model', async () => {
    const ledger = new TestLedger()
    const onFailover = vi.fn()
    const fetchProvider = vi.fn(async (_url: string, _init: RequestInit) => new Response('{}'))
    let resolutions = 0
    const client = dispatcher({
      ledger,
      fetchProvider,
      credentialResolver: {
        resolveCredentialForModel: vi.fn(async ({ model }: { model: string }) => {
          resolutions += 1
          return { ...runtime(), model: resolutions === 1 ? 'gpt-5' : model }
        }),
      },
    })
    const fallbackRequest = request().providerRequest

    await expect(client.call({
      ...request(),
      failover: {
        fallbackModel: 'gpt-5',
        buildRequest: () => ({
          ...fallbackRequest,
          request: { ...fallbackRequest.request, model: 'gpt-5' },
        }),
        onFailover,
      },
    })).rejects.toMatchObject({ code: 'PROVIDER_MODEL_BINDING_MISMATCH' })

    expect(onFailover).not.toHaveBeenCalled()
    expect(ledger.starts).toHaveLength(0)
    expect(resolutions).toBe(1)
    expect(fetchProvider).not.toHaveBeenCalled()
  })
})

describe('ProviderClientDispatcher shared capacity admission', () => {
  it('acquires trusted foreground capacity before attempt and budget, then releases it', async () => {
    const order: string[] = []
    const ledger = new TestLedger()
    const originalStart = ledger.start.bind(ledger)
    ledger.start = async (input) => {
      order.push('start')
      return originalStart(input)
    }
    const budget = fakeBudget()
    vi.mocked(budget.reserve).mockImplementation(async () => {
      order.push('reserve')
      return {
        configured: false,
        mode: 'observe/warn',
        enforcementActive: false,
        wouldBlock: false,
        quality: 'unconfigured',
        reservations: [],
      }
    })
    const acquire = vi.fn(async () => {
      order.push('acquire')
      return {
        admitted: true,
        bypassed: false,
        waitMs: 0,
        release: async () => {
          order.push('release')
        },
      }
    })
    const fetchProvider = vi.fn(async () => {
      order.push('fetch')
      return new Response('{}')
    })
    const client = dispatcher({
      ledger,
      budget,
      fetchProvider,
      capacityAdmission: { acquire },
      runtimeIdentity: () => ({ runtimeEnvironment: 'demo', processName: 'sara-core-demo' }),
    })

    await client.call(request())

    expect(order).toEqual(['acquire', 'start', 'reserve', 'fetch', 'release'])
    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeEnvironment: 'demo',
        tenantId: TENANT_ID,
        provider: 'openai',
        lane: 'foreground',
      })
    )
  })

  it('does not create an attempt, reservation or egress request when capacity remains full', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const fetchProvider = vi.fn(async () => new Response('{}'))
    const acquire = vi.fn(async () => ({
      admitted: false,
      bypassed: false,
      waitMs: 120_000,
      release: async () => undefined,
    }))
    const client = dispatcher({ ledger, budget, fetchProvider, capacityAdmission: { acquire } })

    await expect(client.call(request())).rejects.toMatchObject({
      code: 'PROVIDER_CAPACITY_TIMEOUT',
    })
    expect(ledger.starts).toHaveLength(0)
    expect(budget.reserve).not.toHaveBeenCalled()
    expect(fetchProvider).not.toHaveBeenCalled()
  })

  it('accounts and releases each physical retry separately, and keeps task work background', async () => {
    const ledger = new TestLedger()
    const released: number[] = []
    const lanes: string[] = []
    const acquire = vi.fn(async (input: ProviderCapacityAdmissionRequest) => {
      lanes.push(input.lane)
      const sequence = lanes.length
      return {
        admitted: true,
        bypassed: false,
        waitMs: 0,
        release: async () => {
          released.push(sequence)
        },
      }
    })
    let calls = 0
    const fetchProvider = vi.fn(async () => {
      calls += 1
      if (calls === 1) return new Response('private upstream detail', { status: 503 })
      return new Response('{}')
    })
    const client = dispatcher({ ledger, fetchProvider, capacityAdmission: { acquire } })
    const taskRequest = request()
    taskRequest.runtime_context.lane = 'task'

    await client.call(taskRequest)

    expect(acquire).toHaveBeenCalledTimes(2)
    expect(lanes).toEqual(['background', 'background'])
    expect(released).toEqual([1, 2])
    expect(ledger.starts).toHaveLength(2)
  })
})

describe('ProviderClientDispatcher provider-attempt accounting', () => {
  it('attributes headless Research to its dispatch employee and refuses a borrowed user', async () => {
    const agentId = '22222222-2222-4222-8222-222222222222'
    const dispatchId = '33333333-3333-4333-8333-333333333333'
    const credentialResolver = {
      resolveCredentialForModel: vi.fn(async () => ({ ...runtime(), user_id: null })),
    }
    const ledger = new TestLedger()
    const fetchProvider = vi.fn(async () => new Response('{}', { status: 200 }))
    const client = dispatcher({ ledger, fetchProvider, credentialResolver })
    const metadata = {
      source_entity_type: 'agent_subprocess_dispatch',
      source_entity_id: dispatchId,
      service_principal: `agent:${agentId}`,
      logical_request_id: `dispatch:${dispatchId}`,
    }
    const researchRequest = {
      ...request(metadata),
      runtime_context: {
        ...request(metadata).runtime_context,
        user_id: undefined,
        agent_id: agentId,
        runtime_key: 'canonical_agent.relationship_research',
        lane: 'research',
      },
    }

    await client.call(researchRequest)
    expect(credentialResolver.resolveCredentialForModel).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: null,
        tenantId: TENANT_ID,
        agentId,
      })
    )
    expect(ledger.starts[0]).toMatchObject({
      actorKind: 'service',
      actorUserId: null,
      servicePrincipal: `agent:${agentId}`,
      logicalRequestId: `dispatch:${dispatchId}`,
      agentId,
    })
    expect(fetchProvider).toHaveBeenCalledOnce()

    await expect(
      client.call({
        ...researchRequest,
        runtime_context: { ...researchRequest.runtime_context, user_id: USER_ID },
      })
    ).rejects.toThrow('attributed headless run')
    await expect(
      client.call({
        ...researchRequest,
        runtime_context: {
          ...researchRequest.runtime_context,
          metadata: { ...metadata, source_entity_id: 'wrong' },
        },
      })
    ).rejects.toThrow('attributed headless run')
    await expect(
      client.call({
        ...researchRequest,
        runtime_context: { ...researchRequest.runtime_context, tenant_id: '' },
      })
    ).rejects.toThrow('attributed headless run')
    expect(fetchProvider).toHaveBeenCalledOnce()
  })

  it('attributes a headless Task provider call to its exact employee, Task, session and run', async () => {
    const agentId = '22222222-2222-4222-8222-222222222222'
    const taskId = '33333333-3333-4333-8333-333333333333'
    const sessionId = '44444444-4444-4444-8444-444444444444'
    const runId = '55555555-5555-4555-8555-555555555555'
    const credentialResolver = {
      resolveCredentialForModel: vi.fn(async () => ({ ...runtime(), user_id: null })),
    }
    const ledger = new TestLedger()
    const fetchProvider = vi.fn(async () => new Response('{}', { status: 200 }))
    const client = dispatcher({ ledger, fetchProvider, credentialResolver })
    const metadata = {
      session_id: sessionId,
      source_entity_type: 'task',
      source_entity_id: taskId,
      service_principal: `agent:${agentId}`,
      logical_request_id: `task:${taskId}:run:${runId}`,
    }
    const taskRequest = {
      ...request(metadata),
      runtime_context: {
        ...request(metadata).runtime_context,
        user_id: undefined,
        agent_id: agentId,
        run_id: runId,
        runtime_key: 'canonical_agent.task',
        lane: 'task',
      },
    }

    await client.call(taskRequest)
    expect(credentialResolver.resolveCredentialForModel).toHaveBeenCalledWith(
      expect.objectContaining({ userId: null, tenantId: TENANT_ID, agentId })
    )
    expect(ledger.starts[0]).toMatchObject({
      actorKind: 'service',
      actorUserId: null,
      servicePrincipal: `agent:${agentId}`,
      logicalRequestId: `task:${taskId}:run:${runId}`,
      agentId,
    })
    expect(fetchProvider).toHaveBeenCalledOnce()

    for (const runtimeContext of [
      { ...taskRequest.runtime_context, user_id: USER_ID },
      { ...taskRequest.runtime_context, run_id: '66666666-6666-4666-8666-666666666666' },
      { ...taskRequest.runtime_context, agent_id: '77777777-7777-4777-8777-777777777777' },
      { ...taskRequest.runtime_context, lane: 'chat' },
      { ...taskRequest.runtime_context, metadata: { ...metadata, source_entity_id: 'wrong' } },
      { ...taskRequest.runtime_context, tenant_id: '' },
    ]) {
      await expect(
        client.call({ ...taskRequest, runtime_context: runtimeContext })
      ).rejects.toThrow('attributed headless run')
    }
    expect(fetchProvider).toHaveBeenCalledOnce()
  })

  it('waits for the caller\'s last check and leaves nothing booked when it refuses', async () => {
    const ledger = new TestLedger(), budget = fakeBudget()
    const fetchProvider = vi.fn(async () => new Response('{}'))
    const client = dispatcher({ ledger, budget, fetchProvider })
    let refuse!: (error: Error) => void
    const check = new Promise<void>((_, reject) => { refuse = reject })
    const beforeSend = vi.fn(() => check)
    const pending = client.call({ ...request(), beforeSend })
    const settled = pending.catch(error => error)
    await vi.waitFor(() => expect(beforeSend).toHaveBeenCalled())
    expect(budget.reserve).toHaveBeenCalled() // The check ran beside the booking, not before it.
    expect(fetchProvider).not.toHaveBeenCalled()
    refuse(new Error('CHAT_START_EVIDENCE_CHANGED'))
    expect(await settled).toMatchObject({ message: 'CHAT_START_EVIDENCE_CHANGED' })
    expect(fetchProvider).not.toHaveBeenCalled()
    expect(ledger.outcomes).toHaveLength(beforeSend.mock.calls.length)
    expect(ledger.outcomes.every(outcome => outcome.terminalStatus === 'cancelled')).toBe(true)
    expect(budget.releaseNotDelivered).toHaveBeenCalledTimes(beforeSend.mock.calls.length)
  })

  it('a refusal on the fallback attempt keeps its own reason and sends nothing', async () => {
    const ledger = new TestLedger(), budget = fakeBudget()
    const fetchProvider = vi.fn(async () => new Response('{"error":{"message":"key"}}', { status: 401 }))
    const client = dispatcher({ ledger, budget, fetchProvider, attemptIds: ['018f08d8-4c8f-7ff0-a33c-3e697eb752c8', '018f08d8-4c8f-7ff0-a33c-3e697eb752c9'],
      times: Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2026, 6, 17, 10, 0, i))) })
    let sends = 0
    const error: any = await client.call({ ...request(), beforeSend: async () => { if (sends++) throw new Error('CHAT_START_EVIDENCE_CHANGED') },
      failover: { fallbackModel: 'fallback', buildRequest: async () => request().providerRequest } }).catch(e => e)
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(sends).toBe(2)
    // One release for the rejected 401, one for the refused fallback.
    expect(vi.mocked(budget.releaseNotDelivered).mock.calls.map(([call]) => call.attemptId)).toEqual(ledger.starts.map(start => start.attemptId))
    expect(ledger.outcomes.map(o => o.terminalStatus)).toEqual(['failed', 'cancelled'])
    expect(error.message).toBe('CHAT_START_EVIDENCE_CHANGED')
  })

  it('a retry after a provider outage is checked again and refused before it is sent', async () => {
    const ledger = new TestLedger(), budget = fakeBudget()
    const fetchProvider = vi.fn(async () => new Response('{}', { status: 503 }))
    const client = dispatcher({ ledger, budget, fetchProvider, attemptIds: ['018f08d8-4c8f-7ff0-a33c-3e697eb752c8', '018f08d8-4c8f-7ff0-a33c-3e697eb752c9'],
      times: Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2026, 6, 17, 10, 0, i))) })
    let sends = 0
    await expect(client.call({ ...request(), beforeSend: async () => { if (sends++) throw new Error('CHAT_START_EVIDENCE_CHANGED') } }))
      .rejects.toThrow('CHAT_START_EVIDENCE_CHANGED')
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(budget.releaseNotDelivered).toHaveBeenCalledOnce()
  })

  it('a stop during the check sends nothing and settles once', async () => {
    const ledger = new TestLedger(), budget = fakeBudget(), stop = new AbortController()
    const fetchProvider = vi.fn(async () => new Response('{}'))
    const client = dispatcher({ ledger, budget, fetchProvider })
    await expect(client.call({ ...request(), signal: stop.signal, beforeSend: async () => { stop.abort() } })).rejects.toThrow()
    expect(fetchProvider).not.toHaveBeenCalled()
    expect(ledger.outcomes).toHaveLength(1)
    expect(budget.releaseNotDelivered).toHaveBeenCalledOnce()
    expect(budget.retainUnknownLiability).not.toHaveBeenCalled()
  })

  it('fails closed before dispatcher egress when the required budget is unconfigured', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const fetchProvider = vi.fn(async () => new Response('{}'))
    const client = dispatcher({
      ledger,
      budget,
      fetchProvider,
      budgetRequired: () => true,
      runtimeIdentity: () => ({ runtimeEnvironment: 'demo', processName: 'sara-core-demo' }),
    })

    await expect(client.call(request())).rejects.toMatchObject({
      code: 'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED',
    })

    expect(fetchProvider).not.toHaveBeenCalled()
    expect(ledger.outcomes[0]).toMatchObject({
      terminalStatus: 'failed',
      errorClass: 'ProviderBudgetCoverageError',
      errorCode: 'PROVIDER_TRANSPORT_NOT_STARTED',
    })
    expect(budget.releaseNotDelivered).toHaveBeenCalledWith(
      expect.objectContaining({
        proof: expect.objectContaining({ code: 'transport_not_started' }),
      })
    )
  })

  it.each([
    { state: 'unset', value: undefined, required: false },
    { state: 'false', value: 'false', required: false },
    { state: 'true', value: 'true', required: true },
  ])(
    'reads AI_PROVIDER_BUDGET_REQUIRED from the environment when it is $state',
    async ({ value, required }) => {
      const originalBudgetRequired = process.env.AI_PROVIDER_BUDGET_REQUIRED
      if (value === undefined) delete process.env.AI_PROVIDER_BUDGET_REQUIRED
      else process.env.AI_PROVIDER_BUDGET_REQUIRED = value
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const ledger = new TestLedger()
        const budget = fakeBudget()
        const fetchProvider = vi.fn(async () => new Response('{}'))
        const client = dispatcher({ ledger, budget, fetchProvider })

        if (required) {
          await expect(client.call(request())).rejects.toMatchObject({
            code: 'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED',
          })
          expect(fetchProvider).not.toHaveBeenCalled()
          expect(ledger.outcomes[0]).toMatchObject({
            terminalStatus: 'failed',
            errorClass: 'ProviderBudgetCoverageError',
            errorCode: 'PROVIDER_TRANSPORT_NOT_STARTED',
          })
        } else {
          await client.call(request())
          expect(fetchProvider).toHaveBeenCalledOnce()
        }

        expect(budget.reserve).toHaveBeenCalledOnce()
      } finally {
        warn.mockRestore()
        if (originalBudgetRequired === undefined) delete process.env.AI_PROVIDER_BUDGET_REQUIRED
        else process.env.AI_PROVIDER_BUDGET_REQUIRED = originalBudgetRequired
      }
    }
  )

  it('admits background egress with incomplete price coverage and logs safe diagnostics without private request data', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const ledger = new TestLedger()
      const budget = fakeBudget()
      vi.mocked(budget.reserve).mockResolvedValue({
        configured: true,
        mode: 'enforce',
        enforcementActive: true,
        wouldBlock: false,
        quality: 'partial',
        reservations: [
          {
            reservationId: '018f08d8-4c8f-7ff0-a33c-3e697eb752d0',
            policyVersionId: '018f08d8-4c8f-7ff0-a33c-3e697eb752d1',
            budgetKey: 'ai-cost-total',
            currency: 'USD',
            policyMode: 'enforce',
            periodStart: new Date('2026-07-17T00:00:00.000Z'),
            periodEnd: new Date('2026-07-18T00:00:00.000Z'),
            estimateAmountMicros: null,
            estimateQuality: 'unknown',
            limitMicros: 5_000_000n,
            currentKnownLiabilityMicros: 100n,
            currentUnknownLiabilityCount: 0,
            utilizationBps: 1n,
            warning: false,
            wouldBlock: false,
            decisionQuality: 'partial',
            duplicate: false,
          },
        ],
      })
      const fetchProvider = vi.fn(async () => new Response('{}'))
      const client = dispatcher({
        ledger,
        budget,
        fetchProvider,
        budgetRequired: () => true,
        runtimeIdentity: () => ({ runtimeEnvironment: 'demo', processName: 'sara-core-demo' }),
      })

      const backgroundRequest = request({ workload: 'agent.execution', job_id: 'job_1' })
      await client.call({
        ...backgroundRequest,
        runtime_context: {
          ...backgroundRequest.runtime_context,
          lane: 'agent',
          runtime_key: 'agent.execution',
        },
      })

      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(budget.settleActual).toHaveBeenCalledOnce()
      expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
      expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'succeeded' })
      expect(warn).toHaveBeenCalledOnce()
      const [, fields] = warn.mock.calls[0] as [string, Record<string, unknown>]
      expect(fields).toMatchObject({
        event: 'provider_budget_coverage_warning',
        decision: 'background_allowed_unknown_liability',
        runtime_environment: 'demo',
        runtime_process_name: 'sara-core-demo',
        provider: 'openai',
        model: 'gpt-4.1',
        protocol: 'openai_responses',
        budget_quality: 'partial',
        enforcement_active: true,
        reservations: [
          {
            budget_key: 'ai-cost-total',
            currency: 'USD',
            policy_mode: 'enforce',
            estimate_quality: 'unknown',
            amount_known: false,
            decision_quality: 'partial',
          },
        ],
      })
      expect(JSON.stringify(fields)).not.toContain('private prompt')
      expect(JSON.stringify(fields)).not.toContain('sk-provider-secret')
    } finally {
      warn.mockRestore()
    }
  })

  // Decided 2026-10-08 (no default output caps). The class of failure to avoid: a call without
  // an output limit must neither be refused for having no ceiling nor hold the model maximum.
  it.each([
    ['no output limit on the request', undefined],
    ['the documented model maximum sent to avoid a provider default', 393_216],
  ])(
    'reserves the empirical bound and still sends a background call with %s',
    async (_label, requestLimit) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const ledger = new TestLedger()
        const budget = fakeBudget()
        vi.mocked(budget.reserve).mockResolvedValue({
          configured: true,
          mode: 'enforce',
          enforcementActive: true,
          wouldBlock: false,
          quality: 'partial',
          reservations: [
            {
              reservationId: '018f08d8-4c8f-7ff0-a33c-3e697eb752d0',
              policyVersionId: '018f08d8-4c8f-7ff0-a33c-3e697eb752d1',
              budgetKey: 'ai-cost-total',
              currency: 'USD',
              policyMode: 'enforce',
              periodStart: new Date('2026-07-17T00:00:00.000Z'),
              periodEnd: new Date('2026-07-18T00:00:00.000Z'),
              // 32,000 tokens at the deepseek flash usage_total rate (1.2 USD/M) plus the prompt.
              estimateAmountMicros: 38_500n,
              estimateQuality: 'partial',
              limitMicros: 5_000_000n,
              currentKnownLiabilityMicros: 2_300_000n,
              currentUnknownLiabilityCount: 1,
              utilizationBps: 4600n,
              warning: false,
              wouldBlock: false,
              decisionQuality: 'partial',
              duplicate: false,
            },
          ],
        })
        const fetchProvider = vi.fn(async () => new Response(JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'answer' } }],
        })))
        const client = dispatcher({
          ledger,
          budget,
          fetchProvider,
          budgetRequired: () => true,
          runtimeIdentity: () => ({ runtimeEnvironment: 'demo', processName: 'sara-core-demo' }),
        })

        const base = request({ workload: 'agent.execution', job_id: 'job_1' })
        const providerRequest = {
          ...base.providerRequest,
          protocol: 'deepseek_chat_completions',
          request: {
            model: 'gpt-4.1',
            messages: [{ role: 'user', content: 'private prompt' }],
            ...(requestLimit === undefined ? {} : { max_tokens: requestLimit }),
          },
        }
        await client.call({
          providerRequest,
          runtime_context: { ...base.runtime_context, lane: 'agent', runtime_key: 'agent.execution' },
        } as never)

        const reserved = vi.mocked(budget.reserve).mock.calls[0]?.[0]
        const body = String(fetchProvider.mock.calls[0]?.[1]?.body)
        // The request that left is exactly the one built: the reservation capped nothing.
        expect(JSON.parse(body).max_tokens).toBe(requestLimit)
        expect(reserved?.estimate).toEqual({
          sku: 'usage_total',
          unit: 'token',
          quantity: BigInt(Buffer.byteLength(body, 'utf8') + 32_000),
          complete: false,
        })
        expect(fetchProvider).toHaveBeenCalledOnce()
        expect(budget.settleActual).toHaveBeenCalledOnce()
        expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
        expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'succeeded' })
      } finally {
        warn.mockRestore()
      }
    }
  )

  it('allows human-triggered canonical_agent.chat with unknown price while recording liability and warning once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const workload = 'canonical_agent.chat'
      const ledger = new TestLedger()
      const budget = fakeBudget()
      vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision())
      const fetchProvider = vi.fn(async () => new Response('{}'))
      const client = dispatcher({
        ledger,
        budget,
        fetchProvider,
        budgetRequired: () => true,
        runtimeIdentity: () => ({ runtimeEnvironment: 'demo', processName: 'sara-core-demo' }),
      })
      const input = request({ workload })

      await client.call({
        ...input,
        runtime_context: { ...input.runtime_context, runtime_key: workload },
      })

      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(budget.settleActual).toHaveBeenCalledOnce()
      expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'succeeded' })
      expect(warn).toHaveBeenCalledOnce()
      const [, fields] = warn.mock.calls[0] as [string, Record<string, unknown>]
      expect(fields).toMatchObject({
        event: 'provider_budget_coverage_warning',
        decision: 'interactive_chat_allowed_unknown_liability',
        budget_quality: 'unknown',
      })
      expect(JSON.stringify(fields)).not.toContain('private prompt')
      expect(JSON.stringify(fields)).not.toContain('sk-provider-secret')
    } finally {
      warn.mockRestore()
    }
  })

  it('denies unknown-cost chat when known daily spend has reached the hard cap', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const ledger = new TestLedger()
      const budget = fakeBudget()
      vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision(5_000_000n))
      const fetchProvider = vi.fn(async () => new Response('{}'))
      const client = dispatcher({
        ledger,
        budget,
        fetchProvider,
        budgetRequired: () => true,
        runtimeIdentity: () => ({ runtimeEnvironment: 'demo', processName: 'sara-core-demo' }),
      })

      await expect(client.call(request())).rejects.toMatchObject({
        code: 'AI_BUDGET_EXCEEDED',
        message: 'The tenant AI usage budget has been reached. No provider request was sent.',
      })
      expect(fetchProvider).not.toHaveBeenCalled()
      expect(budget.releaseNotDelivered).toHaveBeenCalledOnce()
      expect(warn).toHaveBeenCalledOnce()
      const [, fields] = warn.mock.calls[0] as [string, Record<string, unknown>]
      expect(fields).toMatchObject({
        event: 'provider_budget_coverage_denied',
        decision: 'known_spend_over_cap',
      })
    } finally {
      warn.mockRestore()
    }
  })

  it('admits job-triggered background workloads with unknown price while recording liability', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const ledger = new TestLedger()
      const budget = fakeBudget()
      vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision())
      const fetchProvider = vi.fn(async () => new Response('{}'))
      const client = dispatcher({
        ledger,
        budget,
        fetchProvider,
        budgetRequired: () => true,
        runtimeIdentity: () => ({ runtimeEnvironment: 'demo', processName: 'sara-core-demo' }),
      })
      const input = request({ workload: 'canonical_agent.chat', job_id: 'job_1' })

      await client.call(input)

      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(budget.settleActual).toHaveBeenCalledOnce()
      expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
      expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'succeeded' })
      expect(warn).toHaveBeenCalledOnce()
      const [, fields] = warn.mock.calls[0] as [string, Record<string, unknown>]
      expect(fields).toMatchObject({
        event: 'provider_budget_coverage_warning',
        decision: 'background_allowed_unknown_liability',
        budget_quality: 'unknown',
      })
    } finally {
      warn.mockRestore()
    }
  })

  it('denies unknown-cost background egress when known daily spend has reached the hard cap', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const ledger = new TestLedger()
      const budget = fakeBudget()
      vi.mocked(budget.reserve).mockResolvedValue(unknownDailyBudgetDecision(5_000_000n))
      const fetchProvider = vi.fn(async () => new Response('{}'))
      const client = dispatcher({
        ledger,
        budget,
        fetchProvider,
        budgetRequired: () => true,
        runtimeIdentity: () => ({ runtimeEnvironment: 'demo', processName: 'sara-core-demo' }),
      })
      const input = request({ workload: 'agent.execution', job_id: 'job_1' })

      await expect(
        client.call({
          ...input,
          runtime_context: {
            ...input.runtime_context,
            lane: 'agent',
            runtime_key: 'agent.execution',
          },
        })
      ).rejects.toMatchObject({ code: 'AI_BUDGET_EXCEEDED' })

      expect(fetchProvider).not.toHaveBeenCalled()
      expect(budget.settleActual).not.toHaveBeenCalled()
      expect(budget.releaseNotDelivered).toHaveBeenCalledOnce()
      expect(ledger.outcomes[0]).toMatchObject({
        terminalStatus: 'failed',
        errorClass: 'AIBudgetExceededError',
      })
      expect(warn).toHaveBeenCalledOnce()
      const [, fields] = warn.mock.calls[0] as [string, Record<string, unknown>]
      expect(fields).toMatchObject({
        event: 'provider_budget_coverage_denied',
        decision: 'known_spend_over_cap',
      })
    } finally {
      warn.mockRestore()
    }
  })

  it('uses generic budget admission for Demo without a Demo-only policy or transport capability', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const runtimeIdentity = { runtimeEnvironment: 'demo', processName: 'sara-core-worker-demo' }
    vi.mocked(budget.reserve).mockResolvedValue({
      configured: true,
      mode: 'enforce',
      enforcementActive: true,
      wouldBlock: false,
      quality: 'complete',
      reservations: [
        {
          reservationId: '018f08d8-4c8f-7ff0-a33c-3e697eb752d0',
          policyVersionId: '018f08d8-4c8f-7ff0-a33c-3e697eb752d1',
          budgetKey: 'ai-cost-total',
          currency: 'USD',
          policyMode: 'enforce',
          periodStart: new Date('2026-07-17T00:00:00.000Z'),
          periodEnd: new Date('2026-07-18T00:00:00.000Z'),
          estimateAmountMicros: 100n,
          estimateQuality: 'known',
          limitMicros: 5_000_000n,
          currentKnownLiabilityMicros: 100n,
          currentUnknownLiabilityCount: 0,
          utilizationBps: 1n,
          warning: false,
          wouldBlock: false,
          decisionQuality: 'complete',
          duplicate: false,
        },
      ],
    })
    const fetchProvider = vi.fn(
      async (_url: string, init: RequestInit, options?: ProviderFetchOptions) => {
        const admission = {
          tenantId: options?.tenantId,
          attemptId: options?.attemptId,
          providerBudgetAdmission: options?.providerBudgetAdmission,
        }
        expect(admission).toMatchObject({
          tenantId: TENANT_ID,
          attemptId: ledger.starts[0]?.attemptId,
          providerBudgetAdmission: expect.objectContaining({
            tenantId: TENANT_ID,
            attemptId: ledger.starts[0]?.attemptId,
          }),
        })
        expect(JSON.parse(String(init.body))).toMatchObject({
          model: 'gpt-4.1',
          max_output_tokens: 500,
        })
        expect(JSON.parse(String(init.body))).not.toHaveProperty('max_tokens', 8192)
        return new Response('{}')
      }
    )
    const client = dispatcher({
      ledger,
      budget,
      fetchProvider,
      budgetRequired: () => true,
      runtimeIdentity: () => runtimeIdentity,
    })

    await client.call(request())

    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(fetchProvider.mock.calls[0]?.[2]).toMatchObject({
      tenantId: TENANT_ID,
      attemptId: ledger.starts[0]?.attemptId,
      providerBudgetAdmission: expect.anything(),
    })
    expect(fetchProvider.mock.calls[0]?.[2]).not.toHaveProperty('demoBudgetAdmission')
  })

  it('writes start before egress and a redacted success outcome with provider usage', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const ordering: string[] = []
    const originalStart = ledger.start.bind(ledger)
    ledger.start = async (input) => {
      ordering.push('start')
      return originalStart(input)
    }
    vi.mocked(budget.reserve).mockImplementation(async () => {
      ordering.push('reserve')
      return {
        configured: false,
        mode: 'observe/warn',
        enforcementActive: false,
        wouldBlock: false,
        quality: 'unconfigured',
        reservations: [],
      }
    })
    const fetchProvider = vi.fn(async () => {
      ordering.push('fetch')
      return new Response(
        JSON.stringify({
          id: 'resp_123',
          model: 'gpt-4.1-2026-06-01',
          output: [{ content: 'private response' }],
          usage: {
            input_tokens: 12,
            output_tokens: 5,
            total_tokens: 17,
            reasoning_text: 'private reasoning',
          },
        }),
        { status: 200, headers: { 'x-request-id': 'req_123' } }
      )
    })
    const client = dispatcher({ ledger, fetchProvider, budget })

    const result = await client.call(request())

    expect(responseContent(result)).toBe('private response')
    expect(ordering).toEqual(['start', 'reserve', 'fetch'])
    expect(ledger.starts[0]).toMatchObject({
      tenantId: TENANT_ID,
      actorUserId: USER_ID,
      logicalRequestId: 'b1c2995e-d6e4-491d-9380-ae932ddde790',
      workload: 'canonical_agent.chat',
      provider: 'openai',
      requestedModel: 'gpt-4.1',
      resolvedModel: 'gpt-4.1',
      credentialId: CREDENTIAL_ID,
      retryNumber: 0,
      streamRequested: false,
      requestMaxOutputTokens: 500,
    })
    expect(ledger.starts[0]?.endpointFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(ledger.outcomes[0]).toMatchObject({
      terminalStatus: 'succeeded',
      latencyMs: 250,
      providerRequestId: 'req_123',
      reportedModel: 'gpt-4.1-2026-06-01',
      usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
      usageQuality: 'provider_reported',
    })
    expect(budget.settleActual).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        attemptId: ledger.starts[0]?.attemptId,
        usageQuality: 'provider_reported',
      })
    )
    const persisted = JSON.stringify({ start: ledger.starts[0], outcome: ledger.outcomes[0] })
    expect(persisted).not.toContain('sk-provider-secret')
    expect(persisted).not.toContain('private prompt')
    expect(persisted).not.toContain('private response')
    expect(persisted).not.toContain('private reasoning')
    expect(persisted).not.toContain('provider.example')
  })

  it('passes the Core-resolved tenant endpoint policy to protected egress', async () => {
    const ledger = new TestLedger()
    const policy: ProviderEndpointPolicy = {
      id: 'policy_1',
      tenantId: TENANT_ID,
      scheme: 'https:',
      hostname: 'provider.example',
      port: '443',
      pathPrefix: '/v1/',
      allowPrivateNetwork: true,
      forwardCredentials: true,
      expiresAt: '2026-08-17T00:00:00.000Z',
    }
    const fetchProvider = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 'resp_1', usage: { input_tokens: 1, output_tokens: 1 } }))
    )
    const client = dispatcher({ ledger, fetchProvider, policy })

    await client.call(request())

    expect(fetchProvider).toHaveBeenCalledWith(
      'https://provider.example/v1/responses',
      expect.any(Object),
      { tenantId: TENANT_ID, policy, timeoutMs: null }
    )
  })

  it('uses the completion deadline for both the ledger deadline and physical fetch', async () => {
    const ledger = new TestLedger()
    const startedAt = new Date('2026-07-17T10:00:00.000Z')
    const fetchProvider = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 'resp_1', usage: { input_tokens: 1, output_tokens: 1 } }))
    )
    const client = dispatcher({
      ledger,
      fetchProvider,
      times: [startedAt, new Date('2026-07-17T10:00:00.250Z')],
    })

    await client.call(request({ workload: 'chat.utility' }))

    const deadlineAt = ledger.starts[0]?.deadlineAt
    if (!deadlineAt) throw new Error('Expected the provider attempt ledger deadline.')
    expect(deadlineAt.getTime() - startedAt.getTime()).toBe(providerCompletionTimeoutMs())
    expect(fetchProvider).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Object),
      expect.objectContaining({ timeoutMs: providerCompletionTimeoutMs() })
    )
    // A whole non-streaming generation is bounded here, not a connect. The old 30 s egress default
    // discarded two long answers outright (doc 51 §1); it stays the default for token exchanges
    // and embeddings, and must never be what a completion is measured against again.
    expect(providerCompletionTimeoutMs()).toBeGreaterThan(PROVIDER_EGRESS_TIMEOUT_MS)
  })

  it.each([
    { label: 'canonical Chat', lane: 'chat', workload: undefined, timeoutMs: null },
    { label: 'named primary Chat', lane: 'chat', workload: 'chat.primary', timeoutMs: null },
    { label: 'Memory-pass background', lane: 'chat', workload: 'chat.memory_pass', timeoutMs: null },
    { label: 'Task', lane: 'task', workload: 'agent.execution', timeoutMs: null },
    { label: 'headless Research', lane: 'research', workload: undefined, timeoutMs: null },
    { label: 'Evidence Research planning', lane: 'task', workload: 'evidence_research.planning', timeoutMs: null },
    { label: 'Chat helper', lane: 'chat', workload: 'chat.utility', timeoutMs: 120_000 },
  ])('uses $label generation policy without changing shared capacity waits or leases', async ({ lane, workload, timeoutMs }) => {
    const previous = process.env.SARA_PROVIDER_COMPLETION_TIMEOUT_MS
    process.env.SARA_PROVIDER_COMPLETION_TIMEOUT_MS = '120000'
    try {
      const ledger = new TestLedger()
      const budget = fakeBudget()
      const startedAt = new Date('2026-07-17T10:00:00.000Z')
      const release = vi.fn(async () => undefined)
      const acquire = vi.fn(async () => ({ admitted: true, bypassed: false, waitMs: 0, release }))
      const fetchProvider = vi.fn(async () => new Response(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } })))
      const input: Parameters<ProviderClientDispatcher['call']>[0] = request(workload ? { workload } : {})
      input.runtime_context.lane = lane
      if (lane === 'research') {
        const agentId = '22222222-2222-4222-8222-222222222222'
        const dispatchId = '33333333-3333-4333-8333-333333333333'
        input.runtime_context.user_id = undefined
        input.runtime_context.agent_id = agentId
        input.runtime_context.runtime_key = 'canonical_agent.relationship_research'
        input.runtime_context.metadata = { source_entity_type: 'agent_subprocess_dispatch',
          source_entity_id: dispatchId, service_principal: `agent:${agentId}`, logical_request_id: `dispatch:${dispatchId}` }
      }
      const credentialResolver = { resolveCredentialForModel: vi.fn(async () => ({ ...runtime(), user_id: lane === 'research' ? null : USER_ID })) }
      const client = dispatcher({ ledger, budget, fetchProvider, credentialResolver, capacityAdmission: { acquire },
        times: [startedAt, new Date(startedAt.getTime() + 250)] })
      await client.call(input)
      expect(acquire).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: TENANT_ID, maxWaitMs: 120_000, leaseTtlMs: 240_000,
        lane: lane === 'chat' ? 'foreground' : 'background',
      }))
      expect(ledger.starts).toHaveLength(1)
      expect(ledger.starts[0].deadlineAt).toEqual(timeoutMs === null ? null : new Date(startedAt.getTime() + timeoutMs))
      expect(fetchProvider).toHaveBeenCalledWith(expect.any(String), expect.any(Object),
        expect.objectContaining({ tenantId: TENANT_ID, timeoutMs }))
      expect(budget.reserve).toHaveBeenCalledTimes(1)
      expect(budget.settleActual).toHaveBeenCalledTimes(1)
      expect(release).toHaveBeenCalledTimes(1)
    } finally {
      if (previous === undefined) delete process.env.SARA_PROVIDER_COMPLETION_TIMEOUT_MS
      else process.env.SARA_PROVIDER_COMPLETION_TIMEOUT_MS = previous
    }
  })

  it('records a shadow would-block decision without activating hard enforcement', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    vi.mocked(budget.reserve).mockResolvedValue({
      configured: true,
      mode: 'observe/warn',
      enforcementActive: false,
      wouldBlock: true,
      quality: 'partial',
      reservations: [],
    })
    const fetchProvider = vi.fn(
      async () =>
        new Response(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }), {
          status: 200,
        })
    )
    const client = dispatcher({ ledger, budget, fetchProvider })

    await client.call(request())

    expect(budget.reserve).toHaveBeenCalledTimes(1)
    expect(fetchProvider).toHaveBeenCalledTimes(1)
    expect(budget.settleActual).toHaveBeenCalledTimes(1)
  })

  it('blocks a complete enforce decision before egress and releases the reservation', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    vi.mocked(budget.reserve).mockResolvedValue({
      configured: true,
      mode: 'enforce',
      enforcementActive: true,
      wouldBlock: true,
      quality: 'complete',
      reservations: [
        {
          reservationId: '018f08d8-4c8f-7ff0-a33c-3e697eb752d0',
          policyVersionId: '018f08d8-4c8f-7ff0-a33c-3e697eb752d1',
          budgetKey: 'ai-cost-daily',
          currency: 'USD',
          policyMode: 'enforce',
          periodStart: new Date('2026-07-17T00:00:00.000Z'),
          periodEnd: new Date('2026-07-18T00:00:00.000Z'),
          estimateAmountMicros: 10n,
          estimateQuality: 'known',
          limitMicros: 100n,
          currentKnownLiabilityMicros: 110n,
          currentUnknownLiabilityCount: 0,
          utilizationBps: 11_000n,
          warning: true,
          wouldBlock: true,
          decisionQuality: 'complete',
          duplicate: false,
        },
      ],
    })
    const fetchProvider = vi.fn(async () => new Response('{}'))
    const client = dispatcher({ ledger, budget, fetchProvider })

    await expect(client.call(request())).rejects.toMatchObject({
      code: 'AI_BUDGET_EXCEEDED',
      statusCode: 429,
    })
    expect(fetchProvider).not.toHaveBeenCalled()
    expect(ledger.outcomes).toEqual([
      expect.objectContaining({
        terminalStatus: 'failed',
        errorClass: 'AIBudgetExceededError',
        errorCode: 'PROVIDER_TRANSPORT_NOT_STARTED',
      }),
    ])
    expect(budget.releaseNotDelivered).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_ID, attemptId: ledger.starts[0]?.attemptId })
    )
  })

  it('reserves a conservative complete text-token ceiling without persisting content', () => {
    const serialized = JSON.stringify({ input: 'private prompt', max_output_tokens: 500 })
    expect(conservativeTextTokenReservation(serialized, 500)).toEqual({
      inputQuantity: BigInt(Buffer.byteLength(serialized, 'utf8')),
      outputQuantity: 500n,
      quantity: BigInt(Buffer.byteLength(serialized, 'utf8') + 500),
      complete: true,
    })
    // No request limit (the default since 2026-10-08), or a provider maximum sent to avoid a hidden
    // default: a priced empirical bound, flagged incomplete — never the model maximum, never nothing.
    expect(conservativeTextTokenReservation(serialized, null)).toEqual({
      inputQuantity: BigInt(Buffer.byteLength(serialized, 'utf8')),
      outputQuantity: 32_000n,
      quantity: BigInt(Buffer.byteLength(serialized, 'utf8') + 32_000),
      complete: false,
    })
    expect(conservativeTextTokenReservation(serialized, 393_216)).toEqual({
      inputQuantity: BigInt(Buffer.byteLength(serialized, 'utf8')),
      outputQuantity: 32_000n,
      quantity: BigInt(Buffer.byteLength(serialized, 'utf8') + 32_000),
      complete: false,
    })
    expect(conservativeTextTokenReservation(serialized, 64_000)).toEqual({
      inputQuantity: BigInt(Buffer.byteLength(serialized, 'utf8')),
      outputQuantity: 64_000n,
      quantity: BigInt(Buffer.byteLength(serialized, 'utf8') + 64_000),
      complete: true,
    })
  })

  it('does not create a physical attempt when endpoint policy resolution fails', async () => {
    const ledger = new TestLedger()
    const fetchProvider = vi.fn(async () => new Response('{}'))
    const client = dispatcher({
      ledger,
      fetchProvider,
      policyError: new Error('endpoint policy unavailable'),
    })

    await expect(client.call(request())).rejects.toThrow('endpoint policy unavailable')
    expect(ledger.starts).toHaveLength(0)
    expect(fetchProvider).not.toHaveBeenCalled()
  })

  it('fails closed before egress when the start write fails', async () => {
    const fetchProvider = vi.fn(async () => new Response('{}'))
    const ledger: ProviderAttemptLedger = {
      start: vi.fn(async () => {
        throw new Error('database unavailable')
      }),
      finish: vi.fn(async () => ({ duplicate: false })),
    }
    const client = dispatcher({ ledger, fetchProvider })

    await expect(client.call(request())).rejects.toThrow('database unavailable')
    expect(fetchProvider).not.toHaveBeenCalled()
  })

  it('fails closed before egress when budget reservation persistence fails', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    vi.mocked(budget.reserve).mockRejectedValue(new Error('reservation database unavailable'))
    const fetchProvider = vi.fn(async () => new Response('{}'))
    const client = dispatcher({ ledger, fetchProvider, budget })

    await expect(client.call(request())).rejects.toThrow('reservation database unavailable')
    expect(ledger.starts).toHaveLength(1)
    expect(ledger.outcomes).toEqual([
      expect.objectContaining({
        terminalStatus: 'failed',
        streamCompleted: null,
        usageQuality: 'unknown',
        errorClass: 'BudgetReservationError',
        errorCode: 'AI_BUDGET_RESERVATION_FAILED',
      }),
    ])
    expect(fetchProvider).not.toHaveBeenCalled()
    expect(budget.settleActual).not.toHaveBeenCalled()
    expect(budget.retainUnknownLiability).not.toHaveBeenCalled()
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })

  it('preserves reservation and terminal-write failures without inventing a lifecycle event', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const reservationError = new Error('reservation database unavailable')
    const ledgerError = new Error('terminal ledger unavailable')
    vi.mocked(budget.reserve).mockRejectedValue(reservationError)
    ledger.finish = vi.fn(async () => {
      throw ledgerError
    })
    const fetchProvider = vi.fn(async () => new Response('{}'))
    const client = dispatcher({ ledger, fetchProvider, budget })

    let thrown: unknown
    try {
      await client.call(request())
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(AggregateError)
    expect((thrown as AggregateError).errors).toEqual([reservationError, ledgerError])
    expect((thrown as Error).message).toBe(
      'Budget reservation and terminal ledger persistence failed'
    )
    expect(fetchProvider).not.toHaveBeenCalled()
    expect(budget.settleActual).not.toHaveBeenCalled()
    expect(budget.retainUnknownLiability).not.toHaveBeenCalled()
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })

  it('propagates terminal persistence failure and leaves the start detectable', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    ledger.finish = vi.fn(async () => {
      throw new Error('terminal ledger unavailable')
    })
    const fetchProvider = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 'resp_1', usage: { input_tokens: 1, output_tokens: 1 } }))
    )
    const client = dispatcher({ ledger, fetchProvider, budget })

    await expect(client.call(request())).rejects.toThrow('terminal ledger unavailable')
    expect(fetchProvider).toHaveBeenCalledTimes(1)
    expect(ledger.starts).toHaveLength(1)
    expect(ledger.outcomes).toHaveLength(0)
    expect(budget.retainUnknownLiability).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: 'terminal_ledger_persistence_failed' })
    )
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })

  it('blocks duplicate tenant-scoped idempotency keys before a second network request', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const fetchProvider = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 'resp_1', usage: { input_tokens: 1, output_tokens: 1 } }))
    )
    const client = dispatcher({
      ledger,
      fetchProvider,
      attemptIds: ['018f08d8-4c8f-7ff0-a33c-3e697eb752c8', '018f08d8-4c8f-7ff0-a33c-3e697eb752c9'],
      times: [
        new Date('2026-07-17T10:00:00.000Z'),
        new Date('2026-07-17T10:00:00.100Z'),
        new Date('2026-07-17T10:00:01.000Z'),
      ],
      budget,
    })
    const input = request({ provider_attempt_idempotency_key: 'logical_1.retry_0' })

    await client.call(input)
    await expect(client.call(input)).rejects.toMatchObject({
      code: 'PROVIDER_ATTEMPT_DUPLICATE',
    })
    expect(fetchProvider).toHaveBeenCalledTimes(1)
    expect(ledger.starts).toHaveLength(1)
    expect(ledger.outcomes).toHaveLength(1)
    expect(budget.reserve).toHaveBeenCalledTimes(1)
  })

  it('records provider failure without retaining raw credentials or prompt content', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const client = dispatcher({
      ledger,
      budget,
      fetchProvider: async () =>
        new Response(
          JSON.stringify({
            error: { code: 'rate_limit', type: 'quota_error', message: 'sk-secret private body' },
            prompt: 'private prompt',
          }),
          { status: 429 }
        ),
    })

    const failure = client.call(request())
    await expect(failure).rejects.toMatchObject({
      code: 'PROVIDER_HTTP_ERROR',
      httpStatus: 429,
    })
    await expect(failure).rejects.not.toThrow(/sk-secret|private prompt|private body/i)
    await expect(failure).rejects.toThrow('[redacted secret]')
    expect(ledger.outcomes[0]).toMatchObject({
      terminalStatus: 'failed',
      httpStatus: 429,
      providerErrorType: 'quota_error',
      providerErrorCode: 'rate_limit',
      errorCode: 'PROVIDER_HTTP_ERROR',
      usageQuality: 'unknown',
    })
    expect(JSON.stringify(ledger.outcomes[0])).not.toMatch(/sk-secret|private prompt|private body/i)
    expect(budget.settleActual).toHaveBeenCalledWith(
      expect.objectContaining({ usageQuality: 'unknown' })
    )
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })

  it.each([
    [
      'timed_out',
      Object.assign(new Error('private timeout detail'), { name: 'AbortError' }),
      'PROVIDER_TIMEOUT',
    ],
    [
      'cancelled',
      Object.assign(new Error('private cancellation detail'), { code: 'PROVIDER_CANCELLED' }),
      'PROVIDER_CANCELLED',
    ],
    ['unknown', new TypeError('private network detail'), 'PROVIDER_DELIVERY_UNKNOWN'],
  ] as const)('records %s terminal outcomes with redacted errors', async (status, error, code) => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const client = dispatcher({
      ledger,
      budget,
      fetchProvider: async () => {
        throw error
      },
    })

    let thrown: unknown
    try {
      await client.call(request())
    } catch (caught) {
      thrown = caught
    }

    expect(thrown).toBeInstanceOf(ProviderCallError)
    expect(thrown).toMatchObject({ code })
    expect((thrown as Error).message).not.toContain('private')
    expect(ledger.outcomes[0]).toMatchObject({
      terminalStatus: status,
      usageQuality: 'unknown',
      errorCode: code,
    })
    expect(JSON.stringify(ledger.outcomes[0])).not.toContain('private')
    expect(budget.retainUnknownLiability).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: 'provider_delivery_unknown' })
    )
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })

  it('retains unknown liability for an unreadable response', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const client = dispatcher({
      ledger,
      budget,
      fetchProvider: async () => new Response('not-json', { status: 200 }),
    })

    await expect(client.call(request())).rejects.toMatchObject({
      code: 'PROVIDER_RESPONSE_INVALID',
    })
    expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'unknown' })
    expect(budget.retainUnknownLiability).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: 'provider_response_unreadable' })
    )
    expect(budget.settleActual).not.toHaveBeenCalled()
  })

  it('surfaces settlement persistence failure after successful physical egress', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    vi.mocked(budget.settleActual).mockRejectedValue(new Error('settlement unavailable'))
    const fetchProvider = vi.fn(
      async () =>
        new Response(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }), {
          status: 200,
        })
    )
    const client = dispatcher({ ledger, budget, fetchProvider })

    await expect(client.call(request())).rejects.toThrow('settlement unavailable')
    expect(fetchProvider).toHaveBeenCalledTimes(1)
    expect(ledger.outcomes).toHaveLength(1)
    expect(budget.retainUnknownLiability).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      attemptId: ledger.starts[0]?.attemptId,
      reasonCode: 'budget_settlement_failed',
      observedAt: expect.any(Date),
    })
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })

  it('aggregates settlement and unknown-liability persistence failures', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const settlementError = new Error('settlement unavailable')
    const liabilityError = new Error('unknown liability unavailable')
    vi.mocked(budget.settleActual).mockRejectedValue(settlementError)
    vi.mocked(budget.retainUnknownLiability).mockRejectedValue(liabilityError)
    const fetchProvider = vi.fn(
      async () =>
        new Response(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }), {
          status: 200,
        })
    )
    const client = dispatcher({ ledger, budget, fetchProvider })

    let thrown: unknown
    try {
      await client.call(request())
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(AggregateError)
    expect((thrown as AggregateError).errors).toEqual([settlementError, liabilityError])
    expect((thrown as Error).message).toBe(
      'Budget settlement and unknown-liability persistence failed'
    )
    expect(fetchProvider).toHaveBeenCalledTimes(1)
    expect(ledger.outcomes).toHaveLength(1)
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
  })
})

/** Known 5xx failures keep one separately accounted retry; timeouts are terminal. */
describe('ProviderClientDispatcher automatic retry', () => {
  it('retries a 5xx completion exactly once and returns the second attempt', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    let calls = 0
    const fetchProvider = vi.fn(async () => {
      calls += 1
      if (calls === 1) return new Response('private upstream detail', { status: 503 })
      return new Response(
        JSON.stringify({
          id: 'resp_2',
          output: [{ content: 'the long answer' }],
          usage: { input_tokens: 12, output_tokens: 5 },
        }),
        { status: 200 }
      )
    })
    const client = dispatcher({
      ledger,
      budget,
      fetchProvider,
      attemptIds: ['018f08d8-4c8f-7ff0-a33c-3e697eb752c8', '018f08d8-4c8f-7ff0-a33c-3e697eb752c9'],
    })

    const result = await client.call(request({ provider_attempt_idempotency_key: 'logical_1' }))

    expect(responseContent(result)).toBe('the long answer')
    expect(fetchProvider).toHaveBeenCalledTimes(2)
    // Two physical attempts, two rows, and the second one points at the first. A retry that reused
    // the attempt identity would be indistinguishable from the single-attempt failure it replaces.
    expect(ledger.starts).toHaveLength(2)
    expect(ledger.starts[0]).toMatchObject({
      attemptId: '018f08d8-4c8f-7ff0-a33c-3e697eb752c8',
      idempotencyKey: 'logical_1',
      retryNumber: 0,
      parentAttemptId: null,
    })
    expect(ledger.starts[1]).toMatchObject({
      attemptId: '018f08d8-4c8f-7ff0-a33c-3e697eb752c9',
      idempotencyKey: 'logical_1.auto_retry.1',
      retryNumber: 1,
      parentAttemptId: '018f08d8-4c8f-7ff0-a33c-3e697eb752c8',
    })
    expect(ledger.outcomes.map((outcome) => outcome.terminalStatus)).toEqual([
      'failed',
      'succeeded',
    ])
  })

  it('stops after the one retry and surfaces the second failure', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const fetchProvider = vi.fn(async () => {
      return new Response('private upstream detail', { status: 503 })
    })
    const client = dispatcher({
      ledger,
      budget,
      fetchProvider,
      attemptIds: ['018f08d8-4c8f-7ff0-a33c-3e697eb752c8', '018f08d8-4c8f-7ff0-a33c-3e697eb752c9'],
    })

    await expect(client.call(request())).rejects.toMatchObject({ code: 'PROVIDER_HTTP_ERROR', httpStatus: 503 })

    expect(fetchProvider).toHaveBeenCalledTimes(2)
    expect(ledger.starts).toHaveLength(2)
    expect(ledger.outcomes.map((outcome) => outcome.terminalStatus)).toEqual([
      'failed',
      'failed',
    ])
  })

  it('retries a 5xx once and never a 4xx', async () => {
    const cases: Array<{ status: number; expected: number }> = [
      { status: 503, expected: 2 },
      { status: 429, expected: 1 },
      { status: 400, expected: 1 },
    ]

    for (const testCase of cases) {
      const ledger = new TestLedger()
      const fetchProvider = vi.fn(
        async () => new Response(JSON.stringify({ error: {} }), { status: testCase.status })
      )
      const client = dispatcher({
        ledger,
        fetchProvider,
        attemptIds: [
          '018f08d8-4c8f-7ff0-a33c-3e697eb752c8',
          '018f08d8-4c8f-7ff0-a33c-3e697eb752c9',
        ],
      })

      await expect(client.call(request())).rejects.toMatchObject({
        code: 'PROVIDER_HTTP_ERROR',
        httpStatus: testCase.status,
      })
      expect(fetchProvider).toHaveBeenCalledTimes(testCase.expected)
    }
  })

  it('never retries a duplicate, a cancellation, or an unknown delivery', async () => {
    const cancellation = Object.assign(new Error('cancelled'), { code: 'PROVIDER_CANCELLED' })
    for (const error of [cancellation, new TypeError('socket detail')]) {
      const ledger = new TestLedger()
      const fetchProvider = vi.fn(async () => {
        throw error
      })
      const client = dispatcher({ ledger, fetchProvider })

      await expect(client.call(request())).rejects.toBeInstanceOf(ProviderCallError)
      // An attempt that may already have been delivered and billed is not asked again.
      expect(fetchProvider).toHaveBeenCalledTimes(1)
    }

    // A duplicate idempotency key is what stops a second delivery; retrying it would defeat it.
    const ledger = new TestLedger()
    const fetchProvider = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 'resp_1', usage: { input_tokens: 1, output_tokens: 1 } }))
    )
    const client = dispatcher({
      ledger,
      fetchProvider,
      attemptIds: ['018f08d8-4c8f-7ff0-a33c-3e697eb752c8', '018f08d8-4c8f-7ff0-a33c-3e697eb752c9'],
    })
    const input = request({ provider_attempt_idempotency_key: 'logical_1.retry_0' })

    await client.call(input)
    await expect(client.call(input)).rejects.toMatchObject({ code: 'PROVIDER_ATTEMPT_DUPLICATE' })
    expect(fetchProvider).toHaveBeenCalledTimes(1)
  })
})

describe('ProviderClientDispatcher fallback model', () => {
  const timeout = () => Object.assign(new Error('private timeout detail'), { name: 'AbortError' })

  const ATTEMPT_IDS = [
    '018f08d8-4c8f-7ff0-a33c-3e697eb752c8',
    '018f08d8-4c8f-7ff0-a33c-3e697eb752c9',
    '018f08d8-4c8f-7ff0-a33c-3e697eb752ca',
  ]

  function fallbackRequest() {
    return {
      provider: 'qwen',
      protocol: 'openai_chat_completions',
      request: {
        model: 'qwen3.8-max',
        max_tokens: 500,
        messages: [{ role: 'user', content: 'private prompt' }],
      },
      sanitized_request_summary: { message_count: 1 },
    }
  }

  function answer(text: string) {
    return new Response(
      JSON.stringify({
        id: 'resp_fallback',
        output: [{ content: text }],
        usage: { input_tokens: 12, output_tokens: 5 },
      }),
      { status: 200 }
    )
  }

  function plan() {
    const onFailover = vi.fn()
    const failover = {
      fallbackModel: 'qwen3.8-max',
      buildRequest: vi.fn(() => fallbackRequest()),
      onFailover,
    }
    return { failover, onFailover }
  }

  describe('Demo-Hot Token Plan failover', () => {
    const nativeModel = 'deepseek-v4.1-flash-1214'
    const primary = 'tokenplan/' + nativeModel
    const direct = buildChatModelSelection({ credentialId: CREDENTIAL_ID, provider: 'deepseek',
      protocol: 'deepseek_chat_completions', nativeModel: 'deepseek-flash' }).selectionModel
    const success = () => new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'TEST reply' } }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }))
    const refusal = (status: number, code: string) => new Response(JSON.stringify({ error: { code } }), { status })

    beforeEach(() => {
      vi.spyOn(demoHot, 'isDemoHot', 'get').mockReturnValue(true)
    })
    afterEach(() => { vi.restoreAllMocks() })

    function hot(fetchProvider: NonNullable<ProviderClientDispatcherDependencies['fetchProvider']>, billingMemory?: ProviderBillingMemory) {
      const ledger = new TestLedger()
      const client = dispatcher({ ledger, fetchProvider, billingMemory,
        route429Cooldown: new ProviderRoute429Cooldown(),
        attemptIds: Array.from({ length: 10 }, () => randomUUID()),
        credentialResolver: { resolveCredentialForModel: async ({ model }) => ({
          ...runtime(), tenant_id: SARA_OWNER_TENANT_ID, model: model === primary ? model : 'deepseek-flash',
          ...(model === direct ? { selection_model: direct } : {}),
          provider_name: model === primary ? 'tokenplan' : 'deepseek',
          baseURL: model === primary
            ? 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1' : 'https://api.deepseek.com',
        }) },
      })
      const runtime_context = { ...request().runtime_context, tenant_id: SARA_OWNER_TENANT_ID }
      const chat = fallbackRequest()
      const providerRequest = { ...chat, provider: 'tokenplan', request: { ...chat.request, model: nativeModel } }
      const failover = { fallbackModel: direct, onFailover: vi.fn(),
        buildRequest: vi.fn(() => ({ ...chat, provider: 'deepseek', protocol: 'deepseek_chat_completions',
          selection_model: direct, request: { ...chat.request, model: 'deepseek-flash' } })) }
      return { ledger, client, input: { runtime_context, providerRequest, failover } }
    }

    it.each([
      { status: 402, first: 'lane_test', next: 'owner' },
      { status: 402, first: 'owner', next: 'acceptance' },
      { status: 429, first: 'owner', next: 'owner' },
    ])('shows HTTP $status and keeps the budget origin from $first to $next', async ({ status, first, next }) => {
      const getSetting = vi.fn().mockResolvedValue({ fallback_model: direct })
      vi.spyOn(TenantEffectiveAISettingsResolver, 'forDatabase')
        .mockReturnValue(new TenantEffectiveAISettingsResolver({ getSetting }))
      vi.spyOn(aiCallTraceService, 'record').mockResolvedValue(null)
      let remembered: BillingRejection | null = null
      const fetchProvider = vi.fn(async (url: string) =>
        url.startsWith('https://api.deepseek.com/') ? success() : refusal(status, 'insufficient_quota'))
      const { client, ledger, input } = hot(fetchProvider, {
        admit: async (_, provider) => ({ rejection: provider === 'tokenplan' ? remembered : null, probeToken: null }),
        inspect: async () => null,
        reject: async (_, provider, reason) => { if (provider === 'tokenplan') remembered = reason },
        complete: async () => {}, renew: async () => {},
      })
      vi.spyOn(factory, 'createProviderClientDispatcher').mockReturnValue(client)
      // A new run keeps its own identity and points back to the real refusal.
      const turns = status === 402 ? 3 : 5
      for (let turn = 0; turn < turns; turn++) {
        const service = new AIService({ tenantId: SARA_OWNER_TENANT_ID, actorUserId: USER_ID,
          apiKey: 'test-key', provider: 'openai', resolvedProvider: 'tokenplan', model: primary,
          runtimeOptions: { resolvedProfile: testResolvedProfile({ tenant_id: SARA_OWNER_TENANT_ID },
            getCapabilityByModel(primary)!) } })
        const runId = randomUUID()
        const runtimeContext = { ...input.runtime_context, run_id: runId, trace_id: runId,
          metadata: { origin: turn === 0 ? first : next } }
        const answer = await service.chatCompletionWithTools({ messages: [{ role: 'user', content: 'Hello' }],
          systemPrompt: 'Answer.', runtimeContext, tools: [] })
        expect(answer.content).toBe('TEST reply')
        const cooldown = status === 429 && turn >= 3
        expect(answer.servedRuntime).toMatchObject({ provider: 'deepseek',
          failedOverFrom: { model_id: primary, http_status: cooldown ? null : status,
            reason: cooldown ? ROUTE_BYPASSED_429_COOLDOWN : 'PROVIDER_HTTP_ERROR' } })
        const rememberedOnly = status === 402 && turn > 0
        const current = ledger.starts.filter(row => row.runId === runId)
        expect(current.map(row => row.resolvedProvider)).toEqual(rememberedOnly ? ['deepseek'] : ['tokenplan', 'deepseek'])
        if (!rememberedOnly) {
          expect(current[0]).toMatchObject({ parentAttemptId: null, credentialId: CREDENTIAL_ID })
          expect(ledger.outcomes.at(-2)).toMatchObject({ attemptId: current[0]!.attemptId, terminalStatus: 'failed',
            httpStatus: cooldown ? null : status, ...(cooldown ? { errorCode: ROUTE_BYPASSED_429_COOLDOWN } : {}) })
        }
        expect(current.at(-1)).toMatchObject({ requestedModel: direct, logicalRequestId: runId,
          parentAttemptId: rememberedOnly ? ledger.starts[0]!.attemptId : current[0]!.attemptId, retryNumber: 1 })
      }
      expect(getSetting).toHaveBeenCalledWith(SARA_OWNER_TENANT_ID, 'ai_runtime')
      expect(ledger.starts).toHaveLength(status === 402 ? 4 : 10)
      expect(fetchProvider.mock.calls.filter(([url]) => url.startsWith('https://api.deepseek.com/'))).toHaveLength(turns)
      expect(fetchProvider).toHaveBeenCalledTimes(turns + (status === 402 ? 1 : 3))
    })

    it.each([200, 402])('rechecks legacy id-less memory on Token Plan and follows its actual HTTP %s', async status => {
      let stored: BillingRejection = { httpStatus: 402, errorStatus: null }
      const fetchProvider = vi.fn(async (url: string) =>
        status === 200 || url.startsWith('https://api.deepseek.com/') ? success() : refusal(402, 'billing'))
      const { client, input, ledger } = hot(fetchProvider, {
        admit: async (_, provider) => ({ rejection: provider === 'tokenplan' ? stored : null, probeToken: null }),
        inspect: async (_, provider) => provider === 'tokenplan' ? stored : null,
        reject: async (_, provider, reason) => { if (provider === 'tokenplan') stored = reason },
        complete: async () => {}, renew: async () => {},
      })
      await client.call(input)
      expect(ledger.starts.map(row => row.resolvedProvider)).toEqual(status === 200 ? ['tokenplan'] : ['tokenplan', 'deepseek'])
      if (status === 402) {
        expect(stored.tokenPlanAttemptId).toBe(ledger.starts[0]!.attemptId)
        expect(ledger.starts[1]!.parentAttemptId).toBe(stored.tokenPlanAttemptId)
        await client.call(input)
        expect(ledger.starts[2]).toMatchObject({ resolvedProvider: 'deepseek', parentAttemptId: stored.tokenPlanAttemptId })
      }
      expect(fetchProvider).toHaveBeenCalledTimes(status === 200 ? 1 : 3)
    })

    it('links a refusal learned before send to the original attempt', async () => {
      const fetchProvider = vi.fn(async () => success())
      const { client, input, ledger } = hot(fetchProvider, {
        admit: async () => ({ rejection: null, probeToken: null }),
        inspect: async (_, provider) => provider === 'tokenplan'
          ? { httpStatus: 402, errorStatus: null, tokenPlanAttemptId: ATTEMPT_IDS[2] } : null,
        reject: async () => {}, complete: async () => {}, renew: async () => {},
      })
      await client.call(input)
      expect(ledger.starts).toMatchObject([{ resolvedProvider: 'deepseek', parentAttemptId: ATTEMPT_IDS[2] }])
      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(input.failover.onFailover).toHaveBeenCalledOnce()
    })

    it.each([
      { scenario: 'working', primaryCalls: 1, switches: 0 },
      { scenario: 'down', primaryCalls: 2, switches: 1 },
      { scenario: 'inspection', primaryCalls: 1, switches: 1 },
      { scenario: 'timeout', primaryCalls: 1, switches: 0 },
      { scenario: 'cancelled', primaryCalls: 1, switches: 0 },
    ])('preserves $scenario policy', async ({ scenario, primaryCalls, switches }) => {
      const controller = new AbortController()
      const { client, ledger, input } = hot(async url => {
        if (url.startsWith('https://api.deepseek.com/') || scenario === 'working') return success()
        if (scenario === 'timeout') throw timeout()
        if (scenario === 'cancelled') controller.abort()
        if (scenario === 'inspection') return refusal(400, 'data_inspection_failed')
        return refusal(503, 'unavailable')
      })
      const result = client.call({ ...input, signal: controller.signal })
      if (scenario === 'timeout') await expect(result).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })
      else if (scenario === 'cancelled') await expect(result).rejects.toBeDefined()
      else await expect(result).resolves.toMatchObject({ choices: [{ message: { content: 'TEST reply' } }] })
      expect(ledger.starts.map(row => row.resolvedProvider)).toEqual([
        ...Array(primaryCalls).fill('tokenplan'), ...Array(switches).fill('deepseek'),
      ])
      expect(input.failover.onFailover).toHaveBeenCalledTimes(switches)
      if (scenario === 'inspection') expect(input.failover.onFailover).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'PROVIDER_CONTENT_INSPECTION' }))
    })

    it('never sends a second answer after an unprotected visible stream breaks', async () => {
      const { client, input, ledger } = hot(async () => eventResponse(sseEvent({ content: 'visible' }) + sseUsage))
      await expect(client.call({ ...input, providerRequest: { ...input.providerRequest,
        request: { ...input.providerRequest.request, stream: true } }, onStreamDelta: delta => delta.type === 'content' }))
        .rejects.toBeInstanceOf(ProviderVisiblePartialError)
      expect(ledger.starts).toHaveLength(1)
      expect(input.failover.buildRequest).not.toHaveBeenCalled()
    })
  })

  describe('billing memory dispatch', () => {
    const memory = (rejection: { httpStatus: 400 | 402; errorStatus: string | null } | null, probeToken: string | null = null): ProviderBillingMemory => ({
      admit: vi.fn(async (_tenantId: string, provider: string) => provider === 'openai'
        ? { rejection, probeToken } : { rejection: null, probeToken: null }),
      inspect: vi.fn(async () => null),
      reject: vi.fn(async () => undefined), complete: vi.fn(async () => undefined), renew: vi.fn(async () => undefined),
    })

    it('skips the remembered primary without a fake attempt and announces the same HTTP reason', async () => {
      const billingMemory = memory({ httpStatus: 402, errorStatus: null })
      const ledger = new TestLedger(), fetchProvider = vi.fn(async () => answer('fallback'))
      const onFailover = vi.fn()
      const buildRequest = vi.fn(() => fallbackRequest())
      await dispatcher({ ledger, fetchProvider, billingMemory }).call({ ...request(),
        failover: { fallbackModel: 'qwen3.8-max', buildRequest, onFailover } })
      expect(ledger.starts).toHaveLength(1)
      expect(ledger.starts[0]).toMatchObject({ resolvedProvider: 'qwen', retryNumber: 1, parentAttemptId: null })
      expect(onFailover).toHaveBeenCalledWith(expect.objectContaining({ primaryModel: 'gpt-4.1', httpStatus: 402 }))
      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(billingMemory.reject).not.toHaveBeenCalled()
      expect(billingMemory.complete).toHaveBeenCalledWith(TENANT_ID, 'qwen', null)
      expect(buildRequest.mock.results[0].value.sanitized_request_summary).toMatchObject({
        failover_billing_memory: { primary_provider: 'openai', primary_model: 'gpt-4.1', http_status: 402 },
      })
    })

    it.each([
      { code: 'insufficient_quota', blocked: false },
      { code: undefined, blocked: false },
      { code: 'insufficient_quota', blocked: true },
    ])('claims an expired DeepSeek fallback once after Token Plan quota 429 ($code, blocked=$blocked)', async ({ code, blocked }) => {
      const ledger = new TestLedger(), billingMemory = memory(null), onFailover = vi.fn()
      const tenantId = SARA_OWNER_TENANT_ID
      const refusal = { httpStatus: 402 as const, errorStatus: null }
      vi.mocked(billingMemory.admit).mockImplementation(async (_, provider) =>
        provider !== 'deepseek' ? { rejection: null, probeToken: null }
          : blocked ? { rejection: refusal, probeToken: null } : { rejection: null, probeToken: 'alternate-probe' })
      // Even after expiry, Redis inspect refuses every caller except the atomic probe owner.
      vi.mocked(billingMemory.inspect).mockImplementation(async (_, provider, token) =>
        provider === 'deepseek' && token !== 'alternate-probe' ? refusal : null)
      const fetchProvider = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ error: {
        code, message: 'Your token-plan 1-month quota has been exhausted.',
      } }), { status: 429 })).mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'TEST reply' } }],
      })))
      const base = request(), chat = fallbackRequest()
      const credentialId = blocked ? ATTEMPT_IDS[2] : code ? ATTEMPT_IDS[1] : ATTEMPT_IDS[0]
      const call = dispatcher({ ledger, billingMemory, fetchProvider, attemptIds: [...ATTEMPT_IDS],
        credentialResolver: { resolveCredentialForModel: async ({ model }) => ({
          ...runtime(), tenant_id: tenantId, model, credentialId,
          provider_name: model.startsWith('tokenplan/') ? 'tokenplan' : 'deepseek',
          baseURL: model.startsWith('tokenplan/')
            ? 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1' : 'https://api.deepseek.com',
        }) },
      }).call({
        runtime_context: { ...base.runtime_context, tenant_id: tenantId },
        providerRequest: { ...chat, provider: 'tokenplan', request: { ...chat.request, model: 'deepseek-v4.1-flash-1017' } },
        failover: { fallbackModel: 'deepseek-flash', onFailover,
          buildRequest: () => ({ ...chat, provider: 'deepseek', protocol: 'deepseek_chat_completions',
            request: { ...chat.request, model: 'deepseek-flash' } }) },
      })
      if (blocked) {
        await expect(call).rejects.toMatchObject({ httpStatus: 429 })
        expect(onFailover).not.toHaveBeenCalled()
        expect(ledger.starts).toHaveLength(1)
        expect(fetchProvider).toHaveBeenCalledOnce()
        return
      }
      await call
      expect(billingMemory.inspect).toHaveBeenCalledWith(tenantId, 'deepseek', 'alternate-probe')
      expect(billingMemory.complete).toHaveBeenCalledWith(tenantId, 'deepseek', 'alternate-probe')
      expect(fetchProvider).toHaveBeenCalledTimes(2)
      expect(ledger.starts).toHaveLength(2)
      expect(ledger.starts[1]).toMatchObject({ resolvedProvider: 'deepseek', parentAttemptId: ATTEMPT_IDS[0], retryNumber: 1 })
      expect(onFailover).toHaveBeenCalledOnce()
      expect(onFailover).toHaveBeenCalledWith(expect.objectContaining({ httpStatus: 429, fallbackModel: 'deepseek-flash' }))
    })

    it('clears the expired probe on primary success and never announces a fallback', async () => {
      const billingMemory = memory(null, 'probe-1'), ledger = new TestLedger()
      const { failover, onFailover } = plan()
      await dispatcher({ ledger, billingMemory, fetchProvider: async () => answer('primary') }).call({ ...request(), failover })
      expect(billingMemory.complete).toHaveBeenCalledWith(TENANT_ID, 'openai', 'probe-1')
      expect(onFailover).not.toHaveBeenCalled()
    })

    it('retains the billing explanation without another paid attempt when no fallback exists', async () => {
      const billingMemory = memory({ httpStatus: 402, errorStatus: null }), ledger = new TestLedger()
      const fetchProvider = vi.fn(async () => answer('unused'))
      await expect(dispatcher({ ledger, billingMemory, fetchProvider }).call(request())).rejects.toMatchObject({
        httpStatus: 402, provider_failure: { provider: 'openai', reason: 'billing' },
      })
      expect(ledger.starts).toHaveLength(0)
      expect(fetchProvider).not.toHaveBeenCalled()
    })

    it('skips a primary that became empty while this call waited for capacity', async () => {
      const billingMemory = memory(null), ledger = new TestLedger()
      vi.mocked(billingMemory.inspect).mockImplementation(async (_tenantId, provider) =>
        provider === 'openai' ? { httpStatus: 402, errorStatus: null } : null)
      const { failover, onFailover } = plan()
      const fetchProvider = vi.fn(async () => answer('fallback'))
      await dispatcher({ ledger, billingMemory, fetchProvider }).call({ ...request(), failover })
      expect(ledger.starts).toHaveLength(1)
      expect(ledger.starts[0]).toMatchObject({ resolvedProvider: 'qwen', retryNumber: 1 })
      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(onFailover).toHaveBeenCalledWith(expect.objectContaining({ httpStatus: 402 }))
    })

    it.each([400, 402, 503])('records only real billing refusals, HTTP %s', async status => {
      const billingMemory = memory(null), ledger = new TestLedger()
      const { failover } = plan()
      await dispatcher({ ledger, billingMemory, fetchProvider: async () => new Response('refused', { status }) })
        .call({ ...request(), failover }).catch(() => undefined)
      expect(billingMemory.reject).toHaveBeenCalledTimes(status === 402 ? 2 : 0)
    })

    it('remembers the real 402 before the failed attempt waits for ledger persistence', async () => {
      const billingMemory = memory(null), ledger = new TestLedger(), order: string[] = []
      const finish = ledger.finish.bind(ledger)
      vi.mocked(billingMemory.reject).mockImplementation(async () => { order.push('billing remembered') })
      vi.spyOn(ledger, 'finish').mockImplementation(async outcome => {
        if (outcome.httpStatus === 402) order.push('ledger persistence')
        return finish(outcome)
      })
      await dispatcher({ ledger, billingMemory, fetchProvider: async () => new Response('refused', { status: 402 }) })
        .call(request()).catch(() => undefined)
      expect(order).toEqual(['billing remembered', 'ledger persistence'])
    })
  })

  it.each([
    { owner: true, tokenPlan: true, remembered: false, allowed: true },
    { owner: true, tokenPlan: false, remembered: false, allowed: false },
    { owner: true, tokenPlan: true, remembered: true, allowed: false },
    { owner: false, tokenPlan: false, remembered: false, allowed: true },
  ])('links Owner direct DeepSeek only to a Token Plan failure ($owner, $tokenPlan, $remembered)', async fixture => {
    const ledger = new TestLedger()
    const base = request({ provider_attempt_idempotency_key: 'test_owner_deepseek' })
    const tenantId = fixture.owner ? SARA_OWNER_TENANT_ID : TENANT_ID
    const input = {
      ...base, runtime_context: { ...base.runtime_context, tenant_id: tenantId },
      providerRequest: fixture.tokenPlan ? {
        ...fallbackRequest(), provider: 'tokenplan',
        request: { ...fallbackRequest().request, model: 'deepseek-v4.1-flash-1017' },
      } : base.providerRequest,
    }
    const failover = {
      fallbackModel: 'deepseek-flash',
      buildRequest: () => ({ ...fallbackRequest(), provider: 'deepseek', protocol: 'deepseek_chat_completions',
        request: { ...fallbackRequest().request, model: 'deepseek-flash' } }),
      onFailover: vi.fn(),
    }
    const fetchProvider = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Rejected' } }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'TEST reply' } }],
      })))
    const billingMemory: ProviderBillingMemory | undefined = fixture.remembered ? {
      admit: async () => ({ rejection: { httpStatus: 402, errorStatus: null }, probeToken: null }),
      inspect: async () => null, reject: async () => {}, complete: async () => {}, renew: async () => {},
    } : undefined
    const call = dispatcher({ ledger, fetchProvider, billingMemory, attemptIds: [...ATTEMPT_IDS],
      credentialResolver: { resolveCredentialForModel: async ({ model }) => ({
        ...runtime(), tenant_id: tenantId, model,
        provider_name: model.startsWith('tokenplan/') ? 'tokenplan' : model === 'deepseek-flash' ? 'deepseek' : 'openai',
        baseURL: model.startsWith('tokenplan/')
          ? 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1' : runtime().baseURL,
      }) },
    }).call({ ...input, failover })
    if (fixture.allowed) {
      await call
      expect(ledger.starts[1]).toMatchObject({ resolvedProvider: 'deepseek', parentAttemptId: ATTEMPT_IDS[0] })
      expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'failed', httpStatus: 401 })
      expect(fetchProvider).toHaveBeenCalledTimes(2)
      expect(failover.onFailover).toHaveBeenCalledOnce()
    } else {
      // A legacy Token Plan entry gets a fresh primary attempt. The alternate's
      // own remembered billing refusal still prevents any direct send.
      await expect(call).rejects.toMatchObject({ code: 'PROVIDER_HTTP_ERROR', httpStatus: 401 })
      expect(ledger.starts).toMatchObject([{ resolvedProvider: fixture.tokenPlan ? 'tokenplan' : 'openai' }])
      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(failover.onFailover).not.toHaveBeenCalled()
    }
  })

  it.each([{}, { choices: [] }])('uses the existing fallback for an HTTP 200 empty completion: %j', async empty => {
    const ledger = new TestLedger(), budget = fakeBudget()
    let calls = 0
    const fetchProvider = vi.fn(async () => {
      if (++calls <= 2) return new Response(JSON.stringify(empty), { status: 200 })
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop',
        message: { role: 'assistant', content: '{"subject":"TEST 9.12","body_text":"30 Minuten"}' } }],
        usage: { prompt_tokens: 12, completion_tokens: 5 } }), { status: 200 })
    })
    const { failover, onFailover } = plan()
    const input = request({ provider_attempt_idempotency_key: 'empty_completion' })
    input.providerRequest.protocol = 'deepseek_chat_completions'
    input.runtime_context.runtime_key = 'mail.compose'
    const result = await dispatcher({ ledger, budget, fetchProvider, attemptIds: [...ATTEMPT_IDS] })
      .call({ ...input, failover })
    expect(result).toMatchObject({ choices: [{ message: { content: '{"subject":"TEST 9.12","body_text":"30 Minuten"}' } }] })
    expect(fetchProvider).toHaveBeenCalledTimes(3)
    expect(failover.buildRequest).toHaveBeenCalledOnce()
    expect(onFailover).toHaveBeenCalledWith(expect.objectContaining({ reason: 'PROVIDER_EMPTY_COMPLETION' }))
    expect(ledger.outcomes.slice(0, 2)).toEqual([
      expect.objectContaining({ terminalStatus: 'failed', httpStatus: 200, errorCode: 'PROVIDER_EMPTY_COMPLETION', usageQuality: 'unknown' }),
      expect.objectContaining({ terminalStatus: 'failed', httpStatus: 200, errorCode: 'PROVIDER_EMPTY_COMPLETION', usageQuality: 'unknown' }),
    ])
    expect(ledger.starts[2]).toMatchObject({ idempotencyKey: 'empty_completion.fallback.2',
      parentAttemptId: ATTEMPT_IDS[1], requestedModel: 'qwen3.8-max' })
    expect(budget.settleActual).toHaveBeenNthCalledWith(1, expect.objectContaining({
      attemptId: ATTEMPT_IDS[0], usage: {}, usageQuality: 'unknown',
    }))
    expect(budget.settleActual).toHaveBeenNthCalledWith(2, expect.objectContaining({
      attemptId: ATTEMPT_IDS[1], usage: {}, usageQuality: 'unknown',
    }))
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
    expect(ledger.outcomes[2]).toMatchObject({ terminalStatus: 'succeeded', usageQuality: 'provider_reported' })
  })

  it.each([
    { choices: [], usage: { prompt_tokens: 12, completion_tokens: 5 } },
    { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'not valid mail JSON' } }] },
    { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
      tool_calls: [{ id: 'read', type: 'function', function: { name: 'workspace_read', arguments: '{}' } }] } }] },
  ])('does not route usage-bearing or actual model output as an empty completion: %j', async payload => {
    const ledger = new TestLedger(), fetchProvider = vi.fn(async () => new Response(JSON.stringify(payload)))
    const { failover, onFailover } = plan()
    const input = request()
    input.providerRequest.protocol = 'deepseek_chat_completions'
    const result = await dispatcher({ ledger, fetchProvider }).call({ ...input, failover })
    expect(result).toEqual(payload)
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(onFailover).not.toHaveBeenCalled()
    expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'succeeded' })
  })

  it('answers with the fallback after the primary exhausts its retry budget', async () => {
    const ledger = new TestLedger()
    let calls = 0
    const fetchProvider = vi.fn(async () => {
      calls += 1
      // Two primary attempts (the first plus its one automatic retry), then the fallback.
      if (calls <= 2) return new Response(JSON.stringify({ error: {
        message: 'upstream unavailable api_key=synthetic-private-upstream-key',
      } }), { status: 503 })
      return answer('the fallback answer')
    })
    const { failover } = plan()
    const client = dispatcher({ ledger, fetchProvider, attemptIds: [...ATTEMPT_IDS] })

    const result = await client.call({
      ...request({ provider_attempt_idempotency_key: 'logical_1' }),
      failover,
    })

    expect(responseContent(result)).toBe('the fallback answer')
    expect(fetchProvider).toHaveBeenCalledTimes(3)

    // Three physical attempts, three rows, each pointing at the one before it.
    expect(ledger.starts).toHaveLength(3)
    expect(ledger.starts[2]).toMatchObject({
      attemptId: ATTEMPT_IDS[2],
      idempotencyKey: 'logical_1.fallback.2',
      retryNumber: 2,
      parentAttemptId: ATTEMPT_IDS[1],
    })
    // The fallback row is attributed to the model that actually answered.
    expect(ledger.starts[2].requestedModel).toBe('qwen3.8-max')
    expect(ledger.outcomes.map((outcome) => outcome.terminalStatus)).toEqual([
      'failed',
      'failed',
      'succeeded',
    ])
  })

  it('reports the failover before making the attempt, naming both models', async () => {
    const ledger = new TestLedger()
    let calls = 0
    const fetchProvider = vi.fn(async () => {
      calls += 1
      if (calls <= 2) return new Response(JSON.stringify({ error: { message: 'upstream unavailable api_key=synthetic-private-upstream-key' } }), { status: 503 })
      return answer('the fallback answer')
    })
    const { failover, onFailover } = plan()
    const client = dispatcher({ ledger, fetchProvider, attemptIds: [...ATTEMPT_IDS] })

    await client.call({ ...request({ provider_attempt_idempotency_key: 'logical_1' }), failover })

    expect(onFailover).toHaveBeenCalledTimes(1)
    expect(onFailover).toHaveBeenCalledWith(
      expect.objectContaining({
        primaryModel: 'gpt-4.1',
        fallbackModel: 'qwen3.8-max',
        reason: 'PROVIDER_HTTP_ERROR',
        httpStatus: 503,
      })
    )
    // Announced, never leaking the provider's private detail into the turn.
    expect(JSON.stringify(onFailover.mock.calls[0])).not.toContain('synthetic-private-upstream-key')
  })

  it.each([401, 402, 429])('announces the actual HTTP %s status without retrying the primary', async httpStatus => {
    const ledger = new TestLedger()
    const fetchProvider = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'insufficient_quota', message: 'Quota exhausted' } }), { status: httpStatus }))
      .mockResolvedValueOnce(answer('fallback answer'))
    const { failover, onFailover } = plan()
    const result = await dispatcher({ ledger, fetchProvider, attemptIds: [...ATTEMPT_IDS] })
      .call({ ...request({ provider_attempt_idempotency_key: 'logical_1' }), failover })
    expect(responseContent(result)).toBe('fallback answer')
    expect(onFailover).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'PROVIDER_HTTP_ERROR', httpStatus, primaryModel: 'gpt-4.1',
    }))
    expect(fetchProvider).toHaveBeenCalledTimes(2)
    expect(ledger.outcomes[0]).toMatchObject({ httpStatus, terminalStatus: 'failed' })
  })

  it('fails over immediately on a billing refusal without repeating the paid request', async () => {
    const ledger = new TestLedger()
    let calls = 0
    const fetchProvider = vi.fn(async () => {
      calls += 1
      if (calls === 1) return new Response('nope', { status: 402 })
      return answer('the fallback answer')
    })
    const { failover } = plan()
    const client = dispatcher({ ledger, fetchProvider, attemptIds: [...ATTEMPT_IDS] })

    const result = await client.call({
      ...request({ provider_attempt_idempotency_key: 'logical_1' }),
      failover,
    })

    expect(responseContent(result)).toBe('the fallback answer')
    // No retry of the 4xx: one primary attempt, then straight to the fallback.
    expect(fetchProvider).toHaveBeenCalledTimes(2)
    expect(ledger.starts).toHaveLength(2)
    expect(ledger.starts[1]).toMatchObject({ idempotencyKey: 'logical_1.fallback.1' })
  })

  it('makes only one timed-out attempt when no fallback is configured', async () => {
    const ledger = new TestLedger()
    const fetchProvider = vi.fn(async () => {
      throw timeout()
    })
    const client = dispatcher({ ledger, fetchProvider, attemptIds: [...ATTEMPT_IDS] })

    await expect(
      client.call(request({ provider_attempt_idempotency_key: 'logical_1' }))
    ).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })

    expect(fetchProvider).toHaveBeenCalledTimes(1)
    expect(ledger.starts).toHaveLength(1)
    expect(ledger.outcomes.map(outcome => outcome.terminalStatus)).toEqual(['timed_out'])
  })

  it('never chains fallback to fallback, and names both failures', async () => {
    const ledger = new TestLedger()
    const fetchProvider = vi.fn(async () => {
      return new Response('private upstream detail', { status: 503 })
    })
    const { failover } = plan()
    const client = dispatcher({ ledger, fetchProvider, attemptIds: [...ATTEMPT_IDS] })

    const error = (await client
      .call({ ...request({ provider_attempt_idempotency_key: 'logical_1' }), failover })
      .catch((caught: unknown) => caught)) as Error & { code?: string }

    expect(error.code).toBe('PROVIDER_FAILOVER_EXHAUSTED')
    expect(error.message).toContain('gpt-4.1')
    expect(error.message).toContain('qwen3.8-max')
    // Primary, its retry, and exactly one fallback attempt. The fallback is neither retried
    // nor followed by a second failover.
    expect(fetchProvider).toHaveBeenCalledTimes(3)
    expect(ledger.starts).toHaveLength(3)
    expect(failover.buildRequest).toHaveBeenCalledTimes(1)
  })

  it('settles one timed-out attempt without retrying or building a configured fallback', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const release = vi.fn(async () => undefined)
    const acquire = vi.fn(async () => ({ admitted: true, bypassed: false, waitMs: 0, release }))
    const fetchProvider = vi.fn(async () => { throw timeout() })
    const { failover, onFailover } = plan()
    const client = dispatcher({ ledger, budget, fetchProvider, capacityAdmission: { acquire }, attemptIds: [...ATTEMPT_IDS] })

    await expect(client.call({ ...request({ provider_attempt_idempotency_key: 'logical_1' }), failover }))
      .rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' })

    expect(fetchProvider).toHaveBeenCalledTimes(1)
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(1)
    expect(failover.buildRequest).not.toHaveBeenCalled()
    expect(onFailover).not.toHaveBeenCalled()
    expect(ledger.starts).toHaveLength(1)
    expect(ledger.starts[0]).toMatchObject({ idempotencyKey: 'logical_1', retryNumber: 0, parentAttemptId: null })
    expect(ledger.outcomes).toHaveLength(1)
    expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'timed_out', errorCode: 'PROVIDER_TIMEOUT', usageQuality: 'unknown' })
    expect(budget.reserve).toHaveBeenCalledTimes(1)
    expect(budget.retainUnknownLiability).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID, attemptId: ledger.starts[0].attemptId, reasonCode: 'provider_delivery_unknown',
    }))
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
    expect(budget.settleActual).not.toHaveBeenCalled()
  })

  it('never falls back on a cancellation', async () => {
    const ledger = new TestLedger()
    const fetchProvider = vi.fn(async () => {
      throw new ProviderCallError('PROVIDER_CANCELLED', 'cancelled by the user')
    })
    const { failover, onFailover } = plan()
    const client = dispatcher({ ledger, fetchProvider, attemptIds: [...ATTEMPT_IDS] })

    await expect(
      client.call({ ...request({ provider_attempt_idempotency_key: 'logical_1' }), failover })
    ).rejects.toMatchObject({ code: 'PROVIDER_CANCELLED' })

    expect(fetchProvider).toHaveBeenCalledTimes(1)
    expect(onFailover).not.toHaveBeenCalled()
    expect(failover.buildRequest).not.toHaveBeenCalled()
  })

  it('never falls back when the model’s own output failed validation, or on a budget refusal', async () => {
    for (const code of [
      'PROVIDER_RESPONSE_INVALID',
      'PROVIDER_DELIVERY_UNKNOWN',
      'PROVIDER_ATTEMPT_DUPLICATE',
      'PROVIDER_TRANSPORT_NOT_STARTED',
      // A dropped socket is rethrown carrying the socket's own code, never
      // 'PROVIDER_DELIVERY_UNKNOWN'. These may already have been delivered and
      // billed, so they must stay put even though nothing names them.
      'ECONNRESET',
      'EPIPE',
      'UND_ERR_SOCKET',
      // The request was sent and billed; only the response was refused.
      'PROVIDER_EGRESS_RESPONSE_TOO_LARGE',
      'AI_BUDGET_RESERVATION_FAILED',
    ]) {
      const ledger = new TestLedger()
      const fetchProvider = vi.fn(async () => {
        throw new ProviderCallError(code, 'refused')
      })
      const { failover, onFailover } = plan()
      const client = dispatcher({ ledger, fetchProvider, attemptIds: [...ATTEMPT_IDS] })

      await expect(
        client.call({ ...request({ provider_attempt_idempotency_key: 'logical_1' }), failover })
      ).rejects.toMatchObject({ code })
      expect(onFailover, `${code} must not fail over`).not.toHaveBeenCalled()
    }
  })

  it('still names the primary failure when the fallback cannot even be built', async () => {
    const ledger = new TestLedger()
    const fetchProvider = vi.fn(async () => new Response('nope', { status: 402 }))
    const failover = {
      fallbackModel: 'qwen3.8-max',
      buildRequest: vi.fn(() => {
        throw new Error('z.ai adapter is disabled')
      }),
      onFailover: vi.fn(),
    }
    const client = dispatcher({ ledger, fetchProvider, attemptIds: [...ATTEMPT_IDS] })

    const error = (await client
      .call({ ...request({ provider_attempt_idempotency_key: 'logical_1' }), failover })
      .catch((caught: unknown) => caught)) as Error & { code?: string }

    expect(error.code).toBe('PROVIDER_FAILOVER_EXHAUSTED')
    // Both halves are named: the failure it was meant to rescue, and why it could not.
    expect(error.message).toContain('gpt-4.1')
    expect(error.message).toContain('PROVIDER_HTTP_ERROR')
    expect(error.message).toContain('qwen3.8-max')
    expect(error.message).toContain('adapter is disabled')
    // Only the primary was ever attempted.
    expect(ledger.starts).toHaveLength(1)
  })

  it('still fails over when the progress notice cannot be written', async () => {
    const ledger = new TestLedger()
    let calls = 0
    const fetchProvider = vi.fn(async () => {
      calls += 1
      if (calls === 1) return new Response('nope', { status: 402 })
      return answer('the fallback answer')
    })
    const failover = {
      fallbackModel: 'qwen3.8-max',
      buildRequest: vi.fn(() => fallbackRequest()),
      onFailover: vi.fn(async () => {
        throw new Error('pending-event write failed')
      }),
    }
    const client = dispatcher({ ledger, fetchProvider, attemptIds: [...ATTEMPT_IDS] })

    // Observability failing must not cost the turn its second chance.
    const result = await client.call({
      ...request({ provider_attempt_idempotency_key: 'logical_1' }),
      failover,
    })

    expect(responseContent(result)).toBe('the fallback answer')
    expect(failover.onFailover).toHaveBeenCalledTimes(1)
  })

  it('fails over when the primary has no usable credential, without any attempt row', async () => {
    const ledger = new TestLedger()
    let calls = 0
    const fetchProvider = vi.fn(async () => {
      calls += 1
      return answer('the fallback answer')
    })
    const { failover, onFailover } = plan()
    // The primary's credential is missing; the fallback's is not. This is the only
    // eligible branch that is not a ProviderCallError.
    let resolved = 0
    const client = new ProviderClientDispatcher({
      ledger,
      credentialResolver: {
        resolveCredentialForModel: vi.fn(async () => {
          resolved += 1
          if (resolved === 1) {
            throw new AIModelRuntimeConfigurationError(
              'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING',
              'No active tenant qwen provider credential configured.',
              'gpt-4.1',
              'qwen'
            )
          }
          return { ...runtime(), model: 'qwen3.8-max', provider_name: 'qwen' }
        }),
      },
      egressPolicyResolver: { resolveForTenant: vi.fn(async () => null) },
      fetchProvider,
      newAttemptId: () => ATTEMPT_IDS[calls] || ATTEMPT_IDS[0],
      now: () => new Date('2026-07-17T10:00:00.000Z'),
      budget: fakeBudget(),
      capacityAdmission: unlimitedCapacity(),
    })

    const result = await client.call({
      ...request({ provider_attempt_idempotency_key: 'logical_1' }),
      failover,
    })

    expect(responseContent(result)).toBe('the fallback answer')
    expect(onFailover).toHaveBeenCalledTimes(1)
    expect(onFailover).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING', httpStatus: null })
    )
    // Credential resolution happens before the attempt row, so the primary never
    // produced one and only the fallback is accounted for.
    expect(ledger.starts).toHaveLength(1)
  })

  it('fails over on a 5xx only after the retry is spent', async () => {
    const ledger = new TestLedger()
    let calls = 0
    const fetchProvider = vi.fn(async () => {
      calls += 1
      if (calls <= 2) return new Response('upstream exploded', { status: 503 })
      return answer('the fallback answer')
    })
    const { failover, onFailover } = plan()
    const client = dispatcher({ ledger, fetchProvider, attemptIds: [...ATTEMPT_IDS] })

    const result = await client.call({
      ...request({ provider_attempt_idempotency_key: 'logical_1' }),
      failover,
    })

    expect(responseContent(result)).toBe('the fallback answer')
    // Primary, its one automatic retry, then the fallback — in that order.
    expect(fetchProvider).toHaveBeenCalledTimes(3)
    expect(onFailover).toHaveBeenCalledTimes(1)
    expect(ledger.starts.map((start) => start.idempotencyKey)).toEqual([
      'logical_1',
      'logical_1.auto_retry.1',
      'logical_1.fallback.2',
    ])
  })

  it('keeps a budget denial on the fallback reachable through the cause chain', async () => {
    const ledger = new TestLedger()
    const fetchProvider = vi.fn(async () => new Response('nope', { status: 402 }))
    const budgetDenial = new ProviderCallError('AI_BUDGET_RESERVATION_FAILED', 'over budget')
    const failover = {
      fallbackModel: 'qwen3.8-max',
      buildRequest: vi.fn(() => {
        throw budgetDenial
      }),
      onFailover: vi.fn(),
    }
    const client = dispatcher({ ledger, fetchProvider, attemptIds: [...ATTEMPT_IDS] })

    const error = (await client
      .call({ ...request({ provider_attempt_idempotency_key: 'logical_1' }), failover })
      .catch((caught: unknown) => caught)) as Error & { cause?: unknown }

    // Callers walk .cause to find a budget denial and turn it into a 429. Without
    // the cause link the combined error would mask it.
    expect(error.cause).toBe(budgetDenial)
  })

  it('does not build the fallback request when the primary succeeds', async () => {
    const ledger = new TestLedger()
    const fetchProvider = vi.fn(async () => answer('the primary answer'))
    const { failover, onFailover } = plan()
    const client = dispatcher({ ledger, fetchProvider, attemptIds: [...ATTEMPT_IDS] })

    const result = await client.call({
      ...request({ provider_attempt_idempotency_key: 'logical_1' }),
      failover,
    })

    expect(responseContent(result)).toBe('the primary answer')
    expect(failover.buildRequest).not.toHaveBeenCalled()
    expect(onFailover).not.toHaveBeenCalled()
  })
})

describe('providerCompletionTimeoutMs', () => {
  it('defaults to two minutes and honours only a positive finite override', () => {
    expect(providerCompletionTimeoutMs({})).toBe(120_000)
    expect(providerCompletionTimeoutMs({ SARA_PROVIDER_COMPLETION_TIMEOUT_MS: '45000' })).toBe(
      45_000
    )
    for (const raw of ['', 'soon', '0', '-1', 'NaN']) {
      expect(providerCompletionTimeoutMs({ SARA_PROVIDER_COMPLETION_TIMEOUT_MS: raw })).toBe(
        120_000
      )
    }
  })
})

function responseContent(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const output = (payload as { output?: Array<{ content?: string }> }).output
  return output?.[0]?.content ?? null
}

describe('Provider rejection budget release', () => {
  it.each([
    { status: 400, usage: undefined, release: true },
    { status: 422, usage: undefined, release: true },
    { status: 408, usage: undefined, release: false },
    { status: 400, usage: {}, release: false },
    { status: 400, usage: { input_tokens: 12, output_tokens: 1 }, release: false },
  ])('keeps usage and uncertain delivery while releasing a pre-generation rejection: %j', async ({ status, usage, release }) => {
    const ledger = new TestLedger(), budget = fakeBudget()
    const fetchProvider = vi.fn(async () => new Response(JSON.stringify({
      error: { code: 'invalid_request_error', message: 'TEST 4.17 S3 request rejected' },
      ...(usage === undefined ? {} : { usage }),
    }), { status }))
    await expect(dispatcher({ ledger, budget, fetchProvider }).call(request()))
      .rejects.toMatchObject({ code: 'PROVIDER_HTTP_ERROR', httpStatus: status })
    expect(budget.releaseNotDelivered).toHaveBeenCalledTimes(release ? 1 : 0)
    expect(budget.settleActual).toHaveBeenCalledTimes(release ? 0 : 1)
    expect(ledger.outcomes[0]).toMatchObject({ httpStatus: status, terminalStatus: 'failed', errorCode: 'PROVIDER_HTTP_ERROR' })
    if (release) expect(budget.releaseNotDelivered).toHaveBeenCalledWith(expect.objectContaining({
      proof: expect.objectContaining({ code: 'provider_error_no_usage' }),
    }))
  })
})

describe('native TypeSafe governed dispatch', () => {
  it.each([
    { errorType: 'max_tokens_exceeded', status: 400, usage: undefined, releases: true },
    { errorType: 'invalid_request', status: 400, usage: undefined, releases: true },
    { errorType: 'max_tokens_exceeded extra', status: 400, usage: undefined, releases: true },
    { errorType: 'max_tokens_exceeded', status: 422, usage: undefined, releases: true },
    { errorType: 'request_timeout', status: 408, usage: undefined, releases: false },
    { errorType: 'unauthorized', status: 401, usage: undefined, releases: true },
    { errorType: 'forbidden', status: 403, usage: undefined, releases: true },
    { errorType: 'max_tokens_exceeded', status: 400, usage: {}, releases: false },
    { errorType: 'max_tokens_exceeded', status: 400, usage: { input_tokens: 12, output_tokens: 0 }, releases: false },
  ])('releases Jev pre-generation rejection without usage while preserving uncertainty: %j', async ({ errorType, status, usage, releases }) => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const credential = { ...runtime(), provider: 'typesafe' as const, provider_name: 'typesafe',
      model: 'jev-latest', baseURL: 'https://api.typesafe.ai/v1' }
    const fetchProvider = vi.fn(async () => new Response(JSON.stringify({
      detail: { error_type: errorType }, ...(usage === undefined ? {} : { usage }),
    }), { status }))
    const client = dispatcher({ ledger, budget, fetchProvider,
      credentialResolver: { resolveCredentialForModel: vi.fn(async () => credential) } })
    const input = { ...request(), providerRequest: { provider: 'typesafe', protocol: 'typesafe_systemone',
      request: { model: 'jev-latest', state: 'TEST 4.17 S2', questions: { a: { type: 'noul', instructions: 'Classify?' } } },
      sanitized_request_summary: { question_count: 1 } },
      runtime_context: { ...request().runtime_context, runtime_key: 'email.index_classification' } }

    await expect(client.call(input)).rejects.toMatchObject({ code: 'PROVIDER_HTTP_ERROR', httpStatus: status })
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(ledger.outcomes).toHaveLength(1)
    expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'failed', httpStatus: status,
      errorCode: releases && status === 400 && errorType === 'max_tokens_exceeded'
        ? 'PROVIDER_CAPACITY_REJECTED_NO_USAGE' : 'PROVIDER_HTTP_ERROR' })
    expect(budget.releaseNotDelivered).toHaveBeenCalledTimes(releases ? 1 : 0)
    expect(budget.settleActual).toHaveBeenCalledTimes(releases ? 0 : 1)
    expect(budget.retainUnknownLiability).not.toHaveBeenCalled()
    if (releases) {
      expect(budget.releaseNotDelivered).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: TENANT_ID, attemptId: ledger.outcomes[0].attemptId,
        proof: expect.objectContaining({ code: status === 400 && errorType === 'max_tokens_exceeded'
          ? 'provider_capacity_rejection_no_usage' : 'provider_error_no_usage' }),
      }))
    }
  })
  it('records Jev HTTP status and native error_type with credential redaction', async () => {
    const ledger = new TestLedger()
    const credential = { ...runtime(), provider: 'typesafe' as const, provider_name: 'typesafe',
      model: 'jev-latest', baseURL: 'https://api.typesafe.ai/v1' }
    const fetchProvider = vi.fn(async () => new Response(JSON.stringify({
      detail: { error_type: `max_tokens_exceeded ${credential.apiKey}` },
    }), { status: 400 }))
    const client = dispatcher({ ledger, budget: fakeBudget(), fetchProvider,
      credentialResolver: { resolveCredentialForModel: vi.fn(async () => credential) } })
    const input = { ...request(), providerRequest: { provider: 'typesafe', protocol: 'typesafe_systemone',
      request: { model: 'jev-latest', state: 'repair', questions: { a: { type: 'noul', instructions: 'Repair?' } } },
      sanitized_request_summary: { question_count: 1 } },
      runtime_context: { ...request().runtime_context, runtime_key: 'canonical_agent.tool_intent_normalizer' } }
    await expect(client.call(input)).rejects.toMatchObject({ httpStatus: 400 })
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(ledger.outcomes[0]).toMatchObject({ httpStatus: 400,
      providerErrorMessage: 'HTTP 400: max_tokens_exceeded [redacted]' })
    expect(JSON.stringify(ledger.outcomes)).not.toContain(credential.apiKey)
  })
  it.each([100, 86_000])('retains all %s state characters and opts into native long context only when needed', async size => {
    const fetchProvider = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({
      model: 'jev-1.14.0', answers: { a: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 100, output_tokens: 1 },
    })))
    const resolveCredentialForModel = vi.fn(async () => ({ ...runtime(), provider: 'typesafe' as const,
      provider_name: 'typesafe', model: 'jev-latest', baseURL: 'https://api.typesafe.ai/v1' }))
    const client = dispatcher({ ledger: new TestLedger(), budget: fakeBudget(), fetchProvider,
      credentialResolver: { resolveCredentialForModel } })
    const input = { ...request(), providerRequest: { provider: 'typesafe', protocol: 'typesafe_systemone',
      request: { model: 'jev-latest', state: 'x'.repeat(size), questions: { a: { type: 'noul', instructions: 'Absence?' } } },
      sanitized_request_summary: { question_count: 1 } },
      runtime_context: { ...request().runtime_context, runtime_key: 'canonical_agent.tool_intent_normalizer' } }
    await client.call(input)
    expect(fetchProvider).toHaveBeenCalledOnce()
    const [url, init] = fetchProvider.mock.calls[0]
    expect(url).toBe('https://api.typesafe.ai/v1/systemone')
    expect(JSON.parse(String(init.body))).toEqual(input.providerRequest.request)
    expect(new Headers(init.headers).get('TypeSafe-Danger-Zone-Long-Context')).toBe(size > 32_000 ? 'true' : null)
  })
  it('reserves and logs the Jev normalizer estimate from serialized UTF-8 request and digit bytes', async () => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const fetchProvider = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({
      model: 'jev-latest',
      answers: { a: { type: 'noul', noul: 0.9 } },
      usage: { input_tokens: 8_184, output_tokens: 1 },
    })))
    const credential = { ...runtime(), provider: 'typesafe' as const, provider_name: 'typesafe',
      model: 'jev-latest', baseURL: 'https://api.typesafe.ai/v1' }
    const client = dispatcher({ ledger, budget, fetchProvider,
      credentialResolver: { resolveCredentialForModel: vi.fn(async () => credential) } })
    const nativeRequest = {
      model: 'jev-latest',
      // Each repeat contributes seven bytes of decimal digits across three code points.
      state: '7١𝟠'.repeat(152) + '8888',
      questions: { a: { type: 'noul', instructions: 'Classify?' } },
    }
    nativeRequest.state += 'x'.repeat(62_080 - Buffer.byteLength(JSON.stringify(nativeRequest), 'utf8'))
    const baseRequest = request({ workload: 'chat.tool_intent_normalizer' })
    const input = {
      ...baseRequest,
      providerRequest: {
        provider: 'typesafe', protocol: 'typesafe_systemone',
        request: nativeRequest, sanitized_request_summary: { question_count: 1 },
      },
      runtime_context: { ...baseRequest.runtime_context, runtime_key: 'canonical_agent.tool_intent_normalizer' },
    }
    const shapePrefix = '[ai-budget] jev normalizer request shape '
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    try {
      await client.call(input)

      expect(fetchProvider).toHaveBeenCalledOnce()
      const requestBody = String(fetchProvider.mock.calls[0][1].body)
      expect(requestBody).toBe(JSON.stringify(nativeRequest))
      expect(Buffer.byteLength(requestBody, 'utf8')).toBe(62_080)
      expect(budget.reserve).toHaveBeenCalledOnce()
      expect(budget.reserve).toHaveBeenCalledWith(expect.objectContaining({
        attemptId: ledger.starts[0].attemptId,
        estimate: { sku: 'usage_total', unit: 'token', quantity: 24_198n, complete: true },
      }))
      const shapeLines = info.mock.calls.map(([message]) => String(message))
        .filter(message => message.startsWith(shapePrefix))
      expect(shapeLines).toHaveLength(1)
      expect(JSON.parse(shapeLines[0].slice(shapePrefix.length))).toMatchObject({
        attempt_id: ledger.starts[0].attemptId,
        request_bytes: 62_080,
        digit_bytes: 1_068,
        estimate_quantity: '24198',
      })
    } finally {
      info.mockRestore()
    }
  })

  it.each(['canonical_agent.tool_intent_normalizer','lagebild.hint_judgment'])('retains fixed endpoint, tenant credential, per-question budget and usage for %s', async (runtimeKey) => {
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const fetchProvider = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ model: 'jev-1.13.0', answers: { a: { type: 'noul', noul: 0.9 }, b: { type: 'noul', noul: 0.1 } }, usage: { input_tokens: 296, output_tokens: 20 } })))
    const resolveCredentialForModel = vi.fn(async () => ({ ...runtime(), provider: 'typesafe' as const, provider_name: 'typesafe', model: 'jev-latest', baseURL: 'https://api.typesafe.ai/v1' }))
    const client = dispatcher({ ledger, budget, fetchProvider, credentialResolver: { resolveCredentialForModel } })
    const input = { ...request(), providerRequest: { provider: 'typesafe', protocol: 'typesafe_systemone', request: { model: 'jev-latest', state: 'whole state', questions: { a: { type: 'noul', instructions: 'First?' }, b: { type: 'noul', instructions: 'Second?' } } }, sanitized_request_summary: { question_count: 2 } }, runtime_context: { ...request().runtime_context, runtime_key: runtimeKey } }
    const raw = await client.call(input)
    expect(raw).toMatchObject({ model: 'jev-1.13.0', usage: { input_tokens: 296, output_tokens: 20 } })
    expect(resolveCredentialForModel).toHaveBeenCalledWith(expect.objectContaining({ nativeIntentEvaluation: true, runtimeKey, tenantId: TENANT_ID, userId: USER_ID }))
    expect(fetchProvider.mock.calls[0][0]).toBe('https://api.typesafe.ai/v1/systemone')
    expect(JSON.parse(String(fetchProvider.mock.calls[0][1].body))).toEqual(input.providerRequest.request)
    expect(budget.reserve).toHaveBeenCalledTimes(1)
    expect(budget.reserve).toHaveBeenCalledWith(expect.objectContaining({ estimate: expect.objectContaining({ quantity: conservativeTextTokenReservation(JSON.stringify(input.providerRequest.request), 0).quantity! * 2n }) }))
    expect(ledger.starts).toHaveLength(1)
    expect(ledger.outcomes).toHaveLength(1)
    expect(budget.settleActual).toHaveBeenCalledTimes(1)
    const denied = { ...input, runtime_context: { ...input.runtime_context, runtime_key: 'canonical_agent.chat' } }
    await expect(client.call(denied)).rejects.toThrow()
    expect(resolveCredentialForModel).toHaveBeenCalledTimes(1)
    expect(fetchProvider).toHaveBeenCalledTimes(1)
  })
})


describe('Token Plan provider binding containment', () => {
  const baseURL='https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'
  const planRequest=()=>({...request(),providerRequest:{provider:'tokenplan',protocol:'openai_chat_completions',request:{model:'deepseek-v4-pro',messages:[{role:'user',content:'Fictional fixture'}]},sanitized_request_summary:{}}})
  it('retains the missing price reason for a selected model with an incomplete estimate', async () => {
    const selection = buildChatModelSelection({
      credentialId: CREDENTIAL_ID,
      provider: 'tokenplan',
      protocol: 'openai_chat_completions',
      nativeModel: 'qwen4-max',
    })
    const request = planRequest()
    const input = {
      ...request,
      providerRequest: {
        ...request.providerRequest,
        selection_model: selection.selectionModel,
        request: { ...request.providerRequest.request, model: selection.nativeModel },
      },
    }
    const ledger = new TestLedger()
    const budget = fakeBudget()
    const decision = unknownDailyBudgetDecision()
    vi.mocked(budget.reserve).mockResolvedValue({ ...decision, quality: 'partial' })
    const fetchProvider = vi.fn(async () => new Response('{}'))
    const client = dispatcher({
      ledger, budget, fetchProvider,
      budgetRequired: () => true,
      runtimeIdentity: () => ({ runtimeEnvironment: 'demo', processName: 'sara-core-demo' }),
      credentialResolver: {
        resolveCredentialForModel: vi.fn(async () => ({
          ...runtime(), provider_name: selection.provider, model: selection.nativeModel, baseURL,
          selection_model: selection.selectionModel, catalogPricingKnown: false,
        })),
      },
    })

    const outcome = client.call(input)
    await expect(outcome).rejects.toMatchObject({
      code: 'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED',
      budgetCoverageReason: 'price_unavailable',
    })
    expect(await outcome.catch((error) => classifyProviderFailure(error))).toMatchObject({
      reason: 'price_unavailable',
    })
    expect(budget.reserve).toHaveBeenCalledWith(expect.objectContaining({
      estimate: expect.objectContaining({ complete: false }),
    }))
    expect(fetchProvider).not.toHaveBeenCalled()
  })

  it('resolves the subscription selection while accounting and sending the exact native id', async () => {
    const ledger=new TestLedger(), fetchProvider=vi.fn(async()=>new Response(JSON.stringify({model:'deepseek-v4-pro',choices:[{finish_reason:'stop',message:{content:'Fixture answer'}}],usage:{prompt_tokens:3,completion_tokens:1,total_tokens:4}})))
    const resolveCredentialForModel=vi.fn(async()=>({...runtime(),provider_name:'tokenplan',model:'tokenplan/deepseek-v4-pro',baseURL}))
    await dispatcher({ledger,fetchProvider,credentialResolver:{resolveCredentialForModel}}).call(planRequest())
    expect(resolveCredentialForModel).toHaveBeenCalledWith(expect.objectContaining({tenantId:TENANT_ID,model:'tokenplan/deepseek-v4-pro'}))
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(fetchProvider.mock.calls[0]?.[0]).toBe(baseURL+'/chat/completions')
    expect(ledger.starts[0]).toMatchObject({resolvedProvider:'tokenplan',requestedModel:'tokenplan/deepseek-v4-pro',resolvedModel:'deepseek-v4-pro',tenantId:TENANT_ID,credentialId:CREDENTIAL_ID})
  })
  it('refuses paid endpoints, foreign tenants, wrong providers and mismatched wire ids before egress or accounting', async () => {
    for (const override of [
      {baseURL:'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'},
      {baseURL:'https://api.deepseek.com/v1'}, {baseURL:baseURL+'/different-path'},
      {tenant_id:'foreign-tenant'}, {provider_name:'deepseek'}, {model:'deepseek-v4-pro'},
    ]) {
      const ledger=new TestLedger(),fetchProvider=vi.fn(async()=>new Response('{}')),budget=fakeBudget()
      const client=dispatcher({ledger,fetchProvider,budget,credentialResolver:{resolveCredentialForModel:vi.fn(async()=>({...runtime(),provider_name:'tokenplan',model:'tokenplan/deepseek-v4-pro',baseURL,...override}))}})
      await expect(client.call(planRequest())).rejects.toMatchObject({code:'PROVIDER_MODEL_BINDING_MISMATCH'})
      expect(fetchProvider).not.toHaveBeenCalled();expect(budget.reserve).not.toHaveBeenCalled();expect(ledger.starts).toHaveLength(0)
    }
    const fetchProvider=vi.fn(async()=>new Response('{}'))
    const client=dispatcher({ledger:new TestLedger(),fetchProvider,credentialResolver:{resolveCredentialForModel:vi.fn(async()=>({...runtime(),provider_name:'tokenplan',model:'tokenplan/deepseek-v4-pro',baseURL}))}})
    for (const model of ['tokenplan/deepseek-v4-pro', 'unissued-model', 'tokenplan/../../paid-model']) {
      const wrong=planRequest();wrong.providerRequest.request.model=model
      await expect(client.call(wrong)).rejects.toMatchObject({code:'PROVIDER_MODEL_BINDING_MISMATCH'})
    }
    expect(fetchProvider).not.toHaveBeenCalled()
  })
})


describe('canonical Chat visible stream recovery', () => {
  const ids = () => ['018f08d8-4c8f-7ff0-a33c-3e697eb752c8',
    '018f08d8-4c8f-7ff0-a33c-3e697eb752c9', '018f08d8-4c8f-7ff0-a33c-3e697eb752ca']
  const interrupted = () => eventResponse(sseEvent({ content: 'Already visible' }) + sseUsage)
  const complete = () => eventResponse(sseEvent({ content: 'Already visible, now finished.' }) + sseEvent({}, 'stop') + sseUsage + sseDone)
  const inspectionError = {
    code: 'data_inspection_failed',
    type: 'data_inspection_failed',
    message: 'Output data may contain inappropriate content.',
  }
  const inspectedStream = () => eventResponse(
    sseEvent({ content: 'Already visible' }) + `data: ${JSON.stringify({ error: inspectionError })}\n\n`
  )
  function admitted() {
    const delivered: unknown[] = []
    const input = streamInput(delta => { if (delta.type !== 'start') delivered.push(delta); return delta.type !== 'start' })
    input.runtime_context.metadata.provider_attempt_idempotency_key = 'logical_1'
    const recovery = { prepare: vi.fn(async () => ({ prefix: 'Already visible', providerRequest: input.providerRequest })),
      beforeAttempt: vi.fn(async () => undefined), validate: vi.fn(async (_payload: unknown) => undefined) }
    return { input: { ...input, visibleReplyRecovery: recovery }, recovery, delivered }
  }

  function sizeLimited(text: string) {
    let chunk = 0
    return new Response(new ReadableStream<Uint8Array>({ pull(controller) {
      if (chunk++ === 0 && text) controller.enqueue(new TextEncoder().encode(sseEvent({ content: text })))
      else controller.error(new ProviderEgressError('response exceeds size limit', 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE'))
    } }), { headers: { 'content-type': 'text/event-stream' } })
  }
  const compactAnswer = () => new Response(JSON.stringify({ model: 'gpt-4.1', choices: [{ index: 0,
    message: { role: 'assistant', content: 'Already visible, now finished.' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 33, completion_tokens: 17, total_tokens: 50 } }))

  it.each([false, true])('stops a size-limited Chat stream without a second generation, public=%s', async publicText => {
    const { input, recovery, delivered } = admitted(), ledger = new TestLedger(), budget = fakeBudget()
    const original = structuredClone(input.providerRequest.request)
    const fetchProvider = vi.fn().mockResolvedValueOnce(sizeLimited(publicText ? 'Already visible' : ''))
      .mockResolvedValueOnce(compactAnswer())
    const failover = { fallbackModel: 'qwen3.8-max', buildRequest: vi.fn(async () => input.providerRequest) }
    const call = dispatcher({ ledger, budget, fetchProvider, attemptIds: ids() }).call({ ...input, failover })
    await expect(call).rejects.toMatchObject(publicText
      ? { name: 'ProviderVisiblePartialRecoveryError', partialText: 'Already visible' }
      : { code: 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE' })
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(JSON.parse(String(fetchProvider.mock.calls[0][1].body))).toEqual(original)
    expect(input.providerRequest.request).toEqual(original)
    expect(fetchProvider.mock.calls[0][2]?.streamResponse).toBe(true)
    expect(fetchProvider.mock.calls[0][2]?.maxBytes).toBe(32 * 1024 * 1024)
    expect(ledger.starts.map(start => start.idempotencyKey)).toEqual(['logical_1'])
    expect(ledger.outcomes[0]).toMatchObject({ errorCode: 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE', streamCompleted: false })
    expect(budget.retainUnknownLiability).toHaveBeenCalledWith(expect.objectContaining({ attemptId: ledger.starts[0].attemptId }))
    expect(budget.reserve).toHaveBeenCalledOnce()
    expect(budget.settleActual).not.toHaveBeenCalled()
    expect(failover.buildRequest).not.toHaveBeenCalled()
    expect(recovery.beforeAttempt).not.toHaveBeenCalled()
    expect(recovery.prepare).toHaveBeenCalledTimes(publicText ? 1 : 0)
    expect(recovery.validate).not.toHaveBeenCalled()
    expect(delivered).toEqual(publicText ? [{ type: 'content', text: 'Already visible' }] : [])
  })

  it('uses the tenant MAIN limit but leaves other workloads on the shared transport default', async () => {
    for (const main of [true, false]) {
      const { input } = admitted(), ledger = new TestLedger()
      if (!main) input.runtime_context.runtime_key = 'canonical_agent.task'
      const fetchProvider = vi.fn(async (_url: string, _init: RequestInit, _options?: ProviderFetchOptions) => complete())
      const resolveCredentialForModel = vi.fn(async () => ({ ...runtime(), mainModelResponseMaxBytes: 64 * 1024 * 1024 }))
      await dispatcher({ ledger, fetchProvider, credentialResolver: { resolveCredentialForModel } }).call(input)
      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(fetchProvider.mock.calls[0]?.[2]?.maxBytes).toBe(main ? 64 * 1024 * 1024 : undefined)
    }
  })

  it('does not add a third attempt after the automatic retry budget was already consumed', async () => {
    const { input, recovery } = admitted(), ledger = new TestLedger()
    const fetchProvider = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 503 }))
      .mockResolvedValueOnce(sizeLimited(''))
    await expect(dispatcher({ ledger, fetchProvider, attemptIds: ids() }).call(input))
      .rejects.toMatchObject({ code: 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE' })
    expect(fetchProvider).toHaveBeenCalledTimes(2)
    expect(recovery.prepare).not.toHaveBeenCalled()
    expect(ledger.starts).toHaveLength(2)
  })

  it('never sends a changed provider, model or thinking request after a size failure', async () => {
    for (const field of ['provider', 'model', 'thinking'] as const) {
      const { input, recovery } = admitted(), ledger = new TestLedger()
      recovery.prepare.mockResolvedValue({ prefix: 'Already visible', providerRequest: {
        ...input.providerRequest,
        ...(field === 'provider' ? { provider: 'different-provider' } : {}),
        request: { ...input.providerRequest.request, ...(field === 'model' ? { model: 'different-model' } : {}),
          ...(field === 'thinking' ? { thinking: { type: 'disabled' } } : {}) },
      } })
      const fetchProvider = vi.fn(async () => sizeLimited('Already visible'))
      await expect(dispatcher({ ledger, fetchProvider, attemptIds: ids() }).call(input))
        .rejects.toMatchObject({ name: 'ProviderVisiblePartialRecoveryError', partialText: 'Already visible' })
      expect(fetchProvider).toHaveBeenCalledOnce()
    }
  })

  it('does not compact-retry a cancelled or unadmitted size-limited stream', async () => {
    for (const kind of ['cancelled', 'task', 'no_owner', 'callback'] as const) {
      const { input, recovery } = admitted(), ledger = new TestLedger(), controller = new AbortController()
      const call = { ...input, signal: controller.signal,
        ...(kind === 'no_owner' ? { visibleReplyRecovery: undefined } : {}),
        ...(kind === 'callback' ? { onResponseReady: async () => undefined } : {}) }
      if (kind === 'task') call.runtime_context.runtime_key = 'canonical_agent.task'
      const fetchProvider = vi.fn(async () => {
        if (kind === 'cancelled') controller.abort(new Error('cancelled'))
        return sizeLimited('')
      })
      await expect(dispatcher({ ledger, fetchProvider, attemptIds: ids() }).call(call)).rejects.toBeDefined()
      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(recovery.prepare).not.toHaveBeenCalled()
    }
  })

  it('retries exactly once with a separate linked attempt and buffers the recovery against duplicate text', async () => {
    const { input, recovery, delivered } = admitted(), ledger = new TestLedger()
    const fetchProvider = vi.fn().mockResolvedValueOnce(interrupted()).mockResolvedValueOnce(complete())
    await expect(dispatcher({ ledger, fetchProvider, attemptIds: ids() }).call(input)).resolves.toHaveProperty('choices')
    expect(fetchProvider).toHaveBeenCalledTimes(2)
    expect(ledger.starts.map(start => start.idempotencyKey)).toEqual(['logical_1', 'logical_1.auto_retry.1'])
    expect(ledger.starts[1].parentAttemptId).toBe(ledger.starts[0].attemptId)
    expect(ledger.outcomes[0]).toMatchObject({ streamCompleted: false, terminalStatus: 'unknown' })
    expect(ledger.outcomes[1]).toMatchObject({ streamCompleted: true, terminalStatus: 'succeeded' })
    expect(delivered).toEqual([{ type: 'content', text: 'Already visible' }])
    expect(recovery.prepare).toHaveBeenCalledOnce()
    expect(recovery.validate).toHaveBeenCalledOnce()
  })

  it('recovers an event cut off mid-JSON at EOF without treating complete malformed frames as transport', async () => {
    const { input, recovery } = admitted(), ledger = new TestLedger()
    const fetchProvider = vi.fn().mockResolvedValueOnce(eventResponse(sseEvent({ content: 'Already visible' }) + 'data: {"choices":['))
      .mockResolvedValueOnce(complete())
    await dispatcher({ ledger, fetchProvider, attemptIds: ids() }).call(input)
    expect(fetchProvider).toHaveBeenCalledTimes(2)
    expect(recovery.validate).toHaveBeenCalledOnce()
  })

  it('uses the announced configured fallback once after the single interrupted recovery attempt', async () => {
    const { input, recovery, delivered } = admitted(), ledger = new TestLedger()
    const announce = vi.fn(async () => undefined)
    const fetchProvider = vi.fn().mockResolvedValueOnce(interrupted()).mockResolvedValueOnce(interrupted()).mockResolvedValueOnce(complete())
    await dispatcher({ ledger, fetchProvider, attemptIds: ids() }).call({ ...input,
      failover: { fallbackModel: 'qwen3.8-flash', buildRequest: async () => input.providerRequest, onFailover: announce } })
    expect(fetchProvider).toHaveBeenCalledTimes(3)
    expect(ledger.starts.map(start => start.idempotencyKey)).toEqual(['logical_1', 'logical_1.auto_retry.1', 'logical_1.fallback.2'])
    expect(announce).toHaveBeenCalledWith(expect.objectContaining({ fallbackModel: 'qwen3.8-flash', reason: 'PROVIDER_STREAM_INTERRUPTED', httpStatus: null }))
    expect(recovery.validate).toHaveBeenCalledOnce()
    expect(delivered).toHaveLength(1)
  })

  it('continues the inspected stream on the announced fallback with the visible prefix', async () => {
    const { input, recovery, delivered } = admitted()
    const ledger = new TestLedger()
    const onFailover = vi.fn()
    const fetchProvider = vi.fn().mockResolvedValueOnce(inspectedStream()).mockResolvedValueOnce(complete())

    await dispatcher({ ledger, fetchProvider, attemptIds: ids() }).call({
      ...input,
      failover: { fallbackModel: 'qwen3.8-flash', buildRequest: async () => input.providerRequest, onFailover },
    })

    expect(fetchProvider).toHaveBeenCalledTimes(2)
    expect(ledger.starts.map(start => start.idempotencyKey)).toEqual(['logical_1', 'logical_1.fallback.1'])
    expect(ledger.starts[1].parentAttemptId).toBe(ledger.starts[0].attemptId)
    expect(onFailover).toHaveBeenCalledOnce()
    expect(onFailover).toHaveBeenCalledWith(expect.objectContaining({
      fallbackModel: 'qwen3.8-flash', reason: 'PROVIDER_CONTENT_INSPECTION',
    }))
    expect(recovery.validate).toHaveBeenCalledOnce()
    expect(recovery.validate).toHaveBeenCalledWith(expect.objectContaining({
      choices: [expect.objectContaining({ message: expect.objectContaining({ content: 'Already visible, now finished.' }) })],
    }))
    expect(delivered).toEqual([{ type: 'content', text: 'Already visible' }])
    expect(ledger.outcomes[0]).toMatchObject({
      errorCode: 'PROVIDER_RESPONSE_INVALID',
      providerErrorCode: 'data_inspection_failed',
      providerErrorMessage: inspectionError.message,
    })
  })

  it('repeats an inspected SSE abort once on the same provider and keeps the inspection reason when the alternate route is refused', async () => {
    const input = streamInput(() => false)
    const aborted = () => eventResponse(`data: ${JSON.stringify({ error: inspectionError })}\n\n`)
    const fetchProvider = vi.fn(async () => aborted())
    const billingMemory: ProviderBillingMemory = {
      admit: vi.fn(async (_tenantId: string, provider: string) => ({
        rejection: provider === 'qwen' ? { httpStatus: 402 as const, errorStatus: null } : null,
        probeToken: null,
      })),
      inspect: vi.fn(async (_tenantId: string, provider: string) =>
        provider === 'qwen' ? { httpStatus: 402, errorStatus: null } : null),
      reject: vi.fn(async () => undefined), complete: vi.fn(async () => undefined), renew: vi.fn(async () => undefined),
    }
    const buildRequest = vi.fn(async () => {
      const fallback = streamInput().providerRequest
      return { ...fallback, provider: 'qwen', request: { ...fallback.request, model: 'qwen3.8-flash' } }
    })
    const ledger = new TestLedger()

    await expect(dispatcher({ ledger, fetchProvider, billingMemory, attemptIds: ids() }).call({
      ...input,
      failover: { fallbackModel: 'qwen3.8-flash', buildRequest },
    })).rejects.toMatchObject({
      code: 'PROVIDER_RESPONSE_INVALID',
      provider_failure: { provider: 'OpenAI', reason: 'data_inspection_failed' },
    })

    expect(fetchProvider).toHaveBeenCalledTimes(2)
    expect(ledger.starts.map(start => start.resolvedProvider)).toEqual(['openai', 'openai'])
    expect(ledger.starts.map(start => start.retryNumber)).toEqual([0, 1])
    // The alternate route is remembered as refused; it is never entered, so its own reason
    // cannot replace the primary one.
    expect(buildRequest).toHaveBeenCalledOnce()
    expect(ledger.starts).toHaveLength(2)
  })

  it('names the primary inspection reason when the sendable fallback also fails', async () => {
    const input = streamInput(() => false)
    const aborted = () => eventResponse(`data: ${JSON.stringify({ error: inspectionError })}\n\n`)
    const fetchProvider = vi.fn()
      .mockResolvedValueOnce(aborted())
      .mockResolvedValueOnce(aborted())
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 503 }))
    const buildRequest = async () => {
      const fallback = streamInput().providerRequest
      return { ...fallback, provider: 'qwen', request: { ...fallback.request, model: 'qwen3.8-flash' } }
    }
    const ledger = new TestLedger()

    await expect(dispatcher({ ledger, fetchProvider, attemptIds: ids() }).call({
      ...input,
      failover: { fallbackModel: 'qwen3.8-flash', buildRequest },
    })).rejects.toMatchObject({
      code: 'PROVIDER_FAILOVER_EXHAUSTED',
      provider_failure: { provider: 'OpenAI', reason: 'data_inspection_failed' },
    })

    expect(ledger.starts.map(start => start.resolvedProvider)).toEqual(['openai', 'openai', 'qwen'])
  })

  it('retains the exact visible prefix after inspection when no fallback is configured', async () => {
    const { input } = admitted()
    const fetchProvider = vi.fn(async () => inspectedStream())

    await expect(dispatcher({ ledger: new TestLedger(), fetchProvider, attemptIds: ids() }).call(input))
      .rejects.toMatchObject({ name: 'ProviderVisiblePartialRecoveryError', partialText: 'Already visible' })

    expect(fetchProvider).toHaveBeenCalledOnce()
  })

  it('announces the configured fallback after HTTP 400 content inspection before any visible text', async () => {
    const { input } = admitted()
    const ledger = new TestLedger()
    const onFailover = vi.fn()
    const fetchProvider = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: inspectionError }), { status: 400 }))
      .mockResolvedValueOnce(complete())

    await expect(dispatcher({ ledger, fetchProvider, attemptIds: ids() }).call({
      ...input,
      failover: { fallbackModel: 'qwen3.8-flash', buildRequest: async () => input.providerRequest, onFailover },
    })).resolves.toHaveProperty('choices')

    expect(fetchProvider).toHaveBeenCalledTimes(2)
    expect(ledger.starts.map(start => start.idempotencyKey)).toEqual(['logical_1', 'logical_1.fallback.1'])
    expect(onFailover).toHaveBeenCalledOnce()
    expect(onFailover).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'PROVIDER_CONTENT_INSPECTION', httpStatus: 400,
    }))
  })

  it('keeps other stream error events outside visible reply recovery and redacts their provider detail', async () => {
    const { input, recovery } = admitted()
    const ledger = new TestLedger()
    const fetchProvider = vi.fn(async () => eventResponse(sseEvent({ content: 'Already visible' }) +
      `data: ${JSON.stringify({ error: { code: 'internal_error', message: `Failed for ${runtime().apiKey}.` } })}\n\n`))
    const buildRequest = vi.fn(async () => input.providerRequest)

    await expect(dispatcher({ ledger, fetchProvider, attemptIds: ids() }).call({
      ...input, failover: { fallbackModel: 'qwen3.8-flash', buildRequest },
    })).rejects.toMatchObject({ name: 'ProviderVisiblePartialError', cause: {
      code: 'PROVIDER_RESPONSE_INVALID',
      providerDetail: { errorStatus: 'internal_error', message: 'Failed for [redacted].', retryAfterMs: null },
    } })

    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(buildRequest).not.toHaveBeenCalled()
    expect(recovery.prepare).not.toHaveBeenCalled()
    expect(ledger.outcomes[0]).toMatchObject({ providerErrorMessage: 'Failed for [redacted].' })
  })

  it('returns the exact retained partial to the canonical writer when recovery and fallback both fail', async () => {
    const { input } = admitted(), ledger = new TestLedger()
    const fetchProvider = vi.fn(async () => interrupted())
    await expect(dispatcher({ ledger, fetchProvider, attemptIds: ids() }).call({ ...input,
      failover: { fallbackModel: 'qwen3.8-flash', buildRequest: async () => input.providerRequest } }))
      .rejects.toMatchObject({ name: 'ProviderVisiblePartialRecoveryError', partialText: 'Already visible' })
    expect(fetchProvider).toHaveBeenCalledTimes(3)
  })

  it('rejects a changed recovered prefix before tool execution and gives only the one fallback its chance', async () => {
    const { input, recovery } = admitted(), ledger = new TestLedger()
    recovery.validate.mockRejectedValueOnce(new Error('prefix changed'))
    const fetchProvider = vi.fn().mockResolvedValueOnce(interrupted()).mockResolvedValueOnce(complete()).mockResolvedValueOnce(complete())
    await dispatcher({ ledger, fetchProvider, attemptIds: ids() }).call({ ...input,
      failover: { fallbackModel: 'qwen3.8-flash', buildRequest: async () => input.providerRequest } })
    expect(fetchProvider).toHaveBeenCalledTimes(3)
    expect(recovery.validate).toHaveBeenCalledTimes(2)
  })

  it('keeps cancellation, accounting uncertainty and non-Chat calls outside stream recovery', async () => {
    for (const kind of ['cancel', 'accounting', 'non_chat'] as const) {
      const { input, recovery } = admitted(), ledger = new TestLedger()
      const stop = new Error('stopped')
      if (kind === 'cancel') recovery.beforeAttempt.mockRejectedValue(stop)
      if (kind === 'accounting') vi.spyOn(ledger, 'finish').mockRejectedValue(new ProviderCallError('PROVIDER_HTTP_ERROR', 'unknown receipt', 503))
      if (kind === 'non_chat') input.runtime_context.runtime_key = 'canonical_agent.task'
      const fetchProvider = vi.fn(async () => kind === 'accounting' ? complete() : interrupted())
      await expect(dispatcher({ ledger, fetchProvider, attemptIds: ids() }).call(input)).rejects.toBeInstanceOf(ProviderVisiblePartialError)
      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(recovery.validate).not.toHaveBeenCalled()
      if (kind !== 'cancel') expect(recovery.prepare).not.toHaveBeenCalled()
    }
  })
})


describe('server-owned speculative Utility cancellation', () => {
  it('releases only an attempt refused before its first transport', async () => {
    const ledger = new TestLedger(), budget = fakeBudget()
    const fetchProvider = vi.fn(async (_url: string, _init: RequestInit, options?: ProviderFetchOptions) => {
      options!.beforeTransport!()
      return new Response('{}')
    })
    await expect(dispatcher({ ledger, budget, fetchProvider }).call({ ...request(),
      beforeTransport: () => { throw new DOMException('Window closed', 'AbortError') },
    })).rejects.toMatchObject({ code: 'PROVIDER_CANCELLED_BEFORE_TRANSPORT' })
    expect(ledger.outcomes).toMatchObject([{ terminalStatus: 'cancelled' }])
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(budget.releaseNotDelivered).toHaveBeenCalledOnce()
    expect(budget.retainUnknownLiability).not.toHaveBeenCalled()
  })

  it('retains liability if a redirect is refused after the first transport', async () => {
    const ledger = new TestLedger(), budget = fakeBudget()
    let started = false
    const fetchProvider = vi.fn(async (_url: string, _init: RequestInit, options?: ProviderFetchOptions) => {
      options!.beforeTransport!()
      started = true
      options!.beforeTransport!()
      return new Response('{}')
    })
    await expect(dispatcher({ ledger, budget, fetchProvider }).call({ ...request(), beforeTransport: () => {
      if (started) throw new DOMException('Window closed', 'AbortError')
    } })).rejects.toThrow()
    expect(budget.releaseNotDelivered).not.toHaveBeenCalled()
    expect(budget.retainUnknownLiability).toHaveBeenCalledOnce()
  })

  it('creates no attempt or provider request when already aborted', async () => {
    const controller = new AbortController()
    const reason = Object.assign(new Error('superseded'), { code: 'PROVIDER_CANCELLED' })
    controller.abort(reason)
    const ledger = new TestLedger(), fetchProvider = vi.fn()
    await expect(dispatcher({ ledger, fetchProvider }).call({ ...request(), signal: controller.signal })).rejects.toBe(reason)
    expect(ledger.starts).toEqual([])
    expect(ledger.outcomes).toEqual([])
    expect(fetchProvider).not.toHaveBeenCalled()
  })

  it('aborts the protected fetch and records cancelled without retry or failover', async () => {
    const controller = new AbortController()
    const reason = Object.assign(new Error('superseded'), { code: 'PROVIDER_CANCELLED' })
    const ledger = new TestLedger()
    const fetchProvider = vi.fn(async (_url, init) => {
      expect(init.signal).toBe(controller.signal)
      controller.abort(reason)
      throw init.signal.reason
    })
    const buildRequest = vi.fn()
    await expect(dispatcher({ ledger, fetchProvider }).call({ ...request(), signal: controller.signal,
      failover: { fallbackModel: 'fallback', buildRequest } })).rejects.toMatchObject({ code: 'PROVIDER_CANCELLED' })
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(buildRequest).not.toHaveBeenCalled()
    expect(ledger.outcomes).toHaveLength(1)
    expect(ledger.outcomes[0]).toMatchObject({ terminalStatus: 'cancelled', errorCode: 'PROVIDER_CANCELLED' })
  })
})

describe('shared canonical request serialization', () => {
  const frozenRequest = (): Parameters<typeof serializeCanonicalProviderRequest>[0] => ({
    providerRequest: {
      provider: 'deepseek', protocol: 'deepseek_chat_completions',
      request: { model: 'deepseek-chat', messages: [
        { role: 'user', content: 'old' }, { role: 'user', content: 'new' },
      ], tools: [], system: 'policy' },
    },
    model: 'deepseek-chat',
    wire: {
      toolsJson: '[ ]', systemJson: ' "policy" ', model: 'deepseek-chat', protocol: 'deepseek_chat_completions',
      messagesJson: [{ segments: [' { "content": "old", "role": "user" } '], images: [] }],
    },
  })

  it('preserves exact frozen bytes across repeated read-only projections and real dispatch', async () => {
    const input = frozenRequest()
    const before = structuredClone(input)
    const freezeTools = vi.fn(async (value: string) => value)
    const persistPrefix = vi.fn(async () => undefined)
    const wire = { ...input.wire!, freezeTools, persistPrefix }
    const expected = '{"model":"deepseek-chat","messages":[ { "content": "old", "role": "user" } ,{"role":"user","content":"new"}],"tools":[ ],"system": "policy" }'
    const first = serializeCanonicalProviderRequest({ ...input, wire })
    expect(first.requestBody).toBe(expected)
    expect(serializeCanonicalProviderRequest({ ...input, wire }).requestBody).toBe(expected)
    expect(input).toEqual(before)
    expect(freezeTools).not.toHaveBeenCalled()
    expect(persistPrefix).not.toHaveBeenCalled()

    // The real dispatcher receives the same logical request and already frozen tape.
    const live: Parameters<ProviderClientDispatcher['call']>[0] = request()
    live.providerRequest.provider = 'deepseek'
    live.providerRequest.protocol = 'deepseek_chat_completions'
    live.providerRequest.request = input.providerRequest.request
    live.providerRequest.chatWire = wire
    const fetchProvider = vi.fn(async (_url: string, init: RequestInit) => {
      expect(persistPrefix).toHaveBeenCalledOnce()
      expect(init.body).toBe(expected)
      return new Response(JSON.stringify({ choices: [{ message: { content: 'answer' } }] }))
    })
    await dispatcher({ ledger: new TestLedger(), fetchProvider,
      credentialResolver: { resolveCredentialForModel: async () => ({ ...runtime(),
        provider_name: 'deepseek', model: 'deepseek-chat',
      }) },
    }).call(live)
    expect(fetchProvider).toHaveBeenCalledOnce()
    expect(freezeTools).not.toHaveBeenCalled()
    expect(persistPrefix).toHaveBeenCalledOnce()
  })

  it('keeps the Google wire alias separate from the canonical model', () => {
    const input = {
      providerRequest: { provider: 'google', protocol: 'openai_chat_completions',
        request: { model: 'models/gemini-test', messages: [{ role: 'user', content: 'question' }] } },
      model: 'models/gemini-test',
    }
    expect(serializeCanonicalProviderRequest(input).requestBody).toBe(
      '{"model":"gemini-test","messages":[{"role":"user","content":"question"}]}')
    expect(input.providerRequest.request.model).toBe('models/gemini-test')
  })

  it.each([
    ['changed message', 'CHAT_RAW_TAPE_PREFIX_CHANGED'],
    ['shortened tape', 'CHAT_RAW_TAPE_PREFIX_CHANGED'],
    ['changed system', 'CHAT_RAW_SYSTEM_CHANGED'],
    ['changed protocol', 'CHAT_RAW_TAPE_PROTOCOL_INCOMPATIBLE'],
  ])('refuses %s through the shared preview boundary', (change, code) => {
    const input = frozenRequest()
    if (change === 'changed message') input.providerRequest.request.messages = [{ role: 'user', content: 'replacement' }]
    if (change === 'shortened tape') input.providerRequest.request.messages = []
    if (change === 'changed system') input.providerRequest.request.system = 'different policy'
    if (change === 'changed protocol') input.wire = { ...input.wire!, protocol: 'openai_responses' }
    expect(() => serializeCanonicalProviderRequest(input)).toThrow(expect.objectContaining({ code }))
  })

  it('restores only the authorized frozen image version and refuses changed carriers', () => {
    const image = { assetId: 'asset-test', assetVersionId: 'version-test', mediaType: 'image/png', base64: 'eA==' }
    const message = { segments: ['{"image":"', '"}'], images: [{
      asset_id: image.assetId, asset_version_id: image.assetVersionId,
      base64_sha256: createHash('sha256').update(image.base64).digest('hex'),
    }] }
    expect(restoreWireMessage(message, { images: [image] })).toBe('{"image":"eA=="}')
    expect(() => restoreWireMessage(message, { images: [] })).toThrow('CHAT_RAW_IMAGE_VERSION_OR_ACCESS_CHANGED')
    expect(() => restoreWireMessage(message, { images: [{ ...image, base64: 'eQ==' }] }))
      .toThrow('CHAT_RAW_IMAGE_VERSION_OR_ACCESS_CHANGED')
    expect(() => restoreWireMessage({ ...message, segments: ['broken'] }, { images: [image] }))
      .toThrow('CHAT_RAW_TAPE_INVALID')
  })
})
