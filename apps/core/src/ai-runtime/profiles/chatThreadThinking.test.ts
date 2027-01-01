import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))

import { getProviderModelCapability } from '../capabilities/modelRegistry'
import { OpenAIChatCompletionsAdapter } from '../adapters/OpenAIChatCompletionsAdapter'
import { testResolvedProfile } from '../testHelpers'
import type { ResolvedRuntimeProfile } from './types'
import type { Database } from '../../config/database'
import {
  applyChatThreadThinking,
  isChatThreadThinkingChoice,
  readChatThreadThinking,
  withChatThreadThinking,
} from './chatThreadThinking'

function qwenFlash(overrides: Partial<ResolvedRuntimeProfile['profile']> = {}) {
  const capability = getProviderModelCapability({ provider: 'qwen', model: 'qwen3.8-flash' })
  if (!capability) throw new Error('qwen3.8-flash is not in the registry')
  return testResolvedProfile(
    {
      provider: 'qwen',
      protocol: 'openai_chat_completions',
      model: 'qwen3.8-flash',
      thinking_enabled: true,
      ...overrides,
    },
    capability
  )
}

describe('conversation thinking choice', () => {
  it('leaves the profile untouched for "default"', () => {
    const resolved = qwenFlash()
    expect(applyChatThreadThinking(resolved, { choice: 'default', model: null })).toBe(resolved)
  })

  it('replaces the profile thinking fields and reaches the provider request', () => {
    const low = applyChatThreadThinking(qwenFlash(), { choice: 'low', model: null })
    expect(low.profile).toMatchObject({
      thinking_enabled: true,
      thinking_config: { thinking_budget: 4096 },
    })
    expect(low.resolution_trace[low.resolution_trace.length - 1]?.step).toBe(
      'chat_thread_thinking'
    )

    const request = new OpenAIChatCompletionsAdapter().buildInitialRequest({
      profile: low,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
      tool_mode: 'none',
      runtime_context: { tenant_id: 't', runtime_key: 'test', lane: 'chat', trace_id: 'trace' },
    })
    expect(request.request).toMatchObject({ enable_thinking: true, thinking_budget: 4096 })
  })

  it('switches thinking off for the conversation although the profile has it on', () => {
    const off = applyChatThreadThinking(qwenFlash({ thinking_config: { thinking_budget: 16384 } }), {
      choice: 'off',
      model: null,
    })
    expect(off.profile).toMatchObject({ thinking_enabled: false, thinking_config: {} })
  })

  it('applies the choice against the model chosen for the turn', () => {
    const max = applyChatThreadThinking(qwenFlash(), { choice: 'max', model: 'deepseek-v4-flash' })
    expect(max.profile).toMatchObject({ reasoning_enabled: true, reasoning_effort: 'max' })
  })

  it('ignores a choice the effective model does not offer', () => {
    const resolved = qwenFlash()
    expect(applyChatThreadThinking(resolved, { choice: 'max', model: null })).toBe(resolved)
  })

  it('does not read anything for a non-chat resolve', async () => {
    const resolved = qwenFlash()
    await expect(
      withChatThreadThinking({ tenantId: 't', runtimeKey: 'global.default' }, resolved)
    ).resolves.toBe(resolved)
  })

  it('returns the resolved profile when the read fails', async () => {
    const resolved = qwenFlash()
    await expect(
      withChatThreadThinking(
        {
          tenantId: 't',
          runtimeKey: 'canonical_agent.chat',
          state: {
            source_entity_type: 'chat_thread',
            source_entity_id: '00000000-0000-4000-8000-000000000001',
          },
        },
        resolved
      )
    ).resolves.toBe(resolved)
  })

  it('accepts only the documented vocabulary', () => {
    expect(isChatThreadThinkingChoice('default')).toBe(true)
    expect(isChatThreadThinkingChoice('medium')).toBe(true)
    expect(isChatThreadThinkingChoice('xhigh')).toBe(false)
  })
})

/** Returns the stored event only to a query that also accepts a turn carrying preset fields alone. */
function presetOnlyEventDb(payload: Record<string, unknown>) {
  class Driver extends DummyDriver {
    override async acquireConnection() {
      return {
        executeQuery: async <R>(query: CompiledQuery) => ({
          rows: (query.sql.includes("'chat_preset_thinking'") ? [{ event_payload: payload }] : []) as R[],
        }),
        streamQuery: () => { throw new Error('no stream') },
      }
    }
  }
  return new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
}

describe('preset send without a conversation choice', () => {
  it('keeps the frozen thinking off of a Fast turn that has no chat_thinking key', async () => {
    const off = { thinking_enabled: false, reasoning_enabled: false, reasoning_effort: null, thinking_config: {} }
    const record = await readChatThreadThinking(
      '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002',
      presetOnlyEventDb({ chat_model: 'qwen3.8-flash', chat_engine_preset: 'fast', chat_preset_thinking: off }),
      '00000000-0000-4000-8000-000000000003'
    )
    expect(record).toMatchObject({ preset: 'fast', presetThinking: off })
    expect(applyChatThreadThinking(qwenFlash(), record).profile.thinking_enabled).toBe(false)
  })
})
