import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({ env: {} }))
vi.mock('../../../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
import { fromCanonicalAgentMessages } from '../../../ai-runtime/messages'
import { toolSchemaCompiler } from '../../../ai-runtime/tools'
import { fromNativeToolDefinitions } from '../../../ai-runtime/messages/messageConversion'
import { OpenAIChatCompletionsAdapter } from '../../../ai-runtime/adapters/OpenAIChatCompletionsAdapter'
import { DeepSeekChatCompletionsAdapter } from '../../../ai-runtime/adapters/DeepSeekChatCompletionsAdapter'
import { admitChatExecutionCarrier, isChatExecutionCarrier, fixedChatToolSchemas, projectChatToolSchemas, withToolSchemaDirectory, withPrivateReadNotes, chatCarrierArgumentRepairs } from './toolSchemaProjection'
import type { ChatMessage, NativeToolDefinition } from '../../sourceAdapter'
import type { NativeToolCall } from '../../../services/AIService'
import { CANONICAL_AGENT_CORE_TOOL_NAMES, buildCanonicalAgentToolCatalog, pinChatToolSurface, resolveCanonicalAgentToolSurface } from '../tools/surfaces/resolver'
import { getCanonicalAgentToolRegistryEntry } from '../tools/registry'
import { LEGACY_TOOL_NAMES_BY_CANONICAL } from '../tools/legacy-tool-names'
import { CHAT_WORKFLOW_TOOL_NAMES } from '../tools/surfaces/chat'
import { memoryCommitToolSchema } from '../tools/schemas'
import { normalizationRepairSnapshot } from '../../../ai-runtime/tools/ToolCallNormalizer'

const runId = 'run-a', sessionId = 'session-a'
const tools: NativeToolDefinition[] = ['get_my_capabilities', 'chat_message_create', 'workspace_read', 'crm_contact_enrich_from_mail',
  'email_draft_create', 'calendar_event_create', 'board_field_archive', 'company_update'].map(name => ({ name, description: `Complete purpose of ${name}`,
    inputSchema: { type: 'object', properties: { [name]: { type: 'string' } }, required: [name] } }))
function receipt(names: string[], overrides: Record<string, unknown> = {}): ChatMessage {
  return { role: 'user', content: JSON.stringify({ type: 'tool_results', tool_results: [{
    tool: 'get_my_capabilities', tool_use_id: 'discovery', status: 'success', payload: { tool_names: names },
    result: JSON.stringify({ schema: 'sara.runtime-capability-snapshot.v3',
      runtime: { agent_session_run_id: runId, agent_session_id: sessionId },
      native_schema_activation: { accepted_tool_names: names }, ...overrides }),
  }] }) }
}
function project(persistedNames: unknown = [], trustedResults: ChatMessage[] = [], authorizedTools = tools) {
  return projectChatToolSchemas({ authorizedTools, persistedNames, trustedResults, runId, sessionId })
}

describe('model-selected native schema delivery', () => {
  it('resolves a historical name with the canonical catalog and existing carrier fences', () => {
    const name = 'connected_system_read'
    const legacy = LEGACY_TOOL_NAMES_BY_CANONICAL[name]
    const definition = getCanonicalAgentToolRegistryEntry(name).definition
    const authorized = [...tools, definition]
    const loaded = project([legacy], [], authorized)
    expect(loaded.requestedNames).toEqual([name])
    expect(loaded.tools.map(tool => tool.name)).not.toContain(legacy)
    const input = {
      authorizedTools: authorized, loadedTools: loaded.requestedNames,
      executeOffered: true, catalogOperations: new Map(),
    }
    const direct = { id: 'legacy-direct', name: legacy, arguments: {} }
    expect(admitChatExecutionCarrier(direct, input)).toMatchObject({ name })
    for (const [carrier, target] of [['capability_use', 'tool_name'], ['execute', 'operation']]) {
      const call = { id: carrier, name: carrier, arguments: { [target]: legacy, arguments: {} } }
      expect(admitChatExecutionCarrier(call, input)).toMatchObject({ name, arguments: {} })
      expect(admitChatExecutionCarrier(call, { ...input, loadedTools: [] }).validationError?.code)
        .toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
      expect(admitChatExecutionCarrier(call, { ...input, authorizedTools: tools }).validationError?.code)
        .toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    }
  })

  it('withholds the internal contact creator from Chat catalog and restored schema delivery', () => {
    const adapter = getCanonicalAgentToolRegistryEntry('crm_contact_create').definition
    const authorized = [...tools, adapter]
    const catalog = buildCanonicalAgentToolCatalog(authorized)
    expect([...catalog.core_tools, ...catalog.exotic_tools].some(tool => tool.name === 'crm_contact_create')).toBe(false)
    const projected = project(['crm_contact_create'], [receipt(['crm_contact_create'])], authorized)
    expect(projected.requestedNames).not.toContain('crm_contact_create')
    expect(projected.tools.some(tool => tool.name === 'crm_contact_create')).toBe(false)
    expect(projected.directory).not.toContain('crm_contact_create')
  })

  it('admits data.query only through the currently authorized loaded reader and binds its document domain', () => {
    const query: NativeToolCall = { id: 'query', name: 'execute', arguments: {
      operation: 'data.query', arguments: { entity: 'document', filter: [], operation: 'forged', domain: 'email' },
    } }
    const input = { authorizedTools: [{ name: 'workspace_read' }], loadedTools: ['workspace_read'],
      executeOffered: true, catalogOperations: new Map() }
    expect(admitChatExecutionCarrier(query, input)).toMatchObject({ name: 'workspace_read',
      arguments: { entity: 'document', filter: [], operation: 'data.query', domain: 'document' } })
    for (const denied of [{ ...input, authorizedTools: [] }, { ...input, loadedTools: [] },
      { ...input, executeOffered: false }]) {
      expect(admitChatExecutionCarrier(query, denied)).toMatchObject({ arguments: {},
        validationError: { code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED' } })
    }
    expect(query.arguments.arguments).toMatchObject({ operation: 'forged', domain: 'email' })
  })
  it.each([['document', 'document'], ['email', 'email'], ['event', 'calendar'], ['task', 'task'], ['contact', 'contact']])(
    'routes %s through the authorized canonical %s reader', (entity, domain) => {
      const call: NativeToolCall = { id: 'entity-query', name: 'execute', arguments: {
        operation: 'data.query', arguments: { entity, filter: [], domain: 'forged' },
      } }
      expect(admitChatExecutionCarrier(call, { authorizedTools: [{ name: 'workspace_read' }], loadedTools: ['workspace_read'],
        executeOffered: true, catalogOperations: new Map() })).toMatchObject({
        name: 'workspace_read', arguments: { operation: 'data.query', entity, domain, filter: [] },
      })
    })

  it('repairs only a missing read operation and supplies the original carrier snapshot for Stage A', () => {
    const call: NativeToolCall = { id: 'missing-operation', name: 'execute', arguments: {
      arguments: { entity: 'email', filter: [{ field: 'from', comparison: 'eq', value: '<name>' }] },
    } }
    const before = structuredClone(call)
    const authority = { authorizedTools: [{ name: 'workspace_read' }], loadedTools: ['workspace_read'],
      executeOffered: true, catalogOperations: new Map() }
    expect(admitChatExecutionCarrier(call, authority)).toMatchObject({ name: 'workspace_read',
      arguments: { operation: 'data.query', domain: 'email', ...call.arguments.arguments as object } })
    const repairs = chatCarrierArgumentRepairs({ tool: call.name, payload: call.arguments })
    expect(repairs.map(receipt => receipt.kind)).toEqual(['schema_missing_read_operation'])
    expect(normalizationRepairSnapshot(repairs[0]!)).toMatchObject({ before: call.arguments,
      after: { ...call.arguments, operation: 'data.query' } })
    expect(call).toEqual(before)
    for (const denied of [{ ...authority, authorizedTools: [] }, { ...authority, loadedTools: [] },
      { ...authority, executeOffered: false }]) {
      expect(admitChatExecutionCarrier(call, denied)).toMatchObject({ arguments: {},
        validationError: { code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED' } })
    }
    const serialized = { ...call, arguments: { arguments: JSON.stringify(call.arguments.arguments) } }
    expect(admitChatExecutionCarrier(serialized, authority)).toMatchObject({ name: 'workspace_read', arguments: { domain: 'email' } })
    const both = chatCarrierArgumentRepairs({ tool: serialized.name, payload: serialized.arguments })
    expect(both.map(receipt => receipt.kind)).toEqual(['schema_missing_read_operation', 'schema_json_form'])
    expect(normalizationRepairSnapshot(both[0]!)?.before).toEqual(serialized.arguments)
  })

  it('preserves explicit operations and every provider validation failure without inventing write intent', () => {
    const authority = { authorizedTools: [{ name: 'workspace_read' }, { name: 'task_create' }],
      loadedTools: ['workspace_read', 'task_create'], executeOffered: true, catalogOperations: new Map() }
    const query: NativeToolCall = { id: 'query-refusal', name: 'execute', arguments: { arguments: { entity: 'task' } } }
    for (const code of ['PROVIDER_OUTPUT_TRUNCATED', 'TOOL_ARGUMENTS_INVALID_JSON', 'SCHEMA_VALIDATION_FAILED', 'PROVIDER_ERROR']) {
      const refused = { ...query, validationError: { code, message: 'preserve the original refusal' } }
      expect(admitChatExecutionCarrier(refused, authority)).toBe(refused)
    }
    const write = { ...query, arguments: { operation: 'task_create', arguments: { entity: 'task', title: 'TEST explicit write' } } }
    expect(admitChatExecutionCarrier(write, authority)).toMatchObject({ name: 'task_create', arguments: write.arguments.arguments })
    expect(chatCarrierArgumentRepairs({ tool: write.name, payload: write.arguments })).toEqual([])
    for (const operation of ['', null, 1]) {
      const explicit = { ...query, arguments: { operation, arguments: { entity: 'task' } } }
      expect(admitChatExecutionCarrier(explicit, authority).validationError).toBeDefined()
      expect(chatCarrierArgumentRepairs({ tool: explicit.name, payload: explicit.arguments })).toEqual([])
    }
    for (const argumentsValue of [null, [], 'broken', '{"entity":"email",', '{"entity":"email","entity":"task"}', { title: 'TEST no write inference' }]) {
      const invalid = { ...query, arguments: { arguments: argumentsValue } }
      expect(admitChatExecutionCarrier(invalid, authority).validationError).toBeDefined()
      expect(chatCarrierArgumentRepairs({ tool: invalid.name, payload: invalid.arguments })).toEqual([])
    }
    const alias = { ...query, name: 'capability_use' }
    expect(admitChatExecutionCarrier(alias, authority).validationError).toBeDefined()
    expect(chatCarrierArgumentRepairs({ tool: alias.name, payload: alias.arguments })).toEqual([])
  })

  it('selects already-delivered native schemas without a loader round while retaining exotic discovery', () => {
    const read = { name: 'connected_system_read', description: 'Read connected systems',
      inputSchema: { type: 'object', properties: { filters: { type: 'object' } } } }
    const current = [...tools, read]
    const delivered = fixedChatToolSchemas()
    const before = JSON.stringify(delivered)
    const projected = projectChatToolSchemas({ authorizedTools: current, deliveredTools: delivered,
      persistedNames: [], trustedResults: [], runId, sessionId })
    expect(projected.requestedNames).toContain('connected_system_read')
    expect(projected.requestedNames).not.toContain('board_field_archive')
    expect(projected.requestedNames).not.toContain('company_update')
    expect(projected.requestedNames).not.toContain('capability_use')
    expect(projected.tools).toEqual(delivered)
    expect(JSON.stringify(delivered)).toBe(before)
  })
  it('keeps a frozen legacy catalog unchanged when execute is introduced for new chats', () => {
    const delivered = fixedChatToolSchemas({ includeExecute: false })
    const bytes = JSON.stringify(delivered)
    const projected = projectChatToolSchemas({ authorizedTools: tools, deliveredTools: delivered,
      persistedNames: [], trustedResults: [receipt(['board_field_archive'])], runId, sessionId })
    expect(delivered.map(tool => tool.name)).toEqual([...CANONICAL_AGENT_CORE_TOOL_NAMES, 'capability_use'])
    expect(projected.tools).toEqual(delivered)
    expect(JSON.stringify(delivered)).toBe(bytes)
    expect(projected.tools.some(tool => tool.name === 'execute')).toBe(false)
    expect(fixedChatToolSchemas().some(tool => tool.name === 'execute')).toBe(true)
  })
  it('does not authorize a delivered schema after current permissions withdraw the tool', () => {
    const projected = projectChatToolSchemas({ authorizedTools: tools,
      deliveredTools: [{ name: 'connected_system_read', description: 'Old native schema',
        inputSchema: { type: 'object' } }],
      persistedNames: ['connected_system_read'], trustedResults: [], runId, sessionId })
    expect(projected.requestedNames).not.toContain('connected_system_read')
  })
  it('retains the existing Broker session binding and other prompt additions when the directory refreshes', () => {
    const brokerBinding = 'Durable Tool Broker session: session-a'
    const original = 'directory-a\n\n' + brokerBinding + '\n\nExisting governed instruction'
    const next = withToolSchemaDirectory(original, 'directory-a', 'directory-b')
    expect(next).toBe('directory-b\n\n' + brokerBinding + '\n\nExisting governed instruction')
    expect(withToolSchemaDirectory(next, 'directory-b', 'directory-b')).toBe(next)
    expect(withToolSchemaDirectory(brokerBinding, null, 'directory-a')).toContain(brokerBinding)
  })
  it('keeps all classic schemas and both execution carriers fixed while loading complete exotic schema data', () => {
    const before = JSON.stringify(tools), p = project()
    expect(p.tools).toEqual(fixedChatToolSchemas())
    expect(p.tools.map(tool => tool.name)).toEqual([...CANONICAL_AGENT_CORE_TOOL_NAMES, 'capability_use', 'execute'])
    expect(p.requestedNames).toEqual([])
    expect(JSON.parse(p.directory.split('\n').at(-1)!)).toEqual({ loaded_capabilities: [] })
    expect(buildCanonicalAgentToolCatalog(tools).exotic_tools).toEqual(tools.slice(6).map(({ name, description }) => ({ name, description })))
    expect(p.directory).toContain('purpose prose in new catalogs is explicitly abridged to first sentences')
    expect(p.directory).toContain('including already loaded classics')
    const loaded = project([], [receipt(['workspace_read', 'board_field_archive'])])
    expect(loaded.requestedNames).toEqual(['board_field_archive', 'workspace_read'])
    expect(loaded.tools).toEqual(p.tools)
    expect(JSON.parse(loaded.directory.split('\n').at(-1)!)).toEqual({ loaded_capabilities: [tools[6]] })
    const changedPlan = project(loaded.requestedNames, [receipt(['company_update'])])
    expect(changedPlan.tools).toEqual(p.tools)
    expect(JSON.parse(changedPlan.directory.split('\n').at(-1)!)).toEqual({ loaded_capabilities: tools.slice(6) })
    const fragmentOnly = receipt([], { native_schema_activation: undefined,
      tools: { input_schema_fragments: [{ tool_key: 'workspace_read', fragment_index: 0, fragment_count: 2, json_text: '{' }] } })
    expect(project([], [fragmentOnly]).requestedNames).toEqual([])
    const noLoader = project([], [], tools.filter(tool => tool.name === 'workspace_read'))
    expect(noLoader.tools).toEqual(p.tools)
    expect(noLoader.directory).toContain('loader is currently not authorized')
    expect(JSON.stringify(tools)).toBe(before)
  })

  it('restores same-run state and rechecks current authorization without confusing schema visibility with execution rights', () => {
    const p = project(['workspace_read', 'board_field_archive', 'not_authorized'])
    const resumed = project(JSON.parse(JSON.stringify(p.requestedNames)))
    expect(resumed.tools).toEqual(p.tools)
    const denied = project(resumed.requestedNames, [], tools.filter(tool => tool.name !== 'board_field_archive'))
    expect(denied.requestedNames).toEqual(['workspace_read'])
    expect(denied.directory).not.toContain('board_field_archive')
    const oldCall: ChatMessage[] = [
      { role: 'assistant', content: JSON.stringify({ type: 'tool_calls', tool_calls: [
        { tool_use_id: 'old-read', tool: 'workspace_read', payload: { domain: 'email' } },
      ] }) },
      { role: 'user', content: JSON.stringify({ type: 'tool_results', tool_results: [
        { tool_use_id: 'old-read', tool: 'workspace_read', status: 'success', result: '{"complete_original":true}' },
      ] }) },
    ]
    const native = fromCanonicalAgentMessages(oldCall, { toolReplayMode: 'strict_text_fallback' }).value
    expect(native.some(message => message.role === 'tool' && message.tool_call_id === 'old-read')).toBe(true)
    expect(project().tools.some(tool => tool.name === 'workspace_read')).toBe(true)
    expect(project().tools.some(tool => tool.name === 'email_draft_create')).toBe(true)
    expect(project().tools.some(tool => tool.name === 'board_field_archive')).toBe(false)
  })

  it('rejects foreign-run, failed or mismatched activation receipts and retains full schema objects', () => {
    const foreign = receipt(['workspace_read'], { runtime: { agent_session_run_id: 'other', agent_session_id: sessionId } })
    const failed = receipt(['workspace_read']); failed.content = failed.content.replace('"status":"success"', '"status":"error"')
    const mismatch = receipt(['workspace_read']); mismatch.content = mismatch.content.replace('"tool_names":["workspace_read"]', '"tool_names":["calendar_event_create"]')
    expect(project([], [foreign, failed, mismatch]).requestedNames).toEqual([])
    expect(JSON.parse(project([], [receipt(['board_field_archive'])]).directory.split('\n').at(-1)!).loaded_capabilities[0]).toEqual(tools[6])
  })
})


function expandedSharedStatus(tools: NativeToolDefinition[]): NativeToolDefinition[] {
  const marker = '\nShared schema annotation @status_message expands verbatim to: '
  const first = tools[0]?.description ?? '', at = first.indexOf(marker)
  if (at < 0) return tools
  const exact = first.slice(at + marker.length)
  return tools.map((tool, index) => {
    const properties = tool.inputSchema.properties as any
    return { ...tool, description: index === 0 ? first.slice(0, at) : tool.description,
      inputSchema: properties?.status_message?.description === '@status_message' ? { ...tool.inputSchema,
        properties: { ...properties, status_message: { ...properties.status_message, description: exact } },
      } : tool.inputSchema }
  })
}

it('advertises private MAIN output separately without mutating complete authorized business schemas', () => {
  const before = JSON.stringify(tools), projected = expandedSharedStatus(withPrivateReadNotes(project().tools))
  expect(JSON.stringify(tools)).toBe(before)
  expect(project().tools.every(tool => !tool.description.includes('PRIVATE OUTPUT CONTRACT'))).toBe(true)
  expect(projected.map(tool => tool.name)).toEqual(project().tools.map(tool => tool.name))
  for (const tool of projected) {
    expect(tool.description).toBe(project().tools.find(original => original.name === tool.name)!.description)
    expect(project().directory).toContain('PRIVATE OUTPUT CONTRACT:')
    expect(project().directory).toContain('exactly one call per response')
    const original = project().tools.find(candidate => candidate.name === tool.name)!
    expect(tool.inputSchema.required).toEqual(original.inputSchema.required)
    const { private_read_notes, ...business } = tool.inputSchema.properties as any
    expect(business).toEqual(original.inputSchema.properties)
    expect((tool.inputSchema.properties as any).private_read_notes.properties.reads.items.required).toEqual(['read_id', 'sources'])
    expect(project().directory).toContain('not a business argument')
    expect((tool.inputSchema.properties as any).private_read_notes.description).toBeUndefined()
  }
})


it('preserves all actual registered Chat root business schemas with an optional nullable private affordance', async () => {
  const { canonicalAgentToolRegistryEntries } = await import('../tools/registry')
  const current = canonicalAgentToolRegistryEntries.filter(entry => entry.scopes.includes('chat')).map(entry => entry.definition)
  expect(current.length).toBeGreaterThan(2)
  const bootstrap = projectChatToolSchemas({ authorizedTools: current, persistedNames: [], trustedResults: [], runId, sessionId })
  const enrichment = current.find(tool => tool.name === 'crm_contact_enrich_from_mail')!
  expect(bootstrap.tools.find(tool => tool.name === enrichment.name)).toBeDefined()
  expect(bootstrap.tools.map(tool => tool.name).sort()).toEqual([...CANONICAL_AGENT_CORE_TOOL_NAMES, 'capability_use', 'execute'].sort())
  const full = CANONICAL_AGENT_CORE_TOOL_NAMES.map(name => current.find(tool => tool.name === name)!)
  const before = JSON.stringify(current)
  for (const tool of bootstrap.tools.filter(tool => !isChatExecutionCarrier(tool.name))) {
    const original = current.find(candidate => candidate.name === tool.name)!
    expect(tool.inputSchema).toEqual(original.inputSchema)
    expect(tool.description).toContain(original.description.split(/(?<=[.!?])\s+/u)[0]!)
    expect(project().directory).toContain('purpose prose in new catalogs is explicitly abridged to first sentences')
  }
  expect(JSON.stringify(current)).toBe(before)
  const providerBytes = (definitions: NativeToolDefinition[]) => Buffer.byteLength(JSON.stringify(definitions.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } }))))
  console.info('5.2 provider JSON bytes (not token estimates)', { fullClassics: providerBytes(full), compactClassicsAndCarrier: providerBytes(bootstrap.tools) })
  expect(providerBytes(bootstrap.tools)).toBeLessThan(providerBytes(full))
  const catalog = buildCanonicalAgentToolCatalog(current)
  expect([...catalog.core_tools, ...catalog.exotic_tools].map(tool => tool.name).sort()).toEqual(current.map(tool => tool.name).sort())
  expect(enrichment.inputSchema.required).toEqual(['contact_id', 'selections'])
  for (const [index, projected] of expandedSharedStatus(withPrivateReadNotes(current)).entries()) {
    const original = current[index]!.inputSchema
    if (current[index]!.name === 'memory_commit') {
      expect(projected.inputSchema).toBe(original)
      expect((projected.inputSchema.properties as Record<string, unknown>).private_read_notes).toBeUndefined()
      continue
    }
    expect(original.type).toBe('object')
    expect(original.anyOf).toBeUndefined()
    expect(original.oneOf).toBeUndefined()
    expect(original.$ref).toBeUndefined()
    expect(projected.inputSchema.required).toEqual(original.required)
    const { private_read_notes, ...business } = projected.inputSchema.properties as Record<string, unknown>
    expect((private_read_notes as any).type).toEqual(['object', 'null'])
    expect(business).toEqual(original.properties)
  }
})


it('measures native Qwen/DeepSeek arrays including private metadata and preserves saved legacy definitions', async () => {
  const { getCanonicalAgentToolRegistryEntry } = await import('../tools/registry')
  const compact = fixedChatToolSchemas()
  const full = compact.map(tool => isChatExecutionCarrier(tool.name) ? tool : getCanonicalAgentToolRegistryEntry(tool.name as any).definition)
  const oldTools = fromNativeToolDefinitions(withPrivateReadNotes(full), 'canonical_agent')
  const newTools = fromNativeToolDefinitions(withPrivateReadNotes(compact), 'canonical_agent')
  for (const adapter of [new OpenAIChatCompletionsAdapter(), new DeepSeekChatCompletionsAdapter()]) {
    const prior = adapter.compileTools({ tools: oldTools, profile: {} as any })
    const current = adapter.compileTools({ tools: newTools, profile: {} as any })
    const before = JSON.stringify(prior)
    console.info('5.2 actual native tool-array UTF-8 bytes (not tokens)', { adapter: adapter.constructor.name,
      currentReference: Buffer.byteLength(before), currentProjected: Buffer.byteLength(JSON.stringify(current)), count: current.length,
      compiled_after_sha256: createHash('sha256').update(JSON.stringify(current)).digest('hex') })
    if (adapter instanceof OpenAIChatCompletionsAdapter) console.info('Tool prefix per-tool bytes', JSON.stringify(current.map((tool: any) => ({
      tool: tool.function.name, utf8_bytes: Buffer.byteLength(JSON.stringify(tool)),
      description_utf8_bytes: Buffer.byteLength(tool.function.description),
      sha256: createHash('sha256').update(JSON.stringify(tool)).digest('hex'),
    }))))
    expect(current.map((tool: any) => tool.function.name)).toEqual([
      ...CANONICAL_AGENT_CORE_TOOL_NAMES, 'capability_use', 'execute',
    ])
    expect(Buffer.byteLength(JSON.stringify(current))).toBeLessThan(Buffer.byteLength(before))
    expect(current.map((tool: any) => tool.function.parameters)).toEqual(prior.map((tool: any) => tool.function.parameters))
    // Existing conversations use their previously persisted binding, even with new source definitions.
    const rebound = fromNativeToolDefinitions(withPrivateReadNotes(compact), 'canonical_agent')
    toolSchemaCompiler.bindFrozenTools(rebound, before)
    expect(JSON.stringify(adapter.compileTools({ tools: rebound, profile: {} as any }))).toBe(before)
    const afterSelection = project([], [receipt(['board_field_archive'])])
    expect(JSON.stringify(afterSelection.tools)).toBe(JSON.stringify(compact))
  }
})


it('does not rewrite literal description values in defaults, enums, constants or examples', async () => {
  const registry = await import('../tools/registry')
  const getEntry = registry.getCanonicalAgentToolRegistryEntry
  const entry = getEntry('workspace_read')
  const literal = { description: 'First literal. Second literal must survive.' }
  const schema = { type: 'object', additionalProperties: false, required: ['description'], properties: {
    description: { type: 'string', description: 'Field summary. Full guidance.', enum: ['First. Second.'], default: 'First. Second.' },
    options: { type: 'object', const: literal, default: literal, enum: [literal], examples: [literal] },
  } }
  const before = JSON.stringify(schema)
  const spy = vi.spyOn(registry, 'getCanonicalAgentToolRegistryEntry').mockImplementation(name =>
    name === 'workspace_read' ? { ...entry, definition: { ...entry.definition, inputSchema: schema } } : getEntry(name))
  try {
    const projected = fixedChatToolSchemas().find(tool => tool.name === 'workspace_read')!.inputSchema as any
    expect(projected.required).toEqual(['description'])
    expect(projected.properties.description.enum).toEqual(['First. Second.'])
    expect(projected.properties.description.default).toBe('First. Second.')
    expect(projected.properties.options).toEqual(schema.properties.options)
    expect(projected.properties.description.description).toBe('Field summary. Full guidance.')
    expect(JSON.stringify(schema)).toBe(before)
  } finally { spy.mockRestore() }
})


it('keeps abbreviated purposes separate from complete required-field and working-note instructions', async () => {
  const { getCanonicalAgentToolRegistryEntry } = await import('../tools/registry')
  for (const tool of fixedChatToolSchemas().filter(tool => !isChatExecutionCarrier(tool.name))) {
    const original = getCanonicalAgentToolRegistryEntry(tool.name as any).definition
    expect(tool.description).toContain(original.description.split(/(?<=[.!?])\s+/u)[0]!)
    expect(project().directory).toContain('purpose prose in new catalogs is explicitly abridged to first sentences')
    expect(tool.inputSchema).toEqual(original.inputSchema)
    expect(tool.inputSchema.required).toEqual(original.inputSchema.required)
  }
  const definitions = fixedChatToolSchemas()
  const priorDescriptions = definitions.map(tool => isChatExecutionCarrier(tool.name) ? tool.description :
    tool.description.split(/(?<=[.!?])\s+/u)[0]! + ' Tool purpose prose is abridged to its first sentence; argument descriptions are complete; full descriptions and schemas: get_my_capabilities(include_schemas=true, tool_names=["' + tool.name + '"]), following pagination.next_cursor.')
  console.info('Tool-prefix description characters (all fixed tools plus carrier)', {
    before: priorDescriptions.reduce((sum, value) => sum + value.length, 0),
    after: definitions.reduce((sum, tool) => sum + tool.description.length, 0),
    before_sha256: createHash('sha256').update(JSON.stringify(priorDescriptions)).digest('hex'),
    after_sha256: createHash('sha256').update(JSON.stringify(definitions.map(tool => tool.description))).digest('hex'),
  })
  const remember = fixedChatToolSchemas().find(tool => tool.name === 'knowledge_remember')!
  const properties = remember.inputSchema.properties as any
  expect(remember.inputSchema.required).toEqual(['statement'])
  expect(properties.statement.description).toContain('Write a sentence that stands on its own')
  expect(properties.quote.description).toContain('Exact words')
  const canonical = fromNativeToolDefinitions(withPrivateReadNotes([remember]), 'canonical_agent')
  for (const adapter of [new OpenAIChatCompletionsAdapter(), new DeepSeekChatCompletionsAdapter()]) {
    const wire = JSON.stringify(adapter.compileTools({ tools: canonical, profile: {} as any }))
    expect(wire).toContain('Write a sentence that stands on its own')
    expect(wire).toContain('Omit for a conclusion of your own')
  }
})

it('keeps audited conditional requirements visible in actual compiled provider schemas', async () => {
  const { getCanonicalAgentToolRegistryEntry } = await import('../tools/registry')
  const cases: Array<[string, Array<[string, string]>]> = [
    ['knowledge_remember', [['statement', 'Write a sentence that stands on its own'], ['quote', 'Exact words'], ['preference', 'explicitly stated by the current owner']]],
    ['knowledge_retract', [['user_quote', 'Required if action=retract']]],
    ['crm_contact_lookup_one', [['contact_id', 'selector_type=contact_id'], ['email_address', 'selector_type=email_address'], ['first_name', 'selector_type=name']]],
    ['crm_contact_merge', [['preview_token', 'Required if action=confirm'], ['field_choices', 'Required if action=confirm'], ['user_quote', 'Required if action=confirm']]],
    ['crm_contact_update', [['company_link.company_id', 'Required if company_link.action=link'], ['company_link.company_link_id', 'switch_primary/end'], ['replacement_intent', 'Required if replacing a populated field']]],
    ['evidence_research_status_read', [['run_id', 'Required if source_ref/source_cursor'], ['source_revision', 'source_revision+source_content_hash+source_scope']]],
    ['connected_system_read', [['capability_version', 'Required=2.0.0'], ['entity', 'Required=evidence'], ['mode', 'Required=research'], ['question', 'Required if capability_id=workspace.evidence-research']]],
    ['workspace_read', [
      ['reads.items.read_mode', 'read_mode REQUIRED for CALENDAR/CONTACT/TASK'],
      ['reads.items.time_range', 'range requires both ISO datetime bounds'],
      ['reads.items.record_ref', 'Required for detail in CALENDAR/EMAIL/CONTACT/TASK/NOTE/DOCUMENT/INITIATIVE/COMPANY/PRODUCT_HELP'],
      ['reads.items.topic_terms', 'thread requires topic_terms or thread_ref'],
      ['reads.items.question', 'Required for CHAT topic_search'],
      ['reads.items.participants.items.name', 'requires name or email'],
      ['reads.items.email', 'required for read_mode=by_email'],
      ['reads.items.due_range', 'due_scan requires this'],
      ['reads.items.due_range.from', 'Required when due_range.direction=window'],
      ['reads.items.assignee', 'requires exactly one me=true, ref, or name'],
      ['reads.items.query', 'Required for NOTE search and PRODUCT_HELP search'],
      ['reads.items.selectors.items.text', 'Required for selector_type=filename_or_title or text_contains'],
      ['reads.items.selectors.items.contact_id', 'supply contact_id, email_address or name'],
      ['reads.items.selectors.items.company_id', 'supply company_id or name'],
      ['reads.items.selectors.items.message_id', 'Required for selector_type=email_message'],
      ['reads.items.selectors.items.thread_id', 'Required for selector_type=email_thread'],
      ['reads.items.locale', 'required output language'],
      ['reads.items.route_id', 'required for read_mode=for_route'],
      ['reads.items.object_type', 'Required for KNOWLEDGE object'],
      ['reads.items.date_range', 'ACTIVITY daily_metrics needs both'],
      ['reads.items.board_id', 'required for query_page, audit or schema'],
    ]],
    ['artifact_create', [['mermaid', 'Required if type=diagram'], ['spec', 'Required if type=document/presentation/page'], ['chart_data', 'exactly one chart_data/vega_lite_spec']]],
    ['document_place', [['folder_id', 'Required if action=place/move'], ['from_folder_id', 'Required if action=move'], ['entity_type', 'Required if action=link'], ['entity_id', 'Required if action=link']]],
    ['presentation_create', [['source.asset_id', 'Exactly one:'], ['source.text', 'text (complete content) / asset_id']]],
    ['source_summary_create', [['sources.items.request', 'Required if kind=email_retrieval'], ['sources.items.semantic_intent', 'Required if kind=semantic_connector_read']]],
    ['connected_change_propose', [['connection.connection_id', 'Exactly one: connection_id/connection_name'], ['resource.resource_key', 'Exactly one: resource_key/resource_name'], ['target', 'Required if operation.role'], ['target.record_id', 'exactly one record_id/external_id/record_ref']]],
    ['opportunity_research', [['query_terms', 'Required if no research_goal'], ['research_goal', 'Required if no query_terms']]],
    ['calendar_event_create', [['all_day', 'Required=true if start_time/end_time=date-only']]],
    ['calendar_event_update', [['all_day', 'Required=true if start_time/end_time=date-only'], ['event_ref', 'Change >=1:']]],
    ['company_acceptance_add_evidence', [['text_value', 'Required if evidence_type=text'], ['source_id', 'Required if evidence_type=email/asset/note']]],
    ['company_update', [['company_id', 'Change >=1:']]],
    ['task_update', [['task_id', 'Change >=1:']]],
    ['board_field_update', [['field_id', 'Change >=1:']]],
    ['crm_contact_enrich_from_mail', [['selections', 'evidenceRef must identify the current source receipt']]],
    ['task_result_create', [['content_json', 'Required if final+result_type'], ['child_result_bindings', 'Required if final+delegated children'], ['subprocess_result_bindings', 'Required if final+current subprocess results']]],
    ['task_result_update', [['content_json', 'Required if final+artifact_ref+not already stored'], ['child_result_bindings', 'Required if final+delegated children'], ['subprocess_result_bindings', 'Required if final+current subprocess results']]],
    ['task_result_finalize', [['child_result_bindings', 'Required if delegated children'], ['subprocess_result_bindings', 'Required if final+current subprocess results']]],
  ]
  expect(cases).toHaveLength(24)
  const definitions = cases.map(([name]) => getCanonicalAgentToolRegistryEntry(name as any).definition)
  for (const adapter of [new OpenAIChatCompletionsAdapter(), new DeepSeekChatCompletionsAdapter()]) {
    const tools = adapter.compileTools({ tools: fromNativeToolDefinitions(definitions, 'canonical_agent'), profile: {} as any }) as any[]
    for (const [name, fields] of cases) {
      const parameters = tools.find(tool => tool.function?.name === name)?.function?.parameters
      expect(parameters, name).toBeDefined()
      for (const [path, instruction] of fields) {
        const field = path.split('.').reduce((node, key) => key === 'items' ? node?.items : node?.properties?.[key], parameters)
        expect(field?.description, `${adapter.constructor.name} ${name}.${path}`).toContain(instruction)
      }
    }
  }
})


describe('memory pass catalogue', () => {
  it.each(['classic', 'two_rail'] as const)('delivers the native memory schemas and keeps the pass writer unauthorized on %s', surface => {
    const defaults = fixedChatToolSchemas({ surface })
    expect(fixedChatToolSchemas({ surface, variant: 'default' })).toEqual(defaults)
    expect(defaults.map(tool => tool.name)).not.toContain('memory_commit')
    const before = JSON.stringify(defaults)
    const variant = withPrivateReadNotes(fixedChatToolSchemas({ surface, variant: 'memory_pass' }))
    const direct = (surface === 'classic' ? ['knowledge_remember', 'knowledge_correct'] as const : ['knowledge_remember'] as const)
      .map(name => getCanonicalAgentToolRegistryEntry(name).definition)
    for (const definition of direct) {
      expect(variant.find(tool => tool.name === definition.name)).toEqual(expect.objectContaining({
        inputSchema: definition.inputSchema,
      }))
    }
    if (surface === 'classic') expect(variant.map(tool => tool.name)).toContain('knowledge_retract')
    const raw = getCanonicalAgentToolRegistryEntry('memory_commit')
    expect(variant.find(tool => tool.name === 'memory_commit')!.inputSchema).toEqual(raw.inputSchema)
    expect(raw.scopes).toEqual([])
    expect(raw.metadata).toMatchObject({ side_effects: true, concurrency_class: 'mutation' })
    const projected = projectChatToolSchemas({ authorizedTools: [...tools, ...direct], deliveredTools: variant,
      persistedNames: ['memory_commit'], trustedResults: [], runId, sessionId })
    expect(projected.tools.find(tool => tool.name === 'memory_commit')!.inputSchema).toEqual(raw.inputSchema)
    expect(projected.requestedNames).toEqual(expect.arrayContaining(direct.map(tool => tool.name)))
    expect(projected.requestedNames).not.toContain('memory_commit')
    expect(JSON.stringify(fixedChatToolSchemas({ surface }))).toBe(before)
  })
  it('checks provenance and kind-specific semantic constraints without accepting labels or IDs', () => {
    const entry = { ref: 'e1', kind: 'fact', value: 'Verbenentee', language: 'de', derivation: 'owner_statement',
      sources: [{ ref: 'u0', quote: 'Ich trinke gern Verbenentee.' }] }
    expect(memoryCommitToolSchema.safeParse({ entries: [entry] }).success).toBe(true)
    for (const invalid of [
      { ...entry, kind: 'rule' },
      { ...entry, kind: 'preference', scope: 'user' },
      { ...entry, derivation: 'sara_research' },
      { ...entry, relation: 'same_as' },
      { ...entry, label_key: 'user.fact' },
      { ...entry, sources: [{ ref: 'u0' }] },
      { ...entry, kind: 'question_no_store' },
    ]) expect(memoryCommitToolSchema.safeParse({ entries: [invalid] }).success).toBe(false)
    expect(memoryCommitToolSchema.safeParse({ entries: [] }).success).toBe(true)
  })
})


describe('two-rail delivery', () => {
  it('delivers the exact paged read contract before admitting the next data.query', () => {
    const page = receipt(['workspace_read'], {
      native_schema_activation: { accepted_tool_names: [], delivery: 'complete_schema_data_in_response_pages' },
      schema_selection: { requested: true, scope: 'exact_tool_names', selected_tool_names: ['workspace_read'] },
      pagination: { has_more: true },
    })
    const carrier = JSON.parse(page.content)
    carrier.tool_results[0].payload.include_schemas = true
    page.content = JSON.stringify(carrier)
    const input = { authorizedTools: tools, deliveredTools: fixedChatToolSchemas({ surface: 'two_rail' }),
      persistedNames: [], trustedResults: [page], runId, sessionId }
    const deliverSelectedSchema = vi.fn()
    expect(projectChatToolSchemas(input).requestedNames).not.toContain('workspace_read')
    for (const scope of [{ runId: 'other' }, { authorizedTools: tools.filter(t => t.name !== 'workspace_read') }]) {
      expect(projectChatToolSchemas({ ...input, ...scope, deliverSelectedSchema }).requestedNames).not.toContain('workspace_read')
    }
    expect(deliverSelectedSchema).not.toHaveBeenCalled()
    const loaded = projectChatToolSchemas({ ...input, deliverSelectedSchema })
    expect(deliverSelectedSchema).toHaveBeenCalledWith(tools.find(t => t.name === 'workspace_read'))
    const next = projectChatToolSchemas({ ...input, deliverSelectedSchema, persistedNames: loaded.requestedNames })
    expect(deliverSelectedSchema).toHaveBeenCalledTimes(1)
    const args = { entity: 'note', filter: [{ field: 'text', comparison: 'text', value: 'TEST' }] }
    const call = admitChatExecutionCarrier({ id: 'TEST', name: 'execute',
      arguments: { operation: 'data.query', arguments: args } }, {
      authorizedTools: tools, loadedTools: next.requestedNames, executeOffered: true, catalogOperations: new Map(),
    })
    expect(call.validationError).toBeUndefined()
    expect(call.arguments).toMatchObject(args)
  })

  it('keeps proactive discovery explicit because its policy has no implicit read contract', () => {
    const input = { authorizedTools: tools, deliveredTools: fixedChatToolSchemas({ surface: 'two_rail' }),
      proactive: true, persistedNames: [], trustedResults: [], runId, sessionId }
    const first = projectChatToolSchemas(input)
    expect(first.requestedNames).not.toContain('workspace_read')
    expect(first.directory).toContain('Load an exact contract once using include_schemas=true and tool_names.')
    expect(first.directory).not.toContain('preflight supplies')
    const loaded = projectChatToolSchemas({ ...input, trustedResults: [receipt(['workspace_read'])] })
    expect(loaded.requestedNames).toContain('workspace_read')
  })

  it('loads the authorized read contract in the first preflight and retains it across multi-read iterations', () => {
    const delivered = fixedChatToolSchemas({ surface: 'two_rail' })
    const first = projectChatToolSchemas({ authorizedTools: tools, deliveredTools: delivered,
      persistedNames: [], trustedResults: [], runId, sessionId })
    expect(first.requestedNames).toContain('workspace_read')
    expect(first.requestedNames).not.toContain('board_field_archive')
    const next = projectChatToolSchemas({ authorizedTools: tools, deliveredTools: delivered,
      persistedNames: first.requestedNames, trustedResults: [], runId, sessionId })
    expect(next.directory).toBe(first.directory)
    expect(next.directory).not.toContain('inputSchema') // The fixed policy supplies it once, not each load notice.
    for (const args of [{ entity: 'email', page: { size: 5 } }, { entity: 'task' }]) {
      const call = admitChatExecutionCarrier({ id: 'TEST read', name: 'execute',
        arguments: { operation: 'data.query', arguments: args } }, {
        authorizedTools: tools, loadedTools: next.requestedNames, executeOffered: true, catalogOperations: new Map(),
      })
      expect(call.validationError).toBeUndefined()
      expect(call.name).toBe('workspace_read')
    }
    const withdrawn = projectChatToolSchemas({ authorizedTools: tools.filter(tool => tool.name !== 'workspace_read'),
      deliveredTools: delivered, persistedNames: first.requestedNames, trustedResults: [], runId, sessionId })
    expect(withdrawn.requestedNames).not.toContain('workspace_read')
    expect(admitChatExecutionCarrier({ id: 'TEST denied', name: 'execute',
      arguments: { operation: 'data.query', arguments: { entity: 'email' } } }, {
      authorizedTools: tools.filter(tool => tool.name !== 'workspace_read'), loadedTools: first.requestedNames,
      executeOffered: true, catalogOperations: new Map(),
    }).validationError).toBeDefined()
  })

  it('keeps four native tools and admits loaded, authorized workflows through execute', () => {
    const classic = JSON.stringify(fixedChatToolSchemas())
    const delivered = fixedChatToolSchemas({ surface: 'two_rail' })
    const names = delivered.map(tool => tool.name)
    const metadataDelivery = withPrivateReadNotes(delivered)
    for (const tool of metadataDelivery) {
      if (tool.name === 'execute' || tool.name === 'chat_message_create') expect(tool.inputSchema.properties).toHaveProperty('private_read_notes')
      else expect(tool).toEqual(delivered.find(original => original.name === tool.name))
    }
    expect(names).toEqual(['get_my_capabilities', 'chat_message_create', 'execute', 'knowledge_remember'])
    for (const name of [...CHAT_WORKFLOW_TOOL_NAMES, 'knowledge_correct'] as const) {
      const authorizedTools = [...tools, getCanonicalAgentToolRegistryEntry(name).definition]
      const input = { authorizedTools, deliveredTools: delivered, persistedNames: [], runId, sessionId }
      const before = projectChatToolSchemas({ ...input, trustedResults: [] })
      const loaded = projectChatToolSchemas({ ...input, trustedResults: [receipt([name])] })
      const call = { id: name, name: 'execute', arguments: { operation: name, arguments: {} } }
      const admission = { authorizedTools, loadedTools: loaded.requestedNames, executeOffered: true,
        recordOperationsOnly: true, catalogOperations: new Map() }
      expect(admitChatExecutionCarrier(call, admission)).toEqual({ id: name, name, arguments: {} })
      expect(admitChatExecutionCarrier(call, { ...admission, loadedTools: before.requestedNames }).validationError).toBeDefined()
      expect(admitChatExecutionCarrier(call, { ...admission, authorizedTools: [] }).validationError).toBeDefined()
    }
    const projected = projectChatToolSchemas({ authorizedTools: tools, deliveredTools: delivered,
      persistedNames: ['board_field_archive'], trustedResults: [], runId, sessionId })
    expect(projected.requestedNames).toContain('board_field_archive')
    expect(projected.directory).not.toContain('inputSchema')
    expect(projected.tools).toEqual(delivered)
    expect(JSON.stringify(fixedChatToolSchemas())).toBe(classic)
  })

  it('offers Evidence Research only in the pinned two-rail authorization surface and admits it through execute', () => {
    const options = { sourceType: 'chat' as const, capabilities: {
      hasActiveUser: true, toolBrokerConnectorReadsReady: true, toolBrokerHarnessReady: true,
    } }
    const classic = resolveCanonicalAgentToolSurface(options).tools
    const twoRail = resolveCanonicalAgentToolSurface({ ...options, chatToolSurface: 'two_rail' }).tools
    expect(classic.map(tool => tool.name)).not.toContain('evidence_research_start')
    expect(twoRail.map(tool => tool.name)).toContain('evidence_research_start')
    expect(twoRail.find(tool => tool.name === 'evidence_research_start')!.inputSchema).toEqual(
      getCanonicalAgentToolRegistryEntry('evidence_research_start').inputSchema)
    const research = admitChatExecutionCarrier({ id: 'research-via-execute', name: 'execute',
      arguments: { operation: 'evidence_research_start', arguments: { question: 'Find evidence.' } } }, {
      authorizedTools: twoRail, loadedTools: ['evidence_research_start'], executeOffered: true,
      recordOperationsOnly: true, catalogOperations: new Map() })
    expect(research).toEqual({ id: 'research-via-execute', name: 'evidence_research_start', arguments: { question: 'Find evidence.' } })
    expect(resolveCanonicalAgentToolSurface({ ...options, chatToolSurface: 'classic' }).tools).toEqual(classic)
  })
})


it('pins the selected surface across a setting change during the run and restores the exact classic catalog', async () => {
  let setting = 'classic'
  const read = vi.fn(async () => setting)
  const first = {}, second = {}, after = {}
  const before = JSON.stringify(fixedChatToolSchemas({ surface: await pinChatToolSurface(first, read) }))
  setting = 'two_rail'
  expect(await pinChatToolSurface(first, read)).toBe('classic')
  expect(read).toHaveBeenCalledTimes(1)
  expect(await pinChatToolSurface(second, read)).toBe('two_rail')
  setting = 'classic'
  expect(await pinChatToolSurface(second, read)).toBe('two_rail')
  expect(JSON.stringify(fixedChatToolSchemas({ surface: await pinChatToolSurface(after, read) }))).toBe(before)
})


it('accepts one exact serialized argument object through existing admission and retains all allow/deny checks', () => {
  const call: NativeToolCall = { id: 'serialized', name: 'execute', arguments: {
    operation: 'task_create', arguments: '{"title":"TEST 5.47","count":"8"}',
  } }
  const authority = { authorizedTools: [{ name: 'task_create' }], loadedTools: ['task_create'],
    executeOffered: true, recordOperationsOnly: true, catalogOperations: new Map() }
  expect(admitChatExecutionCarrier(call, authority)).toMatchObject({ name: 'task_create', arguments: { title: 'TEST 5.47', count: '8' } })
  expect(chatCarrierArgumentRepairs({ tool: call.name, payload: call.arguments })).toHaveLength(1)
  for (const input of [{ ...authority, authorizedTools: [] }, { ...authority, loadedTools: [] }, { ...authority, executeOffered: false }]) {
    expect(admitChatExecutionCarrier(call, input).validationError?.code).toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
  }
  for (const args of ['', 'text', '{"title":"TEST",', '{"count":1,"count":2}', '{"count":9007199254740993}']) {
    expect(admitChatExecutionCarrier({ ...call, arguments: { ...call.arguments, arguments: args } }, authority).validationError).toBeDefined()
  }
  const cut = { ...call, validationError: { code: 'PROVIDER_OUTPUT_TRUNCATED', message: 'cut' } }
  expect(admitChatExecutionCarrier(cut, authority)).toBe(cut)
  expect(admitChatExecutionCarrier({ ...call, arguments: { operation: 'email_draft_create', arguments: {} } },
    { ...authority, authorizedTools: [{ name: 'email_draft_create' }], loadedTools: [] }).validationError).toBeDefined()
  expect(admitChatExecutionCarrier({ ...call, arguments: {} }, authority).validationError).toBeDefined()
})


it('shares only an identical status annotation and restores every original field and description', () => {
  const original = fixedChatToolSchemas({ variant: 'memory_pass' })
  const encoded = withPrivateReadNotes(original), restored = expandedSharedStatus(encoded)
  expect(encoded.filter(tool => (tool.inputSchema.properties as any)?.status_message?.description === '@status_message').length).toBeGreaterThan(15)
  for (const [i, tool] of restored.entries()) {
    expect(tool.description).toBe(original[i]!.description)
    const { private_read_notes, ...properties } = tool.inputSchema.properties as any
    expect({ ...tool.inputSchema, properties }).toEqual(original[i]!.inputSchema)
  }
})
