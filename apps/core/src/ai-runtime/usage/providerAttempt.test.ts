import { describe, expect, it, vi } from 'vitest'
import {
  KyselyProviderAttemptLedger,
  MAX_RAW_PROVIDER_USAGE_BYTES,
  parseProviderUsage,
  safeProviderIdentifier,
  sanitizeRawProviderUsage,
} from './providerAttempt'

describe('provider attempt outcome persistence', () => {
  it('stores the first chunk timing only when the attempt received a stream chunk', async () => {
    const values = vi.fn(() => ({
      onConflict: () => ({
        returning: () => ({
          execute: async () => [{ attempt_id: 'attempt' }],
        }),
      }),
    }))
    const ledger = new KyselyProviderAttemptLedger({ insertInto: () => ({ values }) } as never)
    const outcome = {
      attemptId: 'attempt',
      tenantId: 'tenant',
      terminalStatus: 'succeeded' as const,
      endedAt: new Date(),
      latencyMs: 1200,
    }

    await ledger.finish({ ...outcome, streamCompleted: true, firstChunkMs: 840 })
    await ledger.finish(outcome)

    expect(values).toHaveBeenNthCalledWith(1, [expect.objectContaining({ first_chunk_ms: 840, other_units: {} })])
    expect(values).toHaveBeenNthCalledWith(2, [expect.objectContaining({ first_chunk_ms: null, other_units: {} })])
  })
})

describe('provider attempt usage normalization', () => {
  it('normalizes OpenAI-style usage without retaining content or secrets', () => {
    const parsed = parseProviderUsage({
      id: 'response_1',
      output: [{ content: 'private response' }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 25,
        total_tokens: 125,
        prompt_tokens_details: { cached_tokens: 40 },
        completion_tokens_details: { reasoning_tokens: 7 },
        prompt_text: 'private prompt',
        reasoning_text: 'private reasoning',
        api_key: 'sk-secret',
      },
    })

    expect(parsed.quality).toBe('provider_reported')
    expect(parsed.normalized).toEqual({
      inputTokens: 100,
      cachedInputTokens: 40,
      outputTokens: 25,
      reasoningTokens: 7,
      totalTokens: 125,
    })
    const raw = JSON.stringify(parsed.raw)
    expect(raw).not.toContain('private')
    expect(raw).not.toContain('secret')
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(MAX_RAW_PROVIDER_USAGE_BYTES)
  })

  it('normalizes Anthropic cache units and derives total tokens', () => {
    const parsed = parseProviderUsage({
      usage: {
        input_tokens: 50,
        output_tokens: 10,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 4,
      },
    })

    expect(parsed.normalized).toEqual({
      inputTokens: 50,
      cachedInputTokens: 30,
      cacheWriteInputTokens: 4,
      outputTokens: 10,
      totalTokens: 60,
    })
  })

  it('normalizes DeepSeek cache-hit tokens for exact cache pricing', () => {
    const parsed = parseProviderUsage({
      usage: {
        prompt_tokens: 120,
        prompt_cache_hit_tokens: 40,
        prompt_cache_miss_tokens: 80,
        completion_tokens: 15,
        total_tokens: 135,
      },
    })

    expect(parsed.normalized).toEqual({
      inputTokens: 120,
      cachedInputTokens: 40,
      outputTokens: 15,
      totalTokens: 135,
    })
    expect(parsed.raw).toMatchObject({
      prompt_cache_hit_tokens: 40,
      prompt_cache_miss_tokens: 80,
    })
  })

  it('uses unknown rather than zero when provider usage is missing', () => {
    expect(parseProviderUsage({ id: 'response_1' })).toEqual({
      normalized: {},
      quality: 'unknown',
      raw: null,
      parserVersion: 'provider-usage-v2',
    })
  })

  it('retains bounded provider terminal reasons without inventing missing usage', () => {
    const openAi = parseProviderUsage({ choices: [{ finish_reason: 'length' }] })
    const anthropic = parseProviderUsage({
      stop_reason: 'max_tokens',
      usage: { input_tokens: 12, output_tokens: 4 },
    })
    const unsafe = parseProviderUsage({
      stop_reason: 'private response text must not persist',
      usage: { input_tokens: 12 },
    })

    expect(openAi).toMatchObject({
      quality: 'unknown',
      normalized: {},
      raw: { finish_reason: 'length' },
    })
    expect(anthropic).toMatchObject({
      quality: 'provider_reported',
      raw: { stop_reason: 'max_tokens' },
    })
    expect(unsafe.raw).toMatchObject({ input_tokens: 12 })
    expect(JSON.stringify(unsafe.raw)).not.toContain('private response text')
  })

  it('bounds raw usage entries and drops unapproved nested fields', () => {
    const raw = sanitizeRawProviderUsage({
      input_tokens: 3,
      output_tokens_details: {
        reasoning_tokens: 2,
        content: 'should never persist',
      },
      content: 'private',
      headers: { authorization: 'Bearer secret' },
    })

    expect(raw).toEqual({
      input_tokens: 3,
      output_tokens_details: { reasoning_tokens: 2 },
    })
  })

  it('accepts opaque provider identifiers but rejects arbitrary text', () => {
    expect(safeProviderIdentifier('req_abc-123')).toBe('req_abc-123')
    expect(safeProviderIdentifier('sk-secret')).toBeNull()
    expect(safeProviderIdentifier('token_abc')).toBeNull()
    expect(safeProviderIdentifier('secret message with spaces')).toBeNull()
    expect(safeProviderIdentifier('line\nbreak')).toBeNull()
  })
})
