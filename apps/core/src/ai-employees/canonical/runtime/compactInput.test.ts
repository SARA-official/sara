import { describe, expect, it, vi } from 'vitest'
import type { NativeToolTurnInput } from '../../../ai-runtime/gateway/chatTurnGateway'
import type { ProviderRequest } from '../../../ai-runtime/gateway/types'
import { createRecordingKysely } from '../../../tests/recording-kysely'
import { estimateCompactionTokens, estimateTextTokensConservative, resolveContextBudgetPolicy } from './contextBudget'
import { countCompactInput, withCompactInput } from './compactInput'

const request: NativeToolTurnInput = {
  systemPrompt: 'Owner rules', messages: [{ role: 'user', content: 'Question' }], tools: [],
  runtimeContext: { tenant_id: 'tenant', user_id: 'owner', thread_id: 'thread', trace_id: 'turn',
    runtime_key: 'canonical_agent.chat', lane: 'chat' },
}
const adapter: ProviderRequest = {
  selection_model: 'tokenplan/deepseek-v4.1-flash-1214', provider: 'tokenplan', protocol: 'openai_chat_completions',
  request: { model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'system', content: request.systemPrompt },
    ...request.messages, { role: 'assistant', content: 'Done', reasoning_content: 'ä'.repeat(500) }],
    tools: [{ type: 'function', function: { name: 'workspace_read', description: 'Read.'.repeat(100) } }] },
  sanitized_request_summary: {},
}
const model = { modelId: adapter.selection_model!, compactPolicy: resolveContextBudgetPolicy({
  runtimeFlags: { context_budget: { context_window_tokens: 1000 } },
}) }
const response = { provider: 'openai' as const, toolCalls: [], content: 'Done' }

describe('MAIN input before provider transport', () => {
  it('uses the entire adapter input and checks for a provider receipt even on small requests', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    try {
      const prepare = vi.fn(async () => undefined)
      const send = async (input: NativeToolTurnInput) => {
        await input.inspectMainInput!({ ...adapter, request: { ...adapter.request, messages: request.messages, tools: [] } })
        return response
      }
      await expect(withCompactInput(model, db, request, send, prepare)).resolves.toBe(response)
      expect(queries).toHaveLength(1)
      expect(prepare).not.toHaveBeenCalled()
      const prompt = countCompactInput(adapter.request)
      expect(prompt.inputTokens).toBeGreaterThan(countCompactInput({ ...adapter.request, tools: [] }).inputTokens)
      expect(prompt.inputTokens).toBeGreaterThan(countCompactInput({ ...adapter.request, messages: request.messages }).inputTokens)
      expect(countCompactInput({ ...adapter.request, max_tokens: 12345 })).toEqual(prompt)
    } finally { await db.destroy() }
  })

  it('charges pixels once, never base64, and leaves output unchanged without a provider count', async () => {
    const { default: sharp } = await import('sharp')
    const png = await sharp({ create: { width: 4000, height: 4000, channels: 3, background: 'white' } }).png().toBuffer()
    const { db } = createRecordingKysely(() => [])
    const prepare = vi.fn(async () => undefined)
    try {
      for (const [n, bytes] of [[1, 2 * 1024 * 1024], [3, 700 * 1024]] as const) {
        const image = Buffer.alloc(bytes)
        png.copy(image)
        const content = Array.from({ length: n }, () => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + image.toString('base64') } }))
        const native = { model: adapter.request.model, messages: [{ role: 'user', content }], max_tokens: 1_000_000 }
        await withCompactInput({ ...model, compactPolicy: resolveContextBudgetPolicy({ runtimeFlags: {
          context_budget: { context_window_tokens: 1_000_000 } } }) }, db, request, async input => {
          await input.inspectMainInput!({ ...adapter, request: native })
          return response
        }, prepare)
        expect(native.max_tokens).toBe(1_000_000)
        expect(adapter.sanitized_request_summary.compact_image_tokens).toBe(n * 994)
      }
      expect(prepare).not.toHaveBeenCalled()
    } finally { await db.destroy() }
  })

  it('carries the complete previous receipt and adds only new text to cached and uncached input', () => {
    const first = { messages: [{ role: 'user', content: 'a'.repeat(6000) }] }
    const next = { messages: [...first.messages, { role: 'user', content: 'b'.repeat(150) }] }
    const previous = countCompactInput(first)
    const result = countCompactInput(next, { usage: { inputTokens: 1800, cachedInputTokens: 1600 },
      inputBytes: previous.inputBytes, textTokens: previous.inputTokens })
    expect(result.inputTokens).toBe(1800 + countCompactInput(next).inputTokens - previous.inputTokens)
  })

  it('uses total provider usage at the exact threshold, matches the native and selected IDs, then sends only the recounted form', async () => {
    const receipt = { resolved_model: adapter.request.model, resolved_provider: adapter.provider, protocol: adapter.protocol,
      input_tokens: 799, cached_input_tokens: 755, actor_user_id: 'owner', workload: 'canonical_agent.chat',
      lane: 'chat', terminal_status: 'succeeded', usage_quality: 'provider_reported',
      started_at: new Date(1), ended_at: new Date(2), run_id: 'previous-run', attempt_id: 'previous-attempt' }
    const { db, queries } = createRecordingKysely(() => [
      { ...receipt, request_summary: { model: adapter.request.model, chat_capacity_text_bytes: countCompactInput(adapter.request).inputBytes } },
    ])
    const sent: NativeToolTurnInput[] = []
    const replacement = { ...request, tools: [{ name: 'workspace_read', inputSchema: {}, description: 'Reopen' }] }
    const after = { ...adapter, request: { model: adapter.request.model, messages: request.messages, tools: replacement.tools } }
    const send = async (input: NativeToolTurnInput) => {
      await input.inspectMainInput!(input.tools.length ? after : adapter)
      sent.push(input)
      return response
    }
    const prepare = vi.fn(async () => replacement)
    const recount = vi.fn()
    try {
      await withCompactInput(model, db, request, send, prepare, recount)
      expect(prepare).not.toHaveBeenCalled()
      receipt.input_tokens++
      await withCompactInput(model, db, request, send, prepare, recount)
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ source: 'provider_calibrated_estimate', inputTokens: 800 }), expect.any(Function))
      expect(queries[0]!.parameters).toEqual(expect.arrayContaining(['tenant', 'thread', 'canonical_agent.chat']))
      expect(queries[1]!.parameters).toContain(model.modelId)
      expect(queries[1]!.sql).toContain('THEN attempt.run_id::uuid END')
      expect(sent.map(turn => turn.tools)).toEqual([[], replacement.tools])
      expect(recount).toHaveBeenCalledWith(countCompactInput(after.request))
      receipt.actor_user_id = 'another-person'
      await withCompactInput(model, db, request, send, prepare)
      expect(queries).toHaveLength(3)
      expect(prepare).toHaveBeenCalledTimes(1)
    } finally { await db.destroy() }
  })
})

it('fits only a previously compacted and provider-counted continuation, even on a legacy generation', async () => {
  const { savedCompact } = await import('./compactInput')
  const native: Record<string, unknown> = { ...adapter.request, max_tokens: 500 }
  const summary = { model: native.model }
  const scope = { tenantId: 'tenant', userId: 'owner', conversationId: 'thread', branch: 'session', sessionId: 'session',
    sourceEntityType: 'chat_thread' as const }
  let cut: unknown
  const { db, queries } = createRecordingKysely(() => [{
    resolved_model: native.model, resolved_provider: adapter.provider, protocol: adapter.protocol, input_tokens: 700,
    actor_user_id: 'owner', workload: 'canonical_agent.chat', lane: 'chat', terminal_status: 'succeeded',
    usage_quality: 'provider_reported', ended_at: new Date(), run_id: 'run', request_summary: { ...summary }, metadata: { compact_view: cut },
  }])
  const send = async (input: NativeToolTurnInput) => {
    await input.inspectMainInput!({ ...adapter, request: native, sanitized_request_summary: summary })
    return response
  }
  try {
    const run = async () => withCompactInput(model, db, request, send, async () => undefined, undefined,
      await savedCompact(db, scope, 1, request, model.modelId))
    await run()
    await run()
    expect(native.max_tokens).toBe(500)
    cut = { user: scope.userId, thread: scope.conversationId, keys: ['position'] }
    await run()
    expect(native.max_tokens).toBe(300)
    native.max_tokens = 500
    native.messages = [{ role: 'user', content: 'Unrelated '.repeat(400) }]
    await run()
    expect(native.max_tokens).toBe(500)
    expect(queries).toHaveLength(4)
    expect(queries[0]!.parameters).toContain('conversation_compact')
    expect(queries[0]!.sql).toContain('ai_call_trace')
  } finally { await db.destroy() }
})

it('keeps the provider count of this chat for a request that does not extend the counted one', () => {
  const earlier = countCompactInput({ messages: [{ role: 'user', content: 'a'.repeat(30_000) }] })
  const report = { usage: { inputTokens: earlier.inputTokens / 2, cachedInputTokens: null }, inputBytes: earlier.inputBytes, textTokens: earlier.inputTokens }
  // Shorter, as after a compaction: the estimate at the reported rate.
  const shorter = { messages: [{ role: 'user', content: 'b'.repeat(15_000) }] }
  const plain = countCompactInput(shorter).inputTokens
  expect(countCompactInput(shorter, report)).toMatchObject({ source: 'provider_calibrated_estimate', inputTokens: Math.ceil(plain / 2) })
})

/** A request whose plain estimate is exactly `tokens`. */
const estimated = (tokens: number) => ({ messages: [{ role: 'user', content: 'a'.repeat(3 * tokens -
  JSON.stringify([{ role: 'user', content: '' }]).length - 2) }] })
const counted = (inputTokens: number, textTokens: number) =>
  ({ usage: { inputTokens, cachedInputTokens: null }, inputBytes: 3 * textTokens, textTokens })

it('never counts another request at less than the share at which the chat is compacted', () => {
  // The measured case: 12,255 real for 25,331 estimated, then a shorter request of 17,380 estimated and 11,305 real.
  const request = estimated(17_380)
  expect(countCompactInput(request).inputTokens).toBe(17_380)
  expect(countCompactInput(request, counted(12_255, 25_331)).inputTokens).toBe(8_409)
  expect(countCompactInput(request, counted(12_255, 25_331), 0.8).inputTokens).toBe(13_904)
  // A report above the share is taken as it is.
  expect(countCompactInput(request, counted(23_000, 25_331), 0.8).inputTokens).toBe(Math.ceil(17_380 * 23_000 / 25_331))
  // Dense text after a file of separators: longer than the counted request, and still not below the share.
  const dense = countCompactInput(estimated(40_000), { ...counted(10_000, 25_000), inputBytes: 200_000 }, 0.8)
  expect(dense.inputTokens).toBe(20_000 + 15_000)
})

it.each([32_768, 1_000_000])('compacts another request at the latest when its plain estimate reaches a window of %i', async window => {
  const summary = { model: adapter.request.model, compact_text_bytes: 12_000_000, compact_text_tokens: 4_000_000,
    compact_image_tokens: 0, compact_prefix: 'another request', compact_pictures: 0 }
  const { db } = createRecordingKysely(() => [{ resolved_model: adapter.request.model, resolved_provider: adapter.provider,
    protocol: adapter.protocol, input_tokens: 1_600_000, actor_user_id: 'owner', workload: 'canonical_agent.chat', lane: 'chat',
    terminal_status: 'succeeded', usage_quality: 'provider_reported', ended_at: new Date(), run_id: 'run', request_summary: summary }])
  const compactPolicy = resolveContextBudgetPolicy({ runtimeFlags: { context_budget: { context_window_tokens: window } } })
  const triggers = async (tokens: number) => {
    const prepare = vi.fn(async () => undefined)
    await withCompactInput({ ...model, compactPolicy }, db, request, async input => {
      await input.inspectMainInput!({ ...adapter, request: { model: adapter.request.model, ...estimated(tokens) } })
      return response
    }, prepare)
    return prepare.mock.calls.length > 0
  }
  try {
    // The lowest estimate that 80 % of it reaches 80 % of the window is one below the window itself.
    expect([await triggers(window - 2), await triggers(window - 1), await triggers(window)]).toEqual([false, true, true])
  } finally { await db.destroy() }
})

it('calibrates from the last successful main call, also when a note or a failed call came after it', async () => {
  const { db, queries } = createRecordingKysely(() => [])
  await withCompactInput(model, db, request, async input => { await input.inspectMainInput!(adapter); return response }, async () => undefined)
  expect(queries[0]!.sql).toMatch(/"attempt"."workload" = \$\d+ and "outcome"."terminal_status" = \$\d+ and "outcome"."input_tokens" is not null/)
  expect(queries[0]!.parameters).toEqual(expect.arrayContaining(['canonical_agent.chat', 'succeeded']))
  await db.destroy()
})

it('counts plain English as before, German within a few percent, and a Chinese or Japanese character as one token', () => {
  const english = 'The plan is due on Monday. Please check the numbers and send them to Mara.\n'.repeat(50)
  expect(estimateCompactionTokens(english)).toBe(estimateTextTokensConservative(english))
  const german = 'Die Prüfung läuft am Montag. Bitte schau dir die Zahlen an und schicke sie Mara.\n'.repeat(50)
  const ratio = estimateCompactionTokens(german) / estimateTextTokensConservative(german)
  expect(ratio).toBeGreaterThan(1)
  expect(ratio).toBeLessThan(1.04)
  for (const script of ['会议在星期一举行。', 'これは月曜日の会議です。']) {
    const text = script.repeat(300)
    expect(estimateCompactionTokens(text)).toBe(text.length)
    // So a request of this script reaches the threshold at its real size and not at three times it.
    expect(countCompactInput({ messages: [{ role: 'user', content: text }] }).inputTokens).toBeGreaterThan(text.length)
  }
})
