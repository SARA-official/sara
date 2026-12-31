import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { fixedChatToolSchemas, withPrivateReadNotes } from '../../ai-employees/canonical/runtime/toolSchemaProjection'
import { getCanonicalAgentToolRegistryEntry } from '../../ai-employees/canonical/tools/registry'
import { artifactCreateSchema } from '../../ai-employees/canonical/tools/schemas'
import { getProviderAdapter } from '../adapters'
import type { CompileToolsInput } from '../gateway/types'
import { fromNativeToolDefinitions } from '../messages/messageConversion'
import { ToolSchemaCompiler } from './ToolSchemaCompiler'
import type { SaraToolDefinition } from './canonicalTool'

function record(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>
}

const tool: SaraToolDefinition = {
  name: 'crm_contact_lookup_one',
  description: 'Read contact',
  input_schema: { type: 'object', properties: { contact_id: { type: 'string' } } },
  runtime_scope: 'canonical_agent',
  risk_level: 'read',
  requires_policy_check: true,
  allowed_in_lanes: ['chat'],
}

describe('ToolSchemaCompiler', () => {
  const compiler = new ToolSchemaCompiler()

  it('compiles canonical tool to provider shapes', () => {
    expect(compiler.compileForOpenAIChat([tool])[0]).toMatchObject({
      type: 'function',
      function: { name: tool.name, parameters: tool.input_schema },
    })
    expect(compiler.compileForOpenAIResponses([tool])[0]).toMatchObject({
      type: 'function',
      name: tool.name,
      parameters: tool.input_schema,
    })
    expect(compiler.compileForDeepSeekChat([tool])[0]).toMatchObject({
      type: 'function',
      function: { name: tool.name },
    })
    expect(compiler.compileForAnthropicMessages([tool])[0]).toMatchObject({
      name: tool.name,
      input_schema: tool.input_schema,
    })
    expect(compiler.compileForZaiChat([tool])[0]).toMatchObject({
      type: 'function',
      function: { name: tool.name },
    })
  })

  it.each(['classic', 'two_rail'] as const)('compiles the full %s Chat tool set without Anthropic root composition', (surface) => {
    const tools = fromNativeToolDefinitions(withPrivateReadNotes(fixedChatToolSchemas({ surface })))
    const compiled = compiler.compileForAnthropicMessages(tools).map(record)

    expect(compiled.map((entry) => entry.name)).toEqual(tools.map((entry) => entry.name))
    if (surface === 'two_rail') expect(compiled.map((entry) => entry.name)).toContain('artifact_create')
    for (const entry of compiled) {
      expect(record(entry.input_schema)).not.toHaveProperty('oneOf')
      expect(record(entry.input_schema)).not.toHaveProperty('anyOf')
      expect(record(entry.input_schema)).not.toHaveProperty('allOf')
    }

    const approval = compiled.find((entry) => entry.name === 'request_user_approval')!
    expect(approval.input_schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: {
        kind: { const: 'routine_delete' },
        routine_refs: { type: 'array' },
        selection: { const: 'all_pending' },
        withdraw_approval_id: { type: 'string' },
      },
    })
    expect(approval.description).toContain(
      'Input variants: kind="routine_delete", routine_refs; kind="routine_delete", selection="all_pending"; kind="routine_delete", withdraw_approval_id.'
    )

    // Compare the full wire bytes with the original pass-through contracts.
    const chatWire = JSON.stringify(tools.map(({ name, description, input_schema }) => ({
      type: 'function', function: { name, description, parameters: input_schema },
    })))
    const responsesWire = JSON.stringify(tools.map(({ name, description, input_schema }) => ({
      type: 'function', name, description, parameters: input_schema,
    })))
    expect(JSON.stringify(compiler.compileForOpenAIChat(tools))).toBe(chatWire)
    expect(JSON.stringify(compiler.compileForOpenAIResponses(tools))).toBe(responsesWire)
    expect(JSON.stringify(compiler.compileForDeepSeekChat(tools))).toBe(chatWire)
    const qwen = getProviderAdapter({ provider: 'qwen', protocol: 'openai_chat_completions' })
    expect(JSON.stringify(qwen.compileTools({ tools } as CompileToolsInput))).toBe(chatWire)
  })

  it('keeps artifact discriminants and conditional inputs available on Anthropic', () => {
    const artifact = getCanonicalAgentToolRegistryEntry('artifact_create').definition
    const calculate = getCanonicalAgentToolRegistryEntry('calculate').definition
    const tools = fromNativeToolDefinitions([
      // Exercise the raw union too. The current registry flattens artifact_create earlier.
      { ...artifact, inputSchema: z.toJSONSchema(artifactCreateSchema) },
      calculate,
    ])
    const [compiledArtifact, compiledCalculate] = compiler.compileForAnthropicMessages(tools).map(record)

    expect(compiledArtifact.input_schema).not.toHaveProperty('oneOf')
    expect(compiledArtifact.input_schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        type: { anyOf: ['chart', 'diagram', 'document', 'presentation', 'page'].map((value) => ({ const: value })) },
        mermaid: { type: 'string' },
        spec: expect.any(Object),
      },
    })
    expect(compiledCalculate.input_schema).not.toHaveProperty('allOf')
    expect(compiledCalculate.input_schema).toMatchObject({ required: tools[1].input_schema.required })
    expect(compiledCalculate.description).toContain('when operation="arithmetic", supply expression')
    expect(compiledCalculate.description).toContain('when operation="date_difference", supply start, end')
  })

  it('keeps a disjoint anyOf intersection empty after later branches', () => {
    const branch = (field: string) => ({
      type: 'object', properties: { [field]: { type: 'string' } }, required: [field],
    })
    const [compiled] = compiler.compileForAnthropicMessages([{
      ...tool,
      input_schema: { anyOf: [branch('first'), branch('second'), branch('third')] },
    }]).map(record)

    expect(compiled.input_schema).toEqual({
      type: 'object',
      properties: { first: { type: 'string' }, second: { type: 'string' }, third: { type: 'string' } },
      required: [],
      additionalProperties: false,
    })
  })

  it('preserves Task topic date_range guidance in the final DeepSeek callable contract', () => {
    const registryEntry = getCanonicalAgentToolRegistryEntry('connected_system_read')
    const nativeTool = fromNativeToolDefinitions([registryEntry.definition], 'canonical_agent')[0]
    const deepSeekTool = record(compiler.compileForDeepSeekChat([nativeTool])[0])
    const functionDefinition = record(deepSeekTool.function)
    const parameters = record(functionDefinition.parameters)
    const properties = record(parameters.properties)
    const query = record(properties.query)
    const dateRange = record(properties.date_range)
    const dateRangeProperties = record(dateRange.properties)

    expect(functionDefinition.name).toBe('connected_system_read')
    expect(String(functionDefinition.description)).toContain(
      "topic search over SARA's internal Task read-model"
    )
    expect(String(functionDefinition.description)).toContain('top-level date_range')
    expect(properties.date_range).toBeDefined()
    expect(dateRangeProperties.from).toBeDefined()
    expect(dateRangeProperties.to).toBeDefined()
    expect(String(query.description)).toContain('sara.task.retrieval')
    expect(String(query.description)).toContain('separate top-level date_range')
    expect(String(query.description)).toContain('dates in query alone do not filter')
    expect(String(query.description)).toContain("convert the user's timezone boundaries to UTC")
    expect(String(query.description)).toContain('2025-02-01T00:00:00Z')
    expect(String(dateRange.description)).toContain('sara.task.retrieval')
    expect(String(dateRange.description)).toContain('query text alone does not apply a time filter')
    expect(String(dateRange.description)).toContain('2025-02-28T23:59:59.999Z')
    expect(String(dateRange.description)).toContain(
      "convert both boundaries from the user's timezone to UTC"
    )
  })
})
