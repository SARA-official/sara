import { Console } from 'node:console'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProviderClientDispatcher } from '../ai-runtime/gateway'
import { testResolvedProfile } from '../ai-runtime/testHelpers'
import { AIService, type NativeToolDefinition } from './AIService'
import * as dispatcherFactory from '../ai-runtime/gateway/capturingProviderClientDispatcher'
import { aiCallTraceService, aiToolCallTraceService } from '../ai-runtime/traces'

vi.mock('../config/env-loader', () => ({
  loadEnv: () => ({ NODE_ENV: 'test', AI_PROVIDER_TRACE_ENABLED: true }),
  isAIProviderBudgetRequired: () => false,
}))
vi.mock('./TenantProviderTransport', () => ({
  createProtectedProviderFetch: () => vi.fn(),
}))
vi.mock('./providerEgress', () => ({
  ProviderEgressError: class extends Error {},
  providerCompletionTimeoutMs: () => 120_000,
  providerFetch: vi.fn(),
}))
vi.mock('./AIModelRuntimeResolver', () => ({
  aiModelRuntimeResolver: {},
  AIModelRuntimeConfigurationError: class extends Error {},
}))
vi.mock('../settings/semantic-memory/contracts', () => ({
  DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS: {},
}))
vi.mock('openai', () => ({ default: class OpenAITestClient {} }))
vi.mock('@anthropic-ai/sdk', () => ({ default: class AnthropicTestClient {} }))

/**
 * The cap the service applies at capture. Restated here so a change to the constant has to be
 * a deliberate change to this contract too.
 */
const PREFIX_CHARS = 200

const tools: NativeToolDefinition[] = [
  {
    name: 'task_result_create',
    description: 'Create one workspace artifact.',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
      additionalProperties: false,
    },
  },
]

function toolCallResponse(rawArguments: unknown): Record<string, unknown> {
  return {
    id: 'response_tool_arguments',
    model: 'test-model',
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call_malformed',
              type: 'function',
              function: { name: 'task_result_create', arguments: rawArguments },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
  }
}

function serviceReturning(rawArguments: unknown): AIService {
  const service = new AIService({
    apiKey: 'test-provider-key',
    tenantId: 'tenant_tool_arguments',
    provider: 'openai',
    model: 'test-model',
  })
  Reflect.set(service, 'openaiClient', {
    chat: {
      completions: { create: vi.fn().mockResolvedValue(toolCallResponse(rawArguments)) },
    },
  })
  return service
}

function serviceWithWorkload(config: { workload?: string; maxTokens?: number } = {}) {
  const service = new AIService({
    apiKey: 'test-provider-key',
    tenantId: 'tenant_tool_arguments',
    provider: 'openai',
    model: 'gpt-test',
    ...config,
  })
  const create = vi.fn().mockResolvedValue(toolCallResponse('{"title":"Q3 plan"}'))
  Reflect.set(service, 'openaiClient', { chat: { completions: { create } } })
  return { service, create }
}

const gatewayRuntimeContext = {
  tenant_id: 'tenant_tool_arguments',
  user_id: 'user_tool_arguments',
  runtime_key: 'canonical_agent.task',
  lane: 'task',
  trace_id: '00000000-0000-0000-0000-000000000858',
}

function gatewayService(): AIService {
  return new AIService({
    apiKey: 'test-provider-key',
    tenantId: gatewayRuntimeContext.tenant_id,
    provider: 'openai',
    model: 'test-model',
    runtimeOptions: {
      fallbackModel: null,
      resolvedProfile: testResolvedProfile(
        {
          provider: 'openai',
          model: 'test-model',
          protocol: 'openai_chat_completions',
          tool_mode: 'auto',
        },
        {
          provider: 'openai',
          model: 'test-model',
          protocol: 'openai_chat_completions',
          supportsTools: true,
        }
      ),
    },
  })
}

function gatewayCallWithTools(service: AIService) {
  return service.chatCompletionWithTools({
    systemPrompt: 'You are SARA.',
    messages: [{ role: 'user', content: 'Write the plan down.' }],
    tools,
    runtimeContext: gatewayRuntimeContext,
  })
}

/**
 * Captures the bytes the logger actually produced, not the fact that a logging function was
 * called: a real `node:console` over a capture stream, installed as the global for the duration
 * of the call. Every assertion below therefore runs against text that went through the same
 * `Console` formatting production uses, which is what catches a record that a serialiser mangles
 * or drops rather than one that merely reaches a spy.
 *
 * Swapping `process.stderr.write` -- the repository's existing emitted-output convention, in
 * `eval/toolbroker/C0ObserverProtocol.test.ts` -- does not work here: Vitest has already
 * replaced `globalThis.console` with its own reporter-backed instance, so nothing reaches the
 * process streams and the capture comes back empty (measured). What this proves is that the
 * record survives console serialisation and lands on the sink; it does not exercise the specific
 * stderr file descriptor the deployed process writes to.
 */
async function captureConsole<T>(run: () => Promise<T>): Promise<{ value: T; output: string }> {
  const chunks: string[] = []
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk))
      callback()
    },
  })
  const original = globalThis.console
  globalThis.console = new Console({ stdout: sink, stderr: sink, colorMode: false })
  try {
    const value = await run()
    return { value, output: chunks.join('') }
  } finally {
    globalThis.console = original
  }
}

function callWithTools(service: AIService) {
  return service.chatCompletionWithTools({
    systemPrompt: 'You are SARA.',
    messages: [{ role: 'user', content: 'Write the plan down.' }],
    tools,
  })
}

describe('AIService malformed native tool arguments', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('captures malformed canonical arguments privately with the physical attempt and preserves a non-enumerable repair input', async () => {
    const raw = '{"title":"PRIVATE\nTEXT"}', run = '10000000-0000-4000-8000-000000000001'
    const attempt = '20000000-0000-4000-8000-000000000001', trace = '30000000-0000-4000-8000-000000000001'
    const record = vi.spyOn(aiCallTraceService, 'record').mockResolvedValue(trace)
    const capture = vi.spyOn(aiToolCallTraceService, 'recordMalformedArguments').mockResolvedValue(undefined)
    vi.spyOn(dispatcherFactory, 'createProviderClientDispatcher').mockImplementation((_dependencies, observer) => ({
      call: async () => {
        await observer?.({ identity: { attemptId: attempt }, status: 'disabled', storedRequest: null })
        return toolCallResponse(raw)
      },
    }) as never)
    const service = gatewayService()
    // Exercise the actual selected-profile gateway/parser seam without the unrelated settings DB resolver.
    const result = await Reflect.get(service, 'chatCompletionWithToolsGateway').call(service, {
      systemPrompt: 'You are SARA.', messages: [{ role: 'user', content: 'TEST' }], tools,
      runtimeContext: { ...gatewayRuntimeContext, runtime_key: 'canonical_agent.chat', trace_id: run, run_id: run },
    })
    expect(record).toHaveBeenCalledOnce()
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: gatewayRuntimeContext.tenant_id,
      trace_id: run, run_id: run, ai_call_trace_id: trace, provider_attempt_id: attempt,
      tool_calls: [expect.objectContaining({ raw_arguments_text: raw, validation_error: expect.objectContaining({
        code: 'TOOL_ARGUMENTS_INVALID_JSON' }) })] }))
    expect(result.toolCalls[0].rawArgumentsText).toBe(raw)
    expect(Object.getOwnPropertyDescriptor(result.toolCalls[0], 'rawArgumentsText')?.enumerable).toBe(false)
    expect(JSON.stringify(result.toolCalls)).not.toContain('PRIVATE')
    expect(result.toolCalls[0].validationError.code).toBe('TOOL_ARGUMENTS_INVALID_JSON')
  })

  it('emits the tool name, the parse error and the raw prefix into the actual output', async () => {
    const raw = '{"title":"Q3 plan","body":"first draft'
    // Constructed outside the capture: the constructor logs a line of its own, and this test is
    // about the record the parse failure emits.
    const service = serviceReturning(raw)
    const { value, output } = await captureConsole(() => callWithTools(service))

    expect(output).toContain('[ai-tool-arguments] provider tool arguments could not be parsed')
    expect(output).toContain('MALFORMED_NATIVE_TOOL_ARGUMENTS')
    expect(output).toContain("tool: 'task_result_create'")
    expect(output).toMatch(/parse_error: '[^']*JSON[^']*'/)
    expect(output).toContain(`raw_length: ${raw.length}`)
    expect(output).toContain('raw_prefix_truncated: false')
    expect(output).toContain(raw)
    expect(value.toolCalls?.[0]?.name).toBe('task_result_create')
  })

  it('bounds the prefix at capture and says the record was truncated', async () => {
    const sentinel = 'TAIL_CONTENT_THAT_MUST_NOT_BE_LOGGED'
    const raw = `{"title":"${'x'.repeat(4000)}${sentinel}`
    const service = serviceReturning(raw)
    const { output } = await captureConsole(() => callWithTools(service))

    expect(raw.length).toBeGreaterThan(PREFIX_CHARS)
    expect(output).toContain(`raw_length: ${raw.length}`)
    expect(output).toContain(`raw_prefix_chars: ${PREFIX_CHARS}`)
    expect(output).toContain('raw_prefix_truncated: true')
    expect(output).toContain(`raw_prefix: '${raw.slice(0, PREFIX_CHARS)}'`)
    expect(output).not.toContain(sentinel)
    expect(output).not.toContain(raw.slice(0, PREFIX_CHARS + 1))
    // One malformed turn cannot push an unbounded amount of model output into the log.
    expect(output.length).toBeLessThan(PREFIX_CHARS + 400)
  })

  it('says nothing and parses as before when the arguments are well formed', async () => {
    const service = serviceReturning('{"title":"Q3 plan"}')
    const { value, output } = await captureConsole(() => callWithTools(service))

    expect(output).toBe('')
    expect(value.toolCalls?.[0]?.arguments).toEqual({ title: 'Q3 plan' })
  })

  it('leaves the malformed legacy call proceeding as before: empty arguments, no throw', async () => {
    const service = serviceReturning('{"title":"Q3 plan","body":"first draft')
    const result = await captureConsole(() => callWithTools(service)).then(
      (capture) => capture.value
    )

    expect(result.provider).toBe('openai')
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls?.[0]).toMatchObject({
      id: 'call_malformed',
      name: 'task_result_create',
      arguments: {},
    })
    expect(result.stopReason).toBe('tool_calls')
  })

  it('projects the gateway parser error without retaining raw provider arguments', async () => {
    const rawArguments = '{not-json'
    const service = gatewayService()
    vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockResolvedValue(
      toolCallResponse(rawArguments)
    )

    const result = await gatewayCallWithTools(service)

    expect(result.toolCalls?.[0]).toMatchObject({
      id: 'call_malformed',
      name: 'task_result_create',
      arguments: {},
      validationError: {
        code: 'TOOL_ARGUMENTS_INVALID_JSON',
        message: 'Tool arguments for "task_result_create" are not valid JSON.',
      },
    })
    expect(JSON.stringify(result.toolCalls)).not.toContain(rawArguments)
  })

  it('does not mark a valid empty object as malformed JSON on the gateway path', async () => {
    const service = gatewayService()
    vi.spyOn(ProviderClientDispatcher.prototype, 'call').mockResolvedValue(toolCallResponse('{}'))

    const result = await gatewayCallWithTools(service)

    expect(result.toolCalls?.[0]).toMatchObject({
      arguments: {},
    })
    expect(result.toolCalls?.[0]?.validationError).toBeUndefined()
  })

  it('omits the OpenAI output cap for evidence research when the cap is unset', async () => {
    const { service, create } = serviceWithWorkload({ workload: 'evidence_research.evaluation' })

    await callWithTools(service)

    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('max_tokens')
  })

  it('preserves an explicit evidence-research child output reservation', async () => {
    const { service, create } = serviceWithWorkload({
      workload: 'evidence_research.evaluation',
      maxTokens: 175,
    })

    await callWithTools(service)

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ max_tokens: 175 }))
  })

  it('sends no built-in output cap for any workload when the cap is unset (decided 2026-10-08)', async () => {
    const { service, create } = serviceWithWorkload({ workload: 'chat.title' })

    await callWithTools(service)

    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('max_tokens')
  })
})
