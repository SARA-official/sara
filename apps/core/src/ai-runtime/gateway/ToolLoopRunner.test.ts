import { describe, expect, it, vi } from 'vitest'
import { testResolvedProfile } from '../testHelpers'
import type { ProviderFailoverPlan } from './ProviderClientDispatcher'
import { ToolLoopRunner } from './ToolLoopRunner'
import type { ProviderRequest } from './types'

describe('ToolLoopRunner', () => {
  it('handles one tool round and returns final answer', async () => {
    let calls = 0
    const dispatcher = {
      async call() {
        calls += 1
        if (calls === 1) {
          return {
            id: 'chatcmpl_1',
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: {
                        name: 'test_read',
                        arguments: '{"id":"1"}',
                      },
                    },
                  ],
                },
              },
            ],
          }
        }
        return {
          id: 'chatcmpl_2',
          choices: [
            {
              finish_reason: 'stop',
              message: { role: 'assistant', content: 'done' },
            },
          ],
        }
      },
    }
    const runner = new ToolLoopRunner(dispatcher, async () => 'tool ok', { traceEnabled: false })
    const result = await runner.run({
      runtime_key: 'canonical_agent.chat',
      runtime_context: {
        tenant_id: 'tenant_1',
        user_id: 'user_1',
        runtime_key: 'canonical_agent.chat',
        lane: 'chat',
        trace_id: '00000000-0000-0000-0000-000000000001',
      },
      resolved_profile: testResolvedProfile(
        { provider: 'openai', protocol: 'openai_chat_completions', model: 'gpt-4.1' },
        { provider: 'openai', protocol: 'openai_chat_completions', model: 'gpt-4.1' }
      ),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'run tool' }] }],
      tools: [
        {
          name: 'test_read',
          description: 'Read',
          input_schema: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string' } },
            additionalProperties: false,
          },
          runtime_scope: 'test',
          risk_level: 'read',
          requires_policy_check: true,
          allowed_in_lanes: ['chat'],
        },
      ],
    })

    expect(result.final_text).toBe('done')
    expect(result.tool_results).toHaveLength(1)
    expect(result.tool_results[0]).toMatchObject({ status: 'success', content: 'tool ok' })
  })

  it('enforces max tool rounds', async () => {
    const dispatcher = {
      async call() {
        return {
          id: 'chatcmpl_loop',
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: `call_${Date.now()}`,
                    type: 'function',
                    function: { name: 'test_read', arguments: '{"id":"1"}' },
                  },
                ],
              },
            },
          ],
        }
      },
    }
    const runner = new ToolLoopRunner(dispatcher, async () => 'tool ok', { traceEnabled: false })
    const result = await runner.run({
      runtime_key: 'canonical_agent.chat',
      runtime_context: {
        tenant_id: 'tenant_1',
        user_id: 'user_1',
        runtime_key: 'canonical_agent.chat',
        lane: 'chat',
        trace_id: '00000000-0000-0000-0000-000000000002',
      },
      resolved_profile: testResolvedProfile(
        { provider: 'openai', protocol: 'openai_chat_completions', model: 'gpt-4.1' },
        { provider: 'openai', protocol: 'openai_chat_completions', model: 'gpt-4.1' }
      ),
      max_tool_rounds: 0,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'loop' }] }],
      tools: [
        {
          name: 'test_read',
          description: 'Read',
          input_schema: { type: 'object' },
          runtime_scope: 'test',
          risk_level: 'read',
          requires_policy_check: true,
          allowed_in_lanes: ['chat'],
        },
      ],
    })

    expect(result.stop_reason).toBe('max_tool_rounds')
    expect(result.warnings.join(' ')).toContain('Maximum tool rounds')
  })

  describe('workspace failover', () => {
    const deepseekProfile = () =>
      testResolvedProfile(
        { provider: 'deepseek', protocol: 'deepseek_chat_completions', model: 'deepseek-v4-flash' },
        { provider: 'deepseek', protocol: 'deepseek_chat_completions', model: 'deepseek-v4-flash' }
      )

    const runtimeContext = {
      tenant_id: 'tenant_1',
      user_id: 'user_1',
      runtime_key: 'toolbroker.opportunity_semantic_review',
      lane: 'toolbroker',
      trace_id: '00000000-0000-0000-0000-000000000003',
    }

    const finalAnswer = (content: string) => ({
      id: 'chatcmpl_final',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
    })

    const toolCallRound = (id: string) => ({
      id: `chatcmpl_${id}`,
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id, type: 'function', function: { name: 'test_read', arguments: '{"id":"1"}' } },
            ],
          },
        },
      ],
    })

    const tools = [
      {
        name: 'test_read',
        description: 'Read',
        input_schema: { type: 'object' },
        runtime_scope: 'test',
        risk_level: 'read' as const,
        requires_policy_check: true,
        allowed_in_lanes: ['toolbroker'],
      },
    ]

    it('passes the workspace auxiliary fallback to the dispatcher without building it', async () => {
      const plans: Array<ProviderFailoverPlan | undefined> = []
      const dispatcher = {
        async call(input: { failover?: ProviderFailoverPlan }) {
          plans.push(input.failover)
          return finalAnswer('primary answered')
        },
      }
      const runner = new ToolLoopRunner(
        dispatcher,
        async () => 'tool ok',
        { traceEnabled: false },
        async () => 'qwen3.8-max'
      )

      const result = await runner.run({
        runtime_key: 'toolbroker.opportunity_semantic_review',
        runtime_context: runtimeContext,
        resolved_profile: deepseekProfile(),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'review' }] }],
        tools: [],
      })

      expect(plans).toHaveLength(1)
      expect(plans[0]?.fallbackModel).toBe('qwen3.8-max')
      // Nothing failed, so the loop stays on the primary and reports it.
      expect(result.model).toBe('deepseek-v4-flash')
      expect(result.final_text).toBe('primary answered')
    })

    it('carries no plan when the workspace configured no auxiliary fallback', async () => {
      const plans: Array<ProviderFailoverPlan | undefined> = []
      const dispatcher = {
        async call(input: { failover?: ProviderFailoverPlan }) {
          plans.push(input.failover)
          return finalAnswer('answer')
        },
      }
      const runner = new ToolLoopRunner(
        dispatcher,
        async () => 'tool ok',
        { traceEnabled: false },
        async () => null
      )

      await runner.run({
        runtime_key: 'toolbroker.opportunity_semantic_review',
        runtime_context: runtimeContext,
        resolved_profile: deepseekProfile(),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'review' }] }],
        tools: [],
      })

      expect(plans).toEqual([undefined])
    })

    it('honours an explicit null over the workspace setting', async () => {
      const plans: Array<ProviderFailoverPlan | undefined> = []
      const dispatcher = {
        async call(input: { failover?: ProviderFailoverPlan }) {
          plans.push(input.failover)
          return finalAnswer('answer')
        },
      }
      const runner = new ToolLoopRunner(
        dispatcher,
        async () => 'tool ok',
        { traceEnabled: false },
        async () => 'qwen3.8-max'
      )

      await runner.run({
        runtime_key: 'toolbroker.opportunity_semantic_review',
        runtime_context: runtimeContext,
        resolved_profile: deepseekProfile(),
        fallback_model: null,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'review' }] }],
        tools: [],
      })

      expect(plans).toEqual([undefined])
    })

    it('reports the model that answered, not the one that failed', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const dispatcher = {
          async call(input: { failover?: ProviderFailoverPlan }) {
            if (!input.failover) return finalAnswer('primary answered')
            await input.failover.buildRequest()
            await input.failover.onFailover?.({
              primaryModel: 'deepseek-v4-flash',
              fallbackModel: 'qwen3.8-max',
              reason: 'PROVIDER_TIMEOUT', httpStatus: null,
              primaryErrorMessage: 'PROVIDER_TIMEOUT the provider said nothing useful',
            })
            return finalAnswer('fallback answered')
          },
        }
        const announced: string[] = []
        const runner = new ToolLoopRunner(
          dispatcher,
          async () => 'tool ok',
          { traceEnabled: false },
          async () => 'qwen3.8-max'
        )

        const result = await runner.run({
          runtime_key: 'toolbroker.opportunity_semantic_review',
          runtime_context: runtimeContext,
          resolved_profile: deepseekProfile(),
          on_failover: (info) => {
            announced.push(`${info.primaryModel}->${info.fallbackModel}`)
          },
          messages: [{ role: 'user', content: [{ type: 'text', text: 'review' }] }],
          tools: [],
        })

        expect(result.final_text).toBe('fallback answered')
        // Naming the primary here would be the silent model swap the owner ruled out.
        expect(result.model).toBe('qwen3.8-max')
        expect(result.provider).toBe('qwen')
        expect(result.warnings.join(' ')).toContain('fallback model "qwen3.8-max"')
        expect(announced).toEqual(['deepseek-v4-flash->qwen3.8-max'])
        expect(warn).toHaveBeenCalledTimes(1)
      } finally {
        warn.mockRestore()
      }
    })

    it('offers no second failover once the loop is running on the fallback', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const plans: Array<ProviderFailoverPlan | undefined> = []
        let call = 0
        const dispatcher = {
          async call(input: { failover?: ProviderFailoverPlan }) {
            call += 1
            plans.push(input.failover)
            if (call === 1) {
              await input.failover?.buildRequest()
              await input.failover?.onFailover?.({
                primaryModel: 'deepseek-v4-flash',
                fallbackModel: 'qwen3.8-max',
                reason: 'PROVIDER_HTTP_ERROR', httpStatus: 503,
                primaryErrorMessage: 'PROVIDER_HTTP_ERROR (HTTP 503)',
              })
              return toolCallRound('call_1')
            }
            return finalAnswer('continued on the fallback')
          },
        }
        const runner = new ToolLoopRunner(
          dispatcher,
          async () => 'tool ok',
          { traceEnabled: false },
          async () => 'qwen3.8-max'
        )

        const result = await runner.run({
          runtime_key: 'toolbroker.opportunity_semantic_review',
          runtime_context: runtimeContext,
          resolved_profile: deepseekProfile(),
          messages: [{ role: 'user', content: [{ type: 'text', text: 'review' }] }],
          tools,
        })

        expect(plans).toHaveLength(2)
        expect(plans[0]?.fallbackModel).toBe('qwen3.8-max')
        // The second round is already on qwen, so the same fallback is not a second binding.
        expect(plans[1]).toBeUndefined()
        expect(result.final_text).toBe('continued on the fallback')
        expect(result.model).toBe('qwen3.8-max')
        expect(result.tool_results).toHaveLength(1)
      } finally {
        warn.mockRestore()
      }
    })

    it('reprojects a matching primary continuation for a later-round fallback', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const requests: ProviderRequest[] = []
      let fallbackRequest: ProviderRequest | undefined
      let call = 0
      try {
        const dispatcher = {
          async call(input: { providerRequest: ProviderRequest; failover?: ProviderFailoverPlan }) {
            call += 1
            requests.push(input.providerRequest)
            if (call === 1) {
              return {
                id: 'chatcmpl_primary_tool',
                choices: [
                  {
                    finish_reason: 'tool_calls',
                    message: {
                      role: 'assistant',
                      content: 'visible primary tool call',
                      reasoning_content: 'primary opaque reasoning sentinel',
                      tool_calls: [
                        {
                          id: 'primary_call_1',
                          type: 'function',
                          function: { name: 'test_read', arguments: '{"id":"1"}' },
                        },
                      ],
                    },
                  },
                ],
              }
            }
            if (call === 2) {
              fallbackRequest = await input.failover?.buildRequest()
              await input.failover?.onFailover?.({
                primaryModel: 'deepseek-v4-flash',
                fallbackModel: 'qwen3.8-max',
                reason: 'PROVIDER_HTTP_ERROR', httpStatus: 503,
                primaryErrorMessage: 'PROVIDER_HTTP_ERROR (HTTP 503)',
              })
              return finalAnswer('fallback answered after the tool result')
            }
            throw new Error('unexpected extra provider call')
          },
        }
        const runner = new ToolLoopRunner(
          dispatcher,
          async () => 'tool 1 ok',
          { traceEnabled: false },
          async () => 'qwen3.8-max'
        )

        const result = await runner.run({
          runtime_key: 'toolbroker.opportunity_semantic_review',
          runtime_context: runtimeContext,
          resolved_profile: deepseekProfile(),
          messages: [{ role: 'user', content: [{ type: 'text', text: 'review' }] }],
          tools,
        })

        const primaryContinuationMessages = requests[1]?.request.messages as Array<
          Record<string, unknown>
        >
        const fallbackContinuationMessages = fallbackRequest?.request.messages as Array<
          Record<string, unknown>
        >
        expect(primaryContinuationMessages).toEqual([
          { role: 'user', content: 'review' },
          {
            role: 'assistant',
            content: 'visible primary tool call',
            tool_calls: [
              {
                id: 'primary_call_1',
                type: 'function',
                function: { name: 'test_read', arguments: '{"id":"1"}' },
              },
            ],
            reasoning_content: 'primary opaque reasoning sentinel',
          },
          {
            role: 'tool',
            tool_call_id: 'primary_call_1',
            content: 'tool 1 ok',
          },
        ])
        expect(fallbackContinuationMessages).toEqual([
          { role: 'user', content: 'review' },
          {
            role: 'assistant',
            content: 'visible primary tool call',
            tool_calls: [
              {
                id: 'primary_call_1',
                type: 'function',
                function: { name: 'test_read', arguments: '{"id":"1"}' },
              },
            ],
          },
          {
            role: 'tool',
            tool_call_id: 'primary_call_1',
            content: 'tool 1 ok',
          },
        ])
        expect(result.final_text).toBe('fallback answered after the tool result')
        expect(result.model).toBe('qwen3.8-max')
        expect(result.tool_results.map((toolResult) => toolResult.tool_call_id)).toEqual([
          'primary_call_1',
        ])

        const protocolWarnings = warn.mock.calls.filter(
          ([message]) =>
            message === '[ai-protocol-state] incompatible provider protocol state dropped'
        )
        expect(protocolWarnings).toHaveLength(1)
        expect(protocolWarnings[0]?.[1]).toEqual({
          code: 'INCOMPATIBLE_PROVIDER_PROTOCOL_STATE_DROPPED',
          source: [{ provider: 'deepseek', protocol: 'deepseek_chat_completions', count: 1 }],
          target: { provider: 'qwen', protocol: 'openai_chat_completions' },
          count: 1,
        })
        expect(JSON.stringify(warn.mock.calls)).not.toContain('primary opaque reasoning sentinel')
      } finally {
        warn.mockRestore()
      }
    })
  })
})
