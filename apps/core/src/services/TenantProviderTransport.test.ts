import OpenAI from 'openai'
import { describe, expect, it, vi } from 'vitest'
import { ProviderAttemptAccounting } from '../ai-runtime/usage/ProviderAttemptAccounting'
import type { AIBudgetReservationBoundary } from '../ai-runtime/usage/budget'
import { createProtectedProviderFetch } from './TenantProviderTransport'

describe('createProtectedProviderFetch', () => {
  it('forwards the accounting admission with its tenant and physical attempt identity', async () => {
    const attemptId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const providerBudgetAdmission = { kind: 'server-issued-provider-budget' }
    const fetchProvider = vi.fn().mockResolvedValue(new Response('{}'))
    const accountingBoundary = {
      execute: vi.fn(async (input: any) => {
        const result = await input.execute({
          attemptId,
          tenantId: 'tenant-a',
          providerBudgetAdmission,
        })
        return result.value
      }),
    }
    const protectedFetch = createProtectedProviderFetch({
      tenantId: 'tenant-a',
      policyResolver: { resolveForTenant: vi.fn().mockResolvedValue(null) },
      fetchProvider,
      accountingBoundary,
      accounting: { provider: 'openai' },
    })

    await protectedFetch('https://api.openai.com/v1/models', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-4.1' }),
    })

    expect(fetchProvider).toHaveBeenCalledWith(
      'https://api.openai.com/v1/models',
      expect.objectContaining({ method: 'POST' }),
      expect.objectContaining({
        tenantId: 'tenant-a',
        attemptId,
        providerBudgetAdmission,
      })
    )
  })

  it('resolves tenant policy and forwards only the Core-owned transport options', async () => {
    const policy = {
      id: 'policy-1',
      tenantId: 'tenant-a',
      scheme: 'https:' as const,
      hostname: 'provider.example',
      port: '443',
      pathPrefix: '/v1/',
      allowPrivateNetwork: false,
      forwardCredentials: true,
      expiresAt: '2100-01-01T00:00:00.000Z',
    }
    const resolveForTenant = vi.fn().mockResolvedValue(policy)
    const fetchProvider = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ model: 'deepseek-v4-flash', usage: { total_tokens: 3 } }), {
        headers: { 'content-type': 'application/json' },
      })
    )
    let accountedResult: any
    const accountingBoundary = {
      execute: vi.fn(async (input: any) => {
        accountedResult = await input.execute({
          attemptId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          tenantId: 'tenant-a',
        })
        return accountedResult.value
      }),
    }
    const requestBody = JSON.stringify({ model: 'deepseek-v4-flash', max_tokens: 10 })
    const protectedFetch = createProtectedProviderFetch({
      tenantId: 'tenant-a',
      timeoutMs: 45_000,
      maxBytes: 4_096,
      policyResolver: { resolveForTenant },
      fetchProvider,
      accountingBoundary,
      accounting: {
        provider: 'deepseek',
        workload: 'test.provider',
        runtimeKey: 'test.provider',
      },
    })

    await protectedFetch('https://provider.example/v1/chat/completions', {
      method: 'POST',
      body: requestBody,
    })

    expect(resolveForTenant).toHaveBeenCalledWith(
      'tenant-a',
      'https://provider.example/v1/chat/completions'
    )
    expect(fetchProvider).toHaveBeenCalledWith(
      'https://provider.example/v1/chat/completions',
      { method: 'POST', body: requestBody },
      {
        tenantId: 'tenant-a',
        attemptId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        providerBudgetAdmission: undefined,
        policy,
        timeoutMs: 45_000,
        maxBytes: 4_096,
      }
    )
    expect(accountingBoundary.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-a',
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        protocol: 'deepseek_chat_completions',
        reservationEstimate: {
          sku: 'usage_total',
          unit: 'token',
          quantity: BigInt(Buffer.byteLength(requestBody, 'utf8') + 10),
          complete: true,
        },
      })
    )
    expect(accountedResult).toMatchObject({
      reportedModel: 'deepseek-v4-flash',
      usagePayload: { model: 'deepseek-v4-flash', usage: { total_tokens: 3 } },
    })
  })

  it('fails closed before policy resolution and egress without tenant context', async () => {
    const resolveForTenant = vi.fn()
    const fetchProvider = vi.fn()
    const protectedFetch = createProtectedProviderFetch({
      policyResolver: { resolveForTenant },
      fetchProvider,
    })

    await expect(protectedFetch('https://api.openai.com/v1/models')).rejects.toMatchObject({
      code: 'PROVIDER_TENANT_CONTEXT_REQUIRED',
    })
    expect(resolveForTenant).not.toHaveBeenCalled()
    expect(fetchProvider).not.toHaveBeenCalled()
  })

  it('routes Demo SDK requests through generic accounting before the required-budget deny', async () => {
    vi.stubEnv('AI_PROVIDER_BUDGET_REQUIRED', 'true')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'demo')
    vi.stubEnv('SARA_PROCESS_NAME', 'sara-core-demo')
    vi.resetModules()
    const { providerFetch: capturedProviderFetch } = await import('./providerEgress')
    const { createProtectedProviderFetch: capturedCreateProtectedProviderFetch } =
      await import('./TenantProviderTransport')
    const resolveForTenant = vi.fn()
    const resolve = vi.fn(async () => ['93.184.216.34'])
    const rawTransport = vi.fn(async () => new Response('{"ok":true}'))
    const fetchProvider = vi.fn((url: string, init: RequestInit, options?: any) =>
      capturedProviderFetch(url, init, {
        ...options,
        resolve,
        transport: rawTransport,
      })
    )
    const accountingBoundary = {
      execute: vi.fn(async (input: any) =>
        input.execute({ attemptId: 'attempt-demo-sdk', tenantId: 'tenant-a' })
      ),
    }
    const protectedFetch = capturedCreateProtectedProviderFetch({
      tenantId: 'tenant-a',
      policyResolver: { resolveForTenant },
      fetchProvider,
      accountingBoundary,
    })
    const client = new OpenAI({
      apiKey: 'test-key',
      baseURL: 'https://provider.example/v1',
      maxRetries: 0,
      fetch: protectedFetch,
    })

    try {
      await expect(
        client.chat.completions.create({
          model: 'test-model',
          messages: [{ role: 'user', content: 'budgeted request' }],
        })
      ).rejects.toBeDefined()
      expect(resolveForTenant).toHaveBeenCalledOnce()
      expect(accountingBoundary.execute).toHaveBeenCalledOnce()
      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(resolve).not.toHaveBeenCalled()
      expect(rawTransport).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it('keeps Demo provider control-plane requests behind generic budget admission', async () => {
    vi.stubEnv('AI_PROVIDER_BUDGET_REQUIRED', 'true')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'demo')
    vi.stubEnv('SARA_PROCESS_NAME', 'sara-core-demo')
    vi.resetModules()
    const { providerFetch: capturedProviderFetch } = await import('./providerEgress')
    const { createProtectedProviderFetch: capturedCreateProtectedProviderFetch } =
      await import('./TenantProviderTransport')
    const resolveForTenant = vi.fn()
    const rawTransport = vi.fn(async () => new Response('{"data":[]}'))
    const fetchProvider = vi.fn((url: string, init: RequestInit, options?: any) =>
      capturedProviderFetch(url, init, {
        ...options,
        resolve: vi.fn(async () => ['93.184.216.34']),
        transport: rawTransport,
      })
    )
    const accountingBoundary = {
      execute: vi.fn(async (input: any) =>
        input.execute({ attemptId: 'attempt-demo-control-plane', tenantId: 'tenant-a' })
      ),
    }
    const protectedFetch = capturedCreateProtectedProviderFetch({
      tenantId: 'tenant-a',
      policyResolver: { resolveForTenant },
      fetchProvider,
      accountingBoundary,
      accounting: { protocol: 'provider_control_plane' },
    })

    try {
      await expect(protectedFetch('https://provider.example/v1/models')).rejects.toMatchObject({
        code: 'PROVIDER_EGRESS_BUDGET_REQUIRED',
      })
      expect(resolveForTenant).toHaveBeenCalledOnce()
      expect(accountingBoundary.execute).toHaveBeenCalledOnce()
      expect(fetchProvider).toHaveBeenCalledOnce()
      expect(rawTransport).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it('persists a failed attempt while preserving the provider response for SDK parsing', async () => {
    const response = new Response(JSON.stringify({ error: { code: 'invalid_api_key' } }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })
    const ledger = {
      start: vi.fn(async (input: any) => ({ attemptId: input.attemptId, duplicate: false })),
      finish: vi.fn(async () => ({ duplicate: false })),
    }
    const budget: AIBudgetReservationBoundary = {
      reserve: vi.fn(async () => ({
        configured: false,
        mode: 'observe/warn' as const,
        enforcementActive: false,
        wouldBlock: false,
        quality: 'unconfigured' as const,
        reservations: [],
      })),
      settleActual: vi.fn(async () => []),
      retainUnknownLiability: vi.fn(async () => []),
      releaseNotDelivered: vi.fn(async () => []),
      expireStale: vi.fn(async () => 0),
    }
    const accountingBoundary = new ProviderAttemptAccounting({} as any, {
      ledger: ledger as any,
      budget,
    })
    const protectedFetch = createProtectedProviderFetch({
      tenantId: 'tenant-a',
      policyResolver: { resolveForTenant: vi.fn().mockResolvedValue(null) },
      fetchProvider: vi.fn().mockResolvedValue(response),
      accountingBoundary,
    })

    const result = await protectedFetch('https://api.openai.com/v1/models')

    expect(result).toBe(response)
    expect(await result.json()).toEqual({ error: { code: 'invalid_api_key' } })
    expect(ledger.finish).toHaveBeenCalledWith(
      expect.objectContaining({
        terminalStatus: 'failed',
        httpStatus: 401,
        errorCode: 'PROVIDER_HTTP_ERROR',
      })
    )
    expect(budget.retainUnknownLiability).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: 'provider_delivery_unknown' })
    )
  })

  it('persists the OpenAI terminal finish reason with the actual accounted transport response', async () => {
    const response = new Response(
      JSON.stringify({
        id: 'resp_test',
        model: 'gpt-test',
        choices: [{ finish_reason: 'length' }],
        usage: { prompt_tokens: 7, completion_tokens: 11, total_tokens: 18 },
      }),
      { headers: { 'content-type': 'application/json' } }
    )
    const ledger = {
      start: vi.fn(async (input: any) => ({ attemptId: input.attemptId, duplicate: false })),
      finish: vi.fn(async () => ({ duplicate: false })),
    }
    const budget: AIBudgetReservationBoundary = {
      reserve: vi.fn(async () => ({
        configured: false,
        mode: 'observe/warn' as const,
        enforcementActive: false,
        wouldBlock: false,
        quality: 'unconfigured' as const,
        reservations: [],
      })),
      settleActual: vi.fn(async () => []),
      retainUnknownLiability: vi.fn(async () => []),
      releaseNotDelivered: vi.fn(async () => []),
      expireStale: vi.fn(async () => 0),
    }
    const accountingBoundary = new ProviderAttemptAccounting({} as any, {
      ledger: ledger as any,
      budget,
      budgetRequired: () => false,
    })
    const protectedFetch = createProtectedProviderFetch({
      tenantId: 'tenant-a',
      policyResolver: { resolveForTenant: vi.fn().mockResolvedValue(null) },
      fetchProvider: vi.fn().mockResolvedValue(response),
      accountingBoundary,
    })

    await protectedFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-test', messages: [] }),
    })

    expect(ledger.finish).toHaveBeenCalledWith(
      expect.objectContaining({
        terminalStatus: 'succeeded',
        usageQuality: 'provider_reported',
        rawProviderUsage: {
          completion_tokens: 11,
          finish_reason: 'length',
          prompt_tokens: 7,
          total_tokens: 18,
        },
      })
    )
  })

  it.each([undefined, true])('finalizes streaming usage with explicit network streaming %s', async streamResponse => {
    const completeStream = vi.fn(async () => undefined)
    const failStream = vi.fn(async () => undefined)
    const cancelStream = vi.fn(async () => undefined)
    const accountingBoundary = {
      execute: vi.fn(async (input: any) => {
        const result = await input.execute({ completeStream, failStream, cancelStream })
        return result.value
      }),
    }
    const providerBody = [
      'data: {"id":"chunk-1","model":"gpt-stream","choices":[{"delta":{"content":"Hi"}}]}',
      '',
      'data: {"id":"chunk-2","model":"gpt-stream","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8,"prompt_tokens_details":{"cached_tokens":2},"completion_tokens_details":{"reasoning_tokens":1}}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    const fetchProvider = vi.fn().mockResolvedValue(
      new Response(providerBody, {
        headers: { 'content-type': 'text/event-stream' },
      })
    )
    const protectedFetch = createProtectedProviderFetch({
      tenantId: 'tenant-a',
      streamResponse,
      policyResolver: { resolveForTenant: vi.fn().mockResolvedValue(null) },
      fetchProvider,
      accountingBoundary,
      accounting: { provider: 'openai' },
    })

    const response = await protectedFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '1' },
      body: JSON.stringify({ model: 'gpt-stream', stream: true, messages: [] }),
    })

    expect(await response.text()).toBe(providerBody)
    expect(fetchProvider).toHaveBeenCalledWith(
      'https://api.openai.com/v1/chat/completions',
      expect.objectContaining({
        body: expect.stringContaining('"include_usage":true'),
      }),
      expect.objectContaining({ tenantId: 'tenant-a' })
    )
    expect(fetchProvider.mock.calls[0]?.[2].streamResponse).toBe(streamResponse)
    expect(new Headers(fetchProvider.mock.calls[0]?.[1].headers).get('content-length')).toBeNull()
    expect(completeStream).toHaveBeenCalledWith({
      response: expect.any(Response),
      usagePayload: {
        usage: {
          input_tokens: 5,
          output_tokens: 3,
          total_tokens: 8,
          cache_read_input_tokens: 2,
          reasoning_tokens: 1,
        },
      },
      reportedModel: 'gpt-stream',
    })
    expect(failStream).not.toHaveBeenCalled()
    expect(cancelStream).not.toHaveBeenCalled()
  })

  it('stays compatible with OpenAI SDK streaming and finalizes at the protocol marker', async () => {
    const completeStream = vi.fn(async () => undefined)
    const cancelStream = vi.fn(async () => undefined)
    const providerBody = [
      'data: {"id":"chunk-1","object":"chat.completion.chunk","created":1,"model":"gpt-stream","choices":[{"index":0,"delta":{"content":"Hi"},"finish_reason":null}]}',
      '',
      'data: {"id":"chunk-2","object":"chat.completion.chunk","created":1,"model":"gpt-stream","choices":[{"index":0,"delta":{},"finish_reason":"length"}]}',
      '',
      'data: {"id":"chunk-3","object":"chat.completion.chunk","created":1,"model":"gpt-stream","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    const protectedFetch = createProtectedProviderFetch({
      tenantId: 'tenant-a',
      policyResolver: { resolveForTenant: vi.fn().mockResolvedValue(null) },
      fetchProvider: vi.fn().mockResolvedValue(
        new Response(providerBody, {
          headers: { 'content-type': 'text/event-stream' },
        })
      ),
      accountingBoundary: {
        execute: vi.fn(async (input: any) => {
          const result = await input.execute({
            completeStream,
            failStream: vi.fn(async () => undefined),
            cancelStream,
          })
          return result.value
        }),
      },
      accounting: { provider: 'openai' },
    })
    const client = new OpenAI({ apiKey: 'test-only', maxRetries: 0, fetch: protectedFetch })

    const stream = await client.chat.completions.create({
      model: 'gpt-stream',
      messages: [{ role: 'user', content: 'hello' }],
      stream: true,
    })
    const chunks = []
    for await (const chunk of stream) chunks.push(chunk)

    expect(chunks).toHaveLength(3)
    expect(completeStream).toHaveBeenCalledWith(
      expect.objectContaining({
        usagePayload: {
          usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
          finish_reason: 'length',
        },
        reportedModel: 'gpt-stream',
      })
    )
    expect(cancelStream).not.toHaveBeenCalled()
  })

  it('combines Anthropic start and delta usage before message_stop', async () => {
    const completeStream = vi.fn(async () => undefined)
    const providerBody = [
      'event: message_start',
      'data: {"type":"message_start","message":{"model":"claude-test","usage":{"input_tokens":7,"cache_read_input_tokens":2}}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","usage":{"output_tokens":4}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n')
    const protectedFetch = createProtectedProviderFetch({
      tenantId: 'tenant-a',
      policyResolver: { resolveForTenant: vi.fn().mockResolvedValue(null) },
      fetchProvider: vi.fn().mockResolvedValue(
        new Response(providerBody, {
          headers: { 'content-type': 'text/event-stream' },
        })
      ),
      accountingBoundary: {
        execute: vi.fn(async (input: any) => {
          const result = await input.execute({
            completeStream,
            failStream: vi.fn(async () => undefined),
            cancelStream: vi.fn(async () => undefined),
          })
          return result.value
        }),
      },
      accounting: { provider: 'anthropic' },
    })

    const response = await protectedFetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ model: 'claude-test', stream: true, messages: [] }),
    })
    await response.text()

    expect(completeStream).toHaveBeenCalledWith(
      expect.objectContaining({
        usagePayload: {
          usage: { input_tokens: 7, cache_read_input_tokens: 2, output_tokens: 4 },
        },
        reportedModel: 'claude-test',
      })
    )
  })

  it('records consumer cancellation without pretending the provider delivered nothing', async () => {
    const cancelStream = vi.fn(async () => undefined)
    const providerBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'))
      },
    })
    const protectedFetch = createProtectedProviderFetch({
      tenantId: 'tenant-a',
      policyResolver: { resolveForTenant: vi.fn().mockResolvedValue(null) },
      fetchProvider: vi
        .fn()
        .mockResolvedValue(
          new Response(providerBody, { headers: { 'content-type': 'text/event-stream' } })
        ),
      accountingBoundary: {
        execute: vi.fn(async (input: any) => {
          const result = await input.execute({
            completeStream: vi.fn(async () => undefined),
            failStream: vi.fn(async () => undefined),
            cancelStream,
          })
          return result.value
        }),
      },
    })

    const response = await protectedFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-stream', stream: true, messages: [] }),
    })
    await response.body!.cancel('caller stopped')

    expect(cancelStream).toHaveBeenCalledWith('caller stopped')
  })

  it('records provider stream failures after headers have been returned', async () => {
    const streamError = new Error('provider stream broke')
    const failStream = vi.fn(async () => undefined)
    const providerBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(streamError)
      },
    })
    const protectedFetch = createProtectedProviderFetch({
      tenantId: 'tenant-a',
      policyResolver: { resolveForTenant: vi.fn().mockResolvedValue(null) },
      fetchProvider: vi
        .fn()
        .mockResolvedValue(
          new Response(providerBody, { headers: { 'content-type': 'text/event-stream' } })
        ),
      accountingBoundary: {
        execute: vi.fn(async (input: any) => {
          const result = await input.execute({
            completeStream: vi.fn(async () => undefined),
            failStream,
            cancelStream: vi.fn(async () => undefined),
          })
          return result.value
        }),
      },
    })

    const response = await protectedFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-stream', stream: true, messages: [] }),
    })

    await expect(response.text()).rejects.toThrow('provider stream broke')
    expect(failStream).toHaveBeenCalledWith(streamError)
  })
})


it('redacts the exact credential before a 402 explanation reaches accounting, retaining the original response', async () => {
  const observed = vi.fn()
  const message = 'Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects'
  const transport = createProtectedProviderFetch({
    tenantId: '81d0c5d3-0000-4000-8000-000000000001',
    policyResolver: { resolveForTenant: async () => null },
    fetchProvider: async () => new Response(JSON.stringify({ error: {
      message: `${message}; fixture-secret-value`, status: 'RESOURCE_EXHAUSTED' } }), { status: 402 }),
    accountingBoundary: { execute: async (input: any) => {
      try { return (await input.execute({ attemptId: 'fixture-attempt' })).value }
      catch (error) { observed(error); throw error }
    } },
  })
  const response = await transport('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', {
    method: 'POST', headers: { Authorization: 'Bearer fixture-secret-value' },
    body: JSON.stringify({ model: 'models/gemini-2.5-flash-lite', max_tokens: 5 }),
  })
  expect(response.status).toBe(402)
  expect(observed.mock.calls[0][0].providerDetail).toMatchObject({
    message: expect.stringContaining(message), errorStatus: 'RESOURCE_EXHAUSTED' })
  expect(JSON.stringify(observed.mock.calls[0][0].providerDetail)).not.toContain('fixture-secret-value')
  expect((await response.json()).error.status).toBe('RESOURCE_EXHAUSTED')
})
