import { sealCapabilityManifestCursor, sealCapabilityOpaqueCursor } from '../../toolbroker/capabilities/CapabilityGraphContracts'
import { describe, expect, it } from 'vitest'
import {
  assertCanonicalAgentToolReplayWasNotSilentlyLost,
  fromCanonicalAgentMessages,
} from './messageConversion'
import { validateCanonicalMessages } from './messageValidation'

describe('fromCanonicalAgentMessages', () => {
  it('reconstructs one assistant turn with byte-preserved text, ordered calls, and one protocol state', () => {
    const assistantContent = '  I will inspect both records.\nKeep this spacing.  '
    const protocolState = {
      provider: 'deepseek',
      protocol: 'deepseek_chat_completions',
      deepseek_reasoning_content: 'opaque reasoning bytes \u0000\n\ud83d\udd12',
    }
    const converted = fromCanonicalAgentMessages([
      { role: 'user', content: 'inspect both' },
      {
        role: 'assistant',
        content: JSON.stringify({
          type: 'tool_calls',
          assistant_content: assistantContent,
          provider_protocol_state: protocolState,
          tool_calls: [
            { tool_use_id: 'call_2', tool: 'test_read', payload: { id: 'two' } },
            { tool_use_id: 'call_1', tool: 'test_read', payload: { id: 'one' } },
          ],
        }),
      },
      {
        role: 'user',
        content: JSON.stringify({
          type: 'tool_results',
          tool_results: [
            { tool_use_id: 'call_2', tool: 'test_read', result: 'two ok' },
            { tool_use_id: 'call_1', tool: 'test_read', result: 'one ok' },
          ],
        }),
      },
    ])

    expect(converted.warnings).toEqual([])
    expect(converted.value[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: assistantContent }],
      tool_calls: [
        {
          id: 'call_2',
          name: 'test_read',
          arguments_json: { id: 'two' },
          raw_arguments_text: JSON.stringify({ id: 'two' }),
          provider_call_id: 'call_2',
        },
        {
          id: 'call_1',
          name: 'test_read',
          arguments_json: { id: 'one' },
          raw_arguments_text: JSON.stringify({ id: 'one' }),
          provider_call_id: 'call_1',
        },
      ],
      protocol_state: protocolState,
    })
    expect(validateCanonicalMessages(converted.value).errors).toEqual([])
  })

  it('preserves Canonical agent runtime tool calls, tool results, and provider protocol state', () => {
    const converted = fromCanonicalAgentMessages([
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'lookup this' },
      {
        role: 'assistant',
        content: JSON.stringify({
          type: 'tool_call',
          tool_use_id: 'call_1',
          tool: 'crm_contact_lookup_one',
          payload: { contact_id: 'contact_1' },
          provider_protocol_state: {
            provider: 'deepseek',
            protocol: 'deepseek_chat_completions',
            deepseek_reasoning_content: 'internal reasoning placeholder',
          },
        }),
      },
      {
        role: 'user',
        content: `[SYSTEM DIAGNOSTIC]: Tool succeeded.\n\nResult payload: ${JSON.stringify({
          type: 'tool_result',
          tool_use_id: 'call_1',
          tool: 'crm_contact_lookup_one',
          payload: { contact_id: 'contact_1' },
          result: 'ok',
        })}`,
      },
    ])

    expect(converted.warnings).toEqual([])
    expect(converted.value[2]).toMatchObject({
      role: 'assistant',
      tool_calls: [
        {
          id: 'call_1',
          name: 'crm_contact_lookup_one',
          arguments_json: { contact_id: 'contact_1' },
        },
      ],
      protocol_state: {
        provider: 'deepseek',
        protocol: 'deepseek_chat_completions',
        deepseek_reasoning_content: 'internal reasoning placeholder',
      },
    })
    expect(converted.value[3]).toMatchObject({
      role: 'tool',
      tool_call_id: 'call_1',
      tool_name: 'crm_contact_lookup_one',
    })
    expect(converted.value[3].content).toContain('[SYSTEM DIAGNOSTIC]')
  })

  it('falls back to text diagnostics when Canonical agent runtime tool replay is not adjacent', () => {
    const converted = fromCanonicalAgentMessages(
      [
        { role: 'system', content: 'system prompt' },
        { role: 'user', content: 'lookup this' },
        {
          role: 'assistant',
          content: JSON.stringify({
            type: 'tool_call',
            tool_use_id: 'call_1',
            tool: 'uconnector_connection_action',
            payload: { action: 'describe_resource' },
          }),
        },
        { role: 'user', content: 'diagnostic inserted before result' },
        {
          role: 'user',
          content: JSON.stringify({
            type: 'tool_result',
            tool_use_id: 'call_1',
            tool: 'uconnector_connection_action',
            payload: { action: 'describe_resource' },
            result: 'ok',
          }),
        },
      ],
      { toolReplayMode: 'strict_text_fallback' }
    )

    expect(
      converted.warnings.some((warning) =>
        warning.includes('Native Canonical agent runtime replay invalid')
      )
    ).toBe(true)
    expect(converted.value.some((message) => message.role === 'tool')).toBe(false)
    expect(validateCanonicalMessages(converted.value).errors).toEqual([])
    expect(JSON.stringify(converted.value)).toContain('SARA tool call log')
    expect(JSON.stringify(converted.value)).toContain('SARA tool result log')
  })

  it('keeps valid Canonical agent runtime parallel tool replay native in strict fallback mode', () => {
    const converted = fromCanonicalAgentMessages(
      [
        { role: 'user', content: 'inspect pipedrive resources' },
        {
          role: 'assistant',
          content: JSON.stringify({
            type: 'tool_calls',
            tool_calls: [
              {
                tool_use_id: 'call_1',
                tool: 'uconnector_connection_action',
                payload: { action: 'describe_resource', resource_keyword: 'persons' },
              },
              {
                tool_use_id: 'call_2',
                tool: 'uconnector_connection_action',
                payload: { action: 'describe_resource', resource_keyword: 'notes' },
              },
            ],
          }),
        },
        {
          role: 'user',
          content: JSON.stringify({
            type: 'tool_results',
            tool_results: [
              {
                tool_use_id: 'call_1',
                tool: 'uconnector_connection_action',
                payload: { resource_keyword: 'persons' },
                result: 'persons ok',
              },
              {
                tool_use_id: 'call_2',
                tool: 'uconnector_connection_action',
                payload: { resource_keyword: 'notes' },
                result: 'notes ok',
              },
            ],
          }),
        },
      ],
      { toolReplayMode: 'strict_text_fallback' }
    )

    expect(validateCanonicalMessages(converted.value).errors).toEqual([])
    expect(converted.value[1]).toMatchObject({ role: 'assistant' })
    expect(converted.value[2]).toMatchObject({ role: 'tool', tool_call_id: 'call_1' })
    expect(converted.value[3]).toMatchObject({ role: 'tool', tool_call_id: 'call_2' })
  })

  it('keeps malformed historical tool envelopes replayable with an explicit ordered warning', () => {
    const hiddenState = 'hidden-reasoning-must-not-enter-text-fallback'
    const converted = fromCanonicalAgentMessages(
      [
        { role: 'user', content: 'inspect it' },
        {
          role: 'assistant',
          content: JSON.stringify({
            type: 'tool_call',
            assistant_content: 'Visible assistant text.',
            tool: 'test_read',
            payload: { id: 'visible-argument' },
            provider_protocol_state: {
              provider: 'deepseek',
              protocol: 'deepseek_chat_completions',
              deepseek_reasoning_content: hiddenState,
            },
          }),
        },
      ],
      { toolReplayMode: 'strict_text_fallback' }
    )

    expect(converted.value).toHaveLength(2)
    expect(converted.value[1]).toMatchObject({ role: 'user' })
    expect(converted.warnings).toEqual([
      'Canonical agent runtime tool call could not be replayed natively and was retained as text.',
    ])
    expect(converted.warningSummaries).toEqual([
      { sequence: 1, code: 'TOOL_CALL_TEXT_DEGRADATION' },
    ])
    const fallbackText = JSON.stringify(converted.value[1])
    expect(fallbackText).toContain('Visible assistant text.')
    expect(fallbackText).toContain('visible-argument')
    expect(fallbackText).not.toContain(hiddenState)
    expect(fallbackText).not.toContain('provider_protocol_state')
  })

  it('does not partially replay a malformed historical batch and silently drop calls', () => {
    const converted = fromCanonicalAgentMessages(
      [
        { role: 'user', content: 'inspect both' },
        {
          role: 'assistant',
          content: JSON.stringify({
            type: 'tool_calls',
            tool_calls: [
              { tool_use_id: 'call_valid', tool: 'test_read', payload: { id: 'one' } },
              { tool: 'test_read', payload: { id: 'two' } },
            ],
          }),
        },
      ],
      { toolReplayMode: 'strict_text_fallback' }
    )

    expect(converted.value.some((message) => message.role === 'tool')).toBe(false)
    expect(
      converted.value.some(
        (message) => message.role === 'assistant' && Boolean(message.tool_calls?.length)
      )
    ).toBe(false)
    expect(converted.warnings).toEqual([
      'Canonical agent runtime tool call batch could not be replayed natively and was retained as text.',
    ])
  })

  it('fails closed only for the impossible all-text tool history with no loss marker', () => {
    const persisted = [
      {
        role: 'assistant' as const,
        content: JSON.stringify({
          type: 'tool_call',
          tool_use_id: 'call_1',
          tool: 'test_read',
          payload: { id: 'one' },
        }),
      },
    ]

    expect(() =>
      assertCanonicalAgentToolReplayWasNotSilentlyLost(persisted, {
        value: [{ role: 'user', content: [{ type: 'text', text: 'silently degraded' }] }],
        warnings: [],
        warningSummaries: [],
      })
    ).toThrow(
      'Canonical agent tool history was converted entirely to text without an explicit conversion warning.'
    )
  })
})

describe('broker-owned paging at the provider publication boundary', () => {
  it.each(['native', 'strict_text_fallback', 'text'] as const)('removes old paging values in %s replay without changing durable evidence', toolReplayMode => {
    const calls = { type: 'tool_calls', tool_calls: [{ tool_use_id: 'call', tool: 'workspace_read',
      payload: { domain: 'chat', record_ref: 'chat_thread:source', continuation_token: 'private-request' } }] }
    const result = { type: 'tool_results', tool_results: [{ tool_use_id: 'call', tool: 'workspace_read', status: 'success',
      payload: calls.tool_calls[0].payload, result: JSON.stringify({ reads: [{ status: 'success', result: JSON.stringify({
        records: [{ content: 'Literal business cursor and token words stay.', business: { cursor: 'business-value' },
          content_token: 'private-tail' }], read_adapter_meta: { coverage: { has_more: true },
          continuation: { supported: true, token: 'private-page' } },
      }) }] }) }] }
    const messages = [{ role: 'assistant' as const, content: JSON.stringify(calls) }, { role: 'user' as const, content: JSON.stringify(result) }]
    const original = JSON.stringify(messages)
    const wire = JSON.stringify(fromCanonicalAgentMessages(messages, { toolReplayMode }).value)
    for (const value of ['private-request', 'private-tail', 'private-page']) expect(wire).not.toContain(value)
    expect(wire).toContain('business-value')
    expect(wire).toContain('Literal business cursor and token words stay.')
    expect(wire).toContain('has_more')
    expect(JSON.stringify(messages)).toBe(original)
  })

  it('hides a historical catalogue continuation now that its server-owned same-read paging is available', () => {
    const messages = [{ role: 'assistant' as const, content: JSON.stringify({ type: 'tool_call', tool_use_id: 'catalogue',
      tool: 'get_my_capabilities', payload: { cursor: 'catalogue-private-scope' } }) }]
    expect(JSON.stringify(fromCanonicalAgentMessages(messages, { toolReplayMode: 'text' }).value)).not.toContain('catalogue-private-scope')
  })
})

it('keeps persisted broker paging plans and stored intents private when reopening a run', () => {
  const result = { type: 'tool_result', tool_use_id: 'status', tool: 'connected_search_status_read', status: 'success', result: {
    run: { plan_json: { s13_paging: { pending: [{ token: 'private-plan-token' }] }, current_phase: 'reading' },
      intent_json: { workspace: { email_cursor: 'private-intent-token' } },
      result_json: { records: [{ content: 'Source business text.', data: { token: 'business-value' } }],
        continuation: { supported: true, token: 'private-result-token' } } },
  } }
  const messages = [{ role: 'user' as const, content: JSON.stringify(result) }]
  const wire = JSON.stringify(fromCanonicalAgentMessages(messages, { toolReplayMode: 'text' }).value)
  for (const token of ['private-plan-token', 'private-intent-token', 'private-result-token']) expect(wire).not.toContain(token)
  expect(wire).toContain('Source business text.')
  expect(wire).toContain('business-value')
  expect(wire).toContain('current_phase')
  expect(JSON.stringify(result)).toContain('private-plan-token')
})


describe('Chat context carriers render as markdown in the provider view', () => {
  const text = (content: string): string => {
    const message = fromCanonicalAgentMessages([{ role: 'user', content }]).value[0] as any
    return (message.content as any[]).map((block: any) => block.text).join('\n')
  }
  const expectLines = (out: string, values: string[]) => {
    expect(out).not.toContain('{"type":')
    for (const value of values) expect(out).toContain(value)
  }

  it('renders previous_read_catalog with the read handle kept citable', () => {
    const content = JSON.stringify({ type: 'previous_read_catalog', instruction_authority: false,
      coverage: 'Shortened historical index; read_handle opens all originals.',
      reads: [{ record_count: 2, scope: { domain: 'knowledge', read_mode: 'search' }, read_handle: 'chat_read_result_abc_123',
        projection: { shortened: true, full_content_available: true, previous_turn_read: true } }],
      reopen: { tool: 'workspace_read', arguments: { domain: 'knowledge', read_mode: 'object', record_ref: '<exact read_handle>' } } })
    const out = text(content)
    expect(out).toContain('### Previous reads')
    expect(out).toContain('1 earlier reads')
    expectLines(out, ['Shortened historical index', 'record_count=2', 'domain=knowledge', 'read_mode=search',
      'chat_read_result_abc_123', 'full_content_available=true', 'record_ref=<exact read_handle>'])
  })

  it('renders capacity_step_reference_notice', () => {
    const content = JSON.stringify({ type: 'capacity_step_reference_notice', writer: 'canonical_runtime',
      instruction_authority: false, text: '3 step results are present only as references.',
      reference_only_count: 3 })
    const out = text(content)
    expect(out).toContain('### Step results held as references')
    expect(out).toContain('3 references')
    expectLines(out, ['canonical_runtime', '3 step results are present only as references', 'reference_only_count: 3'])
  })

  it('renders artifact_authoring_read_coverage', () => {
    const content = JSON.stringify({ type: 'artifact_authoring_read_coverage', authority: 'canonical_chat_runtime',
      coverage: { status: 'complete', gaps: [] }, instruction: 'Use this read coverage snapshot as evidence.' })
    const out = text(content)
    expect(out).toContain('### Artifact authoring read coverage')
    expectLines(out, ['canonical_chat_runtime', 'status: complete', 'gaps: none', 'Use this read coverage snapshot'])
  })

  it('renders runtime_calendar_coverage_hint', () => {
    const content = JSON.stringify({ type: 'runtime_calendar_coverage_hint', authority: 'advisory_data', source: 'jev',
      confidence: 0.91, threshold: 0.7, sentence: 'Check absence statements.', options: ['read_more', 'qualify', 'deliver_unchanged'] })
    const out = text(content)
    expect(out).toContain('### Calendar coverage hint')
    expect(out).toContain('confidence 0.91')
    expectLines(out, ['advisory_data', 'source: jev', 'confidence: 0.91', 'threshold: 0.7',
      'Check absence statements', 'read_more, qualify, deliver_unchanged'])
  })

  it('renders a runtime_configuration line inside a diagnostic block', () => {
    const configuration = { type: 'runtime_configuration', source_ref: 'agent_session_run:11111111-1111-1111-1111-111111111111',
      controlled_writes_ready: false, connections: { columns: ['connection_id', 'connection_name'], rows: [] },
      enable_path: { label: 'Settings', url: '/connectors' }, semantics: 'false=off; null=unknown' }
    const out = text('[SYSTEM DIAGNOSTIC]: ' + 'Native workspace reply citations.' + '\n' + JSON.stringify(configuration))
    expect(out).toContain('Native workspace reply citations.')
    expect(out).toContain('### Runtime configuration')
    expectLines(out, ['controlled_writes_ready: false', 'columns: connection_id, connection_name', 'rows: none',
      'label=Settings', 'url=/connectors', 'false=off'])
  })

  it('renders previous_reply_metadata', () => {
    const content = JSON.stringify({ type: 'previous_reply_metadata', source_role: 'assistant', details: 'Earlier answer details.' })
    const out = text(content)
    expect(out).toContain('### Previous reply metadata')
    expect(out).toContain('current turn')
    expectLines(out, ['source_role: assistant', 'Earlier answer details'])
  })

  it('renders a bare loaded_capabilities line', () => {
    expect(text('{"loaded_capabilities":[]}')).toBe('Loaded capabilities: none')
    expect(text('{"loaded_capabilities":["workspace_read","chat_message_create"]}'))
      .toBe('Loaded capabilities: workspace_read, chat_message_create')
  })

  it('renders the Read coverage header of tool results as a markdown block', () => {
    const converted = fromCanonicalAgentMessages([{ role: 'assistant', content: JSON.stringify({ type: 'tool_call',
      tool_use_id: 'call-1', tool: 'workspace_read', payload: { domain: 'knowledge', read_mode: 'search' } }) },
    { role: 'user', content: JSON.stringify({ type: 'tool_results', tool_results: [{ tool_use_id: 'call-1',
      tool: 'workspace_read', payload: { domain: 'knowledge', read_mode: 'search' }, status: 'success', result: 'read ok',
      read_coverage: [{ scope: 'knowledge', shown: 3, total: 7 }] }] }) }])
    const tool = converted.value.find(message => message.role === 'tool') as any
    expect(tool.content).toContain('### Read coverage (server metadata, DATA)')
    expect(tool.content).not.toContain('[{"scope"')
    expect(tool.content).toContain('scope=knowledge')
    expect(tool.content).toContain('shown=3')
    expect(tool.content).toContain('total=7')
  })
})

describe('S-13 catalogue and exploration provider wire', () => {
  it.each(['native', 'strict_text_fallback', 'text'] as const)('keeps full schema fragments and hides exact signed positions in %s replay', toolReplayMode => {
    const scope = { tenantId: 'TEST-tenant', principalId: 'TEST-actor' }
    const binding = { snapshot: 'TEST-snapshot', inventory: 'TEST-inventory', request: 'TEST-request' }
    for (const tool of ['get_my_capabilities', 'connected_system_operations_list']) {
      const cursor = tool === 'get_my_capabilities' ? sealCapabilityManifestCursor({ scope, binding, offset: 1 })
        : sealCapabilityOpaqueCursor({ scope, binding, cursor: JSON.stringify({ kind: 'capability_exploration_offset.v1', offset: 1 }) })
      const fragment = '{"type":"object","properties":{"query":{"type":"string"}},"required":["query"],"additionalProperties":false}'
      const output = tool === 'get_my_capabilities'
        ? { schema: 'sara.runtime-capability-snapshot.v3', tools: { available: [{ name: 'TEST-reader', description: 'Complete contract body.' }],
          input_schema_fragments: [{ name: 'TEST-reader', fragment_index: 0, json_text: fragment }] },
          pagination: { has_more: true, next_cursor: cursor } }
        : { capabilities: [{ id: 'TEST-reader', description: 'Complete contract body.', input_schema: JSON.parse(fragment) }],
          coverage: { has_more: true }, continuation: { supported: true, token: cursor } }
      const payload = { query: 'TEST-reader', cursor }
      const messages = [{ role: 'assistant' as const, content: JSON.stringify({ type: 'tool_call', tool: tool,
        tool_use_id: 'TEST-call', payload }) }, { role: 'user' as const, content: JSON.stringify({ type: 'tool_result',
        tool, tool_use_id: 'TEST-call', payload, status: 'success', result: JSON.stringify(output) }) }]
      const original = JSON.stringify(messages)
      const wire = JSON.stringify(fromCanonicalAgentMessages(messages, { toolReplayMode }).value)
      expect(wire).not.toContain(cursor)
      expect(wire).toContain('Complete contract body.')
      expect(wire).toContain('additionalProperties')
      expect(wire).toContain('has_more')
      expect(JSON.stringify(messages)).toBe(original)
      expect(original).toContain(cursor)
    }
  })
})
