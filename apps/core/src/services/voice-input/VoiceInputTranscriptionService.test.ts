import { describe, expect, it, vi } from 'vitest'

// Collaborators that read the process environment or open connections on import. Every one of
// them is injected below, so the module graph only has to load.
vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../lib/auth', () => ({ getSupabaseServiceClient: () => ({}) }))
vi.mock('../AssetService', () => ({ assetService: {} }))
vi.mock('../ProviderEgressPolicyService', () => ({ providerEgressPolicyService: {} }))
vi.mock('../TenantApiKeyService', () => ({ tenantApiKeyService: {} }))
vi.mock('../TenantSettingsService', () => ({ tenantSettingsService: {} }))
vi.mock('../TenantEffectiveAISettingsResolver', () => ({
  TenantEffectiveAISettingsResolver: { forDatabase: () => ({}) },
}))
import { AIBudgetExceededError } from '../../ai-runtime/usage/budget'
import {
  VoiceInputError,
  VoiceInputTranscriptionService,
  normalizeCoarseTimeMarks,
} from './VoiceInputTranscriptionService'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-000000000002'
const ASSET = '00000000-0000-4000-8000-000000000003'

const recordingRow = {
  no_ai_usage: false,
  work_capture_id: null,
  processing_authorized_at: null,
  version_id: 'version-1',
  asset_mime: 'audio/webm;codecs=opus',
  version_mime: 'audio/webm;codecs=opus',
  version_status: 'ready',
  storage_bucket: 'assets',
  storage_path: 'a/b.webm',
  version_metadata: { capture_media: { kind: 'voice', duration_seconds: 16 } },
}

function chain(row: unknown): any {
  const builder: any = new Proxy(
    {},
    {
      get: (_target, key) =>
        key === 'executeTakeFirst' ? async () => row : key === 'then' ? undefined : () => builder,
    }
  )
  return builder
}

function providerResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const busy = () =>
  providerResponse(503, {
    error: { code: 503, status: 'UNAVAILABLE', message: 'This model is experiencing high demand.' },
  })
const transcript = () =>
  providerResponse(200, {
    candidates: [
      {
        finishReason: 'STOP',
        content: { parts: [{ text: JSON.stringify({ text: 'hello world', language: 'en' }) }] },
      },
    ],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 },
  })

function build(
  responses: Array<() => Response | Promise<Response>>,
  options: {
    attemptMs?: number
    denyBudgetFromAttempt?: number
    /** `undefined` = never set (product default applies), `null` = switched off. */
    storedFallback?: string | null
    primary?: string
    compare?: string[]
    /** Answer by model instead of by call order (compare runs in parallel). */
    byModel?: Record<string, () => Response>
    onRequest?: (url: string, body: any) => void
  } = { storedFallback: null }
) {
  let clock = 0
  const accounted: string[] = []
  const models: string[] = []
  const jobIds: Array<string | null> = []
  const itemCounts: unknown[] = []
  const persisted: Array<Record<string, unknown>> = []
  const sleeps: number[] = []
  /** Every credential name the service looked a key up by, in order — proves the lookup is per PROVIDER. */
  const credentialProviders: string[] = []
  let calls = 0
  const service = new VoiceInputTranscriptionService({
    db: { selectFrom: () => chain(recordingRow) } as any,
    settingsResolver: {
      resolveAIRuntimeSettings: async () =>
        ({ voiceInputModel: options.primary ?? 'gemini-3.8-flash' }) as any,
    },
    apiKeys: {
      findActiveKeyForProvider: async (_tenantId: string, name: string) => {
        credentialProviders.push(name)
        return { id: 'credential-1' } as any
      },
      getTenantApiKey: async () => ({ apiKey: 'test-key' }) as any,
    },
    // Stands in for the ledger: one entry per physical provider call, failed ones included.
    accounting: {
      execute: async (input: any) => {
        const attemptNumber = accounted.length + 1
        if (options.denyBudgetFromAttempt && attemptNumber >= options.denyBudgetFromAttempt) {
          throw Object.create(AIBudgetExceededError.prototype, {
            message: { value: 'AI budget exceeded.' },
          })
        }
        accounted.push(`attempt-${attemptNumber}`)
        models.push(input.model)
        jobIds.push(input.jobId ?? null)
        itemCounts.push(input.itemCount)
        const result = await input.execute({
          attemptId: `attempt-${attemptNumber}`,
          tenantId: TENANT,
        })
        return result.value
      },
    },
    fetchProvider: async (url: string, init: RequestInit) => {
      options.onRequest?.(url, JSON.parse(String(init.body)))
      const keyed = Object.entries(options.byModel ?? {}).find(([model]) =>
        url.includes(`/models/${model}:`)
      )
      if (keyed) {
        calls += 1
        return keyed[1]()
      }
      const next = responses[calls]
      calls += 1
      clock += options.attemptMs ?? 0
      if (!next) throw new Error('unexpected provider call')
      return next()
    },
    policyResolver: { resolveForTenant: async () => null },
    downloadBytes: async () => Buffer.from('audio'),
    captureTranscriptWriter: null,
    readAiRuntimeSetting: async () =>
      options.compare ? { voice_input_compare_models: options.compare } : null,
    readStoredFallbackModel: async () =>
      'storedFallback' in options ? options.storedFallback : null,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock += ms
    },
    now: () => clock,
  })
  const run = (options?: {
    compare?: boolean
    model?: string | null
    coarse_time_marks?: boolean
  }) => service.transcribe(ASSET, { tenantId: TENANT, userId: USER, requestId: 'req-1' }, options)
  return {
    run,
    service,
    accounted,
    jobIds,
    models,
    itemCounts,
    persisted,
    sleeps,
    credentialProviders,
    providerCalls: () => calls,
  }
}

async function failure(run: () => Promise<unknown>): Promise<VoiceInputError> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(VoiceInputError)
    return error as VoiceInputError
  }
  throw new Error('expected a VoiceInputError')
}

describe('VoiceInputTranscriptionService provider overload', () => {
  it('retries a busy provider with backoff and returns the transcript', async () => {
    const harness = build([busy, busy, transcript])
    const result = await harness.run()
    expect(result.text).toBe('hello world')
    expect(result.provider_attempts).toBe(3)
    expect(result.cost).toBeNull()
    expect(harness.sleeps).toEqual([1_000, 3_000])
    // Every physical call was accounted on its own.
    expect(harness.accounted).toEqual(['attempt-1', 'attempt-2', 'attempt-3'])
  })

  it('answers VOICE_PROVIDER_BUSY (503) after three busy attempts', async () => {
    const harness = build([busy, busy, busy, transcript])
    const error = await failure(harness.run)
    expect(error.code).toBe('VOICE_PROVIDER_BUSY')
    expect(error.statusCode).toBe(503)
    expect(error.details).toMatchObject({
      provider_status: 503,
      provider_error_status: 'UNAVAILABLE',
      reason: 'PROVIDER_BUSY',
      attempts: 3,
      retryable: true,
    })
    expect(harness.providerCalls()).toBe(3)
    expect(harness.accounted).toHaveLength(3)
  })

  it('starts no further attempt once the retry window is used up', async () => {
    const harness = build([busy, busy, busy], { attemptMs: 14_000 })
    const error = await failure(harness.run)
    expect(error.code).toBe('VOICE_PROVIDER_BUSY')
    // 14 s + 1 s backoff is inside the 20 s window; 29 s + 3 s is not.
    expect(error.details?.attempts).toBe(2)
    expect(harness.providerCalls()).toBe(2)
  })

  it('asks a rate-limited provider once more after 5 s, not three times', async () => {
    const limited = () =>
      providerResponse(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'slow down' } })
    const recovered = build([limited, transcript])
    expect((await recovered.run()).provider_attempts).toBe(2)
    expect(recovered.sleeps).toEqual([5_000])

    const harness = build([limited, limited, transcript])
    const error = await failure(harness.run)
    expect(error.code).toBe('VOICE_PROVIDER_BUSY')
    expect(error.details).toMatchObject({
      reason: 'PROVIDER_RATE_LIMITED',
      provider_status: 429,
      provider_error_status: 'RESOURCE_EXHAUSTED',
      provider_message: 'slow down',
      attempts: 2,
    })
    expect(harness.providerCalls()).toBe(2)
  })

  it('honours the provider retry hint and skips the retry when it does not fit', async () => {
    const hinted = (seconds: number) => () =>
      new Response(
        JSON.stringify({
          error: {
            status: 'RESOURCE_EXHAUSTED',
            message: 'Quota exceeded, see https://example.com/quota?key=abc',
            details: [{ retryDelay: `${seconds}s` }],
          },
        }),
        { status: 429 }
      )
    const short = build([hinted(7), transcript])
    expect((await short.run()).provider_attempts).toBe(2)
    expect(short.sleeps).toEqual([7_000])

    const long = build([hinted(40), transcript])
    const error = await failure(long.run)
    expect(error.details).toMatchObject({
      reason: 'PROVIDER_RATE_LIMITED',
      attempts: 1,
      retry_after_ms: 40_000,
      provider_message: 'Quota exceeded, see [link]',
    })
    expect(long.providerCalls()).toBe(1)
  })

  it('does not retry a rejected request and names the class', async () => {
    const harness = build([
      () => providerResponse(400, { error: { status: 'INVALID_ARGUMENT', message: 'bad audio' } }),
      transcript,
    ])
    const error = await failure(harness.run)
    expect(error.code).toBe('VOICE_INPUT_PROVIDER_ERROR')
    expect(error.statusCode).toBe(502)
    expect(error.details).toMatchObject({
      provider_status: 400,
      provider_error_status: 'INVALID_ARGUMENT',
      reason: 'PROVIDER_REJECTED_REQUEST',
      cause_code: 'PROVIDER_HTTP_ERROR',
      attempts: 1,
    })
    expect(harness.providerCalls()).toBe(1)
  })

  it('does not retry a provider 500', async () => {
    const harness = build([
      () => providerResponse(500, { error: { status: 'INTERNAL' } }),
      transcript,
    ])
    const error = await failure(harness.run)
    expect(error.details).toMatchObject({ reason: 'PROVIDER_SERVER_ERROR', attempts: 1 })
    expect(harness.providerCalls()).toBe(1)
  })

  it('lets the budget boundary stop a retry', async () => {
    const harness = build([busy, transcript], { denyBudgetFromAttempt: 2 })
    const error = await failure(harness.run)
    expect(error.code).toBe('AI_BUDGET_EXCEEDED')
    expect(error.statusCode).toBe(429)
    expect(error.details).toMatchObject({ attempts: 1 })
    expect(harness.providerCalls()).toBe(1)
  })

  it('keeps the redacted Google 402 explanation for billing feedback', async () => {
    const message = 'Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects'
    const harness = build([() => providerResponse(402, { error: {
      status: 'RESOURCE_EXHAUSTED', message: `${message}; api_key=synthetic-secret` } })])
    const error = await failure(harness.run)
    expect(error.details).toMatchObject({ reason: 'PROVIDER_BILLING_REQUIRED', provider_status: 402,
      provider_message: expect.stringContaining(message), retryable: false })
    expect(JSON.stringify(error.details)).not.toContain('synthetic-secret')
    expect(harness.providerCalls()).toBe(1)
  })

  it('reports a provider timeout as its own class', async () => {
    const harness = build([
      () => {
        throw new DOMException('The operation timed out.', 'TimeoutError')
      },
    ])
    const error = await failure(harness.run)
    expect(error.code).toBe('VOICE_INPUT_PROVIDER_ERROR')
    expect(error.details).toMatchObject({ reason: 'PROVIDER_TIMEOUT', attempts: 1 })
  })
})

describe('VoiceInputTranscriptionService fallback model', () => {
  const FALLBACK = { storedFallback: 'gemini-3.5-flash' }

  it('sends the same recording to the fallback model when the selected one stays busy', async () => {
    const harness = build([busy, busy, busy, transcript], FALLBACK)
    const result = await harness.run()
    expect(result.text).toBe('hello world')
    expect(result).toMatchObject({
      model: 'gemini-3.5-flash',
      model_used: 'gemini-3.5-flash',
      selected_model: 'gemini-3.8-flash',
      fallback_used: true,
      provider_attempts: 4,
      primary_failure: {
        model: 'gemini-3.8-flash',
        code: 'VOICE_PROVIDER_BUSY',
        reason: 'PROVIDER_BUSY',
        provider_status: 503,
        provider_error_status: 'UNAVAILABLE',
        provider_message: 'This model is experiencing high demand.',
        attempts: 3,
      },
    })
    // Every physical call is accounted under the model it went to.
    expect(harness.models).toEqual([
      'gemini-3.8-flash',
      'gemini-3.8-flash',
      'gemini-3.8-flash',
      'gemini-3.5-flash',
    ])
  })

  it('makes no fallback call when the selected model answers', async () => {
    const harness = build([transcript, transcript], FALLBACK)
    const result = await harness.run()
    expect(result).toMatchObject({
      model_used: 'gemini-3.8-flash',
      fallback_used: false,
      primary_failure: null,
      provider_attempts: 1,
    })
    expect(harness.providerCalls()).toBe(1)
  })

  it('uses the product default when no fallback was ever stored', async () => {
    const harness = build(
      [() => providerResponse(500, { error: { status: 'INTERNAL' } }), transcript],
      {
        storedFallback: undefined,
      }
    )
    const result = await harness.run()
    expect(result).toMatchObject({ model_used: 'gemini-3.5-flash', fallback_used: true })
    expect(result.primary_failure).toMatchObject({ reason: 'PROVIDER_SERVER_ERROR', attempts: 1 })
  })

  it('has no fallback when it was switched off or would be the selected model itself', async () => {
    const off = build([busy, busy, busy, transcript], { storedFallback: null })
    expect((await failure(off.run)).code).toBe('VOICE_PROVIDER_BUSY')
    expect(off.providerCalls()).toBe(3)

    const same = build([busy, busy, busy, transcript], {
      storedFallback: undefined,
      primary: 'gemini-3.5-flash',
    })
    expect((await failure(same.run)).code).toBe('VOICE_PROVIDER_BUSY')
    expect(same.providerCalls()).toBe(3)
  })

  it('does not fall back for a rejected request', async () => {
    const harness = build(
      [() => providerResponse(400, { error: { status: 'INVALID_ARGUMENT' } }), transcript],
      FALLBACK
    )
    const error = await failure(harness.run)
    expect(error.details).toMatchObject({ reason: 'PROVIDER_REJECTED_REQUEST' })
    expect(harness.providerCalls()).toBe(1)
  })

  it('stops at a budget refusal instead of reaching the fallback', async () => {
    const harness = build([busy, transcript], { ...FALLBACK, denyBudgetFromAttempt: 2 })
    expect((await failure(harness.run)).code).toBe('AI_BUDGET_EXCEEDED')
    expect(harness.providerCalls()).toBe(1)
  })

  it('lets the budget boundary refuse the fallback call itself', async () => {
    const harness = build([busy, busy, busy, transcript], { ...FALLBACK, denyBudgetFromAttempt: 4 })
    const error = await failure(harness.run)
    expect(error.code).toBe('AI_BUDGET_EXCEEDED')
    expect(error.details).toMatchObject({
      fallback_attempted: true,
      primary_failure: { code: 'VOICE_PROVIDER_BUSY' },
    })
    expect(harness.providerCalls()).toBe(3)
  })

  it('names both models when the fallback fails too', async () => {
    const harness = build([busy, busy, busy, busy, busy, busy], FALLBACK)
    const error = await failure(harness.run)
    expect(error.code).toBe('VOICE_PROVIDER_BUSY')
    expect(error.details).toMatchObject({
      model: 'gemini-3.5-flash',
      fallback_attempted: true,
      attempts: 3,
      primary_failure: { model: 'gemini-3.8-flash', reason: 'PROVIDER_BUSY', attempts: 3 },
    })
    expect(harness.providerCalls()).toBe(6)
  })

  it('goes to the fallback after a rate limit and reports the stored length', async () => {
    const harness = build(
      [
        () => providerResponse(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'slow' } }),
        () => providerResponse(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'slow' } }),
        transcript,
      ],
      FALLBACK
    )
    const result = await harness.run()
    expect(result).toMatchObject({ model_used: 'gemini-3.5-flash', fallback_used: true })
    expect(result.primary_failure).toMatchObject({ reason: 'PROVIDER_RATE_LIMITED', attempts: 2 })
    expect(harness.models).toEqual(['gemini-3.8-flash', 'gemini-3.8-flash', 'gemini-3.5-flash'])
    expect(result.audio.duration_ms).toBe(16_000)
    // No item unit is handed to accounting, so a token price can apply.
    expect(harness.itemCounts.every((count) => count === undefined)).toBe(true)
  })
})

describe('VoiceInputTranscriptionService compare mode', () => {
  const BOTH = ['gemini-3.8-flash', 'gemini-3.5-flash']

  it('sends the recording to every model and returns one variant each', async () => {
    const harness = build([], {
      compare: BOTH,
      byModel: { 'gemini-3.8-flash': transcript, 'gemini-3.5-flash': transcript },
    })
    const result = await harness.run()
    expect(result).toMatchObject({
      compare_used: true,
      fallback_used: false,
      model_used: 'gemini-3.8-flash',
      provider_attempts: 2,
    })
    expect(result.transcripts.map((entry) => [entry.model, entry.status, entry.text])).toEqual([
      ['gemini-3.8-flash', 'ok', 'hello world'],
      ['gemini-3.5-flash', 'ok', 'hello world'],
    ])
    expect([...harness.models].sort()).toEqual(['gemini-3.5-flash', 'gemini-3.8-flash'])
  })

  it('reads the recording once for a job: the selected model only, and the job on the usage row', async () => {
    const harness = build([], {
      compare: BOTH,
      byModel: { 'gemini-3.8-flash': transcript, 'gemini-3.5-flash': transcript },
    })
    const result = await harness.service.transcribe(
      ASSET,
      { tenantId: TENANT, userId: USER, requestId: null, jobId: 'job-9' },
      { compare: false }
    )
    expect(result).toMatchObject({ compare_used: false, model_used: 'gemini-3.8-flash' })
    expect(harness.models).toEqual(['gemini-3.8-flash'])
    expect(harness.providerCalls()).toBe(1)
    expect(harness.jobIds).toEqual(['job-9'])

    // The voice note on /work is untouched: compare mode as configured, no job.
    const note = build([], {
      compare: BOTH,
      byModel: { 'gemini-3.8-flash': transcript, 'gemini-3.5-flash': transcript },
    })
    expect((await note.run()).compare_used).toBe(true)
    expect(note.providerCalls()).toBe(2)
    expect(note.jobIds).toEqual([null, null])
  })

  it('keeps a failed model as a typed failure and does not substitute it', async () => {
    const harness = build([], {
      compare: BOTH,
      byModel: {
        'gemini-3.8-flash': () =>
          providerResponse(400, { error: { status: 'INVALID_ARGUMENT', message: 'no' } }),
        'gemini-3.5-flash': transcript,
      },
    })
    const result = await harness.run()
    expect(result.model_used).toBe('gemini-3.5-flash')
    expect(result.transcripts[0]).toMatchObject({
      model: 'gemini-3.8-flash',
      status: 'failed',
      text: null,
      failure: { code: 'VOICE_INPUT_PROVIDER_ERROR', reason: 'PROVIDER_REJECTED_REQUEST' },
    })
    expect(result.transcripts[1]).toMatchObject({ model: 'gemini-3.5-flash', status: 'ok' })
    expect(harness.providerCalls()).toBe(2)
  })

  it('answers with the selected model error and all variants when every model fails', async () => {
    const rejected = () => providerResponse(400, { error: { status: 'INVALID_ARGUMENT' } })
    const harness = build([], {
      compare: BOTH,
      byModel: { 'gemini-3.8-flash': rejected, 'gemini-3.5-flash': rejected },
    })
    const error = await failure(harness.run)
    expect(error.code).toBe('VOICE_INPUT_PROVIDER_ERROR')
    expect(error.details).toMatchObject({ model: 'gemini-3.8-flash' })
    expect((error.details?.transcripts as unknown[]).length).toBe(2)
  })

  it('ignores ids that are not verified registry models', async () => {
    const harness = build([transcript], { compare: ['gemini-3.8-live', 'nope'] })
    const result = await harness.run()
    expect(result.compare_used).toBe(false)
    expect(result.transcripts).toEqual([])
  })
})

describe('VoiceInputTranscriptionService provider key issues', () => {
  const quota = () =>
    providerResponse(429, {
      error: {
        status: 'RESOURCE_EXHAUSTED',
        message:
          'You exceeded your current quota, please check your plan and billing details. ' +
          '* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-3.8-flash\nPlease retry in 8h17m6.6s',
      },
    })

  it('names an exhausted quota, does not ask again and still uses the fallback', async () => {
    const harness = build([quota, transcript], { storedFallback: 'gemini-3.5-flash' })
    const result = await harness.run()
    expect(result).toMatchObject({ model_used: 'gemini-3.5-flash', fallback_used: true })
    expect(result.primary_failure).toMatchObject({
      code: 'VOICE_PROVIDER_KEY_ISSUE',
      reason: 'PROVIDER_QUOTA_EXHAUSTED',
      quota_limit: 20,
      quota_free_tier: true,
      quota_metric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
      retry_after_ms: 29_826_600,
      attempts: 1,
    })
    expect(result.primary_failure?.available_again_at).toBe(new Date(29_826_600).toISOString())
    expect(harness.sleeps).toEqual([])
  })

  it('answers 409 with the quota facts when there is no fallback', async () => {
    const harness = build([quota, transcript])
    const error = await failure(harness.run)
    expect(error.code).toBe('VOICE_PROVIDER_KEY_ISSUE')
    expect(error.statusCode).toBe(409)
    expect(error.details).toMatchObject({ reason: 'PROVIDER_QUOTA_EXHAUSTED', quota_limit: 20 })
    expect(harness.providerCalls()).toBe(1)
  })

  it('does not send the recording to the fallback when the key itself is rejected', async () => {
    const harness = build(
      [
        () =>
          providerResponse(403, {
            error: { status: 'PERMISSION_DENIED', message: 'API key not valid.' },
          }),
        transcript,
      ],
      { storedFallback: 'gemini-3.5-flash' }
    )
    const error = await failure(harness.run)
    expect(error.code).toBe('VOICE_PROVIDER_KEY_ISSUE')
    expect(error.details).toMatchObject({ reason: 'PROVIDER_CREDENTIAL_INVALID', attempts: 1 })
    expect(harness.providerCalls()).toBe(1)
  })
})

describe('VoiceInputTranscriptionService plain transcription models', () => {
  it('sends the recording alone and reads the transcription part', async () => {
    const bodies: any[] = []
    const harness = build([], {
      compare: ['gemini-3.8-flash', 'gemini-3.5-transcribe'],
      byModel: {
        'gemini-3.8-flash': transcript,
        'gemini-3.5-transcribe': () =>
          providerResponse(200, {
            candidates: [
              {
                finishReason: 'STOP',
                content: { parts: [{ audioTranscription: { text: ' Guten Morgen. ' } }] },
              },
            ],
            usageMetadata: { promptTokenCount: 171, totalTokenCount: 171 },
          }),
      },
      onRequest: (url: string, body: any) => bodies.push([url, body]),
    })
    const result = await harness.run()
    expect(result.transcripts[1]).toMatchObject({
      model: 'gemini-3.5-transcribe',
      status: 'ok',
      text: 'Guten Morgen.',
      language: null,
      tokens: { input: 171, output: null, total: 171 },
    })
    const plain = bodies.find(([url]) => url.includes('gemini-3.5-transcribe'))![1]
    expect(plain.generationConfig).toBeUndefined()
    expect(plain.contents[0].parts).toHaveLength(1)
    expect(plain.contents[0].parts[0].inline_data.mime_type).toBe('audio/webm')
    const json = bodies.find(([url]) => url.includes('gemini-3.8-flash'))![1]
    expect(json.generationConfig.responseMimeType).toBe('application/json')
  })

  it('strips a markdown fence from a plain text answer', async () => {
    const harness = build([], {
      compare: ['gemini-3.5-transcribe'],
      byModel: {
        'gemini-3.5-transcribe': () =>
          providerResponse(200, {
            candidates: [
              { finishReason: 'STOP', content: { parts: [{ text: '```\nHallo Welt\n```' }] } },
            ],
          }),
      },
    })
    expect((await harness.run()).text).toBe('Hallo Welt')
  })
})

describe('VoiceInputTranscriptionService pieces of a long recording', () => {
  const context = { tenantId: TENANT, userId: USER, requestId: 'req-1' }
  const serverError = () => providerResponse(500, { error: { status: 'INTERNAL', message: 'x' } })

  it('sends every piece through the same accounted request, with the piece mime', async () => {
    const bodies: any[] = []
    const harness = build([transcript, transcript], {
      storedFallback: null,
      onRequest: (_url, body) => bodies.push(body),
    })
    const recording = await harness.service.authorizeRecording(ASSET, context)
    expect(recording).toMatchObject({ versionId: 'version-1', mime: 'audio/webm' })
    const transcriber = await harness.service.openSegmentTranscriber(ASSET, context, recording)
    const first = await transcriber.transcribe({ mime: 'audio/ogg', bytes: Buffer.from('one') })
    const second = await transcriber.transcribe({ mime: 'audio/ogg', bytes: Buffer.from('two') })
    expect(first).toMatchObject({
      text: 'hello world',
      language: 'en',
      model: 'gemini-3.8-flash',
      fallback_used: false,
      usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
    })
    expect(second.text).toBe('hello world')
    // One accounted provider attempt per piece: the ledger sees each of them.
    expect(harness.accounted).toEqual(['attempt-1', 'attempt-2'])
    expect(bodies.map((body) => body.contents[0].parts[1].inline_data)).toEqual([
      { mime_type: 'audio/ogg', data: Buffer.from('one').toString('base64') },
      { mime_type: 'audio/ogg', data: Buffer.from('two').toString('base64') },
    ])
  })

  it('applies the fallback model rule to a piece', async () => {
    const harness = build([serverError, transcript], { storedFallback: undefined })
    const recording = await harness.service.authorizeRecording(ASSET, context)
    const transcriber = await harness.service.openSegmentTranscriber(ASSET, context, recording)
    const piece = await transcriber.transcribe({ mime: 'audio/ogg', bytes: Buffer.from('one') })
    expect(piece.fallback_used).toBe(true)
    expect(piece.selected_model).toBe('gemini-3.8-flash')
    expect(piece.model).not.toBe('gemini-3.8-flash')
    expect(piece.primary_failure?.reason).toBe('PROVIDER_SERVER_ERROR')
    expect(harness.models).toEqual(['gemini-3.8-flash', piece.model])
  })

  it('surfaces a budget refusal for a piece as the typed error', async () => {
    const harness = build([transcript], { storedFallback: null, denyBudgetFromAttempt: 1 })
    const recording = await harness.service.authorizeRecording(ASSET, context)
    const transcriber = await harness.service.openSegmentTranscriber(ASSET, context, recording)
    const error = await failure(() =>
      transcriber.transcribe({ mime: 'audio/ogg', bytes: Buffer.from('one') })
    )
    expect(error.code).toBe('AI_BUDGET_EXCEEDED')
    expect(harness.providerCalls()).toBe(0)
  })
})

/**
 * A model chosen ON THE PROCESS ("Audio → Präsentation") instead of the workspace voice setting.
 * What these hold: the endpoint and the credential are derived from the registry entry's PROVIDER,
 * so an explicitly chosen Gemini model needs no per-model list anywhere; the fallback rule is
 * unchanged; an id the voice registry does not know is refused before a provider is called; and a
 * caller that names no model behaves exactly as before.
 */
describe('VoiceInputTranscriptionService — a model chosen on the process', () => {
  const context = { tenantId: TENANT, userId: USER, requestId: 'req-1' }

  it('sends an explicitly chosen Gemini model to the Google endpoint, key looked up by provider', async () => {
    const urls: string[] = []
    const harness = build([transcript], {
      primary: 'gemini-3.8-flash',
      storedFallback: null,
      onRequest: (url) => urls.push(url),
    })

    const result = await harness.service.transcribe(ASSET, context, { model: 'gemini-3.5-flash' })

    expect(urls).toHaveLength(1)
    expect(urls[0]).toContain('/models/gemini-3.5-flash:generateContent')
    expect(harness.models).toEqual(['gemini-3.5-flash'])
    expect(result).toMatchObject({ model: 'gemini-3.5-flash', fallback_used: false })
    // The registry's own credential names for `google`, tried in order and stopped at the first hit.
    expect(harness.credentialProviders).toEqual(['google'])
  })

  it('keeps the fallback rule for an explicitly chosen model', async () => {
    const harness = build([busy, busy, busy, transcript], {
      primary: 'gemini-3.8-flash',
      storedFallback: 'gemini-3.5-flash',
    })

    const result = await harness.service.transcribe(ASSET, context, {
      model: 'gemini-3.5-flash-lite',
    })

    expect(result).toMatchObject({
      selected_model: 'gemini-3.5-flash-lite',
      fallback_used: true,
      model_used: 'gemini-3.5-flash',
    })
    expect(harness.models).toEqual([
      'gemini-3.5-flash-lite',
      'gemini-3.5-flash-lite',
      'gemini-3.5-flash-lite',
      'gemini-3.5-flash',
    ])
  })

  it('refuses a model the voice registry does not know, before any provider call', async () => {
    const harness = build([transcript], { primary: 'gemini-3.8-flash', storedFallback: null })

    const error = await failure(() =>
      harness.service.transcribe(ASSET, context, { model: 'qwen3-asr-flash' })
    )

    // There is no qwen model in the voice registry: a qwen id is not "another transport", it is
    // not a voice model at all, and the recording is never sent anywhere.
    expect(error.code).toBe('VOICE_INPUT_MODEL_NOT_CONFIGURED')
    expect(harness.providerCalls()).toBe(0)
  })

  it('keeps the workspace voice model for a caller that names none', async () => {
    const urls: string[] = []
    const harness = build([transcript], {
      primary: 'gemini-3.8-flash',
      storedFallback: null,
      onRequest: (url) => urls.push(url),
    })

    await harness.run()

    expect(urls).toHaveLength(1)
    expect(urls[0]).toContain('/models/gemini-3.8-flash:generateContent')
    expect(harness.models).toEqual(['gemini-3.8-flash'])
  })
})

/** The instruction this path sent before coarse time marks existed; the off path must stay on it. */
const BASELINE_INSTRUCTION =
  'Transcribe the speech in this audio recording verbatim, in the language that is spoken. ' +
  'Do not translate, summarise, answer, correct or add anything. ' +
  'Return JSON with "text" = the complete transcript (an empty string when there is no speech) ' +
  'and "language" = the BCP-47 code of the spoken language.'

/** The whole request body of the off path, captured; equality against it is the byte check. */
const BASELINE_BODY = {
  contents: [
    {
      role: 'user',
      parts: [{ text: BASELINE_INSTRUCTION }, { inline_data: { mime_type: 'audio/webm', data: 'YXVkaW8=' } }],
    },
  ],
  generationConfig: {
    temperature: 0,
    responseMimeType: 'application/json',
    responseSchema: {
      type: 'OBJECT',
      properties: { text: { type: 'STRING' }, language: { type: 'STRING' } },
      required: ['text'],
    },
  },
}

/** A structured answer whose transcript is `text`; the harness recording is 16 s long. */
const markedTranscript = (text: string) => () =>
  providerResponse(200, {
    candidates: [
      {
        finishReason: 'STOP',
        content: { parts: [{ text: JSON.stringify({ text, language: 'de' }) }] },
      },
    ],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 },
  })

describe('coarse time marks — validation of what the model wrote', () => {
  it('keeps monotonic marks inside the recording and writes them in the long path format', () => {
    const result = normalizeCoarseTimeMarks(
      '[00:00] Guten Morgen zusammen.\n[00:09] Wir sprechen über Termine.',
      16
    )

    expect(result.marks).toEqual(['[00:00:00]', '[00:00:09]'])
    expect(result.dropped).toBe(0)
    // `[mm:ss]` from the model is stored as the existing `[hh:mm:ss]`, not as a second format.
    expect(result.text).toBe(
      '[00:00:00] Guten Morgen zusammen.\n[00:00:09] Wir sprechen über Termine.'
    )
  })

  it('drops a mark that runs backwards and keeps the sentences around it', () => {
    const result = normalizeCoarseTimeMarks(
      '[00:00:10] Erster Satz.\n[00:00:04] Zweiter Satz.\n[00:00:12] Dritter Satz.',
      16
    )

    expect(result.marks).toEqual(['[00:00:10]', '[00:00:12]'])
    expect(result.dropped).toBe(1)
    expect(result.text).toBe(
      '[00:00:10] Erster Satz.\nZweiter Satz.\n[00:00:12] Dritter Satz.'
    )
  })

  it('drops a mark past the end of the recording instead of shifting it', () => {
    const result = normalizeCoarseTimeMarks('[00:00:20] Zu spät.\n[00:00:05] Noch da.', 16)

    expect(result.marks).toEqual(['[00:00:05]'])
    expect(result.dropped).toBe(1)
    expect(result.text).toBe('Zu spät.\n[00:00:05] Noch da.')
  })

  it('drops a malformed mark and keeps the sentence it prefixed', () => {
    const result = normalizeCoarseTimeMarks('[1:07] Eine Sekunde.\n[00:70] Ungültig.', 16)

    expect(result.marks).toEqual([])
    expect(result.dropped).toBe(2)
    expect(result.text).toBe('Eine Sekunde.\nUngültig.')
  })

  it('stores no marks when nothing survives, and does not fail', () => {
    const result = normalizeCoarseTimeMarks('[00:20:00] Alles ausserhalb.\n[00:30:00] Auch.', 16)

    expect(result.marks).toEqual([])
    expect(result.dropped).toBe(2)
    // Today's short-recording text: sentences, no time in front of them.
    expect(result.text).toBe('Alles ausserhalb.\nAuch.')
  })

  it('validates nothing when the recording has no known duration', () => {
    const result = normalizeCoarseTimeMarks('[00:00:05] Ohne Länge.\nSatz zwei.', null)

    expect(result.marks).toEqual([])
    expect(result.dropped).toBe(1)
    expect(result.text).toBe('Ohne Länge.\nSatz zwei.')
  })

  it('leaves a transcript without marks untouched', () => {
    const result = normalizeCoarseTimeMarks('Nur Text.\nZweite Zeile.', 16)

    expect(result.marks).toEqual([])
    expect(result.dropped).toBe(0)
    expect(result.text).toBe('Nur Text.\nZweite Zeile.')
  })
})

describe('coarse time marks — the single-request transcription path', () => {
  it('asks for marks and stores only the validated ones when the presentation job sets the flag', async () => {
    const bodies: any[] = []
    const harness = build(
      [markedTranscript('[00:00:00] Guten Morgen.\n[00:20:00] Ausserhalb.\n[00:09] Zweiter Satz.')],
      { storedFallback: null, onRequest: (_url, body) => bodies.push(body) }
    )

    const result = await harness.run({ coarse_time_marks: true, compare: false })

    const asked = bodies[0].contents[0].parts[0].text as string
    expect(asked.startsWith(BASELINE_INSTRUCTION)).toBe(true)
    expect(asked).toContain('[hh:mm:ss]')
    expect(result.text).toBe('[00:00:00] Guten Morgen.\nAusserhalb.\n[00:00:09] Zweiter Satz.')
    // The recording's own length travels on, unchanged, next to the marked text.
    expect(result.audio.duration_ms).toBe(16000)
  })

  it('stores the plain transcript when the model answers the request without any mark', async () => {
    const harness = build([markedTranscript('Guten Morgen.\nZweiter Satz.')], {
      storedFallback: null,
    })

    const result = await harness.run({ coarse_time_marks: true, compare: false })

    expect(result.text).toBe('Guten Morgen.\nZweiter Satz.')
  })

  it('sends the off path the byte-identical prompt it sends today', async () => {
    const bodies: any[] = []
    const harness = build([transcript], {
      storedFallback: null,
      onRequest: (_url, body) => bodies.push(body),
    })

    await harness.run()

    expect(bodies[0].contents[0].parts[0].text).toBe(BASELINE_INSTRUCTION)
    expect(JSON.stringify(bodies[0])).toBe(JSON.stringify(BASELINE_BODY))
  })

  it('sends an explicit false the same body as no option at all', async () => {
    const bodies: any[] = []
    const harness = build([transcript, transcript], {
      storedFallback: null,
      onRequest: (_url, body) => bodies.push(body),
    })

    const implicit = await harness.run()
    const explicit = await harness.run({ coarse_time_marks: false })

    expect(implicit.text).toBe('hello world')
    expect(explicit.text).toBe('hello world')
    expect(JSON.stringify(bodies[1])).toBe(JSON.stringify(bodies[0]))
    expect(JSON.stringify(bodies[0])).toBe(JSON.stringify(BASELINE_BODY))
  })
})
