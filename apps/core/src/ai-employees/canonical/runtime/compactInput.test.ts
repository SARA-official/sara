import { describe, expect, it, vi } from 'vitest'
import type { NativeToolTurnInput } from '../../../ai-runtime/gateway/chatTurnGateway'
import type { ProviderRequest } from '../../../ai-runtime/gateway/types'
import { createRecordingKysely } from '../../../tests/recording-kysely'
import { resolveContextBudgetPolicy } from './contextBudget'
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
