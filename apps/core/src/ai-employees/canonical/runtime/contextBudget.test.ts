import { describe, expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_MAX_TRANSCRIPT_MESSAGES,
  estimateRuntimePromptTokens,
  estimateProviderPromptTokens,
  knownContextWindowTokens,
  resolveContextBudgetPolicy,
  shouldCompactTranscript,
  resolveContextBudgetTokenCount,
  observeContextBudgetProviderUsage,
  readLastContextBudgetProviderUsage,
} from './contextBudget'
import { getProviderModelCapability } from '../../../ai-runtime/capabilities'
import { fromCanonicalAgentMessages } from '../../../ai-runtime/messages'
import { openAIStyleMessages } from '../../../ai-runtime/adapters/shared'

describe('Canonical agent runtime context budget policy', () => {
  it.each([60, 80, 95])('uses the saved %i percent at the exact boundary across main calls', percent => {
    const capability = getProviderModelCapability({ provider: 'tokenplan', model: 'deepseek-v4.1-flash-1214' })
    const runtimeFlags = { context_budget: { compression_trigger_ratio: percent / 100, max_transcript_messages: 999 } }
    for (const mode of [{ frozenChat: true }, { frozenChat: true, proactiveChat: true }, { frozenChat: false }]) {
      const policy = resolveContextBudgetPolicy({ ...mode, runtimeFlags, capability })
      const threshold = percent * 10_000
      expect(policy.compressionTriggerTokens).toBe(threshold)
      expect(policy.effectivePromptTriggerTokens).toBe(threshold)
      expect(policy.requireProviderCapacityRejection).toBe(false)
      const input = { policy, systemPrompt: '', messages: [] }
      expect(shouldCompactTranscript({ ...input, estimatedPromptTokens: threshold - 1 })).toBe(false)
      expect(shouldCompactTranscript({ ...input, estimatedPromptTokens: threshold })).toBe(true)
    }
  })

  it('defaults to the model share and preserves an explicit legacy threshold without mutating flags', () => {
    const capability = { contextWindow: 1_000_000, maxInputTokens: 1_000_000 } as any
    const flags = { context_budget: { compression_trigger_tokens: 20_000 } }
    const before = JSON.stringify(flags)
    const b = resolveContextBudgetPolicy({ frozenChat: true, proactiveChat: true, runtimeFlags: flags })
    expect(b.effectivePromptTriggerTokens).toBe(20_000)
    expect(resolveContextBudgetPolicy({ frozenChat: true, capability }).compressionTriggerTokens).toBe(800_000)
    expect(resolveContextBudgetPolicy({ capability: { ...capability, contextWindow: 128_000 },
      maxOutputTokens: 8_000 }).effectivePromptTriggerTokens).toBe(102_400)
    expect(JSON.stringify(flags)).toBe(before)
  })

  it('respects a separate input limit without subtracting the answer a second time', () => {
    const capability = { contextWindow: 1_000_000, maxInputTokens: 128_000, maxThinkingInputTokens: 100_000 } as any
    expect(resolveContextBudgetPolicy({ frozenChat: true, capability, maxOutputTokens: 8_000 }).effectivePromptTriggerTokens).toBe(128_000)
    expect(resolveContextBudgetPolicy({ frozenChat: true, capability, maxOutputTokens: 8_000, thinkingEnabled: true }).effectivePromptTriggerTokens).toBe(100_000)
    const disabled = resolveContextBudgetPolicy({ frozenChat: true, runtimeFlags: { context_budget: { enabled: false } } })
    expect(shouldCompactTranscript({ policy: disabled, systemPrompt: '', messages: [], estimatedPromptTokens: 999_999 })).toBe(false)
  })

  it('estimates the assembled provider input once, after native transcript conversion', () => {
    const original = [
      { role: 'assistant' as const, content: JSON.stringify({ type: 'tool_call',
        tool_use_id: 'read-1', tool: 'workspace_read', payload: { asset_id: 'asset-1' },
        assistant_content: 'Reading the contract.' }) },
      { role: 'user' as const, content: JSON.stringify({ type: 'tool_result',
        tool_use_id: 'read-1', tool: 'workspace_read', payload: { asset_id: 'asset-1' },
        result: 'Exact contract clause 4.' }) },
    ]
    const messages = openAIStyleMessages(fromCanonicalAgentMessages([
      { role: 'system', content: 'Frozen owner prefix.' }, ...original,
    ], { toolReplayMode: 'strict_text_fallback' }).value)
    const tools = [{ type: 'function', function: { name: 'workspace_read', parameters: { type: 'object' } } }]
    const request = { model: 'qwen3.8-flash', messages, tools, max_tokens: 600,
      tool_choice: 'none', response_format: { type: 'json_object' } }

    expect((messages[2] as any).role).toBe('tool')
    // The existing converter intentionally retains the result envelope as provider tool data.
    expect((messages[2] as any).content).toBe(original[1]!.content)
    expect(JSON.stringify(messages).match(/Exact contract clause 4\./g)).toHaveLength(1)
    expect(estimateProviderPromptTokens(request)).toBe(
      Math.ceil(JSON.stringify({ messages, tools }).length / 3)
    )
    expect(estimateProviderPromptTokens({ ...request, max_tokens: 100_000 })).toBe(
      estimateProviderPromptTokens(request)
    )
    expect(original[1]!.content).toContain('tool_result')
  })

  it('keeps the configured share for direct DeepSeek and reports the remaining answer space', () => {
    const capability = getProviderModelCapability({
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
    })

    const policy = resolveContextBudgetPolicy({
      capability,
      maxOutputTokens: capability?.defaultMaxTokens ?? null,
    })

    expect(policy.contextWindowTokens).toBe(1_000_000)
    expect(policy.compressionTriggerTokens).toBe(800_000)
    expect(policy.outputReserveTokens).toBe(200_000)
    expect(policy.effectivePromptTriggerTokens).toBe(800_000)
    expect(policy.maxTranscriptMessages).toBe(DEFAULT_MAX_TRANSCRIPT_MESSAGES)
    expect(policy.preserveRecentMessages).toBe(50)
  })

  it('leaves 40k for the answer at 80% of the Claude 4.5 window', () => {
    const capability = getProviderModelCapability({ provider: 'anthropic', model: 'claude-haiku-4-5-20251001' })
    expect(resolveContextBudgetPolicy({ capability })).toMatchObject({
      contextWindowTokens: 200_000, effectivePromptTriggerTokens: 160_000, outputReserveTokens: 40_000,
    })
  })

  it('uses runtime flag overrides when present', () => {
    const policy = resolveContextBudgetPolicy({
      runtimeFlags: {
        context_budget: {
          context_window_tokens: 200_000,
          compression_trigger_tokens: 100_000,
          max_transcript_messages: 42,
          preserve_recent_messages: 12,
        },
      },
      maxOutputTokens: 8_000,
    })

    expect(policy.contextWindowTokens).toBe(200_000)
    expect(policy.compressionTriggerTokens).toBe(100_000)
    expect(policy.effectivePromptTriggerTokens).toBe(100_000)
    expect(policy.maxTranscriptMessages).toBe(42)
    expect(policy.preserveRecentMessages).toBe(12)
  })

  it('names a run\'s window only where the profile or the catalogue declares one', () => {
    const owner = getProviderModelCapability({ provider: 'tokenplan', model: 'deepseek-v4.1-flash-1214' })
    expect(knownContextWindowTokens(null, owner)).toBe(1_000_000)
    expect(knownContextWindowTokens({ context_budget: { context_window_tokens: 200_000 } }, owner)).toBe(1_000_000)
    expect(knownContextWindowTokens({ context_budget: { context_window_tokens: 200_000 } }, null)).toBe(200_000)
    expect(knownContextWindowTokens({}, null)).toBeNull()
    expect(knownContextWindowTokens({}, getProviderModelCapability({ provider: 'tokenplan', model: 'auto' }))).toBeNull()
  })

  it('falls back to a conservative default context window for unknown models', () => {
    const policy = resolveContextBudgetPolicy({})

    expect(policy.contextWindowTokens).toBe(DEFAULT_CONTEXT_WINDOW_TOKENS)
    expect(policy.compressionTriggerTokens).toBe(Math.floor(DEFAULT_CONTEXT_WINDOW_TOKENS * 0.8))
  })

  it('does not compact when under message and token thresholds', () => {
    const policy = resolveContextBudgetPolicy({
      runtimeFlags: { context_budget: { context_window_tokens: 1_000_000 } },
      maxOutputTokens: 4_096,
    })
    const messages = Array.from({ length: 100 }, (_, index) => ({
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `short message ${index}`,
    }))

    expect(shouldCompactTranscript({ policy, systemPrompt: 'system', messages })).toBe(false)
  })

  it('does not compact when context compaction is disabled', () => {
    const policy = resolveContextBudgetPolicy({
      runtimeFlags: {
        context_budget: {
          enabled: false,
          max_transcript_messages: 2,
        },
      },
    })
    const messages = [
      { role: 'user' as const, content: 'one' },
      { role: 'assistant' as const, content: 'two' },
      { role: 'user' as const, content: 'three' },
    ]

    expect(shouldCompactTranscript({ policy, systemPrompt: 'system', messages })).toBe(false)
  })

  it('does not compact at a legacy message count below the model share', () => {
    const policy = resolveContextBudgetPolicy({
      runtimeFlags: { context_budget: { max_transcript_messages: 2 } },
    })
    const messages = [
      { role: 'user' as const, content: 'one' },
      { role: 'assistant' as const, content: 'two' },
      { role: 'user' as const, content: 'three' },
    ]

    expect(shouldCompactTranscript({ policy, systemPrompt: 'system', messages })).toBe(false)
  })

  it('compacts when conservative token estimate exceeds the effective threshold', () => {
    const policy = resolveContextBudgetPolicy({
      runtimeFlags: {
        context_budget: {
          context_window_tokens: 10_000,
          compression_trigger_tokens: 5_000,
          max_transcript_messages: 999,
        },
      },
      maxOutputTokens: 1_024,
    })
    const messages = [{ role: 'user' as const, content: 'x'.repeat(15_000) }]

    expect(estimateRuntimePromptTokens({ systemPrompt: 'system', messages })).toBeGreaterThan(
      policy.effectivePromptTriggerTokens
    )
    expect(shouldCompactTranscript({ policy, systemPrompt: 'system', messages })).toBe(true)
  })
})


describe('provider-first context accounting', () => {
  it('uses total provider input, reports cache/new separately, and marks missing usage as estimate', () => {
    expect(resolveContextBudgetTokenCount({ estimatedPromptTokens: 999_999,
      providerUsage: { inputTokens: 412_797, cachedInputTokens: 411_648 } })).toEqual({
      inputTokens: 412_797, cachedInputTokens: 411_648, newInputTokens: 1149, source: 'provider',
    })
    for (const inputTokens of [null, NaN, -1]) {
      expect(resolveContextBudgetTokenCount({ estimatedPromptTokens: 123,
        providerUsage: { inputTokens, cachedInputTokens: 0 } })).toEqual({
        inputTokens: 123, cachedInputTokens: null, newInputTokens: null, source: 'estimate',
      })
    }
    expect(resolveContextBudgetTokenCount({ estimatedPromptTokens: 200,
      providerUsage: { inputTokens: 0, cachedInputTokens: null } })).toMatchObject({ inputTokens: 0, source: 'provider', newInputTokens: null })
  })

  it('scopes the last-call lookup to tenant, thread, MAIN runtime and current provider/model', async () => {
    const clauses: unknown[] = []
    const q: any = { leftJoin: () => q, select: () => q, orderBy: () => q,
      where: (...args: unknown[]) => { clauses.push(args); return q },
      limit: (n: number) => { expect(n).toBe(1); return q },
      executeTakeFirst: async () => ({ input_tokens: '5000', cached_input_tokens: '4000', resolved_provider: 'qwen', resolved_model: 'qwen3.8-flash' }) }
    const usage = await readLastContextBudgetProviderUsage({ selectFrom: () => q } as any, {
      tenantId: 'tenant', threadId: 'thread', runtimeKey: 'canonical_agent.chat', provider: 'qwen', model: 'qwen3.8-flash',
    })
    expect(clauses).toEqual([
      ['attempt.tenant_id', '=', 'tenant'], ['attempt.thread_id', '=', 'thread'],
      ['attempt.runtime_key', '=', 'canonical_agent.chat'],
      ['attempt.workload', '!=', 'chat.memory_pass'],
    ])
    expect(usage).toEqual({ inputTokens: 5000, cachedInputTokens: 4000 })
    q.executeTakeFirst = async () => ({ input_tokens: '100', cached_input_tokens: '50', resolved_provider: 'other', resolved_model: 'older-model' })
    expect(await readLastContextBudgetProviderUsage({ selectFrom: () => q } as any, {
      tenantId: 'tenant', threadId: 'thread', runtimeKey: 'canonical_agent.chat', provider: 'qwen', model: 'qwen3.8-flash',
    })).toBeNull() // A changed model never resurrects an older matching call.

  })

  it('selects the latest MAIN receipt when a newer MemoryPass shares its runtime key, without resurrecting old usage', async () => {
    const queries: CompiledQuery[] = [], driver = new DummyDriver()
    // Fixture order is the query's descending started_at/id order.
    const latest: { workload: string; resolved_provider: string; resolved_model: string; input_tokens: string | null; cached_input_tokens: string | null } = {
      workload: 'canonical_agent.chat', resolved_provider: 'qwen', resolved_model: 'qwen3.8-flash', input_tokens: '5000', cached_input_tokens: '4000' }
    const rows = [
      { ...latest, workload: 'chat.memory_pass', input_tokens: '200747', cached_input_tokens: '118784' },
      latest,
      { ...latest, input_tokens: '10000', cached_input_tokens: '9000' },
    ]
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      const excluded = query.sql.includes('"attempt"."workload" !=') ? query.parameters[3] : null
      return { rows: rows.filter(row => row.workload !== excluded).slice(0, 1) }
    } }) as never
    const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
    const scope = { tenantId: 'tenant', threadId: 'thread', runtimeKey: 'canonical_agent.chat', provider: 'qwen', model: 'qwen3.8-flash' }
    try {
      expect(await readLastContextBudgetProviderUsage(db, scope)).toEqual({ inputTokens: 5000, cachedInputTokens: 4000 })
      expect(queries[0]!.sql).toContain('"attempt"."workload" != $4')
      expect(queries[0]!.parameters).toEqual(['tenant', 'thread', 'canonical_agent.chat', 'chat.memory_pass', 1])
      expect(queries[0]!.sql).toContain('order by "attempt"."started_at" desc, "attempt"."id" desc limit')
      latest.input_tokens = null; latest.cached_input_tokens = null
      expect(await readLastContextBudgetProviderUsage(db, scope)).toEqual({ inputTokens: null, cachedInputTokens: null })
      latest.resolved_model = 'newer-main-model'
      expect(await readLastContextBudgetProviderUsage(db, scope)).toBeNull()
    } finally { await db.destroy() }
  })
})


it('keeps live cache accounting and clears a stale measurement when the next call lacks usage', () => {
  const state: any = { run: { id: 'run' }, runtimeFailureObservations: [] }
  observeContextBudgetProviderUsage(state, 0, { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 700 } })
  expect(state.contextBudgetLiveUsage).toEqual({ inputTokens: 1000, cachedInputTokens: 700 })
  expect(state.runtimeFailureObservations[0]).toMatchObject({ kind: 'provider_attempt', promptInputTokens: 1000 })
  observeContextBudgetProviderUsage(state, 1, undefined)
  expect(state.contextBudgetLiveUsage).toBeNull()
  expect(resolveContextBudgetTokenCount({ estimatedPromptTokens: 1200, providerUsage: state.contextBudgetLiveUsage }).source).toBe('estimate')
})
